using System;
using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace MuxTee;

// The P2 net task: muxtee's link to the local muxd over its loopback websocket (ws://127.0.0.1:LOCAL_PORT).
//
// It registers this tab as a STREAM owner (spec section 6.2): muxd keeps the raw VT in a ring and reports
// kind "local-tab". Output travels as BINARY frames dispatched on the first byte (section 6.1):
//
//   0x01 <vt>   ingest        - append to the ring
//   0x03 <vt>   replace_history - clear the ring and ingest (used after a resync)
//
// Input from muxd arrives as {"t":"i","d":<base64>} and is written into the same InputQueue T3 drains,
// so a remote keystroke and a local keystroke take exactly the same path into the child.
//
// Everything here is fire-and-forget off T1: the send queue is bounded and drops its OLDEST frame on
// overflow, because this is a live screen, and the newest VT is the part that matters. T1 must never
// block on the network (invariant 1), so Enqueue only ever touches the queue and a wake.
//
// One socket, both directions. A muxd restart closes the socket, and the tab has to come back on its
// own: the receive half must survive a Close frame (it used to `return`, leaving the tab deaf), the send
// half must not block forever on a frame that an unwatched tab will never produce, and a reconnect must
// start from a clean slate. These are the whole of B1.
internal sealed class MuxLink : IDisposable
{
    private const byte KindIngest = 0x01;
    private const byte KindResync = 0x03;

    // Bounds one connect handshake. A muxd that accepts the TCP socket but never finishes the websocket
    // handshake must not wedge the send loop - the tab still has to re-register within a bounded time.
    // Instance-level so a unit test can shorten it without mutating shared static state.
    internal TimeSpan ConnectTimeout { get; set; } = TimeSpan.FromSeconds(5);

    // The send loop waits for a frame, but never longer than this. An UNWATCHED tab produces no frames
    // at all (Enqueue skips the copy), so a bare wait would sleep straight through a muxd restart and the
    // tab would never notice the socket had died. The timeout just re-runs the loop, which re-checks the
    // socket state - that is how a dead socket is detected with no outbound frame to fail on.
    private static readonly TimeSpan ReconnectPoll = TimeSpan.FromSeconds(1);

    // A connected peer that stops reading (a frozen muxd event loop) must not strand SendLoop inside one
    // SendAsync forever: every frame gets a finite deadline and a timeout drops the link for a retry.
    internal TimeSpan SendTimeout { get; set; } = TimeSpan.FromSeconds(10);

    // Websocket-level keepalive. Without a bounded pong wait a frozen peer leaves the socket half-open
    // and the tee only notices when it next writes. muxd's server uses ping_interval=20s/ping_timeout=20s,
    // so match that envelope instead of aborting links muxd itself would have kept.
    internal TimeSpan KeepAliveInterval { get; set; } = TimeSpan.FromSeconds(20);
    internal TimeSpan KeepAliveTimeout { get; set; } = TimeSpan.FromSeconds(20);

    // Consecutive send-loop failure count for the capped reconnect backoff (SendLoop is its only writer).
    private int _connectFailures;

    private readonly string _name;
    private readonly string _ownerKey;
    // Mutable: a reconnect must announce the tab's CURRENT size, not the one it was built with, so a tab
    // resized while the link was down comes back at the right dimensions. (B2 wires the resize path that
    // calls SetSize; today nothing changes it, so the reconnect hello equals the construction size.)
    private int _cols, _rows;
    // The pid of the child this tee spawned for the tab (see Program.RunTee). The hello reports it so
    // muxd can answer "is an agent running in this tab" from the process tree instead of from the launch
    // command a teed tab never has. 0 means unknown and is sent as absent-equivalent.
    private readonly int _childPid;
    private readonly string _uri;
    private readonly InputQueue _input;
    private readonly Action<string> _log;

    // Bounded so a slow or absent muxd cannot grow T1's memory. 1 MiB, matching the spec's net queue.
    private readonly ConcurrentQueue<byte[]> _out = new();
    // Acks for remote input. Text frames, so they cannot share the binary queue, and they must not be
    // dropped under pressure: a lost ack costs muxd its whole write_confirmed timeout and reports a
    // failure that did not happen.
    private readonly ConcurrentQueue<string> _outText = new();
    private readonly SemaphoreSlim _outWake = new(0);
    private long _outBytes;
    private readonly long _outCap = 1024 * 1024;

    private readonly CancellationTokenSource _cts = new();
    // Socket lifecycle state. `_ws`, `_registered`, `_watched`, `_generation` and `_closed` are
    // published together under `_gate`; publication, fenced removal and shutdown are one critical
    // section so a stale receive-side failure can never clear the flags of a newer socket, and a
    // publication can never land after Dispose. `_ws` itself is also read lock-free on the hot paths.
    private readonly object _gate = new();
    private ClientWebSocket? _ws;
    private int _generation;
    private volatile bool _closed;
    // Bumped on every lifecycle edge that invalidates a producer's admission (detach, publish, watch
    // flip, unwatch). Producers capture it at admission and re-check it at insertion, so a slow copy
    // that started against socket A cannot land its frame on socket B.
    private int _admissionEpoch;
    // Origin of a remote input receipt. Wire rids can repeat across connections, so each admitted input
    // gets a unique local token mapped to (wire rid, generation); completion resolves that token only and
    // unknown tokens are dropped rather than answered on the current link.
    private readonly ConcurrentDictionary<long, (string Rid, int Generation)> _receipts = new();
    private long _nextReceiptToken;
    // Geometry revision for hello/publication reconciliation: any size change (SetSize/SendSize, or an
    // applied remote resize) bumps it under _gate, and Connect re-announces the latest size at publication
    // if the revision moved while the hello was already sent.
    private int _sizeRevision;
    private Task? _send, _recv;

    // Test seams (internal for MuxTee.Tests): the current socket, its generation, a hook that runs
    // right after the hello and before publication so a test can race Dispose against publication, and
    // a hook after Enqueue's copy so a test can pause a producer across a reconnect.
    internal ClientWebSocket? CurrentSocket { get { lock (_gate) return _ws; } }
    internal int CurrentGeneration { get { lock (_gate) return _generation; } }
    internal Action? BeforePublish;
    internal Action? BeforeEnqueueInsert;
    private volatile bool _registered;
    // spec section 6.5: muxd tells us when a relay viewer is actually watching this tab. Until then -
    // and again once the last viewer leaves - we skip the frame copy entirely, because bytes nobody is
    // looking at are pure allocation on the path a local keystroke has to share. Starts false: a fresh
    // link is unwatched until muxd says otherwise. A reconnect resets it, because a watch granted by the
    // muxd we just lost means nothing to the one that replaced it.
    private volatile bool _watched;

    public bool Watched => _watched;

    public bool Registered => _registered;

    // Fires on the transition into "registered at muxd", so the owner can push its ring as the initial
    // history. The child draws before muxd has accepted us, so those first frames are never enqueued -
    // the ring snapshot closes that gap. It also fires on every reconnect, so a tab that was watched
    // before a muxd restart comes back whole.
    public event Action? RegisteredChanged;

    // Fires on the rising edge of watched (spec section 6.5). While unwatched we skip sending, so muxd's
    // ring froze at the last watched moment; a fresh ring snapshot on this edge makes muxd's history equal
    // ours the instant a viewer attaches, which is what the attach's `sb` request then reads back.
    // The argument is the socket generation the edge belongs to: a snapshot written from it is dropped
    // if the link was replaced or unwatched before the write lands.
    public event Action<int>? WatchChanged;

    public MuxLink(string name, string ownerKey, int cols, int rows, string uri, InputQueue input, Action<string> log, int childPid = 0)
    {
        _name = name;
        _childPid = childPid;
        _ownerKey = ownerKey;
        _cols = cols;
        _rows = rows;
        _uri = uri;
        _input = input;
        _log = log;
        // T3 reports a remote write once it has actually reached the child. Until this was wired, muxd's
        // write_confirmed waited its full 8s timeout for every remote keystroke and then reported
        // "visible terminal input failed" - a failure that never happened, while the host link sat
        // blocked the whole time.
        _input.Written += OnRemoteInputWritten;
    }

    // The owner hello. Built from current state, so a reconnect announces the tab's CURRENT size, not the
    // construction-time one. Split out of the connect path so a test can assert the fields the tee is
    // responsible for - notably the child pid - without standing up a socket.
    //
    // A stream owner reports itself as a plain shell with no resolvable command identity (spec 6.3): it
    // may not claim a writer slot. childPid is not a command identity; it is the tab's own child, which
    // muxd already accepts on an owner hello and uses to answer "is an agent running in this tab" from
    // the process tree. watchAck is per session: this tee answers every `watch` with a `watchAck` saying
    // whether that watch produced a fresh ring snapshot, so a relay waits on it only where it is set.
    internal object HelloPayload()
    {
        return BuildHelloForConnect(out _);
    }

    // Captures the size revision together with the hello snapshot, so Connect can tell whether the
    // geometry moved while the hello was being sent and re-announce it at publication.
    private object BuildHelloForConnect(out int revision)
    {
        lock (_gate)
        {
            revision = _sizeRevision;
            return new
            {
                t = "owner",
                s = _name,
                ownerKey = _ownerKey,
                cmd = "",
                cols = _cols,
                rows = _rows,
                childPid = _childPid,
                stream = true,
                watchAck = true,
            };
        }
    }

    // The child app set a new tab title (OSC 0/1/2). It rides the text queue so it can never reorder
    // against an input ack, and it is dropped by the same bounded queue as every other control frame.
    public void SendTitle(string title)
    {
        if (string.IsNullOrWhiteSpace(title)) return;
        SendText("{\"t\":\"title\",\"title\":" + JsonSerializer.Serialize(title) + "}");
    }

    private void OnRemoteInputWritten(string rid, long receiptToken, bool ok)
    {
        // Resolve ONLY the unique local token. An unknown token belongs to an input whose link is gone
        // (or was never admitted) and is dropped rather than answered on whatever link is current now.
        if (!_receipts.TryRemove(receiptToken, out var origin)) return;
        var frame = "{\"t\":\"inputResult\",\"rid\":" + JsonSerializer.Serialize(origin.Rid) +
                    ",\"ok\":" + (ok ? "true" : "false") + "}";
        SendText(frame, origin.Generation);
    }

    public static string DefaultUri()
        => "ws://127.0.0.1:" + (Environment.GetEnvironmentVariable("MUXTEE_LOCAL_PORT") ?? "7699");

    // The size the next hello reports, and - while connected - a live `size` frame. A stream owner's
    // geometry IS the tab's physical screen: the relay renders every viewer at whatever the owner last
    // reported and refuses to resize it from the web (§7.1). The hello carries this only at connect, so
    // without the frame a tab resized after launch kept mirroring at its launch width for the whole life
    // of the link: text wrapped at the old column count and the pan chip named a size nobody was at.
    public void SetSize(int cols, int rows)
    {
        if (cols <= 0 || rows <= 0) return;
        bool queued;
        lock (_gate)
        {
            if (cols == _cols && rows == _rows) return;
            _cols = cols;
            _rows = rows;
            _sizeRevision++;
            // Off-link the next hello carries it, and the queue is purged on connect anyway.
            queued = TryEnqueueTextLocked(SizeFrame(cols, rows));
        }
        if (queued) try { _outWake.Release(); } catch (SemaphoreFullException) { }
    }

    // Grid ownership (GRID-OWNERSHIP-CONTRACT.md). The engine owns the pty, so the link asks it to apply
    // a remote resize and echoes exactly what landed. The tuple is (ok, applied cols, applied rows,
    // pane cols, pane rows); a null delegate (no pty, or a unit test) answers ok:false.
    public Func<int, int, long, (bool Ok, int Cols, int Rows, int PaneCols, int PaneRows)>? ApplyResize;

    // muxd -> tee: a release ("owner":"local", no geometry). Only the tee can read the pane, so it
    // restores it and reports the size it landed on; this is the same path as the first-local-key
    // reclaim (contract section 5a).
    public Func<long, (bool Ok, int Cols, int Rows, int PaneCols, int PaneRows)>? RestorePane;

    internal static string ResizeOwner(JsonElement root)
        => root.TryGetProperty("owner", out var o) && o.ValueKind == JsonValueKind.String
            ? (o.GetString() ?? "")
            : "";

    // A release is owner:"local" (contract section 4) or a frame with no geometry at all. A frame that
    // names geometry without an owner applies, so an older sender cannot be mistaken for a release.
    internal static bool IsRelease(string owner, int cols, int rows)
        => owner == "local" || (owner.Length == 0 && (cols <= 0 || rows <= 0));

    // The local pane's geometry, read live. Sent with every size frame and ack so muxd can publish a
    // committed geometry on a release even if the tee is momentarily silent.
    public Func<(int Cols, int Rows)>? PaneSize;

    // muxd -> tee: the owning device asked for a geometry. The engine applies it, then this answers
    // sizeAck and clears the ring (kind 0x03, empty) - pre-resize bytes are at another width and
    // cannot be honestly replayed. Never blocks T1: this runs on the receive half.
    private void HandleResize(JsonElement root, ClientWebSocket ws, int generation)
    {
        lock (_gate) { if (!IsCurrentLocked(ws, generation)) return; }
        int cols = root.TryGetProperty("cols", out var c) && c.TryGetInt32(out var ci) ? ci : 0;
        int rows = root.TryGetProperty("rows", out var r) && r.TryGetInt32(out var ri) ? ri : 0;
        long epoch = root.TryGetProperty("epoch", out var e) && e.TryGetInt64(out var el) ? el : 0;
        var pane = PaneSize?.Invoke() ?? (0, 0);
        (bool Ok, int Cols, int Rows, int PaneCols, int PaneRows) result =
            (false, cols, rows, pane.Item1, pane.Item2);
        if (IsRelease(ResizeOwner(root), cols, rows))
        {
            // Release: restore the pane. The echoed geometry is the pane, not a requested size.
            if (RestorePane is not null)
            {
                try { result = RestorePane(epoch); }
                catch (Exception ex) { LogLine("mux link restore failed: " + ex.Message); }
            }
        }
        else if (cols > 0 && rows > 0 && ApplyResize is not null)
        {
            try { result = ApplyResize(cols, rows, epoch); }
            catch (Exception ex) { LogLine("mux link resize failed: " + ex.Message); }
        }
        var ack = SizeAckFrame(epoch, result.Ok, result.Cols, result.Rows, result.PaneCols, result.PaneRows);
        bool queued;
        lock (_gate)
        {
            if (result.Ok && result.Cols > 0 && result.Rows > 0)
            {
                _cols = result.Cols;
                _rows = result.Rows;
                _sizeRevision++;
            }
            queued = IsCurrentLocked(ws, generation)
                ? TryEnqueueTextLocked(ack, generation)
                // The socket was replaced while the pty resize ran: the ack belongs to the dead link, but
                // the replacement must still learn the geometry that actually landed.
                : result.Ok && result.Cols > 0 && result.Rows > 0 &&
                  TryEnqueueTextLocked(SizeFrame(result.Cols, result.Rows));
        }
        if (queued) try { _outWake.Release(); } catch (SemaphoreFullException) { }
    }

    // The wire shapes are the contract; split out so a unit test can pin them without a socket.
    internal static string SizeFrame(int cols, int rows)
        => "{\"t\":\"size\",\"cols\":" + cols + ",\"rows\":" + rows + "}";

    internal static string ActivityFrame() => "{\"t\":\"activity\"}";

    internal static string SizeAckFrame(long epoch, bool ok, int cols, int rows, int paneCols, int paneRows)
        => "{\"t\":\"sizeAck\",\"epoch\":" + epoch +
           ",\"cols\":" + cols + ",\"rows\":" + rows +
           ",\"ok\":" + (ok ? "true" : "false") +
           ",\"paneCols\":" + paneCols + ",\"paneRows\":" + paneRows + "}";

    // The local pane is authoritative again (or has just changed): announce it even when the size is
    // unchanged relative to the last hello, because a remote resize never moved _cols/_rows.
    public void SendSize(int cols, int rows)
    {
        if (cols <= 0 || rows <= 0) return;
        bool queued;
        lock (_gate)
        {
            _cols = cols;
            _rows = rows;
            _sizeRevision++;
            queued = TryEnqueueTextLocked(SizeFrame(cols, rows));
        }
        if (queued) try { _outWake.Release(); } catch (SemaphoreFullException) { }
    }

    // A local key or mouse event was seen. Text, so it cannot be dropped behind the binary ingest queue.
    public void SendActivity()
    {
        SendText(ActivityFrame());
    }

    // A text frame that is only useful to the link that is current when the check runs. Frame build is
    // outside the lock; the check and the queue insertion are one critical section, and the wake is
    // released outside it. A non-negative generation fences the reply to the socket whose frame
    // produced it, so a stale-socket ack can never land in a replacement link's queue.
    private void SendText(string frame, int generation = -1)
    {
        bool queued;
        lock (_gate) { queued = TryEnqueueTextLocked(frame, generation); }
        if (queued) try { _outWake.Release(); } catch (SemaphoreFullException) { }
    }

    // Caller holds _gate.
    private bool TryEnqueueTextLocked(string frame, int generation = -1)
    {
        if (generation >= 0 && generation != _generation) return false;
        var ws = _ws;
        if (ws is null || ws.State != WebSocketState.Open) return false;
        _outText.Enqueue(frame);
        return true;
    }

    public void Start()
    {
        _send = Task.Run(SendLoop);
        _recv = Task.Run(RecvLoop);
    }

    // Called from T1. Enqueue only - never blocks, never throws into the output path. The cheap watched
    // gate stays lock-free; admission is captured under the lock and re-validated at insertion so a
    // copy that raced a detach/watch change cannot deposit a stale frame into the next link.
    public void Enqueue(byte[] chunk)
    {
        if (!_watched) return;   // spec section 6.5: nobody is looking; do not even copy
        if (chunk.Length == 0) return;
        int epoch;
        lock (_gate)
        {
            if (!_watched) return;
            epoch = _admissionEpoch;
        }
        var frame = new byte[chunk.Length + 1];
        frame[0] = KindIngest;
        Buffer.BlockCopy(chunk, 0, frame, 1, chunk.Length);
        // Test seam: pauses a producer after admission/copy and before insertion.
        BeforeEnqueueInsert?.Invoke();
        bool queued = false;
        lock (_gate)
        {
            if (_watched && _admissionEpoch == epoch)
            {
                _out.Enqueue(frame);
                var total = Interlocked.Add(ref _outBytes, frame.Length);
                // Drop the OLDEST frames until we are back under the cap. The tail of the stream is the screen.
                while (total > _outCap && _out.TryDequeue(out var dropped))
                    total = Interlocked.Add(ref _outBytes, -dropped.Length);
                queued = true;
            }
        }
        if (queued) try { _outWake.Release(); } catch (SemaphoreFullException) { }
    }

    // Replace the ring wholesale (spec section 6.1, kind 0x03). Used when the local screen and the ring
    // have diverged - e.g. after a resize the ring never saw. Queued in order, so it lands after whatever
    // T1 already put ahead of it. A non-negative generation binds the write to the watch edge that
    // produced it (must still be current AND still watched); a default call targets the current link.
    // NOTE (B3): unlike Enqueue, this does NOT apply the 1 MiB cap - a resync snapshot is one frame that
    // has to land whole. B3 revisits whether a pathological ring size needs its own ceiling here.
    public void ReplaceHistory(byte[] snapshot, int generation = -1)
    {
        int epoch;
        lock (_gate)
        {
            if (generation >= 0 ? !(_generation == generation && _watched) : _ws is null)
                return;
            epoch = _admissionEpoch;
        }
        var frame = new byte[snapshot.Length + 1];
        frame[0] = KindResync;
        Buffer.BlockCopy(snapshot, 0, frame, 1, snapshot.Length);
        bool queued = false;
        lock (_gate)
        {
            bool stillValid = _admissionEpoch == epoch &&
                (generation >= 0
                    ? _generation == generation && _watched
                    : _ws is not null && _ws.State == WebSocketState.Open);
            if (stillValid)
            {
                _out.Enqueue(frame);
                Interlocked.Add(ref _outBytes, frame.Length);
                queued = true;
            }
        }
        if (queued) try { _outWake.Release(); } catch (SemaphoreFullException) { }
    }

    // A failing log sink must never take a link loop down with it.
    private void LogLine(string message)
    {
        try { _log(message); } catch { }
    }

    private static string Seconds(TimeSpan t)
        => t.TotalSeconds.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture) + "s";

    // Capped exponential backoff for consecutive send-loop failures (failed handshakes, sends or socket
    // errors). Reset once a connect registers, so a long healthy session reconnects promptly after the
    // next drop; a repeated immediate peer close is not covered here and is bounded by muxd instead.
    // A small jitter keeps multiple tabs from retrying in lockstep after a shared muxd restart.
    private TimeSpan NextBackoff()
    {
        int n = Math.Min(_connectFailures, 5);
        _connectFailures = Math.Min(_connectFailures + 1, 5);
        int ms = Math.Min(5000, 250 * (1 << n)) + Random.Shared.Next(0, 100);
        return TimeSpan.FromMilliseconds(ms);
    }

    // Caller holds _gate. Detaches the current socket (only if it matches `expected` when given),
    // clears its registration/watch flags in the same critical section, and drops its stale queues.
    // Returns the detached socket for the caller to dispose outside the lock.
    private ClientWebSocket? DetachLocked(ClientWebSocket? expected)
    {
        if (expected is not null && !ReferenceEquals(_ws, expected)) return null;
        var current = _ws;
        Volatile.Write(ref _ws, null);
        _registered = false;
        _watched = false;
        _admissionEpoch++;
        if (current is not null) _generation++;
        // Outstanding remote-input receipts belong to the link we just lost; retire them so a later
        // completion drops instead of answering on a replacement (or matching a reused wire rid).
        _receipts.Clear();
        // Frames queued for the link we just lost are stale screen: never replay a torn stream on the
        // replacement socket's hello/registration.
        while (_out.TryDequeue(out var stale)) Interlocked.Add(ref _outBytes, -stale.Length);
        while (_outText.TryDequeue(out _)) { }
        return current;
    }

    // Caller holds _gate. True when the socket/generation pair is still the published link.
    private bool IsCurrentLocked(ClientWebSocket ws, int generation)
        => _generation == generation && ReferenceEquals(_ws, ws);

    // Every frame send is deadline-bounded: a connected peer that stops reading must cost one socket,
    // not the only reconnecter.
    private async Task SendWithTimeout(ClientWebSocket ws, ReadOnlyMemory<byte> payload,
        WebSocketMessageType type, CancellationToken ct)
    {
        using var attempt = CancellationTokenSource.CreateLinkedTokenSource(ct);
        attempt.CancelAfter(SendTimeout);
        try
        {
            await ws.SendAsync(payload, type, true, attempt.Token);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested && attempt.IsCancellationRequested)
        {
            throw new TimeoutException("send timed out after " + Seconds(SendTimeout));
        }
    }

    private async Task SendLoop()
    {
        // Capture once: Dispose cancels _cts, and the token outlives any disposal of the source.
        var ct = _cts.Token;
        while (!ct.IsCancellationRequested)
        {
            ClientWebSocket? ws = null;
            try
            {
                ws = Volatile.Read(ref _ws);
                if (ws is null || ws.State != WebSocketState.Open)
                {
                    await Connect(ct);
                    ws = Volatile.Read(ref _ws);
                }

                // Wait for a frame, but never indefinitely (see ReconnectPoll). Timing out is not an
                // error: it is the tick that lets an idle tab notice its socket is gone.
                await _outWake.WaitAsync(ReconnectPoll, ct);

                // Re-check BEFORE dequeuing: the receive half may have dropped or replaced this socket
                // while we waited, and a frame must not be popped into a corpse or sent on an old link.
                if (ws is null || ws.State != WebSocketState.Open ||
                    !ReferenceEquals(ws, Volatile.Read(ref _ws)))
                    continue;

                while (_outText.TryDequeue(out var text))
                    await SendWithTimeout(ws, Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, ct);
                while (_out.TryDequeue(out var frame))
                {
                    Interlocked.Add(ref _outBytes, -frame.Length);
                    await SendWithTimeout(ws, frame, WebSocketMessageType.Binary, ct);
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested || _closed) { break; }
            catch (Exception ex)
            {
                // Anything else - a handshake deadline timeout, a send timeout, a socket abort - is a
                // lost link to retry, NOT a shutdown. Catching every OperationCanceledException here
                // is what silently killed the reconnecter during the 2026-12-30 muxd freeze.
                LogLine("mux link send loop: " + ex.Message);
                DropLink(ws);
                try { await Task.Delay(NextBackoff(), ct); } catch (OperationCanceledException) { break; }
            }
        }
    }

    private async Task Connect(CancellationToken ct)
    {
        // A socket that is present but not Open is a corpse: only DropLink disposes the live one, so a
        // socket left half-open (say the receive half saw a Close first) would otherwise linger. Detach
        // it under the state lock (clearing its flags and queued frames) before dialing its replacement.
        ClientWebSocket? previous;
        lock (_gate)
        {
            if (_closed) throw new OperationCanceledException(ct);
            previous = DetachLocked(expected: null);
        }
        try { previous?.Dispose(); } catch { }

        var ws = new ClientWebSocket();
        ws.Options.KeepAliveInterval = KeepAliveInterval;
        ws.Options.KeepAliveTimeout = KeepAliveTimeout;
        // Bound the handshake only. Reusing this token for the established socket's I/O is the trap that
        // makes a live tab go deaf: the deadline fires mid-session and every receive throws.
        using var attempt = CancellationTokenSource.CreateLinkedTokenSource(ct);
        attempt.CancelAfter(ConnectTimeout);
        int helloRevision;
        try
        {
            await ws.ConnectAsync(new Uri(_uri), attempt.Token);

            // A fresh muxd knows nothing about us: the gate starts closed, and frames queued for the link
            // we just lost are stale screen, so drop them rather than replay them into the new ring.
            while (_out.TryDequeue(out var stale)) Interlocked.Add(ref _outBytes, -stale.Length);
            // An ack for a frame from the link we just lost means nothing to the new one, and the old
            // muxd already timed the write out.
            while (_outText.TryDequeue(out _)) { }

            // A stream owner reports itself as a plain shell with no resolvable command identity (section
            // 6.3): muxtee relays a terminal that muxd may not relaunch, so it must not claim a writer
            // slot. cols/rows are read NOW, so a reconnect announces the tab's current size, not the
            // construction-time one. The revision captured with the hello lets publication detect a
            // resize that landed after the hello was sent but before the socket was published.
            var bytes = JsonSerializer.SerializeToUtf8Bytes(BuildHelloForConnect(out helloRevision));
            await ws.SendAsync(bytes, WebSocketMessageType.Text, true, attempt.Token);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested && attempt.IsCancellationRequested)
        {
            // The handshake deadline, not a dispose: report it as a timeout so the retry log says what
            // happened instead of looking like shutdown noise.
            try { ws.Dispose(); } catch { }
            throw new TimeoutException("connect timed out after " + Seconds(ConnectTimeout));
        }
        catch
        {
            // The handshake or the hello never completed, so this socket is not the link: dispose it and
            // let the send loop's handler back off and retry. Leaving it undisposed leaks the socket.
            try { ws.Dispose(); } catch { }
            throw;
        }

        // Test seam: runs after the hello, before publication, so a test can race Dispose against it.
        BeforePublish?.Invoke();

        // Publication is atomic with shutdown and with the flag reset: either a live link is published
        // and visible in one step, or the link is closed and the socket is disposed instead.
        bool reject;
        bool queuedCorrection = false;
        lock (_gate)
        {
            reject = _closed || ct.IsCancellationRequested;
            if (!reject)
            {
                // Drain again at publication under the same lock so a producer admitted before the
                // epoch bump cannot leave a stale frame for the new link to send.
                while (_out.TryDequeue(out var staleInner)) Interlocked.Add(ref _outBytes, -staleInner.Length);
                while (_outText.TryDequeue(out _)) { }
                _registered = true;
                _watched = false;
                _admissionEpoch++;
                Volatile.Write(ref _ws, ws);
                _generation++;
                // A resize that completed after the hello was built (while this socket was still
                // unpublished) must not be lost: announce the current geometry on the fresh link.
                if (_sizeRevision != helloRevision)
                    queuedCorrection = TryEnqueueTextLocked(SizeFrame(_cols, _rows));
            }
        }
        if (reject)
        {
            try { ws.Dispose(); } catch { }
            throw new OperationCanceledException(ct);
        }
        if (queuedCorrection) try { _outWake.Release(); } catch (SemaphoreFullException) { }

        _connectFailures = 0;
        LogLine("mux link registered stream owner " + _name + " at " + _uri);
        try { RegisteredChanged?.Invoke(); } catch (Exception ex) { LogLine("registered hook: " + ex.Message); }
    }

    // The one place a lost socket is recorded. Both loops call it, so whichever half sees the failure
    // first leaves the same clean state for the other to reconnect from. `expected` fences socket
    // generations: a late failure from a socket the send loop already replaced must not clear or
    // dispose the replacement, which would knock a freshly reconnected tab straight back off.
    internal void DropLink(ClientWebSocket? expected = null)
    {
        ClientWebSocket? dropped;
        lock (_gate) { dropped = DetachLocked(expected); }
        try { dropped?.Dispose(); } catch { }
    }

    private async Task RecvLoop()
    {
        var ct = _cts.Token;
        var buffer = new byte[8192];
        while (!ct.IsCancellationRequested)
        {
            var ws = Volatile.Read(ref _ws);
            if (ws is null || ws.State != WebSocketState.Open)
            {
                try { await Task.Delay(200, ct); } catch (OperationCanceledException) { break; }
                continue;
            }
            try
            {
                using var ms = new System.IO.MemoryStream();
                WebSocketReceiveResult r;
                var closed = false;
                do
                {
                    r = await ws.ReceiveAsync(buffer, ct);
                    if (r.MessageType == WebSocketMessageType.Close)
                    {
                        closed = true;
                        LogLine("mux link recv loop: peer closed " + ws.CloseStatus + " " +
                                ws.CloseStatusDescription);
                        break;
                    }
                    ms.Write(buffer, 0, r.Count);
                } while (!r.EndOfMessage);

                // A Close frame ends THIS socket, not the loop. Drop only this socket and go round, so the
                // send half dials a fresh one. `return` here is what used to leave a tab permanently deaf
                // after muxd restarted.
                if (closed) { DropLink(ws); continue; }

                if (r.MessageType != WebSocketMessageType.Text) continue;
                // Bind the frame to the socket generation that received it: HandleText re-checks this
                // generation under the state lock at every mutation, so a frame decoded on a replaced
                // socket cannot touch the new link's watch gate, input queue, or acks.
                int generation;
                lock (_gate)
                {
                    if (!ReferenceEquals(_ws, ws)) continue;
                    generation = _generation;
                }
                HandleText(ms.ToArray(), ws, generation);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested || _closed) { break; }
            catch (Exception ex)
            {
                LogLine("mux link recv loop: " + ex.Message);
                DropLink(ws);
                try { await Task.Delay(500, ct); } catch (OperationCanceledException) { break; }
            }
        }
    }

    internal void HandleText(byte[] payload, ClientWebSocket ws, int generation)
    {
        try
        {
            using var doc = JsonDocument.Parse(payload);
            var root = doc.RootElement;
            if (!root.TryGetProperty("t", out var t)) return;
            switch (t.GetString())
            {
                case "i":
                    if (root.TryGetProperty("d", out var d) && d.ValueKind == JsonValueKind.String)
                    {
                        var data = Convert.FromBase64String(d.GetString()!);
                        if (data.Length > 0)
                        {
                            // rid is present when muxd is holding a durable write open on this frame
                            // (write_confirmed); T3 answers it after the child has taken the bytes.
                            var rid = root.TryGetProperty("rid", out var r) && r.ValueKind == JsonValueKind.String
                                ? r.GetString()
                                : null;
                            // Check and enqueue in one critical section: stale-socket input must never
                            // reach the child as if it arrived on the new link.
                            long receiptToken = 0;
                            lock (_gate)
                            {
                                if (!IsCurrentLocked(ws, generation)) return;
                                if (rid is not null)
                                {
                                    receiptToken = ++_nextReceiptToken;
                                    _receipts[receiptToken] = (rid, generation);
                                }
                                if (!_input.Enqueue(data, rid, receiptToken) && receiptToken != 0)
                                    _receipts.TryRemove(receiptToken, out _);
                            }
                        }
                    }
                    break;
                case "watch":
                    // muxd has a relay viewer attached (spec section 6.5); start feeding the frame queue.
                    // The ring went stale while we were skipping, so hand back a fresh snapshot for muxd to
                    // serve the attach's `sb` from.
                    //
                    // The SNAPSHOT ONLY HAPPENS ON A REAL FLIP. muxd also re-states its interest when its
                    // own state was reset (a relay restart, a re-watch after a link replacement) while THIS
                    // tee never stopped watching - and answering that with another full ring snapshot
                    // would replace a ring that is already correct. So the ack says whether a snapshot was
                    // actually sent, and the relay decides from that instead of assuming one is coming.
                    bool fire;
                    lock (_gate)
                    {
                        if (!IsCurrentLocked(ws, generation)) return;
                        fire = !_watched;
                        if (fire) { _watched = true; _admissionEpoch++; }
                    }
                    if (fire)
                    {
                        bool sent = false;
                        try { WatchChanged?.Invoke(generation); sent = true; } catch (Exception ex) { LogLine("watch hook: " + ex.Message); }
                        SendText("{\"t\":\"watchAck\",\"snapshot\":" + (sent ? "true" : "false") + "}", generation);
                    }
                    else
                    {
                        SendText("{\"t\":\"watchAck\",\"snapshot\":false}", generation);
                    }
                    break;
                case "unwatch":
                    // Last viewer left. Stop copying, and drop whatever is queued so a reattach starts
                    // clean rather than replaying a burst of stale screen.
                    lock (_gate)
                    {
                        if (!IsCurrentLocked(ws, generation)) return;
                        _watched = false;
                        _admissionEpoch++;
                        while (_out.TryDequeue(out var stale)) Interlocked.Add(ref _outBytes, -stale.Length);
                    }
                    break;
                case "redraw":
                    // muxd saw the screen and its ring disagree; the caller re-sends history.
                    lock (_gate) { if (!IsCurrentLocked(ws, generation)) return; }
                    try { WatchChanged?.Invoke(generation); } catch (Exception ex) { LogLine("redraw hook: " + ex.Message); }
                    break;
                case "resize":
                    // The device that owns the grid changed size (or reclaimed it). Only muxd issues
                    // this; the engine applies it and the ack echoes the epoch it satisfies.
                    HandleResize(root, ws, generation);
                    break;
                case "kill":
                    // Remote kill of a local tab is not wired in P2; the local terminal owns its lifetime.
                    lock (_gate) { if (!IsCurrentLocked(ws, generation)) return; }
                    LogLine("mux link received kill; ignoring for a stream owner");
                    break;
            }
        }
        catch (Exception ex)
        {
            LogLine("mux link bad frame: " + ex.Message);
        }
    }

    public void Dispose()
    {
        try { _input.Written -= OnRemoteInputWritten; } catch { }
        ClientWebSocket? ws;
        lock (_gate)
        {
            _closed = true;
            ws = DetachLocked(expected: null);
        }
        try { _cts.Cancel(); } catch { }
        try { ws?.Dispose(); } catch { }
        // A local write must never be delayed by the link going away, so this does not wait on the tasks.
    }
}
