# Mux app - state machines and where lag comes from

Compiled 2026-12-04 against `head/grid-ownership-proof` @ `3a3bdaa` (the deployed `leaf-switch-5`);
updated 2027-01-02 (HAR-27) against main `8810eec` (PR #46 + PR #39/HAR-30 merge; HAR-40 runtime deployed at
`75dd33e`, `muxd.py` sha `2C37CCE8...`; status below is current).
Inputs: `state-machines-page.md` (12 page machines + 2 sub-machines) and `state-machines-server.md`
(19 server machines). Evidence tags: **[M]** measured live, **[T]** traced in code with anchors, **[U]** unverified.

Anchors: bare `NNNN` = relay/public/index.html; `S:n` = relay/server.js; `M:n` = muxd/muxd.py; `SM:n` = relay/screen-model.js;
`DS:n` = relay/durable-state.js. Original line anchors are from `3a3bdaa`; the 2027-01-02 additions/status
anchor current main where noted.

---

## 1. The two user-visible paths, and where each hop can block

### 1a. A keystroke round trip (typed character -> glyph back on the phone)
| # | hop | bound / cost | evidence |
|---|---|---|---|
| 1 | touch -> IME delta -> `send('i')` | per-event JS, ~free | [T] M7 |
| 2 | ws -> relay viewer msg | network RTT/2 | — |
| 3 | relay `sendHostInput` -> muxd | network RTT/2 | [T] S:5419 |
| 4 | **muxd serial dispatch loop** | **queued behind every other session's in-flight await** (input 8 s, kill 12 s, sb copy). HAR-41 decoupling (`c609fc8`) is merged and deployed in the `75dd33e` runtime; live baseline captured 2027-01-02 (§3a: A dispatch p99 0.133 ms during B 800 KB attach, 160-key burst p99 3.799 ms). | [T] M:6630, M:3446, M:3740, M:4985; HAR-41 `c609fc8` |
| 5 | authorize -> write_confirmed | deployed **audit** mode: typed input is unsigned and takes the direct path (no input-path fsync). Only **signed `I` input** adds two whole-manifest fsync rewrites under `state_lock`, and that path is dormant until `enforce`. **Keystrokes do not serialise behind input fsyncs in audit mode**; the disk stall is the owner read loop (M11/M16), whose manifest saves are now scheduled off the read loop by `OwnerManifestDebouncer` (HAR-42 muxd half, PR #12/`381060d`, merged/deployed; live manifest proof captured 2027-01-02, §3b). | [T] M:5353-5368, M:5380-5440; M:63-112, M:5564-5574, M:6868-6872; mode [M] audit |
| 6 | PTY/ConPTY echo + read | host-local | — |
| 7 | muxd ring + egress queue | 1 MiB/session budget; overflow -> forced 800 KB resync | [T] M:2678-2793 |
| 8 | **relay fan-out on the single JS thread** | shares the loop with **M19 sync durable writes** (`fs.fsyncSync`) + HTTP. The M19 relay projects store was **measured at 240-420 ms of event-loop freeze per 401 KB write**; HAR-42 relay half (`c064e71`: async `durableJsonWriteAsync`, per-file write chains, volatile-field dedupe) is deployed; isolated deployed-relay proof captured 2027-01-02 (§3b: 11 real `/api/projects` writes on byte-identical deployed files, all 200/persisted; loop overshoot p99 15.605/max 16.053 ms vs 120 ms calibration; monitorMax max 70.451 ms; no sync `fsyncSync` block). Production operator-projection POST still not performed (route replaces projection; production untouched). Residual M19 sync `writeJsonState` sites (attention episodes, commands, transcripts, uploads meta, pins, rename intents) still share the loop. | [T] S:4919-4990, S:90-131 (240-420 ms comment), S:1260, S:3129, S:3696, S:5015-5045; DS:27-57, 95-135 |
| 9 | relay -> viewer ws | 4 MiB buffer then **disconnect** | [T] S:4756-4768 |
| 10 | **client write pump -> xterm parse -> paint** | per-frame; paint verify 40 ms after drain | [T] M4b/M4 |
| -- | **mouse-guard byte scan per output frame** | **2.82 ms per 64 KiB** on desktop CPU | **[M]** |

So perceived RTT = 2x network + **muxd dispatch queue wait** + relay fan-out (including any M19 sync-store
stall on the relay loop) + xterm paint. Keystrokes do **not** serialise behind input fsyncs in the deployed
`audit` mode; the live disk stall is the owner read loop (M11/M16) and the relay M19 stores that share the
fan-out loop. The largest and least visible term is #4: keystrokes serialised behind unrelated sessions.

**Per-hop instrument status (2027-01-02):** **HAR-40** PR #42 (head `8e35da1`, earlier `9a4eccc`; merged
`75dd33e`) adds per-process monotonic hop deltas, input rid correlation and muxd INSTR env/file capture;
page+relay halves were proven live on `c064e71` (2026-12-11), and the muxd runtime at `75dd33e` (`muxd.py`
sha `2C37CCE8...`, pid 37752 healthy; `MUX_INSTRUMENT=1`) is deployed with `muxd.instr.log` capture.
**Live mobile per-hop baseline captured 2027-01-02 (§3a, 30/30 rid joins; page p50 23.400 / p95 220.270 /
p99 285.819 ms; muxd dispatch-to-PTY-write p50 0.374 / p99 0.489 ms; A dispatch p50 0.061 / p99 0.118 ms).**
**HAR-41** merged `c609fc8` and was first deployed in the muxd runtime at that merge (`muxd.py` sha
`EE263F0E...`); the later HAR-40 `75dd33e` runtime deploy (`muxd.py` sha `2C37CCE8...`) supersedes it.
**Live proof captured 2027-01-02 (§3a):** separate-window B 800 KB attach, A dispatch p99 0.133 ms / max
0.160 ms and page p95 215.2 ms; 160-key A burst during B re-attach p99 3.799 ms (< 5 ms target). **HAR-42**
code-runtime is complete: muxd `OwnerManifestDebouncer` (PR #12/`381060d`) is live-verified (§3b: manifest
create/kill mtime changes; five creates during A burst, A dispatch p99 1.993 ms / max 2.818 ms); relay async
durable path (`c064e71`, `DS:95-135`) has an **isolated deployed-relay proof captured 2027-01-02** (§3b: 11
real `/api/projects` writes on byte-identical deployed `server.js`/`durable-state.js` in a temp instance on
port 28617, all 200/persisted; loop overshoot p99 15.605 / max 16.053 ms vs 120 ms calibration sync block;
monitorMax max 70.451 ms; `/api/health` p99 41.439 ms; no sync `fsyncSync` block). **The production
operator-projection POST was still not performed** (loopback-only route would replace the projection;
production relay/state untouched) - this is the production-room caveat, not a missing deployed-code proof.
§3a also records the superseded same-window browser-contention caveat (phase2b) and the earlier unrepeated
heavy-B outage caveat.

### 1b. Attaching the phone (open / return / reconnect)
| # | hop | bound | evidence |
|---|---|---|---|
| 1 | HTTP gate -> `isOwner` | **hl-auth fetch with no timeout** | [T] S:131 |
| 2 | HTML | **131,607 B**; TTFB **379 ms**, DCL **843 ms**, FCP **596 ms** | **[M]** |
| 3 | ws upgrade re-auth | 60 s cache keyed token+IP+UA | [T] S:105-135 |
| 4 | paint decision | warm snapshot, else **400 ms** watchAck wait, else **900 ms** state-L, else **3000 ms** sb retry | [T] S:404,397,398 |
| 5 | cold screen model | model dies when the last viewer leaves -> **800 KB ring replay + headless-xterm parse** | [T] SM:60, S:4670 |
| 6 | reconnect pre-dial | **1096 ms** fixed wait, then 70 ms handshake, 1 ms to first data | **[M]** |

So "come back to the app" costs the HTML 131 KB + one of the 400/900/3000 ms tiers + a cold replay, and a
dropped socket costs ~1.1 s before it even re-dials. This is the machinery behind the T2 "resizes and zooms
weirdly" feel even after the resize bug itself is fixed.

---

## 2. The nine mechanisms that create the lag (ranked by leverage)

1. **muxd serial relay-link dispatch loop.** Before HAR-41, one `async for` handled every session's input, watch, sb, resize
   and kill strictly in order, awaiting up to 8 s (tee input) / 12 s (kill) inline. [T] M:6630, M:3446, M:3740, M:4985.
   HAR-41 decoupling (`c609fc8`) is merged and deployed in the `75dd33e` runtime; live baseline captured
   2027-01-02 (§3a: A dispatch p99 0.133 ms during B 800 KB attach; 160-key burst p99 3.799 ms).
   *Effect:* a stuck tee or a slow kill froze keystrokes on every session. **Highest leverage.**
2. **Global `state_lock` + whole-manifest fsync (owner read loop).** Every create/kill/owner-register rewrites the whole manifest
   (sessions + up to 20,000 intents) with `.bak` + fsync + readback. The **hot-path** case was the owner read loop,
   which awaited `save_manifest` on `size`/`sizeAck`/`child`/`activity` (M:4940-4955) - a teed tab's output
   activity serialised behind a global-lock disk write. The muxd half of HAR-42 (`OwnerManifestDebouncer`,
   PR #12/`381060d`) is merged and deployed: owner-loop saves are scheduled/coalesced off the read loop and
   flushed in `finally`; live manifest proof captured 2027-01-02 (§3b: five creates during A burst, A dispatch
   p99 1.993 ms / max 2.818 ms). Signed `I` input still adds **two** such rewrites, but the
   deployed `MUX_AUTHZ_MODE=audit` means typed input does *not* take that path; it is a risk if/when `enforce` is
   turned on. [T] M:2991, M:5116-5125, M:5380-5440, M:4940-4955; M:63-112, M:5564-5574, M:6868-6872; mode [M].
   *Effect:* before HAR-42, owner-session activity/ingest latency became disk- and cross-session-bound.
   **Second highest** (code-runtime fixed; live manifest proof captured 2027-01-02, §3b).
3. **Relay M19 synchronous `fs.fsyncSync` / JSON stores on the single JS thread.** Several M19 durable stores
   still commit synchronously via `fs.fsyncSync`/`renameSync` + `.bak` + readback (`DS:27-57,95-135`); the same
   JS thread serves M7 fan-out and HTTP. The measured blocker was the projects store: a 401 KB `projects.json` write
   froze the event loop for **240-420 ms** (`S:109-114` records the measurement), which can stall any viewer
   or keystroke output on the loop. The relay half of HAR-42 is deployed (`c064e71`: `durableJsonWriteAsync`,
   per-file write chains, volatile-field dedupe so liveness-only pushes do not rewrite the 401 KB file while
   durable changes await the async write); isolated deployed-relay proof captured 2027-01-02 (§3b: 11 real
   `/api/projects` writes on byte-identical deployed files, all 200/persisted; loop overshoot p99 15.605 / max
   16.053 ms vs 120 ms calibration sync block; monitorMax max 70.451 ms; `/api/health` p99 41.439 ms; no sync
   `fsyncSync` block); production operator-projection POST still not performed (route replaces projection;
   production untouched). Other M19 `writeJsonState` call sites (attention episodes, commands, transcripts,
   uploads meta, pins, rename intents) remain synchronous on the same loop. **Restored blocker** (measured
   sync baseline; code-runtime fixed; isolated proof captured; production POST caveat §3b).
   [T] DS:27-57, 95-135; S:90-131, 1260, 3129, 3696, 5015-5045.
   *Effect:* a projects/manifest durable write froze relay fan-out; measured **240-420 ms** per 401 KB write.
4. **Grid settlement is cadence-bound.** `owner_grid_tick` runs only inside `sess_list()` (every 5 s), the relay
   has **no timeout** on `gridReq`, and commit visibility rides the same 5 s list push. [T] M:4802-4808, M:4130, S:5157.
   *Effect:* a grid take can take 5-10 s. This is the "taking the grid is slow / stuck" family.
5. **Cold screen model on every return.** The relay model is deleted when the last viewer detaches and on any
   geometry change; each re-attach then does a full 800 KB ring replay. A grid take also clears the tee ring, so a
   take costs **two** scrollback round trips (empty resync + repaint resync). [T] SM:60, S:4670, S:4104-4118.
6. **Slow viewer is disconnected, not shed.** >4 MiB buffered -> terminate -> the phone reconnects -> cold attach
   (#5). A slow link can spiral. [T] S:4756-4768.
7. **Unbounded auth on attach.** `isOwner` `fetch` has no timeout/abort; the cache is keyed token+IP+UA so every
   new device starts uncached. A slow hl-auth stalls the attach. [T] S:131, S:105-135.
8. **Client per-frame main-thread cost.** Mouse-guard `ingestOutput` scans every byte of every output frame
   (**2.82 ms/64 KiB** measured on desktop; worse on a phone). Threads view walks the whole buffer per render
   (1.4-3.3 ms at 37 rows; O(rows) as scrollback grows). [M] for the two costs, [T] page 4342-4370, 1260-1302.
9. **Liveness is coarse.** Host liveness is only the 5 s `sessions` frame with a 15 s stale threshold, consulted
   by requests but not by the viewer byte path; relay pings the host with no pong tracking and never checks
   `bufferedAmount` toward muxd. [T] S:437,551,4468,448.

---

## 3. Measured live per-hop baseline (2027-01-02) and older client/attach measurements

### 3a. HAR-40 live mobile per-hop baseline (Leaf70, 2027-01-02)

Scenario: live mobile page `https://harmonizerlabs.cc/multiplex/?instr=1&s=har40-base-a` on production muxd
pid 37752 (main `75dd33e`, `MUX_INSTRUMENT=1`; not restarted during capture). 30 controlled single keystrokes
`abcdefghijklmnopqrstuvwxyz0123` through page `send('i',ch)`; rid joined page/relay/muxd 30/30. Durations in ms.
Evidence: Leaf70 `har40_live_evidence_summary.md` (2027-01-02; raw `page_phase1.json`, `page_phase2b.json`,
`page_phase2c.json`, `relay_instr_recent*.txt`, `manifest_proof4.txt`); own test sessions killed, 5 operator
tabs left alive.

| hop (field) | n | p50 | p95 | p99 | max |
|---|---:|---:|---:|---:|---:|
| page `clientSendToPaintMs` | 30 | 23.400 | 220.270 | 285.819 | 311.600 |
| relay `relayReceiveToDispatchMs` (path input) | 30 | 0.249 | 0.327 | 0.354 | 0.359 |
| relay `relayDispatchToFirstOutputMs` (path input-echo) | 30 | 5.279 | 120.815 | 189.657 | 206.194 |
| muxd `muxdDispatchToPtyWriteMs` (path input) | 30 | 0.374 | 0.474 | 0.489 | 0.495 |
| muxd A lane `dispatch.waitMs` (path dispatch, lane `s:har40-base-a`) | 60 | 0.061 | 0.090 | 0.118 | 0.126 |

Explicit idle probe (3 s idle then 10 keys): 10/10 page entries, 31.3-41.9 ms plus one 69.6 ms; zero missing.

**HAR-41 800 KB B scrollback attach + A typing** (same live run, separate measurements):

- Clean rerun with B in a separate Chrome window (phase2c): B reloaded the 800 KB ring while A typed 30 keys;
  30/30 page entries and joins. B attach rid `sbmyebzzyk-3g`: muxd snapshot 11.5804 ms, relay
  request-to-first-output 274.520 ms. A dispatch waits p50 0.057 / p95 0.090 / p99 0.133 / max 0.160 ms
  (60 records); page p50 37.1 / p95 215.2 / p99 281.5; relay dispatch p99 0.296; relay echo p99 205.2;
  muxd PTY write p99 0.559.
- Rapid 160-key A burst while B re-attached (phase2e, B snapshot 12.6894 ms, sid `sbmyec3v8c-3i`): A dispatch
  n=320 p50 1.208 / p95 3.292 / p99 3.799 / max 3.853 ms, below the 5 ms target even under burst/output backlog.
- Overhead check on same A session: plain `?s=har40-base-a` burst muxd A dispatch n=167 p50 0.814 / p95 2.980 /
  p99 3.699 / max 3.971 ms vs instrumented phase2e p99 3.799 ms; server-side hops unchanged (page-only ring/x-rid
  accounting is client-side).
- Caveat: initial same-window B attach (phase2b, superseded) had first 8 A page entries missing and A muxd
  dispatch p99 7.265 ms (max 7.277 ms) because B's 800 KB xterm parse in the same Chrome process caused renderer
  contention; that is a measurement/browser-contention caveat, not a muxd handler stall. Earlier B heavy stress
  produced 8-83 s snapshot replies and a relay host drop/reconnect ~05:10 (loop lag max 128672 ms); not repeated;
  current muxd loop lag 0-16 ms idle / 16 ms max-now, relay link connected, operator tabs 5 alive.

### 3b. HAR-42 muxd manifest/debouncer proof and isolated deployed-relay /api/projects proof (2027-01-02)

- `muxctl create har40-manifest-proof` changed `sessions.json` mtime 05:10:29 -> 05:28:19.568 (size 244836 ->
  245501) and the manifest contained the key; `muxctl kill` changed mtime 05:28:43.803 and removed the key; no
  `[manifest] background save failed` in `muxd.log`.
- Five repeated creates `har40-mfp4a..e` at 05:31:21-05:32:04 (manifest final mtime 05:32:04.245, size 248116)
  during an A burst: A dispatch n=320 p50 0.533 / p95 1.735 / p99 1.993 / max 2.818 ms; probes killed and manifest
  back to 244836. The five-create A-burst probe timed out at 60 s, but all 320 dispatch records and five manifest
  writes were captured. `OwnerManifestDebouncer` coalesces per 0.1 s; `manifest_save_async` builds the payload on
  the loop then `durable_json_write` runs in the executor (`muxd.py:63-112, 5564-5574`).
- **Isolated deployed-relay /api/projects proof (Leaf70 `har42_isolated_evidence.md`):** the deployed container
  files (`/home/harmonizer/multiplex-app`) were copied byte-for-byte into a temp `app` (`server.js` sha256
  `34c1397f85e4a28309070676dbc1498daab1ae61162523f722373b084810e2b6`; `durable-state.js` sha256
  `05a925c265526818c4375f14e99d18f22ae971d9932bb12c6e742aa35cb7249f`). An isolated Node process ran
  `app/server.js` on port 28617 with a fresh temp state dir (`MUX_TEST_MODE=1`, `MUX_TEST_FIXTURE=1`,
  `MUX_BIND_HOST=127.0.0.1`, `MUX_AUTOHEAL=0`, `HLAUTH_BASE=http://127.0.0.1:1`, `MUX_INSTRUMENT=1`); the
  production relay, state, and operator projection were untouched and not restarted.
- Workload: 11 real loopback `POST /api/projects` writes (schemaVersion 3, host `test-pc`), each 302,025 B with
  3,200 allChats: 8 sequential changing durable collection names, then 3 concurrent writes serialized via
  `jsonStateWriteChains`. All 11 returned HTTP 200 and `persisted:true`; stored `projects.json` 810,987 B
  (+ `.bak` 810,987 B); final projection `HAR42 concurrent C`; no corruption.
- Measured during writes + health polls (n=23): loop overshoot p50 7.490 / p95 13.660 / p99 15.605 / max 16.053 ms;
  `monitorMax` p50 16.097 / p95 29.033 / p99 61.361 / max 70.451 ms (< the 120 ms deliberate sync calibration
  block, whose monitorMax was 135.397 ms and overshoot 35.840 ms; and far below prior 240-420 ms sync stalls);
  no synchronous `fs.fsyncSync` long block observed. POST duration (n=11): p50 76.897 / p95 178.128 / p99 197.279 /
  max 202.067 ms. `/api/health` during (n=82): p50 2.846 / p95 13.682 / p99 41.439 / max 42.486 ms. Idle loop
  overshoot before p99 9.251 / after p99 8.686 ms.
- Caveat: this is an isolated temp instance of the exact deployed files with test-fixture flags, not a live
  production POST. `/api/projects` POST is loopback-only in production too (`isLocalBridgeRoute` /
  `LOCAL_BRIDGE_ROUTES`, `server.js:211-220`) and would replace the operator projection, so **the production
  operator-projection POST was still not performed**; production relay/state/projection were not touched. The
  deployed route uses serialized `writeJsonStateAsync` -> `durableJsonWriteAsync` (`server.js:92-102, 2371-2401`;
  `durable-state.js:88-148`); sync `fsyncSync` helpers remain for boot/other callers but are not on this route.
  Local tests `relay/tests/durable-async.test.js` 2/2 and the targeted `relay.test.js` projection test also pass.

### 3c. Older 2026-12-03 client/attach pass (not the per-hop baseline)

Vantage: owner's Chrome, public internet, 390x844, DPR 2. Read-only; no session mutated.

- Cold attach: TTFB 379 ms, DOMContentLoaded 843 ms, load 850 ms, first-paint/FCP 596 ms, HTML 131,607 B.
- Reconnect: close -> new socket **1096 ms**; create -> open 70 ms; open -> first data 1 ms.
- Idle (12 s, terminal view, grid local, not pinned): **0 outgoing, 0 incoming frames** - no idle self-agitation at rest.
- Client costs: `mouseGuard.ingestOutput` 2.82 ms per 64 KiB; threads walk 0.1-0.3 ms and render 1.4-3.3 ms at
  37 rows / 0 scrollback.

An earlier relay-hop-only probe on `c064e71` (2026-12-11) is superseded by the full baseline in §3a. These older
numbers still show the machine is quiet at rest, so the lag is **queueing and cold starts**, not a busy loop.

---

## 4. Fix ordering (dependency order ruled 2026-12-10; status 2027-01-02)

Ordered by dependency, not by guessed impact. The live per-hop baseline is now measured (§3a); HAR-41 and
HAR-42 muxd live proofs plus the isolated deployed-relay proof are captured below, while the production
operator-projection POST remains intentionally not performed (§3b caveat).

1. **HAR-40 — harden `?instr=1` and capture the live mobile baseline.** Per-process monotonic hop deltas
   (page recv, relay recv/dispatch, muxd ws_recv/dispatch, PTY write, paint), an input correlation id
   (`i` -> echo/paint), an overhead check, and muxd INSTR capture. **Status:** PR #42
   (https://github.com/asajid2-cell/local-retrieval/pull/42, branch `worktree-har-40-muxd-instr`; current head
   `8e35da1e401bc1bb53695c2ee20fb85d19bfecec`, earlier `9a4eccc061bdc225b114d1d79b19a1ddf1034b03`; merged main
   `75dd33e` on 2027-01-02). Page+relay halves proven live on `c064e71` (2026-12-11); muxd host rid join +
   `MUX_INSTRUMENT` env-file/file-log capture are merged and deployed at `75dd33e` (`muxd.py` sha `2C37CCE8...`,
   pid 37752 healthy; `MUX_INSTRUMENT=1`). **Live mobile baseline captured 2027-01-02 (§3a, 30/30 rid joins);
   values are recorded in §3a** - no longer pending.
2. **HAR-41 — decouple the muxd serial dispatch loop (M10).** Give muxd a non-blocking / per-session input
   lane so a slow handler cannot hold another session's input (input off the serial `async for`, per-session
   writer/priority queue). Prove: p99 `t_handler_start - t_ws_recv` (local monotonic) on session A while B
   does an 800 KB attach or stalled tee/kill; target **< 5 ms p99** on A and mobile p95 keystroke RTT < 250 ms.
   **Status:** PR #36 merged `c609fc8` and deployed in the muxd runtime at that merge (`muxd.py` sha
   `EE263F0E...` matched `c609fc8`); the later HAR-40 runtime deploy at `75dd33e` (`muxd.py` sha `2C37CCE8...`,
   pid 37752 healthy) supersedes it. **Live proof captured 2027-01-02 (§3a):** clean separate-window B 800 KB
   attach, A dispatch p99 0.133 ms / max 0.160 ms and page p95 215.2 ms; 160-key A burst during B re-attach
   p99 3.799 ms (< 5 ms). The superseded same-window phase2b p99 7.265 ms was browser renderer contention;
   the earlier unrepeated heavy-B stress outage is recorded as a caveat in §3a.
3. **HAR-42 — remove sync fsyncs from hot loops (M11/M16 owner loop + M19 relay projects fsync).** Owner
   `size`/`sizeAck`/`child`/`activity`: schedule/debounce manifest saves off the read loop, coalescing bursts
   and flushing in `finally`; relay projects store: async durable write with `.bak` recovery parity, per-file
   serialization, and volatile-field dedupe. Prove: count `durable_json_write` per keystroke (target 0 on the
   sync path); measure relay event-loop delay p99 and muxd dispatch wait during a projects write/manifest save
   (HAR-40 instrument). **Status:** code-runtime complete (both halves merged and deployed: muxd
   `OwnerManifestDebouncer` PR #12/`381060d`; relay `c064e71` `durableJsonWriteAsync` + per-file chains +
   dedupe; HAR-40 runtime at `75dd33e`, `muxd.py` sha `2C37CCE8...`). **Muxd half live-verified 2027-01-02
   (§3b):** manifest create/kill mtime changes and five repeated creates during A burst, A dispatch p99
   1.993 ms / max 2.818 ms, no background save failures. **Isolated deployed-relay proof captured 2027-01-02
   (§3b):** 11 real `/api/projects` writes (302,025 B; 8 sequential + 3 concurrent serialized) on byte-identical
   deployed `server.js`/`durable-state.js` in a temp instance (port 28617), all 200/persisted; loop overshoot
   p99 15.605 / max 16.053 ms vs 120 ms calibration sync block (monitorMax calibration 135.397 ms, during max
   70.451 ms < 120 ms vs prior 240-420 ms sync baseline); `/api/health` during p99 41.439 ms; no sync
   `fsyncSync` block. **Production operator-projection POST was still not performed** (loopback-only route
   would replace the projection; production relay/state untouched). Residual M19 sync `writeJsonState` sites
   (attention, commands, transcripts, uploads meta, pins, rename intents) remain on the relay loop.
4. **Decouple grid settlement and liveness from the 5 s `sessions` cadence (M12/M1).** Give the grid tick its
   own 250 ms timer and add a relay-side `gridReq` timeout; add pong-based host liveness and a `bufferedAmount`
   check toward muxd. Prove: time take->commit end to end p50/p95 (< 1 s target); wedge muxd and show a banner
   within a second. **Status:** not started.
5. **Stop cold-attach/disconnect spirals (M4/M14/M6).** Short warm-model TTL (e.g. 60 s) after last detach and
   a grid take repaint from the held ring rather than clearing to empty; bound the `isOwner` auth fetch with
   timeout/cache keyed by session token; shed/drop repaints on buffer pressure instead of the 4 MiB disconnect.
   Prove: return-to-page paint warm vs cold; take round trips counted; throttle a viewer and show bounded lag
   without cold re-attach; slow hl-auth endpoint still attaches. **Status:** not started.
6. **Trim client render/feedback cost (M8/M6/M10/M2).** Pure-render fill/fit without the heal storm; replace
   per-byte mouse-guard leak scan with tail `indexOf` on DECSET/DECRST + echoed report; make threads walk
   incremental; drop the 1.1 s pre-connect drain/reconnect delay and retry on `visibilitychange`/`online`.
   Prove: re-measure 2.82 ms/64 KiB mouse-guard and threads render at 5,000 scrollback rows; no R escalation
   after write; time-to-first-paint after link kill. **Status:** not started.
7. **Defer / dormant.** Signed `I` double-fsync (audit mode skips input fsyncs; revisit only if `enforce` is
   enabled), unused write-lease conduit (no muxd counterpart), `sbTok` bump, `predict` expiry.

---

## 5. Unknowns that must be measured before ranking is final

- muxd dispatch-queue wait distribution under real multi-session load: **measured 2027-01-02 (§3a)** - A dispatch
  p50 0.061 / p95 0.090 / p99 0.118 / max 0.126 ms (n=60) typing idle; clean separate-window B 800 KB attach
  p99 0.133 ms / max 0.160 ms; 160-key burst during B re-attach p99 3.799 ms. Sustained heavy-B stress beyond the
  clean rerun remains a caveat (earlier 8-83 s outage not repeated, §3a).
- `state_lock` hold time and manifest size on the live box: manifest sizes observed 244836-248116 B during the
  five-create proof; OwnerManifestDebouncer live-verified 2027-01-02 (§3b). Lock hold time itself remains
  unmeasured.
- xterm write-queue bounds and parse backlog (internal, [U]).
- Whether `MUX_AUTHZ_MODE` is `audit` or `enforce` in the deployed muxd: **resolved = audit** (read from the deployed `muxd.env`), so typed input is unsigned and skips the durable double-fsync path; that path is dormant until `enforce`.
- The C# MuxTee apply/ack latency on the console side (only the 250 ms resize backstop was sampled) [U].
- Whether the lease conduit's `{t:'lease'}` frames are ignored by the deployed muxd: **resolved (2027-01-02)** - runtime `muxd.py` sha `2C37CCE8...` matches main `75dd33e` and has no lease handler; frames are ignored and the cache stays empty.
- Relay M19 remaining sync stores' live p99 event-loop block and the residual `writeJsonState` cost after the
  projects store moved to async: **isolated deployed-relay proof captured** (§3b: 11 real `/api/projects` writes
  all 200/persisted; loop overshoot p99 15.605 / max 16.053 ms vs 120 ms calibration; monitorMax max 70.451 ms;
  no sync `fsyncSync` block). Production operator-projection POST still not performed (route replaces
  projection; production untouched); residual sync stores remain.

The HAR-40 instrument is deployed and the live per-hop baseline was captured 2027-01-02 (§3a); HAR-42's
isolated deployed-relay proof is captured 2027-01-02 (§3b), with the production operator-projection POST
intentionally not performed.
