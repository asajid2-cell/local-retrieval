# Mux server-side state machines (relay + muxd) — lag investigation inventory

Code: `local-retrieval` at head `3a3bdaa` (branch head/grid-ownership-proof); read-only inventory pass 2026-12-04.
Status note: fix order and 2027-01-02 HAR-40/41/42 status are tracked in `lag-analysis.md`; deployed `muxd.py` sha `2C37CCE8...` matches main `75dd33e`, `MUX_AUTHZ_MODE=audit`, `MUX_INSTRUMENT=1`.
Anchors: **R:n** = `relay/server.js:n`, **M:n** = `muxd/muxd.py:n`, **SM:n** = `relay/screen-model.js:n`, **LC:n** = `relay/lease-conduit.js:n`, **HI:n** = `muxd/host_input_intent.py:n`, **DS** = `relay/durable-state.js`, **MR:n** = `muxd/muxrun.py:n`, **TE** = `app/native/MuxTee/TeeEngine.cs` (peer, only sampled).
Notes: `relay/model_state.cjs` is NOT a state machine (a 20-line Playwright probe script). `muxd/ops/*.ps1` are lifecycle scripts, not protocol. The ring buffer lives only in muxd; the relay holds no ring (only the headless-xterm screen model).

**Machines found (19).** Beyond your list I found: M3 scrollback seed/positional-cut/stale-strike machine, M7 output fan-out + drop window, M8 watch-interest handshake, M10 muxd serial relay-link dispatch loop (not a state machine in the code, but it is the main serializer), M11 owner link + session lifecycle, M13 relay size arbitration, M16 muxd global state lock + durable manifest, M17 request/reply correlation maps, M18 rename-intent journal, M19 adjacent stores (app-command queue, attention episodes, guardian). Notable negative: the **write-lease conduit (M15) has no muxd counterpart**. Signed-input durable intents (M9b) cost two whole-manifest fsync rewrites each.

---
## M1 Host link (relay `/host` <-> muxd) + hello boundary + liveness
- States: `hostWs` null|ws (R:376); `helloAccepted` per socket (R:3746); `hostProtocol` (R:416); `hostBinarySlots` (R:418); `hostFrame{helloAt,sessionsAt}` (R:438). muxd side: reconnect loop `backoff` (M:6531), candidate list `RELAYS` (M:6534).
- Events: ws upgrade w/ token (R:3733), `hello` (R:3768), `sessions` every 5 s (M:6601-6609; R:3878), close (R:4469); muxd `connect` (M:6538).
- Transitions: down -> [token ok] -> candidate -> `hello` valid -> up (hostWs=ws, hostSessions replaced, slots rebuilt, `resyncAllWatches`, boundary reset for every name if link replaced) (R:3768-3865). Frame before hello -> close 1008 (R:3873). `sessions` frame bad -> close 1008 (R:3881). close -> hostWs=null, hostFrame zeroed, pending kills failed, `sbRequestTimer` cleared, pending creates failed (R:4469-4486). muxd: any failure -> try next candidate immediately; sleep `backoff` 1..15 s only after all fail (M:6947-6951); on connect drain stale outq (M:6549-6560); on a fallback link `lan_return` probes RELAYS[0] every `LAN_RETURN_INTERVAL`=30 s and force-closes (M:6611-6624, M:1294).
- Persistence: none on relay (hostSessions in memory). muxd: manifest (M16).
- Invariants: one host at a time, newest wins (R:376); old socket closed 1000 on replace (R:3818).
- Hazards: (a) liveness = the 5 s `sessions` frame only; stale threshold 15 s (R:437) is consulted by create/kill/rename/principal/waitForHostState (R:667,715,745,756,779) but **not** by the viewer attach/byte path (R:5263-5340 use `hostUp()` only) — a wedged muxd yields silent viewers + State-L banners, no fast-fail. (b) relay pings host every 20 s with no pong tracking (R:4468) — no relay-side dead-link detection. (c) `sendHost` swallows send errors and never checks `bufferedAmount` (R:448) — unbounded relay->muxd buffering if muxd stalls. (d) relay-initiated work is dropped on reconnect: muxd purges its whole outq (incl. `gridAck`/`watchAck` control frames) at connect (M:6549-6560).

## M2 Viewer attach/detach + first-paint (per client)
- States (client flags, R:5312): `sbWait` -> {waiting}, `wentLive`, `stateL` (banner), `repairPending`, `painted`, `dropUntil`, `q/qBytes/qMark`, timers `sbTimer`,`watchAckTimer`,`dropTimer`,`ka`. Terminal paint states: S snapshot (R:4777), L banner (R:4794), B blank (R:4812), V wait-for-resync (R:5338-5372).
- Events: ws connect+auth (R:5263), `i/I/L/v/r/h/R/P/s` messages, `resync`, `sb` reply, `watchAck`, timers, ws close.
- Transitions: connect -> [owner|native bearer ok] -> [session exists & host alive & protocol ok] -> sbWait + `recompute` -> choose:
  warm model snapshot => S (paintSnapshot) | model blank => B | tee `watchAck` capable and this attach flipped watch => V (wait <=400 ms `WATCH_ACK_WAIT_MS`, R:404, then ask) | else request scrollback + 900 ms `HOST_SB_WAIT_MS` watchdog -> L (R:5343-5406). Live bytes while `sbWait`/`repairPending` buffer into `c.q` (R:4950-4965); `q>2 MB or >4000 entries` -> paintStateL (R:4958). L viewers are repaired when a later reply yields a snapshot (R:4267). close -> `removeViewer` (R:4712).
- Persistence: none (in-memory `sessions` Map R:4617).
- Invariants: banner never sent twice; a viewer is never given a raw byte-log replay, only snapshot or banner (R:4777-4800).
- Hazards: viewer at 900 ms watchdog gets banner even when reply is merely queued behind muxd's serial dispatch loop (M3/M10). `sbTok:++_cid` also bumps the id counter (R:5312, cosmetic). Viewer pings every 25 s with no pong check (R:5449).

## M3 Scrollback request / seed / paint (per session)
- States: `st.sbInFlight/sbRid/sbRequestTimer/sbReqPos/sbReqEpoch` (R:4620, R:5000-5012), `st.seedHold` (null | []) (R:4134), `st.seedTimer/seedSeq`, `boundaryEpochs` (R:4645), `st.strikes`, `st.resyncPending` (R:4418).
- Events: client attach/timeouts; muxd `sb`/`resync`; boundary (hello change, resync, kill, rename) bumps epoch (R:4880).
- Transitions: idle -> request (`sb` frame, max 800000 B, R:5012-5014) -> reply `sb` (R:4022): validate rid; cut selection: truth snapshot (resync:true,pos=start=0) | positional (reqPos<=pos<=reqPos+512000) | stale (pos<reqPos => banner + re-ask, 2nd strike => permanent L, R:4065-4072) | time-cut; empty resync body => keep waiting + `sendHostInputRedraw` (R:4104-4118); else `seedHold=[]`, seed ring into model, `paintAll`, then flush held bytes. Seed watchdog 900 ms -> L + dispose model + re-ask (R:4302-4318). Request timeout 3000 ms `HOST_SB_REQUEST_TIMEOUT_MS` -> retry while any hosted viewer (R:5015-5027).
- Invariants: only newest `seedSeq` may paint; a stale epoch abandons the seed (R:4326-4339).
- Hazards: relay event loop parses up to 800 KB in headless xterm per cold attach (SM:146, async write queue); `seedHold` has no byte cap (bounded only by the 900 ms watchdog); one in-flight request per session shared by all waiters (R:5002).

## M4 Screen model (relay cache of one stream)
- States per name `MODELS` (SM:60): `cold` (true until seeded), `settled`, `bytes`, `cols/rows`, `gen`. snapshot reasons: unknown|cold|empty-stream|failed|parsing|blank|screen (SM:192-220).
- Events: `feed` per delivered chunk (R:4950-4958), `seed(ring)` (SM:135), `drain` (SM:176), `dispose` (SM:63; called on boundary R:4905, session delete R:4676, kill R:4749, rename R:1579).
- Transitions: none -> modelFor(cols,rows) cold -> seed ok => warm/settled; geometry mismatch => dispose+rebuild cold (SM:75-80); feed throw => dispose (SM:115). `snapshot` bounded: 2000 lines then halved until <=128 KB (SM:51-58,204-209).
- Persistence: none. Dies with relay process or last viewer leaving (`deleteEmptySessionState`, R:4670).
- Hazards: the model only exists while a viewer is attached (`if(!st) return` R:4930), so every first attach after the last viewer left is cold -> full ring request. Any grid/geometry change makes it cold again (modelGeom R:4908). Parse backlog of xterm WriteBuffer is unbounded by this code (unverified inside xterm).

## M5 muxd ring + stream coordinate (per Session/OwnerSession)
- States: `ring` deque, `ring_len` (cap `RING_CAP`=800000, M:1295), `ring_meta`, `pending` (cap 512000, M:3284-3286 / M:3658-3660), `stream_bytes`, `stream_dirty` (M:3164/3587), `resync_pending/resync_body` (M:3621), `ground` VtBoundaryTracker, `watched`+`_parked_since_watch` (M:3616-3622).
- Events: PTY read thread (Session `_reader` M:3259) / owner `ingest` (M:3650) / `replace_history` (M:3849) / `set_watched` (M:3830) / `scrollback_view` (M:3760).
- Transitions: append -> `pending += b`; overflow >512 KB => drop prefix, `stream_dirty=True` (hole) (M:3284-3286); ring overflow evicts oldest chunks (M:3330-3340). dirty => `scrollback_view` returns `pos:null` -> relay uses time cut (M:3789-3790). `replace_history` re-bases coordinate to 0, clears dirty, queues `resync` control frame (M:3849-3881). Unwatched stream owner: bytes parked in ring, never forwarded; next watch marks dirty (M:3838-3841, M:6315-6320).
- Persistence: ring is in-memory only; lost on muxd restart (manifest keeps geometry/identity, not bytes) (M:4350-4384).
- Invariants: forwarded raw bytes == `stream_bytes` span; a `resync` is a truth snapshot emitted exactly once (`resync_pending` M:3781-3785).
- Hazards: a flood -> relay forced to 800 KB scrollback replay (resync) which blocks muxd dispatch loop (M10); `scrollback_view` copies up to 800 KB in executor per request.

## M6 Backpressure / burst queue / drain (4 independent queues)
1. **muxd egress `RelayOutQueue`** (M:2687): per-session deque, budget 1 MiB / 4096 frames (M:2678,2685); control shard `_control` is unbounded, drained first (M:2770-2780). Overflow => drop that session's backlog, enqueue ONE `resync` control (M:2784-2793). Round-robin pop (M:2799). Flush loop: wake-driven, 4 ms burst window (M:6299-6321). `pump_out` awaits `ws.send` (websockets write-buffer backpressure) (M:6575-6599). Reconnect purge (M:6549).
2. **relay->viewer** `sendViewer`: if `ws.bufferedAmount + len > 4 MiB` (+replay allowance 800 KB+2 MB) => **disconnect viewer** (terminate), not queue (R:4756-4768; R:4614-4615).
3. **relay per-client replay buffer** `c.q` while waiting for paint: 2 MB/4000 entries => State L (R:4958).
4. **muxd local viewer** `LocalViewerQueue` (M:2853): max 64, evict-OLDEST, gap_seq per episode, owner sessions get `redraw` on gap, `LOCAL_VIEWER_SLOW` closes (M:2880-2925).
- Hazards: control shard has no cap and no coalescing, and each `dead` item triggers a full `sess_list()` serialization on the event loop (M:6591-6592; `_grid_refresh` M:3981). Viewer eviction on a slow phone = full reconnect + cold attach (M2/M3). No relay-side cap on the muxd-bound direction (M1c).

## M7 Output fan-out (relay `deliverHostOutput`)
- States: `hostRecv{recv,gen}` (R:4654), per-client `dropUntil/painted`, `st.seedHold` buffer. Transitions at R:4919-4990: count raw bytes -> strip element map -> feed model (or hold) -> per client: buffer if waiting, apply positional drop window, else `sendViewer`. Drop window bounded by `HOST_SB_WAIT_MS` timer (R:4834).
- Hazard: runs synchronously for every frame x every viewer on the single relay thread, same loop as M13 sync fsyncs and HTTP.

## M8 Watch-interest handshake (stream owners)
- States: relay `st.watchedHost` (R:481), `st.watchWaiters`; muxd `OwnerSession.watched`, global `DESIRED_WATCH` (M:3905, cap 512, 1 h prune M:3922-3931); tee `watchAck` capability per session (M:3611).
- Events: first attach/last detach -> `watch`/`unwatch` (R:478-490); hello -> `resyncAllWatches` (R:492); muxd handles at M:6777-6807; owner reconnect re-arms from DESIRED_WATCH (M:4918-4920); tee `watchAck` (M:4956-4962).
- Transitions: already-watching + `watch` => muxd answers `watchAck{snapshot:false}` itself (M:6794-6798) else set_watched -> tee pushes ring (resync) + `watchAck{snapshot:true}`; relay waiter timeout 400 ms -> plain scrollback request (R:5343-5394).
- Hazard: `watch`/`unwatch` and the ack both ride muxd's serial dispatch loop and the control queue; a lost `watchAck` (purged outq, M:6549) just degrades to the 400 ms timer.

## M9 Input path
**9a typed input (`i`)**: viewer `i` -> `sendHostInput` binary slot or JSON (R:5419-5424, R:453) -> muxd binary/JSON `i` (M:6645-6664, M:6808) -> `authorize_relay_input` (M:1510): audit mode (default, HI:67-70) accepts legacy unsigned `d` (principal None); enforce mode refuses (runtime value **resolved = audit** in deployed `muxd.env`; deploy sets `MUX_AUTHZ_MODE`, tests/test_deploy_manifest.py:322) -> `execute_input_intent` with no intentId => `write_confirmed` direct (M:5353-5368): headless Session: enqueue to per-session writer thread via default executor, waits `completed.wait(8 s)` (M:3446); OwnerSession: send to tee and await `inputResult` future up to 8 s (M:3729-3744; resolved at M:4963-4969 or on disconnect M:4891-4893). No ack to relay on success; failure -> `err` frame -> relay closes the matching viewer 1008 (R:4362-4373). Origin map TTL 20 s (R:439-446).
**9b signed/durable (`I`)**: relay conduit forwards exact bytes (LC:49) -> proof verify (HI:481-629: 15 s max lifetime, 2 s skew, ACL/lease epoch equality) -> `execute_durable_input_intent` under `operation_lock` + global `state_lock`: persist `dispatching` record, write, persist terminal record — **two whole-manifest rewrites per input** (M:5380-5440, `persist_intent` M:5148). Replay decision fresh|cached|conflict|uncertain (HI:453-471).
- Invariants: no PTY write without proof in enforce mode; an uncertain outcome is never re-written (HI:468).
- Hazards: all muxd-side input awaits happen inline in the serial relay-link loop (M:6630) -> **head-of-line blocking** of every session's frames up to 8 s per stuck tee; no relay timeout or ack; relay `rememberHostInputOrigin` allocates/clears a timer per keystroke (R:5419).

## M10 muxd relay-link dispatch loop (the serializer)
- **2027-01-02 status:** HAR-41 decoupling (`c609fc8`) is merged and deployed in the `75dd33e` runtime; live baseline captured 2027-01-02 (A dispatch p99 0.133 ms during B 800 KB attach; 160-key burst p99 3.799 ms; `lag-analysis.md` §3a).
- One `async for raw in ws` (M:6630) handles frames strictly in order, and each branch awaits: `create` -> `coordinate_create_intent` (spawn ConPTY, state_lock) (M:6684); `i` (M9); `resize` for owner -> `manifest_save_async` (M:6844,6852); `sb` -> executor `scrollback_view` then `repaint_viewer` executor (M:6869-6888); `principal` executor (M:6743); `kill` -> `remove_session`, terminate timeout 12 s (M:6924, M:4985); `watch/unwatch/redraw/tail/rename`. Output (`pump_out`) and 5 s status are separate tasks so bytes keep flowing, but every inbound command (input, watch, sb, resize, grid take) queues behind the current await. Exceptions are contained per frame (M:6942-6943).

## M11 Owner link (muxd <-> muxrun sidecar / teed tab) and session lifecycle
- States: `Session.lifecycle` active|dormant|starting (M:3140,3187,3247), `dead`, `heal`; `OwnerSession.owner_connected`, `owner_exit_confirmed`, `input_waiters` (M:3624-3640); registry `sessions` dict (M:3899).
- Events: owner register (M:5512), `o`/binary ingest, `size`, `sizeAck`, `activity`, `child`, `watchAck`, `inputResult`, `dead`, ws close (M:4921-4979); sidecar side: `screen_pump` 0.12 s poll, resize frame on change (MR:969-991), `listen_remote` (MR:847).
- Transitions: register -> `owner-ok` -> row live -> ... -> close: stream owner row popped + manifest saved (M:4857-4863); non-stream: target alive => dormant else finalize (M:4864-4877). `finalize_owner_connection` fails pending input waiters (M:4891).
- Hazard: `size`, `sizeAck`, `activity`, `child` each `await save_manifest(sessions)` **inside the owner link read loop** (M:4940,4944,4948,4955), which needs the global state lock (M16); until it returns the tee's following ingest frames are not read (local server `max_queue=32`, M:6521) -> tab output stalls behind another session's create/kill. **2027-01-02 status:** HAR-42's `OwnerManifestDebouncer` (PR #12/`381060d`, deployed) schedules/coalesces these saves off the read loop; live manifest proof captured 2027-01-02 (manifest mtime changes; five creates during A burst, A dispatch p99 1.993 ms; `lag-analysis.md` §3b).

## M12 Grid ownership lease (muxd authoritative, relay mirror, tee applies)
- muxd states (OwnerSession, M:3643-3650): `grid_owner` ""|device, `grid_epoch` (last committed), `grid_pending{epoch,cols,rows,device,local,at}`, `grid_last_at`, `pane_cols/rows`. Relay: `host.gridOwner/gridEpoch` from sessions list (R:604-606), `st.gridReq{epoch,owner,retried}` (R:5157), `pins` Map (R:4500, persisted).
- Constants: `GRID_ACK_TIMEOUT_S=5`, `GRID_PIN_TTL_S=300` (M:3971-3972). Relay-side request timeout: **none** (cleared only by commit, gridAck, hello boundary, R:3833/3913/3996).
- Events: viewer `P`/`s`/viewport `v` (R:5217-5259) -> `requestTabGrid` (R:5141) -> muxd `resize` frame (M:6833) ; tee `size`/`sizeAck`/`activity`; `owner_grid_tick` run **only inside `sess_list()`** (M:4802-4808, i.e. at the 5 s pump or any list push); relay `gridAck` (R:3989).
- Transitions (muxd): local --[owner_request_grid, epoch>current]--> local+pending(device) (M:4061-4084) --[sizeAck ok, epoch==pending]--> pinned(device) {cols,rows,epoch,last_at}, emits gridAck ok + list refresh (M:4086-4122); --[sizeAck !ok]--> unchanged + gridAck !ok (M:4097-4100); --[epoch<=current]--> refuse + gridAck "stale epoch" (M:6856); pinned --[activity|release|TTL 300 s]--> pending(local) --[sizeAck]--> local (M:4030-4059, 4125-4137); pending older than 5 s -> refused only at next `sess_list` (5-10 s effective); tee `size` frame => local, epoch++ (M:4007-4028).
- Relay transitions: take -> `gridReq` set only if frame sent (R:5156); commit seen in sessions list => clear (R:3905-3913); gridAck !ok & not superseded & first time => retry once at max(hostEpoch,listEpoch)+1 (R:3996-4008); second refusal => delete pin (R:4009-4021); viewer last-leave => release (R:4681-4700, R:4712-4736; backstop R:4732); viewport change while owner and no req => re-take (R:5226-5244; R:5238-5239).
- Persistence: muxd `gridEpoch` in manifest (M:4356); relay `pins.json` (sync fsync, R:4511).
- Invariants: epoch strictly increasing; a refusal never moves G; ack for superseded epoch ignored (M:4093-4094).
- Hazards: tee clears ring on every grid change => empty `resync` then repaint `resync` => two scrollback round trips per take (R:4104-4118); take latency = relay frame + muxd dispatch HOL + tee apply + sizeAck + fsync'd manifest save (M:4944; after the gridAck is queued) + 5 s list cadence if the control `dead` push is behind a backlog; timeout resolution is cadence-bound (5 s tick, M:6603).

## M13 Relay size arbitration (non-teed)
- `targetSize` (R:5040-5090): owner tab > pin > local-owned PC terminal > common-fit of active viewers (ACTIVE_MS 180 s R:4612). State `st.cur` (R:5101-5104), `st.unpinnedLocalSize{until}` (5 s grace R:4613), pins dirty flag/20 s retry (R:4510,4604-4612). `recompute` runs on every `v`/`r`, attach, close, hello and sends a `d` frame to every viewer (R:5093-5138).

## M14 Auth gate
- HTTP gate order: command-bridge token -> transcript push -> loopback bridge routes -> dispatch key -> test-mode -> owner cookie via hl-auth (R:245-320). WS: upgrade checks Origin allowlist or native bearer (R:3715-3731); connection re-checks `isOwner` with `await` (R:5266). `_authCache` TTL 60 s, max 512, key token+ip+UA (R:105-135). Host link: constant-time token (R:28,3733).
- Hazard: `isOwner` does `fetch(HLAUTH_BASE)` with **no timeout/abort** (R:131) — a slow hl-auth stalls every uncached attach (cache keyed on UA/IP so each new device is uncached); cache evicts all expired entries by full scan per call (R:117-119).

## M15 Write lease (relay conduit)
- `advisory` Map of muxd notices (LC:45), caps 256 (LC:15). Relay forwards `L` frames as `{t:'lease'}` and fans `L<frame>` notices (R:5427-5447, R:4356). **muxd.py contains no `lease` handler and never emits one** (grep: only comments M:3893,6722); so in this branch lease ops are silently ignored by muxd and the cache is always empty. Only `leaseEpoch`/`leaseHolder` in the principal grant are enforced (HI:608-612). Deployed muxd behaviour: **resolved (2027-01-02)** — runtime `muxd.py` sha `2C37CCE8...` matches main `75dd33e` and has no lease handler, so lease ops remain ignored and the cache stays empty.

## M16 muxd global state lock + durable manifest
- `state_lock` AsyncRLock (M:2991, M:5105); `@state_mutation` wraps create, durable input, remove_session, owner registration, session request, bind, heal, rename (M:5147-6037). `manifest_save_async` takes the same lock and rewrites the WHOLE manifest (sessions + up to 20000 intents) via `durable_json_write`: previous file copied to `.bak` (fsync+write-through replace+readback) then main file (same) (M:5116-5125, M:174-219, M:3909, M:4386-4411); payload is built on the event loop, the write in an executor.
- Hazards: single lock serializes unrelated sessions' creates/kills (kill timeout 12 s, M:4985) with input journaling and owner `size`/`child` saves; disk cost scales with intent-journal size; boot/restart cliff: ring lost, `hello` rebuilds (M1). **2027-01-02 status:** HAR-42's `OwnerManifestDebouncer` removes owner-loop saves from the read-loop hot path (deployed; live-verified `lag-analysis.md` §3b).

## M17 Request/reply correlation (relay pending maps)
- `pendingHostCreates` 20 s (R:665), `pendingHostKills`, `pendingHostPrincipals` 15 s (R:713), `pendingTails` 2.5 s (R:791), `waitForHostState` poll 100 ms up to 6 s, aborted on 15 s staleness (R:769-786). All cleared on link close (R:4475-4486; tails/principals not shown cleared: unverified). Hazard: confirmations depend on the next `sessions` frame; muxd pushes extra lists after create/kill/rename to avoid the 5 s wait (M:6718,6939,6901).

## M18 Rename-intent journal (relay)
- `renameIntents` (R:4520), `beginRenameIntent` (R:4548), reconciled on every hello/sessions frame (R:4584-4616). Persisted via durable-state (sync fsync).

## M19 Adjacent (same relay event loop, not on byte path)
- App-command queue pending->leased(120 s)->done/failed (R:2389,3073-3100,2776-2797); attention episodes (R:1048,1117-1165); durable stores write synchronously via `fs.fsyncSync/renameSync` + `.bak` (DS:37-60,95-145) — the code itself records a 240-420 ms event-loop block per 401 KB projects write (R:48-54). **2027-01-02 status:** HAR-42 relay half moved the projects store to async writes + per-file chains + volatile-field dedupe (`c064e71`); residual sync `writeJsonState` stores remain; muxd debouncer live-verified (`lag-analysis.md` §3b); isolated deployed-relay proof captured (`lag-analysis.md` §3b: 11 real `/api/projects` writes on byte-identical deployed files, all 200/persisted; loop overshoot p99 15.605 / max 16.053 ms vs 120 ms calibration sync block; monitorMax max 70.451 ms; no sync `fsyncSync` block); production operator-projection POST not performed (loopback-only/mutates operator projection; production untouched). transcript_guardian.py (daemon, 2 s hot poll, tail offsets, own lock port 7690; transcript_guardian.py:51-59) is independent of the relay link.
- Restart/drain: SIGTERM -> refuse upgrades, flush pins, close all viewers 1012, close host last, 750 ms grace, 5 s hard exit (R:5498-5545). muxd: `muxd` crash guard loop (M:6963-6967); watchdog thread only logs, never restarts (M:4181).

---
## Cross-machine coupling (who gates whom)
| Gated machine | Gated by (state/condition) | Wait mechanism / bound |
|---|---|---|
| M2 attach paint | M1 hostUp+protocol; M4 warm; M8 watchAck/resync; M3 `sb` reply | 400 ms watchAck timer (R:404); 900 ms State-L watchdog (R:397); 3 s request retry (R:398) |
| M3 ring reply | **M10 serial dispatch loop** (each prior await) + executor | unbounded; no cap besides the 3 s retry |
| M9 typed input | M10 loop; tee `inputResult` | 8 s per write (M:3446, M:3740), HOL on all sessions |
| M9b signed input | M16 state_lock (create/kill/owner saves) + 2 fsync'd manifests | lock wait unbounded |
| M12 grid take | M10 loop -> tee apply -> sizeAck -> M16 manifest -> M6 control queue -> relay | muxd 5 s ack timeout checked only at `sess_list` (M:4130, M:4807); relay none |
| M12 commit visible | `sessions` frame or `dead` push (M:3981, M:6591) | next push; 5 s cadence worst case (M:6603) |
| M11 owner read loop | M16 `save_manifest` (size/sizeAck/child/activity) | state_lock; websockets queue 32 (M:6521) |
| M5/M6 egress | link send drain; 1 MiB per-session budget | overflow => M3 resync (800 KB replay) |
| M6 viewer send | client `bufferedAmount` 4 MiB | overflow => disconnect + cold re-attach |
| M1 liveness | `sessions` frame age | 15 s, gates requests only (R:437,551) |
| M14 attach | hl-auth fetch (uncached) | no timeout (R:131) |
| M7 fan-out | M13 sync durable writes, M19 projects writes, HTTP | single JS thread, none |
| M8 watch | M1 reconnect re-arm | `resyncAllWatches` (R:492), DESIRED_WATCH (M:3905) |
| M4 model | geometry (M12/M13), boundary (M1,M3) | cold => forced ring fetch |
| M15 lease | muxd side absent | n/a (ignored) |

**Every timeout/poll/ack to check when explaining lag:** 4 ms burst window (M:6299); 5 s `sessions` pump (M:6603); 12 ms-class xterm parse slices (xterm internal, unverified); 100 ms `waitForHostState` poll (R:782); 250 ms tee resize backstop (TE:270-285); 400 ms watchAck wait (R:404); 900 ms State-L/seed/drop-window watchdogs (R:397, R:4834, R:4302, R:5402); 1 s repaint rate limit (M:2949,2983); 3 s sb request retry (R:398); 5 s grid ack timeout (M:3972) evaluated at 5 s cadence; 5 s `PIN_HOST_SYNC_GRACE` (R:4613); 8 s input write (M:3446); 10 s per-viewer redraw rate limit (R:5249); 15 s host stale (R:437); 20 s pin retry (R:4604); 20 s create ack (R:665); 20 s host ping, 25 s viewer ping; 20 s `hostInputOrigins` TTL (R:439); 60 s auth cache (R:106); 120 s command lease (R:2389); 300 s pin TTL (M:3971); 12 s kill terminate (M:4985); muxd ws `ping_interval=20 ping_timeout=15` (M:6542).

**Top lag suspects supported by code (not measured):** (1) serial muxd dispatch loop (M10) with 8 s/12 s awaits; (2) global `state_lock` + whole-manifest fsync rewrites on size/child/signed input (M16); (3) 5 s-cadence resolution for grid timeouts and list pushes (M12); (4) cold attach every time the last viewer leaves (M4) + double resync per grid take (M12); (5) viewer disconnect-on-slow rather than shed (M6); (6) unbounded hl-auth fetch on attach (M14); (7) sync fsync/JSON stores on the relay loop shared with the byte path (M19).
