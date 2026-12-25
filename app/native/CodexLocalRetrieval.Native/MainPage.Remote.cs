using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using CodexLocalRetrieval.Core.Agents;
using CodexLocalRetrieval.Core.Models;
using CodexLocalRetrieval.Core.Remote;
using CodexLocalRetrieval.Core.Services;
using Microsoft.UI.Xaml;

namespace CodexLocalRetrieval_Native;

// "Start in multiplexer": resume a chat in a PC-local muxd session. muxd owns the PTY on this
// machine; harmonizerlabs.cc/multiplex and local `mux <name>` attach to that same session.
public sealed partial class MainPage
{
    private void ResumeInMultiplex_Click(object sender, RoutedEventArgs e)
    {
        if (_selected is not null) StartRemoteSession(_selected, openLocalAttach: true);
    }

    private void ResumeInHeadlessMultiplex_Click(object sender, RoutedEventArgs e)
    {
        if (_selected is not null) StartRemoteSession(_selected, openLocalAttach: false);
    }

    private void ResumeInGatewayMultiplex_Click(object sender, RoutedEventArgs e)
    {
        if (_selected is not null) StartRemoteSessionAsGateway(_selected, openLocalAttach: true);
    }

    private void ResumeInGatewayHeadlessMultiplex_Click(object sender, RoutedEventArgs e)
    {
        if (_selected is not null) StartRemoteSessionAsGateway(_selected, openLocalAttach: false);
    }

    private void StartRemoteSessionAsGateway(ArchiveSession session, bool openLocalAttach)
    {
        if (!ArchiveService.CanResumeThroughGateway(session.Tool))
        {
            SyncStatus.Text = "Gateway (cc) can resume Claude transcripts only; use native Codex resume.";
            return;
        }
        StartRemoteSession(
            session,
            openLocalAttach,
            launchModeOverride: ArchiveService.GatewayLaunchMode);
    }

    private async void StartRemoteSession(
        ArchiveSession session,
        bool openLocalAttach = false,
        string? launchModeOverride = null)
    {
        var command = _archive.BuildMultiplexCommand(session, launchModeOverride: launchModeOverride);
        if (string.IsNullOrEmpty(command))
        {
            var refusal = _archive.BuildResumeLaunch(session, launchModeOverride: launchModeOverride).DisplayCommand;
            RecordSessionEvent(session, "mux.refused.invalid", refusal, "warn");
            SyncStatus.Text = "Mux session refused: " + refusal;
            if (IsSelectedSession(session)) RenderIntegrity(force: true);
            return;
        }

        var name = ArchiveService.MultiplexSessionName(session);
        var title = Trim(session.DisplayTitle, 40);
        var launchLabel = ArchiveService.LaunchModeLabel(launchModeOverride ?? session.LaunchMode);
        var muxStarted = false;
        SyncStatus.Text = launchLabel == "native"
            ? $"Starting mux session \"{title}\"..."
            : $"Starting {launchLabel} mux session \"{title}\"...";
        Diag.Log($"Mux start requested name={name} mode={launchLabel} openLocalAttach={openLocalAttach}");

        MuxStartGate? startGate = null;
        try
        {
            var entered = await TryEnterMuxStartGateAsync(name, MuxStartGateTimeout);
            if (!entered.entered)
            {
                SyncStatus.Text = $"Mux start busy: another start for \"{name}\" is still in progress.";
                return;
            }
            startGate = entered.gate;
            try
            {
            // Already in muxd? Do not inject a SECOND resume into the same transcript.
            // Attach locally if this was the foreground/local action.
            var localMuxState = await LocalMuxdSessionStateAsync(name, session.Id, session.Aliases);
            if (localMuxState == LocalMuxIdentity.Unavailable)
            {
                RecordSessionEvent(
                    session,
                    "mux.refused.local-scan",
                    "Mux start refused because local muxd ownership could not be verified.",
                    "warn",
                    details: new Dictionary<string, string> { ["muxName"] = name });
                SyncStatus.Text = "Mux start refused: could not verify local muxd ownership.";
                return;
            }
            if (localMuxState == LocalMuxIdentity.Unverifiable)
            {
                RecordSessionEvent(
                    session,
                    "mux.refused.unverifiable-identity",
                    $"Mux session name \"{name}\" is live but its chat identity could not be verified.",
                    "warn",
                    details: new Dictionary<string, string> { ["muxName"] = name, ["sessionId"] = session.Id ?? "" });
                SyncStatus.Text = $"Mux start refused: \"{name}\" is live but its chat identity could not be verified; retry shortly.";
                return;
            }
            if (localMuxState == LocalMuxIdentity.Mismatch)
            {
                RecordSessionEvent(
                    session,
                    "mux.refused.live-identity",
                    $"Mux session name \"{name}\" is live for a different chat identity.",
                    "warn",
                    details: new Dictionary<string, string> { ["muxName"] = name, ["sessionId"] = session.Id ?? "" });
                SyncStatus.Text = $"Mux start refused: \"{name}\" is live for a different chat identity.";
                return;
            }
            if (localMuxState == LocalMuxIdentity.Live)
            {
                RecordSessionEvent(
                    session,
                    "mux.already.live",
                    "Mux start reused an already-live muxd session instead of injecting another resume.",
                    details: new Dictionary<string, string>
                    {
                        ["muxName"] = name,
                        ["openLocalAttach"] = openLocalAttach.ToString()
                    });
                if (openLocalAttach)
                {
                    var opened = OpenLocalMuxAttach(name);
                    SyncStatus.Text = opened.ok
                        ? $"\"{title}\" is already in multiplex as \"{name}\" - opening local terminal..."
                        : $"\"{title}\" is already in multiplex as \"{name}\" - attach with mux {name}.";
                }
                else
                {
                    SyncStatus.Text = $"\"{title}\" is already in headless multiplex as \"{name}\" - attach with mux {name}.";
                }
                return;
            }
            // Running locally (or elsewhere) right now? Don't let two copies fight over the transcript.
            var guard = await ConfirmRunOrKillAsync(session);
            if (guard.Outcome == CodexLocalRetrieval.Core.Remote.RunGuardOutcome.Unverifiable)
            {
                // NOT "already running" - the scan never got an answer. Same honesty as tomux.refused.live-scan.
                RecordSessionEvent(
                    session,
                    "mux.refused.unverified",
                    "Mux start refused because live-owner verification failed: " + guard.Detail,
                    "warn",
                    details: new Dictionary<string, string> { ["muxName"] = name });
                SyncStatus.Text = "Refused - couldn't verify whether this chat is already running.";
                return;
            }
            if (guard.Outcome == CodexLocalRetrieval.Core.Remote.RunGuardOutcome.Cancelled
                || guard.Outcome == CodexLocalRetrieval.Core.Remote.RunGuardOutcome.Live)
            {
                var takeoverFailed = guard.Outcome == CodexLocalRetrieval.Core.Remote.RunGuardOutcome.Live;
                RecordSessionEvent(
                    session,
                    "mux.refused.running",
                    takeoverFailed
                        ? "Mux start refused because the live owner could not be stopped: " + guard.Detail
                        : "Mux start cancelled because the session already had a live owner.",
                    "warn",
                    details: new Dictionary<string, string> { ["muxName"] = name });
                // On Live the guard already put the kill failure in SyncStatus - don't stomp it.
                if (!takeoverFailed) SyncStatus.Text = "Cancelled - already running.";
                return;
            }

            // [F#5] The guard may have just killed and verified out this chat's owner; if that owner was one of
            // OUR launches, its claim is still retained. Clear it on that evidence before asking for a lease,
            // or the governor refuses the very takeover the operator just confirmed.
            if (guard.KilledPids.Count > 0)
                ClearClaimsAfterVerifiedKill(session, session.Id, session.Aliases, guard.KilledPids, name);

            // muxd owns reservation for every mux-hosted writer. Do not acquire the native app claim
            // before this request: muxd's create_intent lock and claim are the single reservation authority.
            var created = await CreateLocalMuxdSessionAsync(
                name,
                command,
                session.Id,
                session.Aliases);
            if (!created.ok)
            {
                Diag.Log($"Mux create FAILED ({created.detail}) name={name}");
                RecordSessionEvent(
                    session,
                    "mux.refused.create",
                    created.detail,
                    "warn",
                    details: new Dictionary<string, string> { ["muxName"] = name });
                SyncStatus.Text = "Could not create the mux session: " + created.detail;
                return;
            }
            muxStarted = true;

            // Bump like a local resume so the chat is where you expect when you come back to the app.
            session.UpdatedAt = DateTime.UtcNow.ToString("O");
            ReapplyActiveFilter();   // respects the active filter + spam-hide instead of dumping the whole store
            SelectSessionRow(session);
            var metadataPersisted = true;
            try
            {
                await _archive.SaveAsync();
            }
            catch (Exception ex)
            {
                metadataPersisted = false;
                Diag.Log("Mux metadata persistence FAILED after session start " + ex);
                RecordSessionEvent(
                    session,
                    "mux.started.metadata-failed",
                    ex.Message,
                    "error",
                    details: new Dictionary<string, string> { ["muxName"] = name });
            }
            var metadataSuffix = metadataPersisted
                ? ""
                : " Session is live, but its recent-session metadata was not persisted.";

            if (openLocalAttach)
            {
                var opened = OpenLocalMuxAttach(name);
                RecordSessionEvent(
                    session,
                    "mux.started.local",
                    "Started PC-local mux session and opened a local attach terminal.",
                    details: new Dictionary<string, string>
                    {
                        ["muxName"] = name,
                        ["attachOpened"] = opened.ok.ToString()
                    });
                SyncStatus.Text = opened.ok
                    ? $"Mux \"{title}\" live as \"{name}\" - opening local terminal; web can attach at /multiplex.{metadataSuffix}"
                    : $"Mux \"{title}\" live as \"{name}\" - web can attach at /multiplex; local attach failed, run mux {name}.{metadataSuffix}";
            }
            else
            {
                RecordSessionEvent(
                    session,
                    "mux.started.headless",
                    "Started headless PC-local mux session.",
                    details: new Dictionary<string, string> { ["muxName"] = name });
                SyncStatus.Text = $"Headless mux \"{title}\" live as \"{name}\" - open it on your phone at /multiplex or attach with mux {name}.{metadataSuffix}";
            }
        }
        catch (Exception ex)
        {
            if (muxStarted)
            {
                Diag.Log("StartRemoteSession post-start step FAILED " + ex);
                RecordSessionEvent(
                    session,
                    "mux.started.post-start-failed",
                    ex.Message,
                    "error",
                    details: new Dictionary<string, string> { ["muxName"] = name });
                SyncStatus.Text = $"Mux \"{title}\" is live as \"{name}\", but a post-start step failed - see log.";
            }
            else
            {
                Diag.Log("StartRemoteSession FAILED " + ex);
                RecordSessionEvent(
                    session,
                    "mux.failed",
                    ex.Message,
                    "error",
                    details: new Dictionary<string, string> { ["muxName"] = name });
                SyncStatus.Text = "Could not start the mux session: " + ex.Message;
            }
        }
        finally
        {
            if (IsSelectedSession(session)) RenderIntegrity(force: true);
        }
        }
        finally
        {
            if (startGate is not null) ExitMuxStartGate(name, startGate);
        }
    }

    private static (bool ok, string detail) OpenLocalMuxAttach(string name)
    {
        try
        {
            var mux = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".local", "bin", "mux.cmd");
            if (!File.Exists(mux))
                return (false, "trusted local mux launcher was not found at " + mux);

            var command = $"{QuoteCmd(mux)} {QuoteCmd(name)}";
            var psi = new ProcessStartInfo
            {
                FileName = ArchiveService.ResolveCmdExe(),
                WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                UseShellExecute = true
            };
            psi.ArgumentList.Add("/k");
            psi.ArgumentList.Add(mux);
            psi.ArgumentList.Add(name);
            Process.Start(psi);
            return (true, command);
        }
        catch (Exception ex)
        {
            Diag.Log("OpenLocalMuxAttach FAILED " + ex);
            return (false, ex.Message);
        }
    }

    private static string QuoteCmd(string value) => "\"" + (value ?? "").Replace("\"", "\\\"") + "\"";

    // --- project sync: keep the web's Projects view (harmonizerlabs.cc/multiplex) in step with the app
    // while it's open, so you can see your collections + chats and resume any of them remotely. Pushes
    // the projection now + every 30s; the web shows "synced / app live" when these land. --------------
    private DispatcherTimer? _syncTimer;
    private DispatcherTimer? _cmdTimer;
    private DispatcherTimer? _tabTimer;
    private bool _syncPushing;
    private bool _cmdPolling;
    // Shapes the gaps BETWEEN polls from whether the queue is producing work. The poll itself now
    // long-polls the relay (waitMs — held open, answered the instant a command lands), so on a
    // current relay the backoff paces reconnects while delivery stays instant; against an older
    // relay that ignores waitMs it degrades to exactly the pre-long-poll cadence.
    private readonly RemotePollBackoff _cmdBackoff = new();
    private readonly string _commandLeaseOwner = RemoteCommandProtocol.LeaseOwner("gui");
    // Last non-zero lease exit, logged once per change. A missing/bad command-bridge credential (exit 77),
    // an unconfigured relay (503) and a token mismatch (403) all used to look exactly like an idle queue;
    // this makes the reason visible in SyncStatus instead of a silent `return`.
    private int _lastLeaseFailure = int.MinValue;
    // At-most-once fence for intent-fenced polled commands (fetchfile/startmux): a redelivered intent
    // replays its recorded ack instead of downloading/starting a second time.
    private readonly RemoteCommandProtocol.IntentLedger _commandIntents = new();
    private bool _tabTracking;
    // Paces the muxd tab probe. A failed probe triggers a muxd RELAUNCH, and against a muxd that is alive
    // but no longer serving its control port that relaunch can never succeed - muxd's single-instance mutex
    // makes the fresh launch log "refusing to start duplicate muxd" and exit. At a fixed 5s tick that was a
    // permanent process-spawn loop; this stretches the probe once muxd has proved unreachable.
    private readonly RemotePollBackoff _tabBackoff = MuxdProbeCadence.NewBackoff();
    private sealed class MuxStartGate
    {
        public readonly SemaphoreSlim Semaphore = new(1, 1);
        public int References;
    }

    private static readonly TimeSpan MuxStartGateTimeout = TimeSpan.FromSeconds(30);
    private readonly object _muxStartGatesLock = new();
    private readonly Dictionary<string, MuxStartGate> _muxStartGates =
        new(StringComparer.OrdinalIgnoreCase);

    private MuxStartGate AcquireMuxStartGate(string name)
    {
        lock (_muxStartGatesLock)
        {
            if (!_muxStartGates.TryGetValue(name, out var gate))
            {
                gate = new MuxStartGate();
                _muxStartGates[name] = gate;
            }
            gate.References++;
            return gate;
        }
    }

    private void DropMuxStartGateReference(string name, MuxStartGate gate)
    {
        lock (_muxStartGatesLock)
        {
            gate.References--;
            if (gate.References <= 0 && _muxStartGates.TryGetValue(name, out var current) && ReferenceEquals(current, gate))
                _muxStartGates.Remove(name);
        }
    }

    private async Task<(bool entered, MuxStartGate? gate)> TryEnterMuxStartGateAsync(
        string name,
        TimeSpan timeout,
        CancellationToken cancellationToken = default)
    {
        var gate = AcquireMuxStartGate(name);
        bool acquired;
        try
        {
            acquired = await gate.Semaphore.WaitAsync(timeout, cancellationToken);
        }
        catch
        {
            DropMuxStartGateReference(name, gate);
            throw;
        }
        if (!acquired)
        {
            DropMuxStartGateReference(name, gate);
            return (false, null);
        }
        return (true, gate);
    }

    private void ExitMuxStartGate(string name, MuxStartGate gate)
    {
        gate.Semaphore.Release();
        DropMuxStartGateReference(name, gate);
    }

    public void StartProjectSync()
    {
        if (_syncStarted || _unloaded) return;
        _syncStarted = true;
        _ = PushProjectsAsync();
        _syncTimer ??= new DispatcherTimer { Interval = TimeSpan.FromSeconds(30) };
        _syncTimer.Tick -= OnSyncTick;
        _syncTimer.Tick += OnSyncTick;
        _syncTimer.Start();
        // A faster, lighter loop pulls remote commands (kill / open transcript / fetch an uploaded file)
        // so a tap on the web is actioned within a few seconds, while the heavier full-projection push
        // stays at 30s. Each poll is one whole ssh handshake, so the interval is not fixed: it starts fast
        // and stretches while the queue stays empty, snapping back the moment a command lands.
        _cmdBackoff.Reset();
        _cmdTimer ??= new DispatcherTimer { Interval = _cmdBackoff.Current };
        _cmdTimer.Tick -= OnCmdTick;
        _cmdTimer.Tick += OnCmdTick;
        _cmdTimer.Start();
        // Track which chat each mux tab is hosting on a fast loop (off the UI thread) so a brief
        // `claude` → `codex` → exit is caught into the tab's session history even between 30s pushes.
        if (GuiVerificationFixture.Enabled) return;
        _tabBackoff.Reset();
        _tabTimer ??= new DispatcherTimer { Interval = MuxdProbeCadence.Healthy };
        _tabTimer.Tick -= OnTabTick;
        _tabTimer.Tick += OnTabTick;
        _tabTimer.Start();
    }
    private async void OnSyncTick(object? sender, object e)
    {
        await PushProjectsAsync();
    }
    private async void OnCmdTick(object? sender, object e) => await PollCommandsAsync();
    private async void OnTabTick(object? sender, object e)
    {
        if (_tabTracking) return;
        _tabTracking = true;
        try
        {
            IReadOnlyList<ArchiveService.PendingMuxBinding> bindings;
            await _syncGate.WaitAsync();
            try { bindings = await Task.Run(() => _archive.ResolvePendingMuxBindings()); }
            finally { _syncGate.Release(); }
            foreach (var binding in bindings)
                await BindPendingMuxIdentityAsync(binding);

            // Only the muxd request itself is the reachability signal: a failure anywhere else in this tick
            // must not be mistaken for muxd being down and slow the probe.
            string listing;
            try { listing = await LocalMuxdRequestAsync(new { t = "ls" }); }
            catch
            {
                // muxd did not answer. The request already relaunched its scheduled task and retried;
                // stretching the cadence here is what stops that relaunch from repeating every tick forever.
                ApplyTabProbeInterval(_tabBackoff.OnEmptyPoll());
                return;
            }
            _tabBackoff.OnCommandsReceived();
            ApplyTabProbeInterval(_tabBackoff.Current);

            await _syncGate.WaitAsync();
            try { await _archive.ReconcileStartChatBindingsAsync(listing); }
            finally { _syncGate.Release(); }
        }
        catch { }
        finally { _tabTracking = false; }
    }

    // DispatcherTimer.Interval only takes effect from the next scheduled tick, so this is safe to call on
    // the UI thread from inside a tick.
    private void ApplyTabProbeInterval(TimeSpan interval)
    {
        if (_tabTimer is null || _tabTimer.Interval == interval) return;
        _tabTimer.Interval = interval;
    }

    private async Task BindPendingMuxIdentityAsync(ArchiveService.PendingMuxBinding binding)
    {
        try
        {
            var launch = binding.Launch;
            var response = await LocalMuxdRequestAsync(new
            {
                t = "bind",
                s = binding.MuxName,
                generationId = binding.Generation,
                cmd = launch.Command,
                sessionId = launch.SessionId,
                aliases = launch.Aliases
            });
            using var doc = JsonDocument.Parse(response);
            if (!doc.RootElement.TryGetProperty("t", out var type) || type.GetString() != "bind-ok")
                Diag.Log($"Mux identity bind deferred for {binding.MuxName}: {response}");
        }
        catch (Exception ex) { Diag.Log($"Mux identity bind deferred for {binding.MuxName}: {ex.Message}"); }
    }

    private async Task PushProjectsAsync()
    {
        if (_syncPushing) return;
        var settings = _archive.Store.Settings;
        var target = (settings.MultiplexSshTarget ?? "").Trim();
        if (string.IsNullOrEmpty(target)) return;
        _syncPushing = true;
        try
        {
            string json;
            await _syncGate.WaitAsync();
            try
            {
                var scan = await Task.Run(() =>
                {
                    if (GuiVerificationFixture.Enabled)
                        return (verified: true, detail: "isolated GUI fixture", sessions: new List<ArchiveService.RunningSessionInfo>());
                    var verified = RunningSessions.TryScanEnriched(out var list, out var detail);
                    return (verified, detail, sessions: EnrichRunningSessionTitles(list));
                });
                var sessions = scan.sessions;
                var running = new HashSet<string>(
                    sessions.SelectMany(s => s.AllSessionIds),
                    StringComparer.OrdinalIgnoreCase);
                json = _archive.BuildProjectsProjectionJson(running, sessions, scan.verified, scan.detail);
                await _archive.SaveMuxHistoryIfDirtyAsync();
            }
            finally { _syncGate.Release(); }
            // POST over our own owner-only SSH to the VPS loopback (the API trusts loopback); the JSON
            // rides ssh stdin into curl so its quotes/backslashes never touch a shell command line.
            // Hardened + hard-timeout via RunSshAsync so a stalled push can't wedge _syncPushing either.
            var remote = $"curl -s -X POST http://127.0.0.1:{settings.MultiplexApiPort}/api/projects -H 'Content-Type: application/json' --data-binary @-";
            var (code, outText) = GuiVerificationFixture.Enabled
                ? await GuiVerificationFixture.SendAsync("/api/projects", json)
                : await RunSshAsync(target, remote, json);
            Diag.Log($"Projects sync rc={code} out={outText.Trim()}");
        }
        catch (Exception ex) { Diag.Log("PushProjects failed: " + ex.Message); }
        finally { _syncPushing = false; }
    }

    // Pull pending owner commands from the VPS (the web enqueues them) and action them on this PC. Only
    // "kill <session>" today: kill the live agent for that session (scoped to OUR claude/codex processes),
    // ack the result, and immediately re-push the projection so the web reflects the kill within seconds.
    private async Task PollCommandsAsync()
    {
        if (_cmdPolling) return;
        var settings = _archive.Store.Settings;
        var target = (settings.MultiplexSshTarget ?? "").Trim();
        if (string.IsNullOrEmpty(target)) return;
        _cmdPolling = true;
        var sawWork = false;
        try
        {
            var port = settings.MultiplexApiPort;
            // waitMs long-polls the relay (held open, fulfilled the moment work lands); the ssh
            // timeout for this one call sits above the relay's 25s hold cap. _cmdPolling makes the
            // overlapping timer ticks no-ops while the hold is out.
            var leaseJson = JsonSerializer.Serialize(new
            {
                owner = _commandLeaseOwner,
                limit = 1,
                waitMs = (int)RemoteBridge.LeaseHoldWait.TotalMilliseconds,
                commandTypes = RemoteCommandProtocol.GuiCommandTypes,
            });
            var lease = GuiVerificationFixture.Enabled
                ? await GuiVerificationFixture.SendAsync("/api/app-commands/lease", leaseJson, RemoteBridge.LeaseHoldWait + SshHardTimeout)
                : await RunSshAsync(
                target,
                $"h=\"$HOME/.config/mux/command-bridge.header\"; [ -f \"$h\" ] && [ ! -L \"$h\" ] && [ -s \"$h\" ] && [ -r \"$h\" ] && [ $(stat -c %u -- \"$h\") -eq $(id -u) ] || exit 77; p=$(stat -c %A -- \"$h\") || exit 77; case $p in ?r??------) ;; *) exit 77;; esac; curl --fail --silent --show-error -X POST http://127.0.0.1:{port}/api/app-commands/lease -H 'Content-Type: application/json' --header \"@$h\" --data-binary @-",
                leaseJson,
                timeout: RemoteBridge.LeaseHoldWait + SshHardTimeout);
            if (lease.code != 0)
            {
                // Say which side is wrong, once per change (see _lastLeaseFailure). Silent before: the PC bridge
                // could be shut for days with the UI reading "connected".
                if (lease.code != _lastLeaseFailure)
                {
                    _lastLeaseFailure = lease.code;
                    try
                    {
                        SyncStatus.Text = "PC command bridge unavailable (exit " + lease.code + "): "
                            + (lease.code == 77 ? "credential file ~/.config/mux/command-bridge.header missing or bad mode"
                               : lease.code == 22 ? "relay refused - 503 no command-bridge token configured, or 403 token mismatch"
                               : "see the ssh result");
                    }
                    catch { }
                }
                return;
            }
            if (_lastLeaseFailure != 0) { _lastLeaseFailure = 0; try { SyncStatus.Text = "PC command bridge recovered."; } catch { } }
            var outText = lease.outText;
            if (string.IsNullOrWhiteSpace(outText)) return;
            List<AppCommand>? cmds;
            try { cmds = JsonSerializer.Deserialize<List<AppCommand>>(outText); } catch { return; }
            if (cmds is null || cmds.Count == 0) return;
            sawWork = true;

            var killed = false;
            var renamed = false;
            var added = false;
            foreach (var c in cmds)
            {
                if (string.IsNullOrEmpty(c.id)) continue;
                (bool ok, string detail) res;
                var onPc = false;
                // ONE gate, before any side effect: replay policy AND (for intent-fenced types) a live
                // lease token + a stable intent id that has not already been delivered.
                var admission = _commandIntents.Admit(c.type, c.replayPolicy, c.intentId, c.leaseToken, out var gated);
                if (admission == RemoteCommandAdmission.Busy) continue;
                if (admission != RemoteCommandAdmission.Execute)
                {
                    if (admission == RemoteCommandAdmission.Refused)
                        Diag.Log($"Remote command REFUSED (envelope): type='{c.type}' id={c.id} — {gated.detail}");
                    res = gated;
                }
                else if (GuiVerificationFixture.Enabled && c.type is not ("setfavorite" or "setapptitle" or "archive" or "setphrases" or "settag" or "rename"))
                {
                    res = (false, "operation not enabled in isolated GUI metadata fixture");
                }
                else if (string.Equals(c.type, "kill", StringComparison.OrdinalIgnoreCase))
                {
                    // DISABLED: autonomous remote kill was the #1 cause of lost work. Relay-queued "kill"
                    // commands were executed here every 3s with NO user intent — and when the ack curl
                    // timed out the command wasn't dequeued, so it re-fired every poll, terminating live
                    // local claude/codex sessions (see "Remote kill (session )" bursts in the log). The app
                    // must NEVER kill a local agent from a polled command. Ack it as refused so the relay
                    // clears it; killing is a deliberate LOCAL action only (or re-add behind an approval gate).
                    Diag.Log($"Remote kill REFUSED (autonomous kill disabled): session='{c.sessionId}' pid={c.pid}");
                    RecordSessionEvent(
                        null,
                        "remote.kill.refused",
                        "Autonomous remote kill command refused.",
                        "warn",
                        details: new Dictionary<string, string>
                        {
                            ["requestedSessionId"] = c.sessionId ?? "",
                            ["requestedTool"] = c.tool ?? "",
                            ["pid"] = c.pid.ToString()
                        });
                    res = (false, "autonomous remote kill is disabled (it was terminating live sessions); kill locally instead");
                }
                else if (string.Equals(c.type, "transcript", StringComparison.OrdinalIgnoreCase))
                {
                    var text = await Task.Run(() => ReadTranscriptTail(c.tool ?? "claude", c.sessionId ?? "", 7000));
                    res = (true, text);
                }
                else if (string.Equals(c.type, "transcriptfetch", StringComparison.OrdinalIgnoreCase))
                {
                    res = await PushTranscriptPagesAsync(target, port, c);
                }
                else if (string.Equals(c.type, "rename", StringComparison.OrdinalIgnoreCase))
                {
                    if (GuiVerificationFixture.Enabled) GuiVerificationFixture.Validate();
                    using var command = JsonDocument.Parse(JsonSerializer.Serialize(c));
                    await _syncGate.WaitAsync();
                    try { res = await CodexLocalRetrieval.Server.ArchiveRemoteCommands.ExecuteAsync(_archive, command.RootElement); }
                    catch (RemoteCommandUnconfirmedException)
                    {
                        _commandIntents.Release(c.intentId);
                        continue;
                    }
                    finally { _syncGate.Release(); }
                    renamed |= res.ok;
                }
                else if (c.type is "setfavorite" or "setapptitle" or "archive" or "setphrases" or "settag"
                    or "addtocollection" or "removefromcollection" or "deckcreate" or "collectioncreate"
                    or "deckrename" or "collectionrename" or "collectionmove" or "deckdelete"
                    or "collectiondelete" or "collectionrecover" or "collectionpurge" or "collectionempty"
                    or "collectionsettag" or "collectionreorder" or "deckreorder" or "checkpointcreate" or "checkpointrename" or "checkpointdelete" or "checkpointspawn" or "branchcreate")
                {
                    using var command = JsonDocument.Parse(JsonSerializer.Serialize(c));
                    await _syncGate.WaitAsync();
                    try { res = await CodexLocalRetrieval.Server.ArchiveRemoteCommands.ExecuteAsync(_archive, command.RootElement); }
                    finally { _syncGate.Release(); }
                    renamed |= res.ok;
                    added |= res.ok;
                }
                else if (c.type == "captureworkspace")
                {
                    using var command = JsonDocument.Parse(JsonSerializer.Serialize(c));
                    await _syncGate.WaitAsync();
                    try
                    {
                        var listing = await LocalMuxdRequestAsync(new { t = "ls" });
                        res = await CodexLocalRetrieval.Server.ArchiveRemoteCommands.CaptureWorkspaceAsync(_archive, command.RootElement, listing);
                    }
                    finally { _syncGate.Release(); }
                    added |= res.ok;
                }
                else if (string.Equals(c.type, "fetchfile", StringComparison.OrdinalIgnoreCase))
                {
                    var transfer = await RemoteUploadTransfer.FetchAndInsertAsync(
                        target,
                        c.uploadId ?? "",
                        c.filename ?? "",
                        c.keep,
                        c.muxName ?? c.sessionName,
                        c.insert,
                        c.intentId,
                        message => LocalMuxdRequestAsync(message, retryStart: false), c.sessionId, c.generationId,
                        relayPort: port);
                    if (transfer.Uncertain)
                    {
                        _commandIntents.Release(c.intentId);
                        continue;
                    }
                    res = (transfer.Ok, transfer.Detail);
                    onPc = transfer.OnPc;
                }
                else if (string.Equals(c.type, "startmux", StringComparison.OrdinalIgnoreCase))
                {
                    res = await StartMuxHeadlessFromIntentAsync(
                        c.muxName ?? c.sessionName ?? "",
                        c.sessionId ?? "",
                        c.tool ?? "",
                        c.intentId,
                        c.takeover,
                        c.launchMode);
                }
                else if (string.Equals(c.type, "mirrorlocal", StringComparison.OrdinalIgnoreCase))
                {
                    res = await MirrorLocalFromIntentAsync(
                        c.muxName ?? c.sessionName ?? "",
                        c.sessionId ?? "",
                        c.tool ?? "",
                        c.pid);
                    added |= res.ok;
                }
                else if (string.Equals(c.type, "startchat", StringComparison.OrdinalIgnoreCase))
                {
                    StartChatPreparationResult outcome;
                    try { outcome = await StartChatHeadlessFromIntentAsync(c); }
                    catch
                    {
                        _commandIntents.Release(c.intentId);
                        continue;
                    }
                    if (outcome.Uncertain)
                    {
                        _commandIntents.Release(c.intentId);
                        continue;
                    }
                    res = (outcome.Ok, outcome.Detail);
                    added |= res.ok;
                }
                else if (string.Equals(c.type, "reclaim", StringComparison.OrdinalIgnoreCase))
                {
                    using var command = JsonDocument.Parse(JsonSerializer.Serialize(c));
                    var root = command.RootElement;
                    if (!root.TryGetProperty("confirmed", out var confirmed) || confirmed.ValueKind != JsonValueKind.True)
                    {
                        res = (false, "explicit cleanup confirmation required");
                    }
                    else
                    {
                        ReclaimOperationResult outcome;
                        try
                        {
                            await _syncGate.WaitAsync();
                            try
                            {
                                outcome = await _archive.ExecuteReclaimOperationAsync(c.intentId,
                                    c.sessionId ?? "", c.tool ?? "",
                                    root.TryGetProperty("expectedRevision", out var revision) && revision.ValueKind == JsonValueKind.String
                                        ? revision.GetString() ?? "" : "",
                                    () => LocalMuxdRequestAsync(new { t = "ls" }, retryStart: false),
                                    async (name, id, generation) =>
                                    {
                                        using var reply = JsonDocument.Parse(await LocalMuxdRequestAsync(new
                                        {
                                            t = "kill", s = name, sessionId = id, generationId = generation
                                        }, retryStart: false));
                                        var result = reply.RootElement;
                                        var removed = result.TryGetProperty("t", out var type) && type.GetString() == "killed"
                                            && result.TryGetProperty("s", out var returnedName) && returnedName.GetString() == name;
                                        return (removed, removed ? "fenced mux owner removed" : "mux teardown was not confirmed");
                                    });
                            }
                            finally { _syncGate.Release(); }
                        }
                        catch
                        {
                            _commandIntents.Release(c.intentId);
                            continue;
                        }
                        var reply = ReclaimCommandOutcome.Reply(outcome.Status);
                        if (!reply.Acknowledge)
                        {
                            _commandIntents.Release(c.intentId);
                            continue;
                        }
                        res = (reply.Ok, outcome.Detail);
                        added |= res.ok;
                    }
                }
                else if (string.Equals(c.type, "cleartabhistory", StringComparison.OrdinalIgnoreCase))
                {
                    int n;
                    await _syncGate.WaitAsync();
                    try { n = await _archive.ClearMuxTabHistoryAsync(c.muxName); }
                    finally { _syncGate.Release(); }
                    res = (true, n > 0 ? $"cleared session history for {n} tab(s)" : "no tab history to clear");
                    added |= n > 0;   // trigger a fast re-push so the web reflects the cleared history
                }
                else if (string.Equals(c.type, "settabcolor", StringComparison.OrdinalIgnoreCase))
                {
                    await _syncGate.WaitAsync();
                    try { await _archive.SetTabColorAsync(c.muxName ?? c.sessionName ?? "", c.title); }
                    finally { _syncGate.Release(); }
                    res = (true, "tab color set");
                    added = true;   // re-push so the web re-tints
                }
                else res = (false, "unknown command");
                if (admission == RemoteCommandAdmission.Execute) _commandIntents.Record(c.intentId, res.ok, res.detail);
                var resultId = res.ok && (c.type is "deckcreate" or "collectioncreate") ? res.detail : null;
                // The relay's redelivery/reconcile decision rides on these two flags: an uncertain outcome
                // must be reconciled against the authoritative owner before any retry, and a start-chat
                // whose launch succeeded but whose filing is pending must be retried, not re-launched.
                var retryable = RemoteCommandProtocol.IsPendingStartChatFiling(c.type, res);
                var uncertain = RemoteCommandProtocol.IsUncertainOutcome(res);
                var ackJson = JsonSerializer.Serialize(new { leaseToken = c.leaseToken, ok = res.ok, detail = res.detail, resultId, onPc, uncertain, retryable });
                await AckCommandAsync(target, port, c.id, ackJson);
            }
            if (killed || renamed || added)
            {
                await _syncGate.WaitAsync();
                try { RenderSelectedSessionPane(); }
                finally { _syncGate.Release(); }
                await Task.Delay(300);
                await PushProjectsAsync();
            }
        }
        catch (Exception ex) { Diag.Log("PollCommands failed: " + ex.Message); }
        finally
        {
            _cmdPolling = false;
            // Every poll above cost a full ssh handshake, and on an idle PC almost all of them found nothing.
            // Re-cadence from what this poll actually saw: a command keeps the loop snappy, a quiet stretch
            // lets it coast. In the finally so the early "nothing to do" returns are counted as the empty
            // polls they are, rather than leaving the interval wherever it happened to be.
            ApplyCommandPollInterval(sawWork ? _cmdBackoff.OnCommandsReceived() : _cmdBackoff.OnEmptyPoll());
        }
    }

    // DispatcherTimer.Interval only takes effect from the next scheduled tick, so this is safe to call on
    // every poll; when the cadence is unchanged (the common case) we leave the timer completely alone.
    private void ApplyCommandPollInterval(TimeSpan interval)
    {
        if (_cmdTimer is null || _cmdTimer.Interval == interval) return;
        _cmdTimer.Interval = interval;
        Diag.Log($"Command poll cadence -> {interval.TotalSeconds:0.#}s (empty polls: {_cmdBackoff.ConsecutiveEmpty})");
    }

    // transcriptfetch — an archive.read for ONE explicitly named chat. The relay has already verified
    // the signed client principal envelope and that principal's current membership of the resource;
    // what this side enforces is the rest of the fence: the id must be opaque, the leased command must
    // carry a scoped bridge credential and a bounded fetch TTL, and we ship the clean transcript in
    // capped pages. Never a bulk mirror of history — one id, one chat, one bounded window.
    //
    // The pages go to the relay's own store over our owner-only ssh; the ack carries only a count,
    // because the relay discards app-supplied ack detail (server.js:1491-1497).
    private async Task<(bool ok, string detail)> PushTranscriptPagesAsync(string target, int port, AppCommand c)
    {
        var sessionId = (c.sessionId ?? "").Trim();
        var admission = TranscriptFetchProjection.AdmitFetch(sessionId, c.id, c.bridgeToken, c.ttlMs);
        if (!admission.Allowed) return (false, admission.Reason);

        var deadline = Stopwatch.StartNew();
        using var captureDeadline = new CancellationTokenSource(c.ttlMs);
        var redact = TranscriptFetchProjection.RedactReadsEnabled();
        IReadOnlyList<TranscriptFetchProjection.TranscriptPage> pages;
        try
        {
            await _syncGate.WaitAsync(captureDeadline.Token);
            try
            {
                var session = _archive.ResolveSessionByIdOrAlias(sessionId, c.tool);
                if (session is null) return (false, "chat not in this app's archive");
                var messages = await _archive.ExtractReaderMessagesAsync(session, "all", captureDeadline.Token);
                pages = TranscriptFetchProjection.BuildPages(sessionId, c.id, messages, redact);
            }
            finally { _syncGate.Release(); }
        }
        catch (OperationCanceledException) { return (false, "transcript fetch authorization expired"); }
        catch { return (false, "transcript fetch failed"); }
        if (pages.Count == 0) return (true, "no readable messages in that chat");

        string remote;
        try { remote = TranscriptFetchProjection.PushCommand(port, sessionId, c.bridgeToken!); }
        catch (ArgumentException ex) { return (false, ex.Message); }

        // The TTL bounds the whole fetch, not each hop: once it lapses we stop pushing rather than
        // keep writing history the requester is no longer entitled to.
        var pushed = 0;
        foreach (var page in pages)
        {
            if (deadline.ElapsedMilliseconds > c.ttlMs)
                return (false, $"transcript fetch TTL lapsed after {pushed}/{pages.Count} page(s)");
            var (code, outText) = await RunSshAsync(target, remote, page.Json);
            if (code != 0) return (false, $"page {page.Page}/{page.Pages} push failed rc={code} {outText.Trim()}");
            pushed++;
        }
        Diag.Log($"Transcript fetch pushed {pushed} page(s) for session={sessionId} redact={redact}");
        return (true, $"pushed {pushed} page(s){(redact ? " (redacted)" : "")}");
    }

    private static async Task AckCommandAsync(string target, int port, string commandId, string ackJson)
    {
        if (!RemoteCommandProtocol.IsWellFormedEnvelopeToken(commandId)) return;
        for (var attempt = 1; attempt <= 3; attempt++)
        {
            var result = GuiVerificationFixture.Enabled
                ? await GuiVerificationFixture.SendAsync($"/api/app-commands/{commandId}/ack", ackJson)
                : await RunSshAsync(
                target,
                $"h=\"$HOME/.config/mux/command-bridge.header\"; [ -f \"$h\" ] && [ ! -L \"$h\" ] && [ -s \"$h\" ] && [ -r \"$h\" ] && [ $(stat -c %u -- \"$h\") -eq $(id -u) ] || exit 77; p=$(stat -c %A -- \"$h\") || exit 77; case $p in ?r??------) ;; *) exit 77;; esac; curl --fail --silent --show-error -X POST http://127.0.0.1:{port}/api/app-commands/{commandId}/ack -H 'Content-Type: application/json' --header \"@$h\" --data-binary @-",
                ackJson);
            if (result.code == 0 && RemoteCommandProtocol.AckSucceeded(result.outText)) return;
            if (attempt < 3) await Task.Delay(attempt * 500);
        }
        Diag.Log($"Remote command acknowledgement remained unconfirmed: id={commandId}");
    }

    private sealed class AppCommand
    {
        public string id { get; set; } = "";
        public string intentId { get; set; } = "";
        public string leaseToken { get; set; } = "";
        public string type { get; set; } = "";
        public string replayPolicy { get; set; } = "";
        public string? sessionId { get; set; }
        public string? tool { get; set; }
        public int pid { get; set; }
        public string? generationId { get; set; }
        public string? uploadId { get; set; }
        public string? filename { get; set; }
        public string? title { get; set; }
        public bool keep { get; set; }
        public string? muxName { get; set; }
        public string? sessionName { get; set; }
        public string? insert { get; set; }
        public string? collection { get; set; }
        public string? collectionId { get; set; }
        public string? deckId { get; set; }
        public string? deck { get; set; }
        public string? deckName { get; set; }
        public string? checkpointId { get; set; }
        public string? checkpointRevision { get; set; }
        public string? collectionRevision { get; set; }
        public string? workspaceId { get; set; }
        public string? subfolder { get; set; }
        public string? phrase { get; set; }
        public string? launchMode { get; set; }
        public string? handoffFromId { get; set; }
        public bool takeover { get; set; }
        [System.Text.Json.Serialization.JsonExtensionData]
        public Dictionary<string, JsonElement>? archiveFields { get; set; }

        // transcriptfetch only: the relay mints a scoped, short-lived credential when it queues the
        // command and bounds the fetch with a TTL. Neither is stored in AppSettings — the app holds
        // no standing authority to write transcript history, only what a single lease grants it.
        public string? bridgeToken { get; set; }
        public int ttlMs { get; set; }
    }

    private async Task<StartChatPreparationResult> StartChatHeadlessFromIntentAsync(AppCommand command)
    {
        var request = new StartChatPreparationRequest(command.intentId,
            command.muxName ?? command.sessionName ?? "", command.deckId ?? "",
            command.tool ?? "", command.workspaceId ?? "", command.subfolder ?? "",
            command.checkpointId ?? "", command.checkpointRevision ?? "",
            command.collectionId ?? "", command.collectionRevision ?? "",
            command.collection ?? "", command.title ?? "", command.phrase ?? "",
            command.launchMode ?? ArchiveService.NativeLaunchMode, command.handoffFromId ?? "");
        async Task<StartChatPreparationResult> Prepare()
        {
            await _syncGate.WaitAsync();
            try { return await _archive.PrepareStartChatAsync(request); }
            finally { _syncGate.Release(); }
        }
        async Task<StartChatPreparationResult> Finalize(bool ok, string detail, string generation)
        {
            await _syncGate.WaitAsync();
            try
            {
                return ok ? await _archive.MarkStartChatAppliedAsync(request, detail, generation)
                    : await _archive.MarkStartChatFailedAsync(request, detail);
            }
            finally { _syncGate.Release(); }
        }
        var result = await StartChatCoordinator.ExecuteAsync(request, Prepare, Finalize, frame => LocalMuxdRequestAsync(frame));
        if (result.Ok && !result.Replay && result.Launch is { PendingIntentId.Length: > 0 } launch)
            PollFileNewChatAsync(launch.PendingIntentId, command.collection ?? "", launch.Tool);
        return result;
    }

    private static bool TryResolveStartSubfolder(
        string baseDirectory,
        string subfolder,
        out string workingDirectory,
        out string detail)
    {
        workingDirectory = baseDirectory;
        detail = "";
        if (subfolder.Length == 0) return true;
        if (subfolder is "." or ".."
            || subfolder.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0
            || subfolder.Contains(Path.DirectorySeparatorChar)
            || subfolder.Contains(Path.AltDirectorySeparatorChar)
            || Path.IsPathRooted(subfolder))
        {
            detail = "the new subfolder must be one valid folder name";
            return false;
        }
        try
        {
            workingDirectory = Path.Combine(baseDirectory, subfolder);
            Directory.CreateDirectory(workingDirectory);
            return true;
        }
        catch (Exception ex)
        {
            detail = "could not create the selected subfolder: " + ex.Message;
            return false;
        }
    }

    private async Task<(bool ok, string detail)> StartMuxHeadlessFromIntentAsync(
        string name,
        string sessionId,
        string tool,
        string intentId,
        bool takeover = false,
        string? launchMode = null)
    {
        name = (name ?? "").Trim();
        if (string.IsNullOrEmpty(name)) return (false, "missing mux session name");
        var entered = await TryEnterMuxStartGateAsync(name, MuxStartGateTimeout);
        if (!entered.entered || entered.gate is null)
            return (false, "another mux start for " + name + " is still in progress; retry shortly");
        try
        {
            return await StartMuxHeadlessFromIntentLockedAsync(
                name, sessionId, tool, intentId, takeover, launchMode);
        }
        finally
        {
            ExitMuxStartGate(name, entered.gate);
        }
    }

    private async Task<(bool ok, string detail)> StartMuxHeadlessFromIntentLockedAsync(
        string name,
        string sessionId,
        string tool,
        string intentId,
        bool takeover = false,
        string? launchMode = null)
    {
        if (!_archive.TryBuildRemoteMuxLaunch(
                sessionId,
                tool,
                out var launch,
                out var detail,
                launchMode: launchMode)
            || launch is null)
        {
            RecordSessionEvent(
                string.IsNullOrWhiteSpace(sessionId) ? null : _archive.ResolveSessionByIdOrAlias(sessionId, tool),
                "mux.refused.remote-command",
                detail,
                "warn",
                details: new Dictionary<string, string>
                {
                    ["muxName"] = name,
                    ["requestedSessionId"] = sessionId ?? ""
                });
            return (false, detail);
        }
        var session = _archive.ResolveSessionByIdOrAlias(launch.SessionId, launch.Tool);
        var gatewayMode = string.Equals(launchMode, ArchiveService.GatewayLaunchMode, StringComparison.OrdinalIgnoreCase);
        if (!takeover)
        {
            // A live muxd session is already the single writer for this chat. Starting another create
            // would double-open it (and resume into the same transcript); attach/focus the existing
            // PC-local session instead. Gateway resumes always surface the local Gateway terminal.
            var localState = await LocalMuxdSessionStateAsync(name, launch.SessionId, launch.Aliases);
            if (localState == LocalMuxIdentity.Unavailable)
            {
                var unavailable = "could not verify local muxd ownership for mux session name " + name + "; retry shortly";
                RecordSessionEvent(
                    session,
                    "mux.refused.local-scan",
                    unavailable,
                    "warn",
                    details: new Dictionary<string, string>
                    {
                        ["muxName"] = name,
                        ["sessionId"] = launch.SessionId
                    });
                return (false, unavailable);
            }
            if (localState == LocalMuxIdentity.Unverifiable)
            {
                var unverifiable = "mux session name " + name + " is live but its chat identity could not be verified; retry shortly";
                RecordSessionEvent(
                    session,
                    "mux.refused.unverifiable-identity",
                    unverifiable,
                    "warn",
                    details: new Dictionary<string, string>
                    {
                        ["muxName"] = name,
                        ["sessionId"] = launch.SessionId
                    });
                return (false, unverifiable);
            }
            if (localState == LocalMuxIdentity.Mismatch)
            {
                var mismatch = "mux session name " + name + " is live for a different chat identity";
                RecordSessionEvent(
                    session,
                    "mux.refused.live-identity",
                    mismatch,
                    "warn",
                    details: new Dictionary<string, string>
                    {
                        ["muxName"] = name,
                        ["sessionId"] = launch.SessionId
                    });
                return (false, mismatch);
            }
            if (localState == LocalMuxIdentity.Live)
            {
                var opened = gatewayMode ? OpenLocalMuxAttach(name) : (ok: false, detail: "");
                var detail = gatewayMode
                    ? (opened.ok
                        ? "already live on the PC as " + name + "; opened the local Gateway terminal"
                        : "already live on the PC as " + name +
                          "; local attach failed, so open it with mux " + name + " (" + opened.detail + ")")
                    : "already live on the PC as " + name + "; reused without starting a second writer";
                RecordSessionEvent(
                    session,
                    "mux.already.live",
                    detail,
                    gatewayMode && !opened.ok ? "warn" : "info",
                    details: new Dictionary<string, string>
                    {
                        ["muxName"] = name,
                        ["launchMode"] = launchMode ?? "",
                        ["attachOpened"] = opened.ok.ToString()
                    });
                return (true, detail);
            }
        }
        if (takeover)
        {
            var transferred = await CodexLocalRetrieval.Core.Remote.MuxIdentityTransfer.ExecuteAsync(
                name,
                launch.SessionId,
                launch.Aliases,
                message => LocalMuxdRequestAsync(message));
            if (!transferred.Ok)
            {
                RecordSessionEvent(
                    session,
                    "mux.refused.takeover",
                    transferred.Detail,
                    "warn",
                    details: new Dictionary<string, string>
                    {
                        ["muxName"] = name,
                        ["sessionId"] = launch.SessionId
                    });
                return (false, transferred.Detail);
            }
            // [F#5] verified kill -> clear any tied retained native claim before asking muxd to create.
            if (transferred.ExitedPids.Count > 0)
                ClearClaimsAfterVerifiedKill(session, launch.SessionId, launch.Aliases, transferred.ExitedPids, name);
        }
        var created = await StartMuxHeadlessCommandFromIntentAsync(
            new SessionLaunchRequest(
                launch.SessionId,
                launch.Aliases,
                launch.Tool,
                launch.LaunchMode,
                $"{launch.LaunchMode} headless mux start ({name})",
                "mux.refused.claim",
                "mux.started.remote-command",
                "mux.failed",
                session?.DisplayTitle,
                session?.Workspace,
                new Dictionary<string, string> { ["muxName"] = name }),
            name,
            launch.Command,
            launch.SessionId,
            launch.Aliases,
            intentId,
            relaunch: takeover);
        RecordSessionEvent(
            session,
            created.ok ? "mux.started.remote-command" : "mux.refused.remote-command",
            created.ok ? "Started PC-local mux session from remote command." : created.detail,
            created.ok ? "info" : "warn",
            details: new Dictionary<string, string>
            {
                ["muxName"] = name,
                ["sessionId"] = launch.SessionId
            });
        if (!created.ok) return created;
        if (gatewayMode)
        {
            var opened = OpenLocalMuxAttach(name);
            var detail = opened.ok
                ? "started PC-local Gateway mux session: " + name + "; opened the local terminal"
                : "started PC-local Gateway mux session: " + name + "; local attach failed, run mux " + name + " (" + opened.detail + ")";
            RecordSessionEvent(
                session,
                "mux.started.local",
                detail,
                opened.ok ? "info" : "warn",
                details: new Dictionary<string, string>
                {
                    ["muxName"] = name,
                    ["launchMode"] = launchMode ?? "",
                    ["attachOpened"] = opened.ok.ToString()
                });
            return (true, detail);
        }
        return (true, "started PC-local mux session: " + name);
    }

    private async Task<(bool ok, string detail)> MirrorLocalFromIntentAsync(
        string name,
        string sessionId,
        string tool,
        int pid)
    {
        name = (name ?? "").Trim();
        if (string.IsNullOrWhiteSpace(name)) return (false, "missing mux session name");
        if (!_archive.TryBuildRemoteMuxLaunch(sessionId, tool, out var launch, out var detail) || launch is null)
            return (false, detail);

        var entered = await TryEnterMuxStartGateAsync(name, MuxStartGateTimeout);
        if (!entered.entered || entered.gate is null)
            return (false, "another mux operation for " + name + " is still in progress; retry shortly");
        try
        {
            var result = await AdoptedMuxLauncher.MirrorAsync(
                new AdoptedMuxLauncher.Request(
                    name,
                    pid,
                    launch.SessionId,
                    launch.Aliases,
                    launch.Tool.ToLowerInvariant(),
                    launch.Command,
                    launch.Workspace),
                message => LocalMuxdRequestAsync(message),
                Diag.Log);
            var session = _archive.ResolveSessionByIdOrAlias(launch.SessionId, launch.Tool);
            RecordSessionEvent(
                session,
                result.Ok ? "mux.mirror.started" : "mux.mirror.refused",
                result.Detail,
                result.Ok ? "info" : "warn",
                details: new Dictionary<string, string>
                {
                    ["muxName"] = name,
                    ["pid"] = pid.ToString(),
                });
            if (!result.Ok) return (false, result.Detail);

            _archive.SetTabKind(name, "adopted-local", "#38bdf8");
            try
            {
                await _archive.SaveAsync();
                await PushProjectsAsync();
            }
            catch (Exception ex)
            {
                Diag.Log("Adopted mux metadata persistence failed: " + ex.Message);
            }
            return (true, result.Detail);
        }
        finally
        {
            ExitMuxStartGate(name, entered.gate);
        }
    }

    private async Task<(bool ok, string detail)> StartMuxHeadlessCommandFromIntentAsync(
        SessionLaunchRequest request,
        string name,
        string command,
        string? sessionId,
        IEnumerable<string>? aliases,
        string intentId,
        bool relaunch = false)
    {
        // muxd owns reservation for mux-hosted writers. Its create_intent lock and claim system
        // serialize this request; the native governor must not pre-claim the shared claim root.
        var created = await CreateLocalMuxdSessionAsync(
            name,
            command,
            sessionId,
            aliases,
            intentId: intentId,
            relaunch: relaunch,
            allowLocalIntentMint: false);
        return created.ok ? (true, "started PC-local mux session: " + name) : created;
    }

    private async Task<CodexLocalRetrieval.Core.Models.AgentCommandResult> HandleMirrorLocalAsync(
        CodexLocalRetrieval.Core.Models.AgentCommand command)
    {
        if (command.pid <= 0)
            return new CodexLocalRetrieval.Core.Models.AgentCommandResult(
                false,
                "mirrorlocal needs the live Claude/Codex process pid.");
        CodexLocalRetrieval.Core.Models.ArchiveSession? session = null;
        try { session = await _archive.ResolveOrIndexTargetAsync(command); } catch { }
        if (session is null)
            return new CodexLocalRetrieval.Core.Models.AgentCommandResult(
                false,
                "couldn't resolve this session; pass id + tool.");
        var name = !string.IsNullOrWhiteSpace(command.name)
            ? command.name!.Trim()
            : ArchiveService.MultiplexSessionName(session);
        var result = await MirrorLocalFromIntentAsync(name, session.Id, session.Tool, command.pid);
        return new CodexLocalRetrieval.Core.Models.AgentCommandResult(
            result.ok,
            result.detail,
            ResolvedSessionId: session.Id);
    }

    // /tomux handoff: resolve the caller's own session, stop the local owner, verify the
    // transcript is no longer live, then start muxd as the new owner. Starting mux first creates
    // the double-writer race that loses Claude/Codex rollouts.
    private async Task<CodexLocalRetrieval.Core.Models.AgentCommandResult> HandleToMuxAsync(CodexLocalRetrieval.Core.Models.AgentCommand c)
    {
        CodexLocalRetrieval.Core.Models.ArchiveSession? session = null;
        try { session = await _archive.ResolveOrIndexTargetAsync(c); } catch { }
        if (session is null)
        {
            RecordSessionEvent(
                null,
                "tomux.refused.unresolved",
                "Tomux handoff refused because the caller session could not be resolved.",
                "warn",
                details: new Dictionary<string, string>
                {
                    ["requestedId"] = c.id ?? c.target ?? "",
                    ["requestedTool"] = c.tool ?? ""
                });
            return new CodexLocalRetrieval.Core.Models.AgentCommandResult(false, "couldn't resolve this session — pass id + tool (e.g. $env:CLAUDE_CODE_SESSION_ID).");

        }

        var name = !string.IsNullOrWhiteSpace(c.name) ? c.name!.Trim() : ArchiveService.MultiplexSessionName(session);
        var command = _archive.BuildMultiplexCommand(session);
        if (string.IsNullOrWhiteSpace(command))
        {
            RecordSessionEvent(
                session,
                "tomux.refused.invalid",
                "Tomux handoff refused because this chat has no safe resume command.",
                "warn",
                details: new Dictionary<string, string> { ["muxName"] = name });
            return new CodexLocalRetrieval.Core.Models.AgentCommandResult(false, "no resume command for this session.");
        }

        // Only consult the live scan when the caller gave us no pid. `sessionLive` is initialized
        // because the && short-circuits when a pid IS supplied, leaving the out-param unassigned.
        var sessionLive = false;
        if (c.pid <= 0
            && !CodexLocalRetrieval.Core.Remote.RunningSessions.TryIsSessionLive(
                session.Id,
                session.Aliases,
                out sessionLive,
                out var liveDetail))
        {
            RecordSessionEvent(
                session,
                "tomux.refused.live-scan",
                liveDetail,
                "warn",
                details: new Dictionary<string, string> { ["muxName"] = name });
            return new CodexLocalRetrieval.Core.Models.AgentCommandResult(false,
                "couldn't verify whether this chat is already live: " + liveDetail,
                ResolvedSessionId: session.Id);
        }

        if (c.pid <= 0 && sessionLive)
        {
            RecordSessionEvent(
                session,
                "tomux.refused.missing-pid",
                "Tomux handoff refused because the live caller did not provide a host pid.",
                "warn",
                details: new Dictionary<string, string> { ["muxName"] = name });
            return new CodexLocalRetrieval.Core.Models.AgentCommandResult(false,
                "this chat is live but /tomux did not provide a host pid; refusing to start a second writer.",
                ResolvedSessionId: session.Id);
        }

        var transferred = await CodexLocalRetrieval.Core.Remote.MuxIdentityTransfer.ExecuteAsync(
            name,
            session.Id,
            session.Aliases,
            message => LocalMuxdRequestAsync(message));
        if (!transferred.Ok)
        {
            RecordSessionEvent(
                session,
                "tomux.refused.consolidation",
                transferred.Detail,
                "warn",
                details: new Dictionary<string, string> { ["muxName"] = name });
            return new CodexLocalRetrieval.Core.Models.AgentCommandResult(false,
                "couldn't consolidate the existing mux tab for this chat: " + transferred.Detail,
                ResolvedSessionId: session.Id);
        }

        // [F#5] The transfer stopped the local caller and watched it exit. That is the tier-2 evidence that lets
        // the previous launch's retained claim go, so the governed create below is not refused by our own
        // reservation from two minutes ago. The pid-handoff logic above is untouched.
        if (transferred.ExitedPids.Count > 0)
            ClearClaimsAfterVerifiedKill(session, session.Id, session.Aliases, transferred.ExitedPids, name);

        var created = transferred.AlreadyOwned
            ? (ok: true, detail: "mux session already owns this identity")
            : await CreateLocalMuxdSessionAsync(
                name,
                command,
                session.Id,
                session.Aliases); // muxd is the sole reservation authority for this mux-hosted writer.
        if (!created.ok)
        {
            RecordSessionEvent(
                session,
                "tomux.refused.create",
                created.detail,
                "warn",
                details: new Dictionary<string, string> { ["muxName"] = name });
            return new CodexLocalRetrieval.Core.Models.AgentCommandResult(false, "multiplex start failed: " + created.detail);
        }

        _archive.SetTabKind(name, "remote-resumed", "#e879f9");   // default tint so you can tell it's a resumed-remote

        string metadataWarning = "";
        try
        {
            await _archive.SaveAsync();
            await PushProjectsAsync();
        }
        catch (Exception ex)
        {
            metadataWarning = " The mux handoff succeeded, but app metadata synchronization failed.";
            Diag.Log("Tomux metadata persistence FAILED after ownership handoff " + ex);
            RecordSessionEvent(
                session,
                "tomux.completed.metadata-failed",
                ex.Message,
                "error",
                details: new Dictionary<string, string>
                {
                    ["muxName"] = name,
                    ["pid"] = c.pid.ToString()
                });
        }
        RecordSessionEvent(
            session,
            "tomux.completed",
            transferred.AlreadyOwned
                ? "Tomux request was already satisfied by the existing mux owner."
                : "Tomux handoff completed: local owner stopped and mux became the owner.",
            details: new Dictionary<string, string>
            {
                ["muxName"] = name,
                ["pid"] = c.pid.ToString()
            });
        return new CodexLocalRetrieval.Core.Models.AgentCommandResult(true,
            transferred.AlreadyOwned
                ? $"Already running in multiplex as '{name}'; the existing mux owner was preserved.{metadataWarning}"
                : $"Handed off to multiplex as '{name}' (resumed-remote); local session stopped. Open the multiplex site to drive it.{metadataWarning}",
            ResolvedSessionId: session.Id);
    }

    // Web "Add to collection": file a multiplex session's chat into a (new or existing) collection. The web
    // only allows this while the app is live (the app OWNS collections, so this can't drift out of sync). We
    // resolve the mux session name back to its ArchiveSession, then reuse the tested AddToCollectionAsync and
    // re-push the projection so the web reflects it.
    private async Task<(bool ok, string detail)> AddSessionToCollectionAsync(string muxName, string collection, string collectionId = "", string deckId = "", string deckName = "", string tool = "", string sessionId = "")
    {
        muxName = (muxName ?? "").Trim(); collection = (collection ?? "").Trim(); collectionId = (collectionId ?? "").Trim();
        deckId = (deckId ?? "").Trim(); deckName = (deckName ?? "").Trim(); sessionId = (sessionId ?? "").Trim();
        if (string.IsNullOrEmpty(muxName) || (string.IsNullOrEmpty(collection) && string.IsNullOrEmpty(collectionId))) return (false, "missing session or collection");
        ArchiveSession? session = null;
        // Prefer the resolved REAL chat id (the mux-tab resolver linked this shell tab to its live agent chat)
        // so a shell-launched tab files its actual, relaunchable chat rather than a name-only placeholder.
        if (!string.IsNullOrEmpty(sessionId))
            session = _archive.Store.Sessions.Values.FirstOrDefault(s =>
                string.Equals(s.Id, sessionId, StringComparison.OrdinalIgnoreCase) ||
                s.Aliases.Any(a => string.Equals(a, sessionId, StringComparison.OrdinalIgnoreCase)));
        if (session is null)
            foreach (var s in _archive.Store.Sessions.Values)
                if (string.Equals(ArchiveService.MultiplexSessionName(s), muxName, StringComparison.OrdinalIgnoreCase)) { session = s; break; }
        // Still nothing (an un-linkable shell) → a named placeholder so "add ALL tabs" still captures it.
        if (session is null) session = _archive.EnsureMuxTabPlaceholder(muxName, tool);
        try
        {
            if (!string.IsNullOrEmpty(collectionId) && _archive.Store.Collections.ContainsKey(collectionId))
            {
                await _archive.AddToCollectionByIdAsync(session, collectionId);
                var existing = _archive.Store.Collections[collectionId];
                return (true, "added to " + existing.Name);
            }
            var resolvedDeck = _archive.ResolveDeckId(deckId);
            if (string.IsNullOrWhiteSpace(deckId) && !string.IsNullOrWhiteSpace(deckName))
            {
                var existingDeck = _archive.Decks.FirstOrDefault(d => string.Equals(d.Name, deckName, StringComparison.OrdinalIgnoreCase));
                resolvedDeck = existingDeck?.Id ?? (await _archive.CreateDeckAsync(deckName)).Id;
            }
            else if (!string.IsNullOrWhiteSpace(deckId) && !_archive.Decks.Any(d => string.Equals(d.Id, deckId, StringComparison.OrdinalIgnoreCase)))
            {
                return (false, "unknown deck: " + deckId);
            }
            await _archive.AddToCollectionAsync(session, collection, resolvedDeck);
            var deckLabel = _archive.Decks.FirstOrDefault(d => string.Equals(d.Id, resolvedDeck, StringComparison.OrdinalIgnoreCase))?.Name ?? "Main";
            return (true, "added to " + collection + " on " + deckLabel);
        }
        catch (Exception ex) { return (false, "add failed: " + ex.Message); }
    }

    // SSH hardening so a single stalled connection can NEVER wedge the bridge again (the bug that left
    // _cmdPolling stuck true and the kill/transcript queue undrained for hours):
    //  - BatchMode=yes      never block on a prompt (host-key / password) — key-only, fail fast.
    //  - ConnectTimeout     cap the TCP/handshake wait.
    //  - ServerAlive*       drop a connection that goes silent mid-session (~45s).
    // Plus a HARD wall-clock timeout in C# that tree-kills the process if it overruns, so WaitForExit can
    // never hang forever (and no orphan ssh.exe piles up). `-n` (stdin from /dev/null) is added for calls
    // with no stdin — without it, `ssh host "cmd"` waits forever for EOF on the GUI app's never-closing
    // inherited stdin, which is exactly what hung the poll while the stdin-piped push kept working.
    private const string SshHardenOpts = "-o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3";
    private static readonly TimeSpan SshHardTimeout = TimeSpan.FromSeconds(30);

    // Run ssh with the hardened options + a hard timeout. Returns (exitCode, stdout); -2 = timed out
    // (tree-killed). `timeout` widens the wall clock only for calls held open on purpose (the
    // long-poll lease); everything else keeps the tight default.
    private static async Task<(int code, string outText)> RunSshAsync(string target, string remoteCmd, string? stdin = null, TimeSpan? timeout = null)
    {
        if (GuiVerificationFixture.Enabled) return (-1, "SSH disabled in GUI fixture");
        var hardTimeout = timeout ?? SshHardTimeout;
        try
        {
            var stdinFlag = stdin is null ? "-n " : "";   // -n only when we're NOT feeding stdin
            var psi = new ProcessStartInfo
            {
                FileName = "ssh",
                Arguments = $"{stdinFlag}{SshHardenOpts} {target} \"{remoteCmd}\"",
                UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = stdin is not null,
                RedirectStandardOutput = true, RedirectStandardError = true,
            };
            var result = await ContainedProcessRunner.RunAsync(
                psi,
                hardTimeout,
                stdin,
                maxStdoutChars: 4 * 1024 * 1024,
                maxStderrChars: 64 * 1024);
            if (result.TimedOut)
            {
                Diag.Log($"ssh timed out ({hardTimeout.TotalSeconds:0}s), tree-killed");
                return (-2, "");
            }
            if (result.StdoutTruncated)
            {
                Diag.Log("ssh output exceeded the 4 MiB capture limit");
                return (-3, "");
            }
            return (result.ExitCode, result.Stdout);
        }
        catch (Exception ex) { Diag.Log("RunSsh failed: " + ex.GetType().Name); return (-1, ""); }
    }

    // Run a remote command over our owner-only SSH and capture stdout.
    private static async Task<string> SshCaptureAsync(string target, string remoteCmd)
        => (await RunSshAsync(target, remoteCmd)).outText;

    // Run a remote command and feed JSON on stdin (so quotes/backslashes never touch a shell command line).
    private static async Task SshSendAsync(string target, string remoteCmd, string stdin)
        => await RunSshAsync(target, remoteCmd, stdin);

    private const string MuxdTaskName = "MuxdSessionHost";

    private static async Task<string> LocalMuxdRequestAsync(object message, bool retryStart = true)
    {
        if (GuiVerificationFixture.Enabled) throw new InvalidOperationException("production muxd disabled in GUI fixture");
        try { return await LocalMuxdRequestOnceAsync(message); }
        catch (Exception ex) when (retryStart)
        {
            Diag.Log("muxd local request failed; checking scheduled task: " + ex.Message);
            var task = await EnsureMuxdScheduledTaskRunningAsync();
            if (!task.ok) throw new InvalidOperationException("muxd unavailable; " + task.detail, ex);
            await Task.Delay(1200);
            return await LocalMuxdRequestOnceAsync(message);
        }
    }

    private static async Task<string> LocalMuxdRequestOnceAsync(object message)
    {
        using var ws = new ClientWebSocket();
        using var cts = new System.Threading.CancellationTokenSource(TimeSpan.FromSeconds(5));
        await ws.ConnectAsync(new Uri("ws://127.0.0.1:7699"), cts.Token);

        var bytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(message));
        await ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, cts.Token);

        using var ms = new MemoryStream();
        var buffer = new byte[16 * 1024];
        WebSocketReceiveResult result;
        do
        {
            result = await ws.ReceiveAsync(new ArraySegment<byte>(buffer), cts.Token);
            if (result.MessageType == WebSocketMessageType.Close) break;
            if (ms.Length + result.Count > 4 * 1024 * 1024)
                throw new InvalidDataException("muxd response exceeded the 4 MiB limit");
            ms.Write(buffer, 0, result.Count);
        } while (!result.EndOfMessage);
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    private static async Task<(bool ok, string detail)> EnsureMuxdScheduledTaskRunningAsync()
    {
        var query = await RunProcessCaptureAsync("schtasks", "/Query", "/TN", MuxdTaskName, "/FO", "CSV", "/NH");
        if (query.code != 0)
            return (false, "scheduled task query failed: " + (query.errText + " " + query.outText).Trim());
        await EnsureMuxdScheduledTaskHiddenAsync();
        if (query.outText.Contains("Running", StringComparison.OrdinalIgnoreCase))
            return (true, "scheduled task already running");

        var run = await RunProcessCaptureAsync("schtasks", "/Run", "/TN", MuxdTaskName);
        if (run.code == 0) return (true, "scheduled task started");
        return (false, "scheduled task start failed: " + (run.errText + " " + run.outText).Trim());
    }

    private static async Task EnsureMuxdScheduledTaskHiddenAsync()
    {
        try
        {
            var xml = await RunProcessCaptureAsync("schtasks", "/Query", "/TN", MuxdTaskName, "/XML");
            if (xml.code != 0) return;
            if (!MuxdTaskLaunch.TryGetHiddenPythonAction(xml.outText, File.Exists, out var exe, out var args)) return;
            var taskRun = QuoteTaskArg(exe) + (string.IsNullOrWhiteSpace(args) ? "" : " " + args);
            var change = await RunProcessCaptureAsync("schtasks", "/Change", "/TN", MuxdTaskName, "/TR", taskRun);
            if (change.code != 0)
                Diag.Log("Muxd task hidden-launch update failed: " + (change.errText + " " + change.outText).Trim());
        }
        catch (Exception ex) { Diag.Log("Muxd task hidden-launch check failed: " + ex.Message); }
    }

    private static string QuoteTaskArg(string value)
        => "\"" + (value ?? "").Replace("\"", "\\\"") + "\"";

    private static async Task<(int code, string outText, string errText)> RunProcessCaptureAsync(string file, params string[] args)
    {
        try
        {
            var psi = new ProcessStartInfo { FileName = file, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true };
            foreach (var a in args) psi.ArgumentList.Add(a);
            var result = await ContainedProcessRunner.RunAsync(
                psi,
                TimeSpan.FromSeconds(6),
                maxStdoutChars: 1024 * 1024,
                maxStderrChars: 64 * 1024);
            if (result.TimedOut)
                return (-2, "", "process timed out");
            if (result.StdoutTruncated || result.StderrTruncated)
                return (-3, "", "process output exceeded the capture limit");
            return (result.ExitCode, result.Stdout, result.Stderr);
        }
        catch (Exception ex) { return (-1, "", ex.Message); }
    }

    private static async Task<LocalMuxIdentity> LocalMuxdSessionStateAsync(
        string name,
        string? expectedSessionId = null,
        IEnumerable<string>? expectedAliases = null)
    {
        try
        {
            var text = await LocalMuxdRequestAsync(new { t = "ls" });
            return LocalMuxIdentityParser.Classify(text, name, expectedSessionId, expectedAliases);
        }
        catch { return LocalMuxIdentity.Unavailable; }
    }

    private static async Task<bool> LocalMuxdSessionAliveAsync(string name)
        => await LocalMuxdSessionStateAsync(name) == LocalMuxIdentity.Live;

    // [F#5]. An app-launched session retains its claim for ~2 minutes, so once the handoff paths above are
    // governed, a /tomux or a kill-and-takeover inside that window would be refused by the PREVIOUS launch's own
    // leftover reservation — turning a working flow into a two-minute wait. A kill we verified by identity is
    // exactly the tier-2 evidence the reclaim tiers accept, so the tied claim is cleared through that same
    // mechanism. Nothing here force-clears a claim no verified kill is tied to.
    private static void ClearClaimsAfterVerifiedKill(
        ArchiveSession? session,
        string? sessionId,
        IEnumerable<string>? aliases,
        IEnumerable<int> verifiedExitedPids,
        string muxName)
    {
        try
        {
            var results = SessionReclaim.ClearClaimsTiedToVerifiedKills(sessionId, aliases, verifiedExitedPids);
            foreach (var result in results)
            {
                if (result.Outcome == ReclaimClearOutcome.Cleared)
                    RecordSessionEvent(
                        session,
                        "reclaim.claim.cleared",
                        "Cleared the retained launch reservation tied to a verified kill: " + result.Detail,
                        details: new Dictionary<string, string> { ["muxName"] = muxName });
                else if (result.Outcome == ReclaimClearOutcome.LaunchInFlight)
                    RecordSessionEvent(
                        session,
                        "reclaim.launch-in-flight",
                        result.Detail,
                        "warn",
                        details: new Dictionary<string, string> { ["muxName"] = muxName });
            }
        }
        catch (Exception ex) { Diag.Log("Tied-claim clear after verified kill failed: " + ex.Message); }
    }

    private async Task<ReclaimMuxResult> KillCanonicalMuxForReclaimAsync(ArchiveSession session, int seq)
    {
        var name = ArchiveService.MultiplexSessionName(session);
        Report(seq, $"Checking mux custody for {name}...");
        return await SessionReclaim.ProbeAndFencedRemoveMuxOwnerAsync(
            new[] { session.Id }.Concat(session.Aliases).ToArray(),
            name,
            () => LocalMuxdRequestAsync(new { t = "ls" }, retryStart: false),
            DeleteLocalMuxdSessionAsync);
    }

    // Reclaim's stale-mux-custody step. A Current pointer is pruned ONLY when muxd itself confirms the tab is
    // gone; if muxd can't be asked, or its liveness listing is malformed, nothing is pruned.
    private IReadOnlyList<string> PruneMuxCustodyForReclaim(IReadOnlyList<string> candidateIds)
    {
        string? listing = null;
        try { listing = LocalMuxdRequestAsync(new { t = "ls" }, retryStart: false).GetAwaiter().GetResult(); }
        catch { }

        var pruned = SessionReclaim.PruneStaleMuxCurrentFromListing(
            _archive.Store.MuxTabHistory, candidateIds, listing);

        if (pruned.Count > 0)
        {
            try { _archive.SaveAsync().GetAwaiter().GetResult(); }
            catch (Exception ex) { Diag.Log("Mux custody prune could not be persisted: " + ex.Message); }
        }
        return pruned;
    }

    private async Task<(bool ok, string detail)> CreateLocalMuxdSessionAsync(
        string name,
        string command,
        string? sessionId = null,
        IEnumerable<string>? aliases = null,
        string? intentId = null,
        bool relaunch = false,
        bool allowLocalIntentMint = true)
    {
        // A freshly minted intent is only honest for a start this GUI originated. Minting one for a POLLED
        // command would hand muxd a brand-new intent on every redelivery, defeating its dedup — so a remote
        // start with no intent is refused here as well as at the poller's envelope gate.
        if (!allowLocalIntentMint && !RemoteCommandProtocol.IsWellFormedEnvelopeToken(intentId))
            return (false, "remote mux start refused: the command carried no usable intent id");
        try
        {
            var cap = await EnsureLocalMuxdCapabilityAsync(allowLocalIntentMint ? "create" : "resumeOnly");
            if (!cap.ok) return cap;
            var canonicalId = (sessionId ?? "").Trim();
            if (string.IsNullOrWhiteSpace(canonicalId))
                canonicalId = ArchiveService.ParseResumedSessionId(command) ?? "";
            var identityAliases = (aliases ?? Array.Empty<string>())
                .Where(a => !string.IsNullOrWhiteSpace(a)
                            && !string.Equals(a, canonicalId, StringComparison.OrdinalIgnoreCase))
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .ToArray();
            var text = await LocalMuxdRequestAsync(new
            {
                t = "create",
                s = name,
                cmd = command,
                cols = 140,
                rows = 40,
                sessionId = canonicalId,
                aliases = identityAliases,
                identityPending = string.IsNullOrWhiteSpace(canonicalId),
                relaunch,
                resumeOnly = !allowLocalIntentMint,
                intentId = string.IsNullOrWhiteSpace(intentId)
                    ? RemoteCommandProtocol.NewIntent("local-create")
                    : intentId
            });
            using var doc = JsonDocument.Parse(text);
            if (doc.RootElement.TryGetProperty("t", out var t) && t.GetString() == "err")
            {
                var detail = doc.RootElement.TryGetProperty("m", out var m) ? m.GetString() ?? "muxd error" : "muxd error";
                return (false, detail);
            }
            if (doc.RootElement.TryGetProperty("t", out t) && t.GetString() == "created")
            {
                var reply = doc.RootElement;
                if (!reply.TryGetProperty("s", out var returnedName) || returnedName.GetString() != name
                    || !reply.TryGetProperty("generationId", out var generation) || string.IsNullOrWhiteSpace(generation.GetString()))
                    return (false, "mux create response did not identify the requested generation");
                using var listing = JsonDocument.Parse(await LocalMuxdRequestAsync(new { t = "ls" }, retryStart: false));
                if (!listing.RootElement.TryGetProperty("list", out var rows) || rows.ValueKind != JsonValueKind.Array
                    || !rows.EnumerateArray().Any(row => row.TryGetProperty("name", out var rowName) && rowName.GetString() == name
                        && row.TryGetProperty("generationId", out var rowGeneration) && rowGeneration.GetString() == generation.GetString()
                        && row.TryGetProperty("sessionId", out var rowId) && rowId.GetString() == canonicalId
                        && row.TryGetProperty("alive", out var alive) && alive.ValueKind == JsonValueKind.True))
                    return (false, "mux create could not verify the exact live chat generation");
                RecordMuxSessionOwner(canonicalId, identityAliases, name);
                return (true, text);
            }
            return (false, "unexpected muxd create response: " + Trim(text, 160));
        }
        catch (Exception ex) { return (false, ex.Message); }
    }

    private static async Task<(bool ok, string detail)> EnsureLocalMuxdCapabilityAsync(string cap, bool retryStart = true)
    {
        try
        {
            var text = await LocalMuxdRequestAsync(new { t = "info" }, retryStart);
            using var doc = JsonDocument.Parse(text);
            var root = doc.RootElement;
            if (root.TryGetProperty("t", out var t) && t.GetString() == "err")
            {
                var msg = root.TryGetProperty("m", out var m) ? m.GetString() : null;
                return (false, "running muxd does not advertise protocol info"
                    + (string.IsNullOrWhiteSpace(msg) ? "" : " (" + msg + ")")
                    + "; restart MuxdSessionHost to load the current muxd");
            }
            if (!root.TryGetProperty("t", out t) || t.GetString() != "info")
                return (false, "running muxd returned an unexpected protocol response; restart MuxdSessionHost to load the current muxd");
            if (root.TryGetProperty("caps", out var caps) && caps.ValueKind == JsonValueKind.Array)
            {
                foreach (var c in caps.EnumerateArray())
                    if (string.Equals(c.GetString(), cap, StringComparison.OrdinalIgnoreCase))
                        return (true, "ok");
            }
            var protocol = root.TryGetProperty("protocol", out var p) ? p.ToString() : "?";
            return (false, $"running muxd protocol {protocol} does not advertise '{cap}'; restart MuxdSessionHost to load the current muxd");
        }
        catch (JsonException ex) { return (false, "muxd protocol response was not JSON: " + ex.Message); }
        catch (Exception ex) { return (false, ex.Message); }
    }

    // General UI kill retains the legacy name-only protocol. Reclaim uses the fenced overload below.
    private static async Task<(bool ok, string detail)> DeleteLocalMuxdSessionAsync(string name)
    {
        try
        {
            var cap = await EnsureLocalMuxdCapabilityAsync("kill");
            if (!cap.ok) return cap;
            var text = await LocalMuxdRequestAsync(new { t = "kill", s = name });
            using var doc = JsonDocument.Parse(text);
            if (doc.RootElement.TryGetProperty("t", out var t) && t.GetString() == "killed")
            {
                RunningSessions.InvalidateScanCache();
                return (true, "killed");
            }
            if (doc.RootElement.TryGetProperty("t", out t) && t.GetString() == "err")
                return (false, doc.RootElement.TryGetProperty("m", out var m) ? m.GetString() ?? "muxd error" : "muxd error");
            return (false, "unexpected muxd kill response: " + Trim(text, 160));
        }
        catch (Exception ex) { return (false, ex.Message); }
    }

    private static async Task<(bool ok, string detail)> DeleteLocalMuxdSessionAsync(
        string name, string expectedSessionId, string expectedGenerationId)
    {
        try
        {
            var cap = await EnsureLocalMuxdCapabilityAsync("killFence", retryStart: false);
            if (!cap.ok) return cap;
            var text = await LocalMuxdRequestAsync(new
            {
                t = "kill", s = name,
                sessionId = expectedSessionId,
                generationId = expectedGenerationId,
            }, retryStart: false);
            using var doc = JsonDocument.Parse(text);
            if (doc.RootElement.TryGetProperty("t", out var t) && t.GetString() == "killed")
            {
                RunningSessions.InvalidateScanCache();   // [F#4] the mux session is gone; don't serve the old sweep
                return (true, "killed");
            }
            if (doc.RootElement.TryGetProperty("t", out t) && t.GetString() == "err")
                return (false, doc.RootElement.TryGetProperty("m", out var m) ? m.GetString() ?? "muxd error" : "muxd error");
            return (false, "unexpected muxd kill response: " + Trim(text, 160));
        }
        catch (Exception ex) { return (false, ex.Message); }
    }

}
