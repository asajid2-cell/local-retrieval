using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using MuxTee;

namespace MuxTee.Tests;

// The reconnect half of B1, at the failure that took tab-4208 and tab-4ad8 off muxd on 2026-12-30:
// muxd froze, dropped both owner sockets, and then stalled the websocket upgrade while it recovered.
// The tee's 5s connect deadline fired and threw OperationCanceledException, which the send loop caught
// as if the tee were being disposed - so the only reconnecter exited silently and the tab never came
// back. These tests drive a real MuxLink against an in-process scripted websocket server.
[TestClass]
public class MuxLinkReconnectTests
{
    private const string WsGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

    // Per-connection script for the fake muxd. Connections beyond the script are Held.
    private enum Behavior
    {
        StallUpgrade,         // accept TCP, read the HTTP request, never answer it
        Close1011AfterHello,  // upgrade, read the owner hello, then send 1011 keepalive ping timeout
        WatchThenStallRead,   // upgrade, hello, send watch, then never read another byte
        HoldSilent,           // upgrade, hello, then never read (so no pong is ever answered)
        Hold,                 // upgrade, read hellos, keep the socket open
    }

    private sealed class ScriptedServer : IDisposable
    {
        private readonly TcpListener _listener;
        private readonly CancellationTokenSource _cts = new();
        private readonly Queue<Behavior> _script;
        private readonly List<TcpClient> _clients = new();
        private readonly List<Task> _handlers = new();
        private readonly List<string> _hellos = new();
        private readonly SemaphoreSlim _helloSlots = new(0);
        private readonly TaskCompletionSource<bool> _firstAccepted =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly Task _acceptLoop;
        private int _accepted;
        private int _hellosTaken;

        public int Port { get; }
        public int Accepted => Volatile.Read(ref _accepted);
        public Task FirstAccepted => _firstAccepted.Task;

        public ScriptedServer(params Behavior[] script)
        {
            _script = new Queue<Behavior>(script);
            _listener = new TcpListener(IPAddress.Loopback, 0);
            _listener.Start();
            Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
            _acceptLoop = Task.Run(AcceptLoopAsync);
        }

        public async Task<string> NextHelloAsync(TimeSpan timeout)
        {
            if (!await _helloSlots.WaitAsync(timeout))
                throw new TimeoutException("no owner hello arrived within " + timeout);
            lock (_hellos)
            {
                return _hellos[Math.Min(_hellosTaken++, _hellos.Count - 1)];
            }
        }

        private async Task AcceptLoopAsync()
        {
            while (!_cts.IsCancellationRequested)
            {
                TcpClient client;
                try { client = await _listener.AcceptTcpClientAsync(_cts.Token); }
                catch { return; }

                if (Interlocked.Increment(ref _accepted) == 1)
                    _firstAccepted.TrySetResult(true);

                Behavior behavior;
                lock (_script) behavior = _script.Count > 0 ? _script.Dequeue() : Behavior.Hold;
                lock (_clients) _clients.Add(client);
                lock (_handlers) _handlers.Add(Task.Run(() => HandleAsync(client, behavior)));
            }
        }

        private async Task HandleAsync(TcpClient client, Behavior behavior)
        {
            try
            {
                if (behavior == Behavior.WatchThenStallRead)
                {
                    // Shrink the receive window so the send side blocks after a few hundred KB instead
                    // of depending on whatever the loopback buffers happen to be.
                    try { client.Client.ReceiveBufferSize = 4096; } catch { }
                }
                NetworkStream stream = client.GetStream();
                string request = await ReadHeadersAsync(stream, _cts.Token);

                if (behavior == Behavior.StallUpgrade)
                {
                    // Hold the TCP socket open and never answer the upgrade: only the client's own
                    // handshake deadline can end this attempt. Closing here would test the wrong path.
                    try { await Task.Delay(Timeout.Infinite, _cts.Token); } catch { }
                    return;
                }

                string key = ExtractKey(request);
                string accept = Convert.ToBase64String(
                    SHA1.HashData(Encoding.ASCII.GetBytes(key + WsGuid)));
                string response =
                    "HTTP/1.1 101 Switching Protocols\r\n" +
                    "Upgrade: websocket\r\n" +
                    "Connection: Upgrade\r\n" +
                    "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
                byte[] responseBytes = Encoding.ASCII.GetBytes(response);
                await stream.WriteAsync(responseBytes);
                await stream.FlushAsync();

                using var ws = WebSocket.CreateFromStream(stream, new WebSocketCreationOptions
                {
                    IsServer = true,
                    KeepAliveInterval = Timeout.InfiniteTimeSpan,
                });

                while (!_cts.IsCancellationRequested)
                {
                    string? hello = await ReadMessageAsync(ws);
                    if (hello is null) return;
                    lock (_hellos) _hellos.Add(hello);
                    _helloSlots.Release();

                    if (behavior == Behavior.Close1011AfterHello)
                    {
                        // Stand in for muxd's keepalive ping timeout close from the incident log.
                        await ws.CloseOutputAsync(WebSocketCloseStatus.InternalServerError,
                            "keepalive ping timeout", _cts.Token);
                        return;
                    }
                    if (behavior == Behavior.WatchThenStallRead)
                    {
                        // A watching muxd that then freezes without closing: the tee has frames to send
                        // and nothing is draining the socket.
                        byte[] watch = Encoding.UTF8.GetBytes("{\"t\":\"watch\"}");
                        await ws.SendAsync(watch, WebSocketMessageType.Text, true, _cts.Token);
                        try { await Task.Delay(Timeout.Infinite, _cts.Token); } catch { }
                        return;
                    }
                    if (behavior == Behavior.HoldSilent)
                    {
                        // A frozen muxd that stopped reading: no pong is ever answered, so only the
                        // client's websocket keepalive deadline can abort the socket.
                        try { await Task.Delay(Timeout.Infinite, _cts.Token); } catch { }
                        return;
                    }
                }
            }
            catch
            {
                // A dropped client connection is an expected end of a scripted step.
            }
        }

        private async Task<string?> ReadMessageAsync(WebSocket ws)
        {
            var buffer = new byte[8192];
            using var ms = new MemoryStream();
            while (!_cts.IsCancellationRequested)
            {
                WebSocketReceiveResult r;
                try { r = await ws.ReceiveAsync(buffer, _cts.Token); }
                catch { return null; }
                if (r.MessageType == WebSocketMessageType.Close) return null;
                ms.Write(buffer, 0, r.Count);
                if (!r.EndOfMessage) continue;
                return Encoding.UTF8.GetString(ms.ToArray());
            }
            return null;
        }

        private static async Task<string> ReadHeadersAsync(NetworkStream stream, CancellationToken ct)
        {
            var sb = new StringBuilder();
            var buf = new byte[1024];
            while (sb.Length <= 16384)
            {
                int n = await stream.ReadAsync(buf, ct);
                if (n == 0) break;
                sb.Append(Encoding.ASCII.GetString(buf, 0, n));
                if (sb.ToString().Contains("\r\n\r\n", StringComparison.Ordinal)) break;
            }
            return sb.ToString();
        }

        private static string ExtractKey(string request)
        {
            foreach (var line in request.Split("\r\n"))
            {
                if (line.StartsWith("Sec-WebSocket-Key:", StringComparison.OrdinalIgnoreCase))
                    return line.Substring("Sec-WebSocket-Key:".Length).Trim();
            }
            return "";
        }

        public void Dispose()
        {
            _cts.Cancel();
            try { _listener.Stop(); } catch { }
            lock (_clients)
            {
                foreach (var client in _clients)
                {
                    try { client.Close(); } catch { }
                }
            }
            try { _acceptLoop.Wait(1000); } catch { }
            Task[] handlers;
            lock (_handlers) handlers = _handlers.ToArray();
            try { Task.WaitAll(handlers, 2000); } catch { }
            _cts.Dispose();
        }
    }

    private static MuxLink NewLink(ScriptedServer server, List<string> logs, int connectTimeoutMs = 300)
    {
        var link = new MuxLink("test-tab", new string('k', 32), 80, 24,
            $"ws://127.0.0.1:{server.Port}/", new InputQueue(_ => { }),
            m => { lock (logs) logs.Add(m); });
        link.ConnectTimeout = TimeSpan.FromMilliseconds(connectTimeoutMs);
        return link;
    }

    private static Task WaitRegisteredAsync(MuxLink link, TimeSpan timeout)
    {
        var tcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        // RegisteredChanged fires only on a rising registration edge; count the edge, never re-read
        // link.Registered here (the socket can be dropped again before this callback runs).
        link.RegisteredChanged += () => tcs.TrySetResult(true);
        if (link.Registered) tcs.TrySetResult(true);
        return tcs.Task.WaitAsync(timeout);
    }

    private static async Task AwaitOrFail(Task task, List<string> logs, string what)
    {
        try { await task; }
        catch (TimeoutException)
        {
            Assert.Fail(what + " (logs: " + Dump(logs) + ")");
        }
    }

    private static string Dump(List<string> logs)
    {
        lock (logs) return string.Join(" | ", logs);
    }

    private static bool HasLog(List<string> logs, string fragment)
    {
        lock (logs) return logs.Exists(l => l.Contains(fragment, StringComparison.Ordinal));
    }

    private static async Task<bool> MessageArrivesWithinAsync(ScriptedServer server, TimeSpan timeout)
    {
        try { await server.NextHelloAsync(timeout); return true; }
        catch (TimeoutException) { return false; }
    }

    [TestMethod]
    public async Task StalledUpgrade_TimesOutAndTheNextAttemptRegisters()
    {
        using var server = new ScriptedServer(Behavior.StallUpgrade, Behavior.Hold);
        var logs = new List<string>();
        using var link = NewLink(server, logs);
        var registered = WaitRegisteredAsync(link, TimeSpan.FromSeconds(6));
        link.Start();

        await AwaitOrFail(registered, logs, "link never re-registered after a stalled upgrade");
        string hello = await server.NextHelloAsync(TimeSpan.FromSeconds(2));
        Assert.IsGreaterThanOrEqualTo(2, server.Accepted,
            "the stalled attempt must be followed by a second connection");
        using var doc = System.Text.Json.JsonDocument.Parse(hello);
        Assert.AreEqual("owner", doc.RootElement.GetProperty("t").GetString());
        Assert.AreEqual("test-tab", doc.RootElement.GetProperty("s").GetString());
        Assert.IsTrue(link.Registered);
        Assert.IsTrue(HasLog(logs, "connect timed out"),
            "the retry must be driven by the handshake deadline: " + Dump(logs));
    }

    [TestMethod]
    public async Task Close1011_ThenStalledUpgrade_StillReconnectsAndReregisters()
    {
        using var server = new ScriptedServer(
            Behavior.Close1011AfterHello, Behavior.StallUpgrade, Behavior.Hold);
        var logs = new List<string>();
        using var link = NewLink(server, logs);
        int registrations = 0;
        var second = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        link.RegisteredChanged += () =>
        {
            if (Interlocked.Increment(ref registrations) >= 2) second.TrySetResult(true);
        };
        link.Start();

        string hello1 = await server.NextHelloAsync(TimeSpan.FromSeconds(3));
        StringAssert.Contains(hello1, "\"t\":\"owner\"");
        await AwaitOrFail(second.Task.WaitAsync(TimeSpan.FromSeconds(8)), logs,
            "link never re-registered after a 1011 close followed by a stalled upgrade");
        string hello2 = await server.NextHelloAsync(TimeSpan.FromSeconds(2));
        StringAssert.Contains(hello2, "\"t\":\"owner\"");
        Assert.IsGreaterThanOrEqualTo(3, server.Accepted,
            "close -> stalled upgrade -> recovery needs three connections");
        Assert.IsTrue(HasLog(logs, "peer closed InternalServerError"),
            "the 1011 close should be logged with its status: " + Dump(logs));
    }

    [TestMethod]
    public async Task Dispose_DuringStalledConnect_ReturnsPromptlyAndStopsRetrying()
    {
        using var server = new ScriptedServer(Behavior.StallUpgrade, Behavior.Hold);
        var logs = new List<string>();
        using var link = NewLink(server, logs, connectTimeoutMs: 30000);
        link.Start();
        await server.FirstAccepted.WaitAsync(TimeSpan.FromSeconds(3));

        var sw = System.Diagnostics.Stopwatch.StartNew();
        link.Dispose();
        sw.Stop();
        Assert.IsLessThan(1000L, sw.ElapsedMilliseconds, "Dispose must not block");

        await Task.Delay(1200);
        Assert.AreEqual(1, server.Accepted, "a disposed link must not keep reconnecting");
        Assert.IsFalse(link.Registered);
    }

    // Dispose racing the publication right after a successful hello must reject publication: no
    // registered flag, no published socket, no retry.
    [TestMethod]
    public async Task Dispose_BetweenHelloAndPublication_RejectsPublication()
    {
        using var server = new ScriptedServer(Behavior.Hold, Behavior.Hold);
        var logs = new List<string>();
        using var link = NewLink(server, logs);
        link.BeforePublish = () => link.Dispose();
        link.Start();

        string hello = await server.NextHelloAsync(TimeSpan.FromSeconds(3));
        StringAssert.Contains(hello, "\"t\":\"owner\"");
        await Task.Delay(500);
        Assert.IsFalse(link.Registered, "publication after Dispose must be rejected");
        Assert.IsNull(link.CurrentSocket, "no socket may remain published after Dispose");
        Assert.AreEqual(1, server.Accepted, "a disposed link must not retry");
    }

    // A connected peer that freezes WITHOUT closing must not strand the send loop in a blocked
    // SendAsync: the per-send deadline drops that socket and the link re-registers on a fresh one.
    [TestMethod]
    public async Task StalledSend_TimesOutAndTheLinkReconnectsOnAFreshSocket()
    {
        using var server = new ScriptedServer(Behavior.WatchThenStallRead, Behavior.Hold);
        var logs = new List<string>();
        using var link = NewLink(server, logs);
        link.SendTimeout = TimeSpan.FromMilliseconds(300);
        int registrations = 0;
        var second = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var watched = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        link.RegisteredChanged += () =>
        {
            if (Interlocked.Increment(ref registrations) >= 2) second.TrySetResult(true);
        };
        link.WatchChanged += _ => watched.TrySetResult(true);
        link.Start();

        await server.NextHelloAsync(TimeSpan.FromSeconds(3));
        await AwaitOrFail(watched.Task.WaitAsync(TimeSpan.FromSeconds(3)), logs,
            "link never processed the watch frame");

        // Enough frames to fill the shrunken receive window while the peer reads nothing.
        var frame = new byte[256 * 1024];
        frame[0] = (byte)'x';
        for (int i = 0; i < 16; i++) link.Enqueue(frame);

        await AwaitOrFail(second.Task.WaitAsync(TimeSpan.FromSeconds(8)), logs,
            "link never reconnected after a stalled send");
        string hello2 = await server.NextHelloAsync(TimeSpan.FromSeconds(2));
        StringAssert.Contains(hello2, "\"t\":\"owner\"");
        Assert.IsTrue(HasLog(logs, "send timed out"),
            "reconnect must be driven by the send deadline: " + Dump(logs));
        // The gapped backlog from the timed-out socket must be dropped, not flushed on the replacement.
        Assert.IsFalse(await MessageArrivesWithinAsync(server, TimeSpan.FromMilliseconds(400)),
            "stale binary backlog from the lost socket reached the replacement");
    }

    // An idle, unwatched tab has no outbound frames; only keepalive notices a frozen peer that
    // never answers pings.
    [TestMethod]
    public async Task KeepAliveTimeoutOnAnIdleFrozenPeer_Reconnects()
    {
        using var server = new ScriptedServer(Behavior.HoldSilent, Behavior.Hold);
        var logs = new List<string>();
        using var link = NewLink(server, logs);
        link.KeepAliveInterval = TimeSpan.FromMilliseconds(200);
        link.KeepAliveTimeout = TimeSpan.FromMilliseconds(200);
        int registrations = 0;
        var second = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        link.RegisteredChanged += () =>
        {
            if (Interlocked.Increment(ref registrations) >= 2) second.TrySetResult(true);
        };
        link.Start();

        string hello1 = await server.NextHelloAsync(TimeSpan.FromSeconds(3));
        StringAssert.Contains(hello1, "\"t\":\"owner\"");
        await AwaitOrFail(second.Task.WaitAsync(TimeSpan.FromSeconds(8)), logs,
            "link never reconnected after the keepalive timeout");
        string hello2 = await server.NextHelloAsync(TimeSpan.FromSeconds(2));
        StringAssert.Contains(hello2, "\"t\":\"owner\"");
        Assert.IsGreaterThanOrEqualTo(2, server.Accepted);
    }

    [TestMethod]
    public async Task StaleDropLinkOnTheOldSocket_DoesNotDropTheReplacement()
    {
        using var server = new ScriptedServer(Behavior.Hold, Behavior.Hold);
        var logs = new List<string>();
        using var link = NewLink(server, logs);
        var first = WaitRegisteredAsync(link, TimeSpan.FromSeconds(3));
        link.Start();
        await AwaitOrFail(first, logs, "link never registered");
        await server.NextHelloAsync(TimeSpan.FromSeconds(2));
        var old = link.CurrentSocket;
        Assert.IsNotNull(old);

        // Normal drop: SendLoop must reconnect and publish a replacement.
        link.DropLink(old);
        var again = WaitRegisteredAsync(link, TimeSpan.FromSeconds(4));
        await AwaitOrFail(again, logs, "link never re-registered after a drop");
        await server.NextHelloAsync(TimeSpan.FromSeconds(2));
        var fresh = link.CurrentSocket;
        Assert.IsNotNull(fresh);
        Assert.IsFalse(ReferenceEquals(old, fresh), "reconnect must publish a new socket");

        // A late failure from the old socket must be ignored.
        link.DropLink(old);
        await Task.Delay(250);
        Assert.IsTrue(link.Registered, "stale DropLink(old) must not unregister the replacement");
        Assert.AreSame(fresh, link.CurrentSocket);
        Assert.AreEqual(WebSocketState.Open, fresh!.State);
    }

    // A text frame decoded on the old socket but processed after the replacement must not touch the
    // new link's watch gate; the same frame on the current socket still works.
    [TestMethod]
    public async Task StaleTextFromOldSocket_DoesNotTouchTheReplacement()
    {
        using var server = new ScriptedServer(Behavior.Hold, Behavior.Hold);
        var logs = new List<string>();
        using var link = NewLink(server, logs);
        var first = WaitRegisteredAsync(link, TimeSpan.FromSeconds(3));
        link.Start();
        await AwaitOrFail(first, logs, "link never registered");
        await server.NextHelloAsync(TimeSpan.FromSeconds(2));
        var old = link.CurrentSocket!;
        int oldGen = link.CurrentGeneration;

        link.DropLink(old);
        var again = WaitRegisteredAsync(link, TimeSpan.FromSeconds(4));
        await AwaitOrFail(again, logs, "link never re-registered after a drop");
        await server.NextHelloAsync(TimeSpan.FromSeconds(2));
        var fresh = link.CurrentSocket!;
        int freshGen = link.CurrentGeneration;

        byte[] watch = Encoding.UTF8.GetBytes("{\"t\":\"watch\"}");
        link.HandleText(watch, old, oldGen);
        Assert.IsFalse(link.Watched, "a watch frame from the old socket must not open the new link's gate");
        Assert.AreEqual(freshGen, link.CurrentGeneration);

        link.HandleText(watch, fresh, freshGen);
        Assert.IsTrue(link.Watched, "a watch frame on the current socket still opens the gate");
    }

    // A producer that passed the watched gate and paused during its copy must not deposit its frame
    // into the replacement link after a reconnect.
    [TestMethod]
    public async Task ProducerPausedAcrossReconnect_DoesNotDepositItsFrameOnTheReplacement()
    {
        using var server = new ScriptedServer(Behavior.Hold, Behavior.Hold);
        var logs = new List<string>();
        using var link = NewLink(server, logs);
        var first = WaitRegisteredAsync(link, TimeSpan.FromSeconds(3));
        link.Start();
        await AwaitOrFail(first, logs, "link never registered");
        await server.NextHelloAsync(TimeSpan.FromSeconds(2));
        var old = link.CurrentSocket!;
        int oldGen = link.CurrentGeneration;

        // Open the watch gate on the old socket so Enqueue admits a frame (and answer its watchAck).
        link.HandleText(Encoding.UTF8.GetBytes("{\"t\":\"watch\"}"), old, oldGen);
        Assert.IsTrue(link.Watched);
        string ack = await server.NextHelloAsync(TimeSpan.FromSeconds(2));
        StringAssert.Contains(ack, "watchAck");

        using var entered = new ManualResetEventSlim(false);
        using var release = new ManualResetEventSlim(false);
        link.BeforeEnqueueInsert = () => { entered.Set(); release.Wait(3000); };
        var chunk = new byte[1024];
        chunk[0] = (byte)'x';
        var producer = Task.Run(() => link.Enqueue(chunk));
        Assert.IsTrue(entered.Wait(2000), "producer never reached the insertion barrier");

        // Replace the socket while the producer is paused after admission.
        link.DropLink(old);
        var again = WaitRegisteredAsync(link, TimeSpan.FromSeconds(4));
        await AwaitOrFail(again, logs, "link never re-registered after a drop");
        await server.NextHelloAsync(TimeSpan.FromSeconds(2));
        link.BeforeEnqueueInsert = null;

        release.Set();
        await producer.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.IsFalse(await MessageArrivesWithinAsync(server, TimeSpan.FromMilliseconds(400)),
            "a frame admitted on the old socket must not land on the replacement");
    }

    // A watch callback that finishes after the socket was replaced must not write its ring snapshot
    // or its watchAck onto the replacement link.
    [TestMethod]
    public async Task DelayedWatchCallback_FromOldGeneration_DoesNotWriteToTheReplacement()
    {
        using var server = new ScriptedServer(Behavior.Hold, Behavior.Hold);
        var logs = new List<string>();
        using var link = NewLink(server, logs);
        var first = WaitRegisteredAsync(link, TimeSpan.FromSeconds(3));
        using var entered = new ManualResetEventSlim(false);
        using var release = new ManualResetEventSlim(false);
        int callbackGen = -1;
        link.WatchChanged += generation =>
        {
            callbackGen = generation;
            entered.Set();
            release.Wait(3000);
            link.ReplaceHistory(new byte[] { 0x1b, (byte)'x' }, generation);
        };
        link.Start();
        await AwaitOrFail(first, logs, "link never registered");
        await server.NextHelloAsync(TimeSpan.FromSeconds(2));
        var old = link.CurrentSocket!;
        int oldGen = link.CurrentGeneration;

        var watcher = Task.Run(() =>
            link.HandleText(Encoding.UTF8.GetBytes("{\"t\":\"watch\"}"), old, oldGen));
        Assert.IsTrue(entered.Wait(2000), "watch callback never entered");
        Assert.AreEqual(oldGen, callbackGen);

        // Replace the socket while the callback is still holding its ring snapshot.
        link.DropLink(old);
        var again = WaitRegisteredAsync(link, TimeSpan.FromSeconds(4));
        await AwaitOrFail(again, logs, "link never re-registered after a drop");
        await server.NextHelloAsync(TimeSpan.FromSeconds(2));

        release.Set();
        await watcher.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.IsFalse(await MessageArrivesWithinAsync(server, TimeSpan.FromMilliseconds(400)),
            "stale callback output reached the replacement socket");
    }
}
