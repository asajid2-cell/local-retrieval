using System;
using System.Collections.Generic;
using System.Text;

namespace MuxTee;

// Windows Terminal answers the ConPTY's win32-input-mode request by encoding every physical key as
// `CSI Vk ; Sc ; Uc ; Kd ; Cs ; Rc _`. muxtee's outer console runs with ENABLE_VIRTUAL_TERMINAL_INPUT,
// so the outer host hands those sequences to T2 as literal characters and T2 used to forward them
// verbatim into the inner ConPTY. The first one the inner OpenConsole parses latches its
// "EncounteredWin32InputModeSequence" heuristic, and from then on its VT input state machine refuses to
// flush a trailing lone/incomplete ESC at end-of-string: every bare ESC (relay input, a hardware Esc
// key, a shell) is cached until more bytes arrive. Translating the sequence here into the stock-terminal
// bytes the key stands for keeps the inner ConPTY in its normal mode, so lone ESC is flushed promptly,
// while the key still reaches the child with the same encoding a plain terminal would send.
//
// Local keystrokes and relay frames are parsed in SEPARATE channels: a local key fragment awaiting the
// rest of its win32 sequence must never be continued or terminated by an interleaved remote frame (or
// the reverse), otherwise one source's byte would corrupt the other into literal text.
internal sealed class Win32InputTranslator
{
    private const byte Esc = 0x1b;

    // A short remote prefix must reach the child promptly (HAR-63 live payloads like "ESC [" and
    // "ESC [1;2"). A fragmented local win32 sequence gets a little longer to finish so a scheduling gap
    // between two console reads does not turn a physical key into literal digits.
    public const int RemoteHoldMs = 15;
    public const int LocalHoldMs = 200;
    // Hard cap on a single held sequence. Past this the prefix is split/dropped safely as text, so an
    // endless parameter stream cannot grow memory or hold receipt acks forever.
    public const int MaxPendingBytes = 256;

    private enum State { Ground, Esc, Csi }

    private sealed class Channel
    {
        public State State = State.Ground;
        public readonly List<byte> Pending = new();
        public readonly List<byte> Run = new();
    }

    private readonly Channel _local = new();
    private readonly Channel _remote = new();

    // True while a trailing ESC/CSI prefix is held waiting for the rest of a possible win32 sequence.
    public bool HasLocalPending => _local.State != State.Ground;
    public bool HasRemotePending => _remote.State != State.Ground;
    public bool HasPending => HasLocalPending || HasRemotePending;

    // How long T3 should wait for the next chunk while a prefix is held: remote partials flush fast,
    // local fragments may wait longer. T3 also enforces an absolute hold deadline on top of this.
    public int PendingTimeoutMs => HasRemotePending ? RemoteHoldMs : LocalHoldMs;

    public List<byte[]> Feed(byte[] data) => Feed(data, fromRemote: false);

    // Translates one input chunk from its source's channel. The returned byte arrays are separate writes,
    // in order: a decoded standalone Escape is its own write so the inner ConPTY cannot read it as an
    // Alt prefix, and a chunk that never touches a win32 sequence comes back as the original bytes in
    // one write.
    public List<byte[]> Feed(byte[] data, bool fromRemote)
    {
        var c = fromRemote ? _remote : _local;
        var output = new List<byte[]>();
        int start = 0;

        // A lone ESC held from the previous chunk only continues a win32 sequence when this chunk opens
        // the CSI bracket. Anything else means it was a real Escape press: put it out on its own before
        // this chunk, so it never merges with the next key into an Alt prefix.
        if (c.State == State.Esc && data.Length > 0)
        {
            if (data[0] == (byte)'[')
            {
                c.Pending.Add((byte)'[');
                c.State = State.Csi;
                start = 1;
            }
            else
            {
                output.Add(c.Pending.ToArray());
                c.Pending.Clear();
                c.State = State.Ground;
            }
        }

        for (int i = start; i < data.Length; i++)
        {
            byte b = data[i];

            if (c.State == State.Ground)
            {
                if (b == Esc)
                {
                    c.State = State.Esc;
                    c.Pending.Clear();
                    c.Pending.Add(b);
                }
                else
                {
                    c.Run.Add(b);
                }
                continue;
            }

            if (c.State == State.Esc)
            {
                if (b == Esc)
                {
                    // ESC ESC must not swallow the second ESC as Alt payload: keep the first as a
                    // completed Escape and let the second open a fresh sequence, so ESC ESC [.._ can
                    // never smuggle a win32-input-mode sequence through to the inner ConPTY.
                    c.Run.AddRange(c.Pending);
                    c.Pending.Clear();
                    c.Pending.Add(b);
                }
                else if (b == (byte)'[')
                {
                    c.Pending.Add(b);
                    c.State = State.Csi;
                }
                else
                {
                    // Two-byte escape (Alt+key) is not a CSI; keep it whole in one write.
                    c.Run.AddRange(c.Pending);
                    c.Pending.Clear();
                    c.Run.Add(b);
                    c.State = State.Ground;
                }
                continue;
            }

            // State.Csi: accumulate parameter and intermediate bytes until a final byte.
            bool param = b >= 0x30 && b <= 0x3f;
            bool intermediate = b >= 0x20 && b <= 0x2f;
            if (param || intermediate)
            {
                if (c.Pending.Count >= MaxPendingBytes)
                {
                    FlushOverflow(output, c);
                    i--;
                    continue;
                }
                c.Pending.Add(b);
                continue;
            }

            if (b >= 0x40 && b <= 0x7e)
            {
                c.Pending.Add(b);
                if (b == (byte)'_')
                {
                    // Never let a win32-input-mode sequence reach the inner ConPTY, valid or not.
                    FlushRun(output, c);
                    var text = Translate(c.Pending);
                    if (text.Length > 0) output.Add(Utf.EncodeChunk(text));
                }
                else
                {
                    // Any other CSI is ordinary terminal input; pass it through unchanged.
                    c.Run.AddRange(c.Pending);
                }
                c.Pending.Clear();
                c.State = State.Ground;
                continue;
            }

            // Byte outside CSI grammar: close the malformed sequence as-is, then reprocess this byte.
            c.Run.AddRange(c.Pending);
            c.Pending.Clear();
            c.State = State.Ground;
            i--;
        }

        FlushRun(output, c);
        return output;
    }

    // Bounded framing: an over-long held CSI prefix is never kept growing. Emit the short "ESC [" as its
    // own write (the inner ConPTY flushes that at end-of-string) and move the remaining bytes into the
    // text run, so any later terminator arrives as plain text and cannot complete a win32 sequence.
    private void FlushOverflow(List<byte[]> output, Channel c)
    {
        FlushRun(output, c);
        if (c.Pending.Count >= 2 && c.Pending[0] == Esc && c.Pending[1] == (byte)'[')
        {
            output.Add(new[] { Esc, (byte)'[' });
            c.Run.AddRange(c.Pending.GetRange(2, c.Pending.Count - 2));
        }
        else
        {
            c.Run.AddRange(c.Pending);
        }
        c.Pending.Clear();
        c.State = State.Ground;
    }

    // Called after a short quiet period (or at shutdown) to release a held ESC/CSI prefix. A prefix
    // longer than `ESC [` is split into `ESC [` and the rest: the inner ConPTY flushes the short prefix
    // immediately, and the remaining bytes land as text, so a late continuation can never complete a
    // win32-input-mode sequence inside it. The child still receives the same bytes, in order.
    public List<byte[]> FlushLocalPending() => FlushChannel(_local);
    public List<byte[]> FlushRemotePending() => FlushChannel(_remote);

    public List<byte[]> FlushPending()
    {
        var output = new List<byte[]>();
        output.AddRange(FlushChannel(_local));
        output.AddRange(FlushChannel(_remote));
        return output;
    }

    private List<byte[]> FlushChannel(Channel c)
    {
        var output = new List<byte[]>();
        FlushRun(output, c);
        if (c.State == State.Ground) return output;

        var bytes = c.Pending.ToArray();
        c.Pending.Clear();
        c.State = State.Ground;

        if (bytes.Length > 2 && bytes[0] == Esc && bytes[1] == (byte)'[')
        {
            output.Add(new[] { bytes[0], bytes[1] });
            var rest = new byte[bytes.Length - 2];
            Array.Copy(bytes, 2, rest, 0, rest.Length);
            output.Add(rest);
        }
        else if (bytes.Length > 0)
        {
            output.Add(bytes);
        }
        return output;
    }

    private static void FlushRun(List<byte[]> output, Channel c)
    {
        if (c.Run.Count == 0) return;
        output.Add(c.Run.ToArray());
        c.Run.Clear();
    }

    // `sequence` is `ESC [ params _`. Translate the six fields the same way T2 translates a console
    // key event, so a key encoded in win32-input-mode produces the bytes a stock terminal sends for it.
    private static string Translate(List<byte> sequence)
    {
        // CSI Vk ; Sc ; Uc ; Kd ; Cs ; Rc _
        var fields = new uint[6];
        var have = new bool[6];
        int field = 0;
        int value = -1;
        for (int i = 2; i < sequence.Count - 1; i++)
        {
            byte b = sequence[i];
            if (b >= (byte)'0' && b <= (byte)'9')
            {
                if (value < 0) value = 0;
                if (value < 100_000) value = value * 10 + (b - (byte)'0');
            }
            else if (b == (byte)';')
            {
                if (field < 6 && value >= 0)
                {
                    fields[field] = (uint)value;
                    have[field] = true;
                }
                field++;
                value = -1;
                if (field >= 6) return string.Empty;
            }
            else
            {
                // Not a numeric win32-input-mode parameter list. Drop rather than pass it on: the inner
                // ConPTY latches as soon as it sees any sequence with this terminator.
                return string.Empty;
            }
        }
        if (field < 6 && value >= 0)
        {
            fields[field] = (uint)value;
            have[field] = true;
        }

        uint vk = have[0] ? fields[0] : 0;
        char ch = (char)((have[2] ? fields[2] : 0) & 0xffff);
        bool down = (have[3] ? fields[3] : 0) != 0;
        uint ctrl = have[4] ? fields[4] : 0;
        uint repeat = (have[5] && fields[5] > 0) ? fields[5] : 1;
        if (repeat > 256) repeat = 256;

        if (!down)
        {
            // A key-up carries nothing, except Alt+numpad composition on the ALT key's release.
            return KeyTranslator.ForAltNumpadKeyUp((ushort)vk, ch);
        }

        // Ctrl+Space is NUL in a stock terminal (tmux prefix, Emacs set-mark, readline); the win32
        // sequence carries Uc=' ' with Cs=Ctrl, so map it explicitly instead of emitting a space
        // (AltGr/Ctrl+Alt+Space stays a plain space, as KeyTranslator does for AltGr).
        if (vk == 0x20 && ch == ' ' && ctrl != 0
            && (ctrl & (KeyTranslator.LEFT_CTRL_PRESSED | KeyTranslator.RIGHT_CTRL_PRESSED)) != 0
            && (ctrl & (KeyTranslator.LEFT_ALT_PRESSED | KeyTranslator.RIGHT_ALT_PRESSED)) == 0)
            return "\0";

        var text = KeyTranslator.ForKeyDown((ushort)vk, ch, ctrl);
        if (text.Length == 0) return string.Empty;
        if (repeat <= 1) return text;

        var sb = new StringBuilder(text.Length * (int)repeat);
        for (uint r = 0; r < repeat; r++) sb.Append(text);
        return sb.ToString();
    }
}
