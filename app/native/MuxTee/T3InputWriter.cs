using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Threading;

namespace MuxTee;

// T3's input writer, separated from the pty wiring so tests can drive the exact
// channel/deadline/receipt state machine with a manual clock and write sink. Production still runs
// this through Run(): one writer drains InputQueue into the inner input pipe, translating win32
// sequences and holding incomplete prefixes until their channel-specific deadline.
internal sealed class T3InputWriter
{
    // How long a trailing ESC/CSI prefix may wait for the rest of a possible win32-input-mode sequence
    // before it is flushed as ordinary input. Remote partials flush fast (reviewer requirement); local
    // fragments wait a little longer; the absolute deadline bounds both under a continuous byte stream.
    internal const int MaxPendingHoldMs = 250;
    // A split ESC / "ESC [" write is separated from its continuation by a short pause so the inner
    // ConPTY's reader sees the short prefix as its own read and flushes it; back-to-back byte-pipe
    // writes can otherwise coalesce into one read and defeat the split.
    internal const int SplitWritePaceMs = 3;

    private readonly InputQueue _input;
    private readonly Action<byte[]> _write;
    private readonly Action<string> _log;
    private readonly Func<long> _nowMs;
    private readonly bool _paceSplitWrites;
    private readonly Win32InputTranslator _translator = new();
    // Items whose bytes include a prefix still held by the translator; their "reached the child" ack
    // is owed once that prefix is actually written, not when it was first seen. Keep the item (not
    // just the rid) so the link's per-connection receipt token travels with the deferred ack.
    private readonly List<InputItem> _deferred = new();
    // The translator has separate local and remote channels; each pending channel keeps its own
    // idle and absolute deadlines so one source's activity cannot extend or corrupt the other's.
    private long _localSince, _localIdle, _remoteSince, _remoteIdle;
    // High-resolution stamp of the last write that ended with ESC, across WritePending calls, so
    // ESC + <next write> cannot coalesce in the inner ConPTY read buffer across items/channels.
    private long _lastEscTimestamp;

    internal T3InputWriter(
        InputQueue input,
        Action<byte[]> write,
        Action<string> log,
        Func<long>? nowMs = null,
        bool paceSplitWrites = true)
    {
        _input = input;
        _write = write;
        _log = log;
        _nowMs = nowMs ?? (() => Environment.TickCount64);
        _paceSplitWrites = paceSplitWrites;
    }

    internal void Run()
    {
        try
        {
            while (true)
            {
                long now = _nowMs();
                if (FlushExpired(now)) continue;

                int timeout = NextTimeoutMs(now);
                if (!_input.TryTake(out var item, timeout))
                {
                    if (_input.IsCompleted) break;
                    continue;
                }

                Feed(item);
                Settle(item, _nowMs());
            }

            Complete();
        }
        catch (Exception ex)
        {
            NotifyDeferred(_deferred, false);
            _log("T3 input writer ended: " + ex.Message);
        }
    }

    // Flush any pending channel whose idle or absolute deadline has elapsed. Returns true when a
    // channel was flushed so the production loop re-checks deadlines before taking another item.
    internal bool FlushExpired(long now)
    {
        bool flushLocal = _translator.HasLocalPending &&
            (now - _localIdle >= Win32InputTranslator.LocalHoldMs || now - _localSince >= MaxPendingHoldMs);
        bool flushRemote = _translator.HasRemotePending &&
            (now - _remoteIdle >= Win32InputTranslator.RemoteHoldMs || now - _remoteSince >= MaxPendingHoldMs);
        if (flushLocal)
        {
            WritePending(_translator.FlushLocalPending(out _));
            _localSince = 0;
        }
        if (flushRemote)
        {
            var remoteChunks = _translator.FlushRemotePending(out bool remoteDropped);
            WritePending(remoteChunks);
            NotifyDeferred(_deferred, !remoteDropped);
            _remoteSince = 0;
        }
        return flushLocal || flushRemote;
    }

    // Milliseconds left before a pending channel must flush: the smaller of its idle hold and the
    // absolute deadline, clamped to at least 1 so the loop wakes and flushes it.
    internal static int Remaining(long now, long idleAt, long since, int idleMs)
    {
        long idle = idleMs - (now - idleAt);
        long absolute = MaxPendingHoldMs - (now - since);
        long left = Math.Min(idle, absolute);
        return left <= 0 ? 1 : (int)Math.Min(left, int.MaxValue);
    }

    internal int NextTimeoutMs(long now)
    {
        int timeout = Timeout.Infinite;
        if (_translator.HasLocalPending)
            timeout = Remaining(now, _localIdle, _localSince, Win32InputTranslator.LocalHoldMs);
        if (_translator.HasRemotePending)
        {
            int remoteWait = Remaining(now, _remoteIdle, _remoteSince, Win32InputTranslator.RemoteHoldMs);
            timeout = timeout == Timeout.Infinite ? remoteWait : Math.Min(timeout, remoteWait);
        }
        return timeout;
    }

    // Translate and write one item's bytes. On a write exception settle prior/owed receipts as failed
    // and fail the current item's receipt before rethrowing to Run()'s outer handler.
    internal void Feed(InputItem item)
    {
        try
        {
            WritePending(_translator.Feed(item.Data, item.FromRemote));
        }
        catch
        {
            NotifyDeferred(_deferred, false);
            _input.NotifyWritten(item.Rid, false, item.ReceiptToken);
            throw;
        }
    }

    // Settle the item after Feed at the supplied clock time: prior prefix outcome, new pending state,
    // and deferred/current remote receipts.
    internal void Settle(InputItem item, long now)
    {
        if (item.FromRemote)
        {
            // Settle any prefix that was pending from an earlier frame first: committed means
            // its bytes were written and deferred receipts are owed success; dropped/cancelled
            // means failure; still-pending keeps them deferred on the same sequence.
            var prior = _translator.TakeRemotePrior();
            if (prior.Committed)
            {
                NotifyDeferred(_deferred, true);
                _remoteSince = 0;
            }
            else if (prior.Dropped)
            {
                NotifyDeferred(_deferred, false);
                _remoteSince = 0;
            }

            bool itemDropped = _translator.TakeRemoteDropped();
            if (_translator.HasRemotePending)
            {
                if (!prior.StillPending) _remoteSince = now;
                else if (_remoteSince == 0) _remoteSince = now;
                _remoteIdle = now;
                if (item.Rid is not null)
                {
                    if (itemDropped) _input.NotifyWritten(item.Rid, false, item.ReceiptToken);
                    else _deferred.Add(item);
                }
            }
            else
            {
                // The ack means "these bytes reached the child", which is the only claim muxd's
                // write_confirmed can honestly make. Answering at enqueue time would let a
                // remote sender believe a keystroke landed when the child was already gone. A
                // dropped/cancelled sequence is reported failure, never success.
                NotifyDeferred(_deferred, !itemDropped);
                _input.NotifyWritten(item.Rid, !itemDropped, item.ReceiptToken);
                _remoteSince = 0;
            }
        }
        else
        {
            var localPrior = _translator.TakeLocalPrior();
            _ = _translator.TakeLocalDropped();
            if (localPrior.Committed || localPrior.Dropped) _localSince = 0;
            if (_translator.HasLocalPending)
            {
                if (!localPrior.StillPending) _localSince = now;
                else if (_localSince == 0) _localSince = now;
                _localIdle = now;
            }
            else
            {
                _localSince = 0;
            }
        }
    }

    internal void Complete()
    {
        WritePending(_translator.FlushLocalPending(out _));
        var pendingRemote = _translator.FlushRemotePending(out bool pendingDropped);
        WritePending(pendingRemote);
        NotifyDeferred(_deferred, !pendingDropped);
    }

    private void WritePending(List<byte[]> chunks)
    {
        foreach (var chunk in chunks)
        {
            if (chunk.Length == 0) continue;
            if (_paceSplitWrites && _lastEscTimestamp != 0)
            {
                double elapsedMs = (Stopwatch.GetTimestamp() - _lastEscTimestamp) * 1000.0 / Stopwatch.Frequency;
                int remaining = SplitWritePaceMs - (int)elapsedMs;
                if (remaining > 0) Thread.Sleep(remaining);
                _lastEscTimestamp = 0;
            }
            _write(chunk);
            if (_paceSplitWrites && chunk[^1] == 0x1b) _lastEscTimestamp = Stopwatch.GetTimestamp();
        }
    }

    private void NotifyDeferred(List<InputItem> items, bool ok)
    {
        foreach (var item in items) _input.NotifyWritten(item.Rid, ok, item.ReceiptToken);
        items.Clear();
    }
}
