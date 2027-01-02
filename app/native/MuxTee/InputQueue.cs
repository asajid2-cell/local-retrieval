using System;
using System.Collections.Concurrent;
using System.Threading;

namespace MuxTee;

// One item waiting for T3. `Rid` is set only for a REMOTE frame: the sender asked for an
// `inputResult` and muxd is waiting on it (OwnerSession.write_confirmed), so the answer is owed once the
// bytes have actually reached the child, not when they were queued. `ReceiptToken` is the link's unique
// per-input correlation token: wire rids can repeat across connections, so the ack is keyed on the token.
internal readonly struct InputItem
{
    public readonly byte[] Data;
    public readonly string? Rid;
    public readonly long ReceiptToken;
    // True for a frame from the relay/muxd owner link, false for a local console key batch. T3's input
    // framing policy differs: a remote partial ESC prefix must flush promptly, while a locally fragmented
    // win32-input-mode key needs a bounded chance to finish decoding before it is split into literal text.
    public readonly bool FromRemote;

    public InputItem(byte[] data, string? rid, long receiptToken = 0, bool fromRemote = false)
    {
        Data = data;
        Rid = rid;
        ReceiptToken = receiptToken;
        FromRemote = fromRemote;
    }
}

// The single serialisation point for everything that goes into the child's input pipe: local keystrokes
// from T2, and remote frames from the net task. Invariant 2 lives here - each item is written whole, in
// the order it was queued, by exactly one writer (T3). Multi-byte VT sequences never interleave.
internal sealed class InputQueue
{
    private readonly BlockingCollection<InputItem> _queue = new(new ConcurrentQueue<InputItem>());
    private readonly Action<string> _log;

    // Raised by T3 after a remote item was written (ok) or the write threw (not ok). The net link turns
    // this into the wire ack; nothing here knows about websockets. `receiptToken` is the link's own
    // correlation token (wire rid can be reused across connections); 0 means no receipt was owed.
    public event Action<string, long, bool>? Written;

    public InputQueue(Action<string> log) => _log = log;

    public bool Enqueue(byte[] chunk) => EnqueueCore(chunk, null, 0, false);

    // `rid` is the sender's receipt id. These rid-bearing overloads are the relay path and always mark
    // the item remote; local console keys use Enqueue(byte[]) and never owe an answer.
    public bool Enqueue(byte[] chunk, string? rid) => EnqueueCore(chunk, rid, 0, true);

    public bool Enqueue(byte[] chunk, string? rid, long receiptToken)
        => EnqueueCore(chunk, rid, receiptToken, true);

    private bool EnqueueCore(byte[] chunk, string? rid, long receiptToken, bool fromRemote)
    {
        if (chunk is null || chunk.Length == 0) return false;
        try
        {
            // Unbounded: a full queue would mean the child has stopped reading its input, and blocking
            // here would freeze local typing. The alternative (dropping) would corrupt sequences.
            _queue.Add(new InputItem(chunk, rid, receiptToken, fromRemote));
            return true;
        }
        catch (InvalidOperationException)
        {
            // CompleteAdding already ran - we are shutting down; drop it.
            return false;
        }
    }

    // Blocks until one item is available or the queue is completed and drained.
    public bool TryTake(out InputItem item) => _queue.TryTake(out item, Timeout.Infinite);

    // Waits up to timeoutMs for the next item. False means either the wait timed out (queue still open)
    // or the queue is completed and drained; IsCompleted tells the two apart.
    public bool TryTake(out InputItem item, int timeoutMs) => _queue.TryTake(out item, timeoutMs);

    public bool IsCompleted => _queue.IsCompleted;

    internal void NotifyWritten(string? rid, bool ok, long receiptToken = 0)
    {
        if (rid is null) return;
        try { Written?.Invoke(rid, receiptToken, ok); } catch (Exception ex) { _log("input ack hook: " + ex.Message); }
    }

    public void Complete() => _queue.CompleteAdding();
}
