using System;
using System.Collections.Generic;
using System.Text;
using System.Threading;
using MuxTee;

namespace MuxTee.Tests;

// FLEET-145 / HAR-63 follow-up: deterministic T3 integration coverage for the dual pending
// channels and deferred remote receipt deadlines. These drive the exact T3InputWriter state machine
// with manual clock values, a captured write sink, and InputQueue's real Written receipt hook, so
// there are no sleeps, threads, or wall-clock races.
[TestClass]
public class T3InputWriterTests
{
    // A realistic non-zero TickCount64 base: 0 is the "no deadline armed" sentinel in T3.
    private const long T0 = 1000;

    private sealed class Rig
    {
        public InputQueue Queue { get; } = new(_ => { });
        public List<byte[]> Writes { get; } = new();
        public List<(string? Rid, long Token, bool Ok)> Receipts { get; } = new();
        public T3InputWriter Writer { get; }

        public Rig(Action<byte[]>? write = null)
        {
            Queue.Written += (rid, token, ok) => Receipts.Add((rid, token, ok));
            var sink = write ?? (chunk => Writes.Add(chunk));
            Writer = new T3InputWriter(Queue, sink, _ => { }, () => T0, paceSplitWrites: false);
        }

        public string WriteText() => Encoding.UTF8.GetString(Flatten(Writes));

        public static byte[] Flatten(List<byte[]> chunks)
        {
            int length = 0;
            foreach (var chunk in chunks) length += chunk.Length;
            var all = new byte[length];
            int at = 0;
            foreach (var chunk in chunks)
            {
                Array.Copy(chunk, 0, all, at, chunk.Length);
                at += chunk.Length;
            }
            return all;
        }
    }

    private static InputItem Local(string text) =>
        new(Encoding.UTF8.GetBytes(text), null, 0, fromRemote: false);

    private static InputItem Remote(string rid, long token, string text) =>
        new(Encoding.UTF8.GetBytes(text), rid, token, fromRemote: true);

    private static void FeedSettle(T3InputWriter writer, InputItem item, long now)
    {
        writer.Feed(item);
        writer.Settle(item, now);
    }

    [TestMethod]
    public void SimultaneousPendingChannels_FlushIndependentlyAndCanStillCompleteLocal()
    {
        var rig = new Rig();
        FeedSettle(rig.Writer, Local("\x1b[65;30;"), T0);

        Assert.IsEmpty(rig.Writes, "a fragmented local win32 key is held, not written raw");
        Assert.IsEmpty(rig.Receipts);
        Assert.AreEqual(Win32InputTranslator.LocalHoldMs, rig.Writer.NextTimeoutMs(T0));

        const long remoteAt = T0 + 100;
        FeedSettle(rig.Writer, Remote("r1", 11, "\x1b["), remoteAt);

        // Both channels are pending at once; T3 must arm BOTH deadlines and wait for the smaller
        // (remote 15 ms), without letting the remote flush touch the local hold.
        Assert.IsEmpty(rig.Writes);
        Assert.IsEmpty(rig.Receipts, "a held remote partial is not acked before its deadline");
        Assert.AreEqual(Win32InputTranslator.RemoteHoldMs, rig.Writer.NextTimeoutMs(remoteAt),
            "simultaneous pending channels expose the earliest (remote) deadline");

        Assert.IsFalse(rig.Writer.FlushExpired(remoteAt + Win32InputTranslator.RemoteHoldMs - 1),
            "remote deadline must not fire one millisecond early");
        Assert.IsTrue(rig.Writer.FlushExpired(remoteAt + Win32InputTranslator.RemoteHoldMs),
            "the remote partial flushes at its own deadline");
        Assert.IsEmpty(rig.Writes, "an incomplete CSI must be dropped, never written as ESC[");
        Assert.AreEqual(1, rig.Receipts.Count);
        Assert.AreEqual(("r1", 11L, false), rig.Receipts[0],
            "the timed-out remote partial is failed ok=false under its receipt token");

        long afterRemoteFlush = remoteAt + Win32InputTranslator.RemoteHoldMs;
        Assert.IsFalse(rig.Writer.FlushExpired(afterRemoteFlush),
            "the remote channel's flush must not flush or reset the local channel");
        Assert.AreEqual(Win32InputTranslator.LocalHoldMs - (afterRemoteFlush - T0),
            rig.Writer.NextTimeoutMs(afterRemoteFlush),
            "the local channel keeps its original idle deadline");

        // Local continuation arrives before its own 200 ms deadline: the local fragment was untouched
        // by the remote activity and still decodes as the physical key 'a'.
        FeedSettle(rig.Writer, Local("97;1;0;1_"), afterRemoteFlush + 1);
        Assert.AreEqual(1, rig.Writes.Count);
        Assert.AreEqual("a", rig.WriteText());
        Assert.AreEqual(1, rig.Receipts.Count, "local input owes no receipt");
        Assert.AreEqual(Timeout.Infinite, rig.Writer.NextTimeoutMs(afterRemoteFlush + 1));
    }

    [TestMethod]
    public void DeferredRemoteReceipts_StayPendingAcrossContinuationThenAckSuccessInOrder()
    {
        var rig = new Rig();
        FeedSettle(rig.Writer, Remote("r1", 101, "\x1b"), T0);

        Assert.IsEmpty(rig.Writes);
        Assert.IsEmpty(rig.Receipts, "a lone remote ESC is held until its frame commits or drops");
        Assert.AreEqual(Win32InputTranslator.RemoteHoldMs, rig.Writer.NextTimeoutMs(T0));

        // A second remote frame continues the same held sequence (still pending), so r1 stays
        // deferred and r2 joins it; neither is acked early.
        FeedSettle(rig.Writer, Remote("r2", 102, "["), T0 + 5);
        Assert.IsEmpty(rig.Writes);
        Assert.IsEmpty(rig.Receipts);
        Assert.AreEqual(Win32InputTranslator.RemoteHoldMs - 5, rig.Writer.NextTimeoutMs(T0 + 10));

        // The third frame completes the win32 sequence: both deferred receipts rise to ok=true and
        // the completing frame's own receipt follows, in order.
        FeedSettle(rig.Writer, Remote("r3", 103, "65;30;97;1;0;1_"), T0 + 10);
        Assert.AreEqual("a", rig.WriteText());
        Assert.AreEqual(3, rig.Receipts.Count);
        Assert.AreEqual(("r1", 101L, true), rig.Receipts[0]);
        Assert.AreEqual(("r2", 102L, true), rig.Receipts[1]);
        Assert.AreEqual(("r3", 103L, true), rig.Receipts[2]);
        Assert.AreEqual(Timeout.Infinite, rig.Writer.NextTimeoutMs(T0 + 10));
    }

    [TestMethod]
    public void DeferredRemoteReceipts_TimeoutFlushFailsEveryStillPendingReceipt()
    {
        var rig = new Rig();
        FeedSettle(rig.Writer, Remote("r1", 201, "\x1b"), T0);
        FeedSettle(rig.Writer, Remote("r2", 202, "["), T0 + 5);

        Assert.IsFalse(rig.Writer.FlushExpired(T0 + 5 + Win32InputTranslator.RemoteHoldMs - 1));
        Assert.IsTrue(rig.Writer.FlushExpired(T0 + 5 + Win32InputTranslator.RemoteHoldMs),
            "an incomplete remote CSI flushes at the remote idle deadline");

        Assert.IsEmpty(rig.Writes);
        Assert.AreEqual(2, rig.Receipts.Count);
        Assert.AreEqual(("r1", 201L, false), rig.Receipts[0]);
        Assert.AreEqual(("r2", 202L, false), rig.Receipts[1]);
        Assert.AreEqual(Timeout.Infinite, rig.Writer.NextTimeoutMs(T0 + 5 + Win32InputTranslator.RemoteHoldMs));
    }

    [TestMethod]
    public void AbsolutePendingHold_CapsLocalChannelDespiteIdleResets()
    {
        var rig = new Rig();
        FeedSettle(rig.Writer, Local("\x1b[65;30;"), T0);
        FeedSettle(rig.Writer, Local("1"), T0 + 240);

        // The latest chunk resets the local idle deadline to T0+440, but the absolute 250 ms cap
        // from the first pending byte still wins: 250 - 240 = 10 ms left.
        Assert.AreEqual(T3InputWriter.MaxPendingHoldMs - 240, rig.Writer.NextTimeoutMs(T0 + 240));
        Assert.IsFalse(rig.Writer.FlushExpired(T0 + T3InputWriter.MaxPendingHoldMs - 1));
        Assert.IsTrue(rig.Writer.FlushExpired(T0 + T3InputWriter.MaxPendingHoldMs),
            "the absolute pending cap must flush even while a local stream keeps arriving");
        Assert.IsEmpty(rig.Writes, "the incomplete local CSI is dropped rather than forwarded");
        Assert.AreEqual(Timeout.Infinite, rig.Writer.NextTimeoutMs(T0 + T3InputWriter.MaxPendingHoldMs));
    }

    [TestMethod]
    public void WriteFailure_FailsDeferredAndCurrentRemoteReceipts()
    {
        var writes = new List<byte[]>();
        bool fail = false;
        var rig = new Rig(chunk =>
        {
            if (fail) throw new InvalidOperationException("write failed");
            writes.Add(chunk);
        });

        FeedSettle(rig.Writer, Remote("r1", 301, "\x1b"), T0);
        Assert.IsEmpty(rig.Receipts, "r1 is deferred behind its pending ESC");

        fail = true;
        InvalidOperationException? failure = null;
        try { rig.Writer.Feed(Remote("r2", 302, "x")); }
        catch (InvalidOperationException ex) { failure = ex; }
        Assert.IsNotNull(failure, "the write failure must surface to the T3 runner");
        Assert.AreEqual("write failed", failure!.Message);
        Assert.AreEqual(2, rig.Receipts.Count);
        Assert.AreEqual(("r1", 301L, false), rig.Receipts[0]);
        Assert.AreEqual(("r2", 302L, false), rig.Receipts[1]);
    }
}
