using System;
using System.Collections.Generic;
using System.Text;

namespace MuxTee;

// The tab's OWN title, as the child app sets it with OSC 0/1/2 ("ESC ] 0 ; title BEL" or "... ST").
//
// A terminal shows that title on the tab. The phone should show the same name instead of the tee's own
// identity (tab-<pid>), which is a process handle, not a name. Fed from T1's output loop - the only
// thread that sees every byte of the child's stream - so the title that reaches muxd is the last one the
// app actually set, and a title update is reported once, not once per chunk.
//
// Bounded on purpose: an OSC payload is arbitrary-length (OSC 52 can be megabytes), so only a small
// prefix is buffered, and only OSC 0/1/2 are treated as titles at all.
internal sealed class TitleTracker
{
    private const int MaxBuffered = 4096;
    private const int MaxTitle = 120;

    private int _state;                 // 0 ground, 1 ESC, 2 collecting OSC, 3 ESC inside OSC (possible ST)
    private readonly List<byte> _osc = new();
    private bool _overflow;

    public string Title { get; private set; } = "";

    // Returns the new title when this chunk completed a change, else null.
    public string? Feed(ReadOnlySpan<byte> chunk)
    {
        string? changed = null;
        foreach (var b in chunk)
        {
            switch (_state)
            {
                case 0:
                    if (b == 0x1b) _state = 1;
                    break;
                case 1:
                    if (b == (byte)']') { _state = 2; _osc.Clear(); _overflow = false; }
                    else if (b != 0x1b) _state = 0;
                    break;
                case 2:
                    if (b == 0x07) { Finish(ref changed); }
                    else if (b == 0x1b) _state = 3;
                    else Buffer(b);
                    break;
                case 3:
                    if (b == (byte)'\\') { Finish(ref changed); }
                    else { Buffer(0x1b); Buffer(b); _state = 2; }
                    break;
            }
        }
        return changed;
    }

    private void Buffer(byte b)
    {
        if (_osc.Count >= MaxBuffered) { _overflow = true; return; }
        _osc.Add(b);
    }

    private void Finish(ref string? changed)
    {
        _state = 0;
        if (_overflow) { _osc.Clear(); _overflow = false; return; }
        // "Ps;text": only 0 (icon+title), 1 (icon) and 2 (title) name the tab. Anything else (8 hyperlink,
        // 52 clipboard, 133 prompt marks) is not ours to read.
        var sep = _osc.IndexOf((byte)';');
        if (sep <= 0 || sep > 2) { _osc.Clear(); return; }
        int kind = 0;
        for (var i = 0; i < sep; i++)
        {
            if (_osc[i] < (byte)'0' || _osc[i] > (byte)'9') { _osc.Clear(); return; }
            kind = kind * 10 + (_osc[i] - '0');
        }
        if (kind > 2) { _osc.Clear(); return; }

        var text = Encoding.UTF8.GetString(_osc.GetRange(sep + 1, _osc.Count - sep - 1).ToArray());
        _osc.Clear();
        text = Clean(text);
        if (text.Length == 0 || text == Title) return;
        Title = text;
        changed = text;
    }

    // A title is a name, not markup: drop control characters (including the app's own escape sneak-ins),
    // collapse whitespace, and cap it so a broken app cannot push a wall of text into the session list.
    private static string Clean(string raw)
    {
        var sb = new StringBuilder(Math.Min(raw.Length, MaxTitle));
        var lastSpace = false;
        foreach (var c in raw)
        {
            if (char.IsControl(c)) continue;
            var space = char.IsWhiteSpace(c);
            if (space && (lastSpace || sb.Length == 0)) continue;
            sb.Append(space ? ' ' : c);
            lastSpace = space;
            if (sb.Length >= MaxTitle) break;
        }
        return sb.ToString().Trim();
    }
}
