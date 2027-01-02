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
            ("\x1b[32;57;0;1;8;1_", "\0"),            // Ctrl+Space when WT sends Uc=0
            ("\x1b[32;57;32;1;8;3_", "\0\0\0"),       // Ctrl+Space repeated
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
    public void ConsecutiveEscapes_BeforeWin32Sequence_DoNotLeakIt()
    {
        // ESC ESC [.._ used to let the second ESC consume the first as Alt payload and forward the
        // rest verbatim, re-arming the inner ConPTY latch. The first ESC is delivered, the second opens
        // a fresh sequence that is decoded, and no win32 terminator reaches the child.
        var chunks = FeedAll("\x1b\x1b[65;30;97;1;0;1_");
        Assert.AreEqual(2, chunks.Count, string.Join(",", chunks.Select(c => Convert.ToHexString(c))));
        Assert.AreEqual("\x1b", Encoding.UTF8.GetString(chunks[0]));
        Assert.AreEqual("a", Encoding.UTF8.GetString(chunks[1]));
        Assert.AreEqual("\x1b" + "a", Concat(chunks));
        Assert.AreEqual("\x1b" + "a", Concat(FeedAll("\x1b\x1b", "[65;30;97;1;0;1_")));
        // The completed first ESC must be its own write, not merged into the preceding run.
        var mixed = FeedAll("a\x1b\x1b[65;30;97;1;0;1_");
        Assert.AreEqual(3, mixed.Count, string.Join(",", mixed.Select(c => Convert.ToHexString(c))));
        Assert.AreEqual("a", Encoding.UTF8.GetString(mixed[0]));
        Assert.AreEqual("\x1b", Encoding.UTF8.GetString(mixed[1]));
        Assert.AreEqual("a", Encoding.UTF8.GetString(mixed[2]));
    }

    [TestMethod]
    public void CurrentFrameAfterPriorPending_IsNotFailedWhenPriorPrefixDropped()
    {
        // Prior incomplete CSI dropped by ESC; the current frame's ESC[A is entirely valid and must
        // not be reported dropped even though it cancelled the prior pending prefix.
        var t = new Win32InputTranslator();
        t.Feed(Encoding.UTF8.GetBytes("\x1b["), fromRemote: true);
        var out2 = t.Feed(Encoding.UTF8.GetBytes("\x1b[A"), fromRemote: true);
        var prior = t.TakeRemotePrior();
        Assert.IsTrue(prior.Dropped, "the prior incomplete CSI must be reported dropped");
        Assert.IsFalse(t.TakeRemoteDropped(), "the current frame ESC[A was valid and not dropped");
        Assert.AreEqual("\x1b[A", Concat(out2));

        // Prior discard exited by a UTF-8 byte: prior dropped, current byte delivered.
        var d = new Win32InputTranslator();
        d.Feed(Encoding.UTF8.GetBytes("\x1b[" + new string('1', 300)), fromRemote: true);
        Assert.IsTrue(d.TakeRemoteDropped());
        var out3 = d.Feed(Encoding.UTF8.GetBytes("é"), fromRemote: true);
        var prior3 = d.TakeRemotePrior();
        Assert.IsTrue(prior3.Dropped, "the prior discarded prefix must be reported dropped");
        Assert.IsFalse(d.TakeRemoteDropped(), "the current UTF-8 byte was delivered, not dropped");
        Assert.AreEqual("é", Concat(out3));

        var d2 = new Win32InputTranslator();
        d2.Feed(Encoding.UTF8.GetBytes("\x1b[" + new string('1', 300)), fromRemote: true);
        Assert.IsTrue(d2.TakeRemoteDropped());
        var out4 = d2.Feed(Encoding.UTF8.GetBytes("\x1b[A"), fromRemote: true);
        Assert.IsTrue(d2.TakeRemotePrior().Dropped, "the prior discard must be reported dropped");
        Assert.IsFalse(d2.TakeRemoteDropped(), "ESC[A that exits prior discard was not itself dropped");
        Assert.AreEqual("\x1b[A", Concat(out4));
    }

    [TestMethod]
    public void OversizedCsi_IsDiscardedWithoutFlushingRawEscapePrefix()
    {
        var t = new Win32InputTranslator();
        Assert.AreEqual(0, t.Feed(Encoding.UTF8.GetBytes("\x1b[")).Count);
        var overflow = t.Feed(Encoding.UTF8.GetBytes(new string('1', 300)));
        Assert.AreEqual(0, overflow.Count,
            "an over-long sequence must not flush ESC[ + params that a pipe could coalesce with a later _");
        Assert.IsTrue(t.HasPending, "discard state still consumes the malformed sequence body");
        // A late terminator is consumed by discard and never reaches the inner ConPTY.
        Assert.AreEqual(0, t.Feed(Encoding.UTF8.GetBytes("_")).Count);
        Assert.AreEqual("ok", Concat(t.Feed(Encoding.UTF8.GetBytes("ok"))));
    }

    [TestMethod]
    public void C0AndDelInsideCsi_CannotSmuggleAWin32Terminator()
    {
        foreach (var seq in new[] { "\x1b[\x7f_", "\x1b[27;1;27;1;0;1\x7f_", "\x1b[0\x00_" })
        {
            var chunks = FeedAll(seq);
            Assert.AreEqual("", Concat(chunks), "smuggled win32 sequence survived: " + Convert.ToHexString(Encoding.UTF8.GetBytes(seq)));
        }
    }

    [TestMethod]
    public void CancelledCsi_PrefixIsDroppedNotForwarded()
    {
        foreach (var cancel in new[] { "\x18", "\x1a" })
        {
            // After the canceller the '_' is ordinary text, never a win32 terminator, and the bare
            // ESC[ prefix was dropped so the inner parser cannot latch on it.
            Assert.AreEqual("_", Concat(FeedAll("\x1b[27;1;27;1;0;1" + cancel + "_")), "cancel=" + Convert.ToHexString(Encoding.UTF8.GetBytes(cancel)));
            Assert.AreEqual("_", Concat(FeedAll("\x1b[27;1;27;1;0;1" + cancel, "_")), "split cancel=" + Convert.ToHexString(Encoding.UTF8.GetBytes(cancel)));
        }
        // An ESC cancellation reprocesses the ESC as a fresh introducer; the old prefix is dropped.
        Assert.AreEqual("a", Concat(FeedAll("\x1b[65;30;\x1b[65;30;97;1;0;1_")));

        var t = new Win32InputTranslator();
        t.Feed(Encoding.UTF8.GetBytes("\x1b[27;1;27;1;0;1\x18"), fromRemote: true);
        Assert.IsTrue(t.TakeRemoteDropped(), "a cancelled remote prefix must be reported dropped");
    }

    [TestMethod]
    public void DroppedRemoteBytes_AreReportedForIncompleteAndOversizedCsi()
    {
        var t = new Win32InputTranslator();
        t.Feed(Encoding.UTF8.GetBytes("\x1b[1;2"), fromRemote: true);
        Assert.IsFalse(t.TakeRemoteDropped(), "nothing dropped until the timeout flush");
        var flushed = t.FlushRemotePending(out bool dropped);
        Assert.IsTrue(dropped, "dropping an incomplete CSI must be reported for receipt failure");
        Assert.AreEqual("", Concat(flushed));

        var o = new Win32InputTranslator();
        o.Feed(Encoding.UTF8.GetBytes("\x1b[" + new string('1', 300)), fromRemote: true);
        Assert.IsTrue(o.TakeRemoteDropped(), "an over-long discarded sequence must be reported dropped");
        // A continuation chunk consumed while already in discard is dropped too.
        o.Feed(Encoding.UTF8.GetBytes("_"), fromRemote: true);
        Assert.IsTrue(o.TakeRemoteDropped(), "a discarded continuation chunk must be reported dropped");

        // Prior pending resolution: a lone ESC committed by the next frame is reported committed,
        // while a new incomplete CSI begun by that frame stays pending (not committed/dropped).
        var p = new Win32InputTranslator();
        p.Feed(Encoding.UTF8.GetBytes("\x1b"), fromRemote: true);
        p.Feed(Encoding.UTF8.GetBytes("a\x1b[1;2"), fromRemote: true);
        var prior = p.TakeRemotePrior();
        Assert.IsTrue(prior.Committed, "the prior lone ESC was emitted when the next frame arrived");
        Assert.IsFalse(prior.Dropped);
        Assert.IsFalse(prior.StillPending);
        Assert.IsTrue(p.HasRemotePending, "the new incomplete CSI must remain pending for its own frame");

        // Local prior mirror: a chunk that completes the first win32 key and opens a new pending
        // sequence reports Committed (not StillPending), so T3 resets the local hold start.
        var l = new Win32InputTranslator();
        l.Feed(Encoding.UTF8.GetBytes("\x1b[65;30;"), fromRemote: false);
        var lout = l.Feed(Encoding.UTF8.GetBytes("97;1;0;1_\x1b[65;30;"), fromRemote: false);
        var lprior = l.TakeLocalPrior();
        Assert.AreEqual("a", Concat(lout));
        Assert.IsTrue(lprior.Committed);
        Assert.IsFalse(lprior.Dropped);
        Assert.IsFalse(lprior.StillPending);
        Assert.IsTrue(l.HasLocalPending);
    }

    [TestMethod]
    public void SurrogatePair_DecodesToUtf8_andUnpairedSurrogatesAreDropped()
    {
        // WT sends U+1F600 as two win32 key events carrying the high then low UTF-16 surrogate.
        var chunks = FeedAll("\x1b[0;0;55357;1;0;1_", "\x1b[0;0;56832;1;0;1_");
        Assert.AreEqual("\U0001F600", Concat(chunks));

        // An unpaired high surrogate is dropped when the next key is ordinary text.
        Assert.AreEqual("a", Concat(FeedAll("\x1b[0;0;55357;1;0;1_", "\x1b[65;30;97;1;0;1_")));
        // A lone low surrogate is dropped.
        Assert.AreEqual("", Concat(FeedAll("\x1b[0;0;56832;1;0;1_")));
        // Key-up records between the surrogate halves (or a bare modifier between them) translate
        // empty and must not clear the waiting high surrogate.
        Assert.AreEqual("\U0001F600", Concat(FeedAll(
            "\x1b[0;0;55357;1;0;1_", "\x1b[0;0;55357;0;0;1_",
            "\x1b[0;0;56832;1;0;1_", "\x1b[0;0;56832;0;0;1_")));
        Assert.AreEqual("\U0001F600", Concat(FeedAll(
            "\x1b[0;0;55357;1;0;1_", "\x1b[16;42;0;0;8;1_",
            "\x1b[0;0;56832;1;0;1_")));
    }

    [TestMethod]
    public void PendingTimeout_IsShortForRemote_AndLongerForLocalFragments()
    {
        var remote = new Win32InputTranslator();
        remote.Feed(Encoding.UTF8.GetBytes("\x1b["), fromRemote: true);
        Assert.IsTrue(remote.HasRemotePending);
        Assert.AreEqual(Win32InputTranslator.RemoteHoldMs, remote.PendingTimeoutMs);
        Assert.AreEqual("", Concat(remote.FlushRemotePending()));

        var local = new Win32InputTranslator();
        local.Feed(Encoding.UTF8.GetBytes("\x1b[65;30;"), fromRemote: false);
        Assert.IsTrue(local.HasLocalPending);
        Assert.AreEqual(Win32InputTranslator.LocalHoldMs, local.PendingTimeoutMs);
    }

    [TestMethod]
    public void MixedSource_BytesNeverContinueOrTerminateTheOtherChannelsWin32Fragment()
    {
        // A local key can be split across reads while a relay frame arrives in between. The remote
        // byte must be delivered as itself and must not terminate the local CSI or be swallowed into it;
        // the later local continuation must still decode the physical key.
        var t = new Win32InputTranslator();
        Assert.AreEqual(0, t.Feed(Encoding.UTF8.GetBytes("\x1b[65;30;"), fromRemote: false).Count);
        Assert.IsTrue(t.HasLocalPending);

        var remoteMid = t.Feed(Encoding.UTF8.GetBytes("x"), fromRemote: true);
        Assert.AreEqual("x", Concat(remoteMid));
        Assert.IsTrue(t.HasLocalPending, "the remote byte must not touch the local win32 fragment");

        var localEnd = t.Feed(Encoding.UTF8.GetBytes("97;1;0;1_"), fromRemote: false);
        Assert.AreEqual("a", Concat(localEnd));
        Assert.IsFalse(t.HasLocalPending);

        // Reverse interleaving: local input while a remote partial is pending must not continue it.
        var t2 = new Win32InputTranslator();
        Assert.AreEqual(0, t2.Feed(Encoding.UTF8.GetBytes("\x1b["), fromRemote: true).Count);
        var localMid = t2.Feed(Encoding.UTF8.GetBytes("a"), fromRemote: false);
        Assert.AreEqual("a", Concat(localMid));
        Assert.IsTrue(t2.HasRemotePending, "the local byte must not continue the remote CSI");
        Assert.AreEqual("", Concat(t2.FlushRemotePending()));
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
    public void IncompleteCsi_IsDroppedOnFlush_NoRawPrefixReachesTheInnerParser()
    {
        // Emitting ESC [ would arm the inner ConPTY's CSI parser across reads, so a later '_' could
        // complete a win32-input-mode sequence and latch permanently. An incomplete CSI is dropped.
        var t = new Win32InputTranslator();
        Assert.AreEqual(0, t.Feed(Encoding.UTF8.GetBytes("\x1b[1;2")).Count);
        var flushed = t.FlushPending();
        Assert.AreEqual(0, Concat(flushed).Length);
        Assert.IsFalse(t.HasPending);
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
