using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using MuxTee;

namespace MuxTee.Tests;

// HAR-63: Windows Terminal encodes every physical key as a win32-input-mode sequence
// (`CSI Vk;Sc;Uc;Kd;Cs;Rc _`). The inner ConPTY latches when it parses one and then holds trailing
// incomplete ESC sequences; the translator turns each sequence into the stock-terminal bytes the key
// stands for and makes sure no `_`-terminated sequence reaches the inner pipe.
[TestClass]
public class Win32InputTranslatorTests
{
    private static string Concat(List<byte[]> chunks) =>
        Encoding.UTF8.GetString(chunks.SelectMany(c => c).ToArray());

    private static List<byte[]> FeedAll(params string[] parts)
    {
        var t = new Win32InputTranslator();
        var output = new List<byte[]>();
        foreach (var p in parts) output.AddRange(t.Feed(Encoding.UTF8.GetBytes(p)));
        return output;
    }

    [TestMethod]
    public void PlainBytes_PassThroughAsOneChunk()
    {
        var chunks = FeedAll("hello");
        Assert.AreEqual(1, chunks.Count);
        Assert.AreEqual("hello", Concat(chunks));
    }

    [TestMethod]
    public void OrdinaryCsiSequences_PassThroughUnchanged()
    {
        foreach (var seq in new[] { "\x1b[A", "\x1b[1;2~", "\x1b[27u", "\x1b[27;1;27~" })
            Assert.AreEqual(seq, Concat(FeedAll(seq)), seq);
    }

    [TestMethod]
    public void Win32Key_DecodesToTerminalBytes_AndFiresOncePerPress()
    {
        // key down for 'a' then its key-up sequence: only the press emits a character.
        var chunks = FeedAll("\x1b[65;30;97;1;0;1_", "\x1b[65;30;97;0;0;1_");
        Assert.AreEqual("a", Concat(chunks));
    }

    [TestMethod]
    public void Win32Escape_BecomesItsOwnWrite()
    {
        // Escape press + its release, then 'a': the decoded ESC must be a standalone write.
        var chunks = FeedAll("\x1b[27;1;27;1;0;1_", "\x1b[27;1;27;0;0;1_", "\x1b[65;30;97;1;0;1_");
        Assert.AreEqual(2, chunks.Count, string.Join(",", chunks.Select(c => Convert.ToHexString(c))));
        Assert.AreEqual("\x1b", Encoding.UTF8.GetString(chunks[0]));
        Assert.AreEqual("a", Encoding.UTF8.GetString(chunks[1]));
    }

    [TestMethod]
    public void Win32NavigationAndModifiedKeys_MatchStockEncodings()
    {
        var cases = new (string Seq, string Expected)[]
        {
            ("\x1b[38;72;0;1;0;1_", "\x1b[A"),        // Up
            ("\x1b[38;72;0;1;8;1_", "\x1b[1;5A"),     // Ctrl+Up
            ("\x1b[9;15;9;1;16;1_", "\x1b[Z"),        // Shift+Tab
            ("\x1b[8;14;8;1;0;1_", "\x7f"),           // Backspace
            ("\x1b[46;211;0;1;0;1_", "\x1b[3~"),      // Delete
            ("\x1b[116;63;0;1;0;1_", "\x1b[15~"),     // F5
            ("\x1b[65;30;97;1;2;1_", "\x1b" + "a"),    // Alt+a
            ("\x1b[13;28;13;1;16;1_", "\r"),          // Shift+Enter (stock terminals send CR)
            ("\x1b[32;57;32;1;8;1_", "\0"),           // Ctrl+Space (stock terminal NUL)
        };
        foreach (var c in cases)
            Assert.AreEqual(c.Expected, Concat(FeedAll(c.Seq)), c.Seq);
    }

    [TestMethod]
    public void Win32Sequence_SplitAcrossChunks_StillDecodes()
    {
        var chunks = FeedAll("\x1b[65;30;", "97;1;0;1_");
        Assert.AreEqual("a", Concat(chunks));
    }

    [TestMethod]
    public void LoneEscape_HoldsThenFlushesAsItsOwnWrite()
    {
        var t = new Win32InputTranslator();
        Assert.AreEqual(0, t.Feed(Encoding.UTF8.GetBytes("\x1b")).Count);
        Assert.IsTrue(t.HasPending, "a lone ESC waits briefly for a possible CSI continuation");
        var flushed = t.FlushPending();
        Assert.AreEqual(1, flushed.Count);
        Assert.AreEqual("\x1b", Encoding.UTF8.GetString(flushed[0]));
        Assert.IsFalse(t.HasPending);
    }

    [TestMethod]
    public void LoneEscape_ThenOtherText_DoesNotMergesIntoAltPrefix()
    {
        var t = new Win32InputTranslator();
        var chunks = new List<byte[]>();
        chunks.AddRange(t.Feed(Encoding.UTF8.GetBytes("\x1b")));
        chunks.AddRange(t.Feed(Encoding.UTF8.GetBytes("x")));
        Assert.AreEqual(2, chunks.Count);
        Assert.AreEqual("\x1b", Encoding.UTF8.GetString(chunks[0]));
        Assert.AreEqual("x", Encoding.UTF8.GetString(chunks[1]));
    }

    [TestMethod]
    public void IncompleteLongCsi_FlushesShortPrefixThenRest()
    {
        // The inner ConPTY only flushes a short trailing ESC prefix at end-of-string; splitting the
        // incomplete sequence lets the bytes reach the child promptly and prevents a late completion
        // from forming a win32-input-mode sequence inside the parser.
        var t = new Win32InputTranslator();
        Assert.AreEqual(0, t.Feed(Encoding.UTF8.GetBytes("\x1b[1;2")).Count);
        var flushed = t.FlushPending();
        Assert.AreEqual(2, flushed.Count);
        Assert.AreEqual("\x1b[", Encoding.UTF8.GetString(flushed[0]));
        Assert.AreEqual("1;2", Encoding.UTF8.GetString(flushed[1]));
        Assert.AreEqual("\x1b[1;2", Concat(flushed));
    }

    [TestMethod]
    public void Win32Sequence_NeverPassesThroughTerminator()
    {
        var t = new Win32InputTranslator();
        var output = new List<byte[]>();
        // Valid, malformed-parameter and empty sequences must all be consumed, not forwarded.
        foreach (var seq in new[] { "\x1b[65;30;97;1;0;1_", "\x1b[?65;30;97;1;0;1_", "\x1b[1;2_", "\x1b[;" })
        {
            output.AddRange(t.Feed(Encoding.UTF8.GetBytes(seq)));
            output.AddRange(t.FlushPending());
        }
        var all = output.SelectMany(c => c).ToArray();
        // No CSI may end in the win32 terminator in the bytes handed to the inner ConPTY.
        for (int i = 0; i + 1 < all.Length; i++)
            if (all[i] == 0x1b && all[i + 1] == (byte)'[')
            {
                int j = i + 2;
                while (j < all.Length && (all[j] >= 0x20 && all[j] <= 0x3f)) j++;
                Assert.AreNotEqual((byte)'_', j < all.Length ? all[j] : 0,
                    "a win32-input-mode sequence reached the inner pipe");
            }
    }

    [TestMethod]
    public void SurroundingText_SurvivesInOrder()
    {
        var chunks = FeedAll("a\x1b[65;30;97;1;0;1_b", "c");
        Assert.AreEqual("aabc", Concat(chunks));
    }
}
