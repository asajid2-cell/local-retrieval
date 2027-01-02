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

    private enum State { Ground, Esc, Csi, CsiDiscard }

    private sealed class Channel
    {
        public State State = State.Ground;
        public readonly List<byte> Pending = new();
        public readonly List<byte> Run = new();
        // A high surrogate from one win32 key event waits here for the next key event's low surrogate
        // so a non-BMP character is UTF-8 encoded once instead of as two replacement characters.
        public char PendingHigh = '\0';
        // Set when bytes were dropped/cancelled, so a remote receipt is not acknowledged as delivered.
        public bool Dropped;
        // A pending sequence that began in an earlier frame stays "tracked" until this Feed commits
        // (emits) it or drops/cancels it, so T3 can settle the earlier frame's deferred receipt before
        // attaching the current frame's pending state.
        public bool TrackingPrior;
        public bool PriorCommitted;
        public bool PriorDropped;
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
        bool currentInPending = false;
        c.Dropped = false;
        c.PriorCommitted = false;
        c.PriorDropped = false;
        // Any prefix already pending when this Feed starts belongs to an earlier frame and must be
        // reported as committed, dropped, or still pending before T3 tracks this frame's state.
        if (c.State != State.Ground) c.TrackingPrior = true;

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
                currentInPending = true;
            }
            else
            {
                c.PendingHigh = '\0';
                output.Add(c.Pending.ToArray());
                c.Pending.Clear();
                c.State = State.Ground;
                if (c.TrackingPrior) { c.PriorCommitted = true; c.TrackingPrior = false; }
                currentInPending = false;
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
                    c.TrackingPrior = false;
                    c.Pending.Clear();
                    c.Pending.Add(b);
                    currentInPending = true;
                }
                else
                {
                    c.PendingHigh = '\0';   // stale unpaired high surrogate is dropped
                    c.Run.Add(b);
                }
                continue;
            }

            if (c.State == State.Esc)
            {
                if (b == Esc)
                {
                    // ESC ESC must not swallow the second ESC as Alt payload: emit the first as its own
                    // completed write and let the second open a fresh sequence, so ESC ESC [.._ can
                    // never smuggle a win32-input-mode sequence through to the inner ConPTY and the
                    // standalone Escape stays paced separately from the following output.
                    FlushRun(output, c);
                    c.PendingHigh = '\0';
                    output.Add(c.Pending.ToArray());
                    c.Pending.Clear();
                    if (c.TrackingPrior) { c.PriorCommitted = true; c.TrackingPrior = false; }
                    c.Pending.Add(b);
                    currentInPending = true;
                    c.TrackingPrior = false;
                }
                else if (b == (byte)'[')
                {
                    c.Pending.Add(b);
                    c.State = State.Csi;
                    currentInPending = true;
                }
                else
                {
                    // Two-byte escape (Alt+key) is not a CSI; keep it whole in one write.
                    c.PendingHigh = '\0';
                    c.Run.AddRange(c.Pending);
                    c.Pending.Clear();
                    c.Run.Add(b);
                    c.State = State.Ground;
                    if (c.TrackingPrior) { c.PriorCommitted = true; c.TrackingPrior = false; }
                    currentInPending = false;
                }
                continue;
            }

            if (c.State == State.CsiDiscard)
            {
                // Over-long sequence was dropped; consume its body so nothing can reach the inner
                // ConPTY. ESC and a malformed high byte exit discard and are reprocessed as fresh input,
                // so those bytes were NOT dropped and the current frame must not be failed for them.
                if (b == Esc || b >= 0x80)
                {
                    if (c.TrackingPrior) { c.PriorDropped = true; c.TrackingPrior = false; }
                    c.State = State.Ground;
                    i--;
                    continue;
                }
                // Other bytes are consumed and discarded from the current frame.
                c.Dropped = true;
                if (c.TrackingPrior) { c.PriorDropped = true; c.TrackingPrior = false; }
                if (b == 0x18 || b == 0x1a || (b >= 0x40 && b <= 0x7e))
                    c.State = State.Ground;
                continue;
            }

            // State.Csi: accumulate parameter, intermediate, and in-sequence C0/DEL bytes until a final
            // byte. VT parsers ignore C0 controls (except CAN/SUB/ESC) and DEL without leaving CSI, so
            // dropping out of CSI there would let a later '_' complete a smuggled win32 sequence.
            bool c0 = b <= 0x1f || b == 0x7f;
            if (c0)
            {
                if (b == 0x18 || b == 0x1a || b == Esc)
                {
                    // CAN/SUB/ESC cancel the sequence. Never forward the bare prefix: if the canceller
                    // is not forwarded with it, a later '_' could complete a win32 sequence; drop it.
                    // CAN/SUB itself is consumed/dropped; ESC is reprocessed as a fresh introducer.
                    if (b == 0x18 || b == 0x1a) c.Dropped = true;
                    else if (currentInPending) c.Dropped = true;
                    if (c.TrackingPrior) { c.PriorDropped = true; c.TrackingPrior = false; }
                    c.Pending.Clear();
                    c.State = State.Ground;
                    currentInPending = false;
                    if (b == Esc) i--;
                    continue;
                }
                if (c.Pending.Count >= MaxPendingBytes)
                {
                    c.Dropped = true;
                    if (c.TrackingPrior) { c.PriorDropped = true; c.TrackingPrior = false; }
                    c.Pending.Clear();
                    c.State = State.CsiDiscard;
                    currentInPending = false;
                    continue;
                }
                c.Pending.Add(b);
                currentInPending = true;
                continue;
            }

            bool param = b >= 0x30 && b <= 0x3f;
            bool intermediate = b >= 0x20 && b <= 0x2f;
            if (param || intermediate)
            {
                if (c.Pending.Count >= MaxPendingBytes)
                {
                    c.Dropped = true;
                    if (c.TrackingPrior) { c.PriorDropped = true; c.TrackingPrior = false; }
                    c.Pending.Clear();
                    c.State = State.CsiDiscard;
                    currentInPending = false;
                    continue;
                }
                c.Pending.Add(b);
                currentInPending = true;
                continue;
            }

            if (b >= 0x40 && b <= 0x7e)
            {
                c.Pending.Add(b);
                if (b == (byte)'_')
                {
                    // Never let a win32-input-mode sequence reach the inner ConPTY, valid or not.
                    FlushRun(output, c);
                    var translated = Translate(c.Pending);
                    if (translated is null) c.Dropped = true;
                    else EmitTranslated(output, c, translated);
                    if (c.TrackingPrior)
                    {
                        if (translated is null) c.PriorDropped = true;
                        else c.PriorCommitted = true;
                        c.TrackingPrior = false;
                    }
                }
                else
                {
                    // Any other CSI is ordinary terminal input; pass it through unchanged.
                    c.PendingHigh = '\0';
                    c.Run.AddRange(c.Pending);
                    if (c.TrackingPrior) { c.PriorCommitted = true; c.TrackingPrior = false; }
                }
                c.Pending.Clear();
                c.State = State.Ground;
                currentInPending = false;
                continue;
            }

            // Byte outside CSI grammar (e.g. >= 0x80): drop the malformed prefix rather than forwarding
            // a bare ESC[ that would keep the inner parser armed, then reprocess this byte. Only the
            // bytes the current frame contributed to that prefix are failures for the current receipt.
            if (currentInPending) c.Dropped = true;
            if (c.TrackingPrior) { c.PriorDropped = true; c.TrackingPrior = false; }
            c.Pending.Clear();
            c.State = State.Ground;
            currentInPending = false;
            i--;
        }

        FlushRun(output, c);
        return output;
    }

    // Called after a short quiet period (or at shutdown) to release a held ESC/CSI prefix. A lone ESC
    // is delivered as its own write. An incomplete CSI ("ESC [" plus params/intermediates) is DROPPED:
    // writing ESC [ to the inner pipe would arm its CSI parser across reads, so a later '_' would complete
    // a win32-input-mode sequence and permanently latch it; a partial CSI cannot be handed to the child
    // safely through that parser.
    public List<byte[]> FlushLocalPending() => FlushChannel(_local);
    public List<byte[]> FlushRemotePending() => FlushChannel(_remote);

    // True when the last Feed/flush on the remote channel dropped or cancelled bytes, so T3 must NOT
    // acknowledge those remote receipts as delivered. Reading clears the flag.
    public bool TakeRemoteDropped()
    {
        bool d = _remote.Dropped;
        _remote.Dropped = false;
        return d;
    }

    // Resolution of a prefix that was already pending when the last remote Feed started: committed
    // (bytes emitted), dropped/cancelled, or still pending (continued into this frame).
    public (bool Committed, bool Dropped, bool StillPending) TakeRemotePrior()
    {
        var r = (_remote.PriorCommitted, _remote.PriorDropped, _remote.TrackingPrior);
        _remote.PriorCommitted = false;
        _remote.PriorDropped = false;
        return r;
    }

    public bool TakeLocalDropped()
    {
        bool d = _local.Dropped;
        _local.Dropped = false;
        _local.PriorCommitted = false;
        _local.PriorDropped = false;
        return d;
    }

    // Mirror of TakeRemotePrior for local keystroke fragments so T3 can reset the local hold start
    // when one fragment settles and the current chunk opens a fresh pending sequence.
    public (bool Committed, bool Dropped, bool StillPending) TakeLocalPrior()
    {
        var r = (_local.PriorCommitted, _local.PriorDropped, _local.TrackingPrior);
        _local.PriorCommitted = false;
        _local.PriorDropped = false;
        return r;
    }

    public List<byte[]> FlushRemotePending(out bool dropped)
    {
        var output = FlushChannel(_remote);
        dropped = _remote.Dropped;
        _remote.Dropped = false;
        return output;
    }

    public List<byte[]> FlushLocalPending(out bool dropped)
    {
        var output = FlushChannel(_local);
        dropped = _local.Dropped;
        _local.Dropped = false;
        return output;
    }

    public List<byte[]> FlushPending()
    {
        var output = new List<byte[]>();
        output.AddRange(FlushChannel(_local));
        output.AddRange(FlushChannel(_remote));
        _local.Dropped = false;
        _remote.Dropped = false;
        return output;
    }

    private List<byte[]> FlushChannel(Channel c)
    {
        var output = new List<byte[]>();
        FlushRun(output, c);
        c.PendingHigh = '\0';
        if (c.State == State.CsiDiscard) c.Dropped = true;
        if (c.State == State.Ground) return output;

        var bytes = c.Pending.ToArray();
        c.Pending.Clear();
        c.State = State.Ground;
        c.TrackingPrior = false;

        if (bytes.Length >= 2 && bytes[0] == Esc && bytes[1] == (byte)'[')
        {
            c.Dropped = true;
            return output;
        }
        if (bytes.Length > 0)
            output.Add(bytes);
        return output;
    }

    private static void FlushRun(List<byte[]> output, Channel c)
    {
        if (c.Run.Count == 0) return;
        output.Add(c.Run.ToArray());
        c.Run.Clear();
    }

    // Encode a translated key. WT sends a non-BMP character as two win32 sequences (high surrogate
    // then low surrogate), so pair them before UTF-8 encoding; a stale unpaired surrogate is dropped
    // rather than turning into U+FFFD replacement bytes.
    private static void EmitTranslated(List<byte[]> output, Channel c, string text)
    {
        if (text.Length == 1)
        {
            char ch = text[0];
            if (char.IsHighSurrogate(ch))
            {
                c.PendingHigh = ch;
                return;
            }
            if (char.IsLowSurrogate(ch))
            {
                if (c.PendingHigh != '\0')
                {
                    output.Add(Utf.EncodeChunk(new string(new[] { c.PendingHigh, ch })));
                    c.PendingHigh = '\0';
                }
                return;
            }
        }
        // A key-up or bare modifier event translates to no bytes; it must not disturb a high surrogate
        // that is waiting for the next key event's low surrogate.
        if (text.Length == 0) return;
        c.PendingHigh = '\0';
        output.Add(Utf.EncodeChunk(text));
    }

    // `sequence` is `ESC [ params _`. Translate the six fields the same way T2 translates a console
    // key event, so a key encoded in win32-input-mode produces the bytes a stock terminal sends for it.
    // Returns null when the sequence is malformed and was dropped (so a receipt is not acked ok).
    private static string? Translate(List<byte> sequence)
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
                if (field >= 6) return null;
            }
            else
            {
                // Not a numeric win32-input-mode parameter list. Drop rather than pass it on: the inner
                // ConPTY latches as soon as it sees any sequence with this terminator.
                return null;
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
        if (vk == 0x20 && (ch == ' ' || ch == '\0') && ctrl != 0
            && (ctrl & (KeyTranslator.LEFT_CTRL_PRESSED | KeyTranslator.RIGHT_CTRL_PRESSED)) != 0
            && (ctrl & (KeyTranslator.LEFT_ALT_PRESSED | KeyTranslator.RIGHT_ALT_PRESSED)) == 0)
        {
            if (repeat <= 1) return "\0";
            var nul = new StringBuilder((int)repeat);
            for (uint r = 0; r < repeat; r++) nul.Append('\0');
            return nul.ToString();
        }

        var text = KeyTranslator.ForKeyDown((ushort)vk, ch, ctrl);
        if (text.Length == 0) return string.Empty;
        if (repeat <= 1) return text;

        var sb = new StringBuilder(text.Length * (int)repeat);
        for (uint r = 0; r < repeat; r++) sb.Append(text);
        return sb.ToString();
    }
}
