# Mux app - state machines and where lag comes from

Compiled 2026-12-04 against `head/grid-ownership-proof` @ `3a3bdaa` (the deployed `leaf-switch-5`);
updated 2027-01-02 (HAR-27) against main `8d8f458` (PR #46 merge; HAR-40 runtime deployed at `75dd33e`,
`muxd.py` sha `2C37CCE8...`; status below is current).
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
| 4 | **muxd serial dispatch loop** | **queues behind every other session's in-flight await** (input 8 s, kill 12 s, sb copy). HAR-41 decoupling (`c609fc8`) is merged and deployed in the muxd runtime; live proof pending HAR-40 instrumentation. | [T] M:6630, M:3446, M:3740, M:4985; HAR-41 `c609fc8` |
| 5 | authorize -> write_confirmed | deployed **audit** mode: typed input is unsigned and takes the direct path (no input-path fsync). Only **signed `I` input** adds two whole-manifest fsync rewrites under `state_lock`, and that path is dormant until `enforce`. **Keystrokes do not serialise behind input fsyncs in audit mode**; the disk stall is the owner read loop (M11/M16), whose manifest saves are now scheduled off the read loop by `OwnerManifestDebouncer` (HAR-42 muxd half, PR #12/`381060d`, merged/deployed; live proof pending HAR-40). | [T] M:5353-5368, M:5380-5440; M:68-117, M:5261-5360, M:5529, M:6823-6827; mode [M] audit |
| 6 | PTY/ConPTY echo + read | host-local | — |
| 7 | muxd ring + egress queue | 1 MiB/session budget; overflow -> forced 800 KB resync | [T] M:2678-2793 |
| 8 | **relay fan-out on the single JS thread** | shares the loop with **M19 sync durable writes** (`fs.fsyncSync`) + HTTP. The M19 relay projects store was **measured at 240-420 ms of event-loop freeze per 401 KB write**; HAR-42 relay half (`c064e71`: async `durableJsonWriteAsync`, per-file write chains, volatile-field dedupe) is deployed; live proof pending HAR-40. Residual M19 sync `writeJsonState` sites (attention episodes, commands, transcripts, uploads meta, pins, rename intents) still share the loop. | [T] S:4919-4990, S:90-131 (240-420 ms comment), S:1260, S:3129, S:3696, S:5015-5045; DS:27-57, 95-135 |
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
Leaf70's live baseline is pending. **HAR-41** merged `c609fc8` and was first deployed in the muxd runtime at
that merge (`muxd.py` sha `EE263F0E...`); the later HAR-40 `75dd33e` runtime deploy (`muxd.py` sha
`2C37CCE8...`) supersedes it. Live instrumented proof is pending HAR-40. **HAR-42** code-runtime is complete:
muxd `OwnerManifestDebouncer` (PR #12/`381060d`) and relay async durable path (`c064e71`, `DS:95-135`) are
deployed; live proof (relay event-loop p99 + muxd dispatch wait during a projects write/manifest save) is
pending HAR-40.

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

1. **muxd serial relay-link dispatch loop.** One `async for` handles every session's input, watch, sb, resize
   and kill strictly in order, awaiting up to 8 s (tee input) / 12 s (kill) inline. [T] M:6630, M:3446, M:3740, M:4985.
   HAR-41 decoupling (`c609fc8`) is merged and deployed in the muxd runtime; live proof pending HAR-40.
   *Effect:* a stuck tee or a slow kill freezes keystrokes on every session. **Highest leverage.**
2. **Global `state_lock` + whole-manifest fsync (owner read loop).** Every create/kill/owner-register rewrites the whole manifest
   (sessions + up to 20,000 intents) with `.bak` + fsync + readback. The **hot-path** case was the owner read loop,
   which awaited `save_manifest` on `size`/`sizeAck`/`child`/`activity` (M:4940-4955) - a teed tab's output
   activity serialised behind a global-lock disk write. The muxd half of HAR-42 (`OwnerManifestDebouncer`,
   PR #12/`381060d`) is merged and deployed: owner-loop saves are scheduled/coalesced off the read loop and
   flushed in `finally`; live proof pending HAR-40. Signed `I` input still adds **two** such rewrites, but the
   deployed `MUX_AUTHZ_MODE=audit` means typed input does *not* take that path; it is a risk if/when `enforce` is
   turned on. [T] M:2991, M:5116-5125, M:5380-5440, M:4940-4955; M:68-117, M:5261-5360, M:5529, M:6823-6827; mode [M].
   *Effect:* before HAR-42, owner-session activity/ingest latency became disk- and cross-session-bound.
   **Second highest** (code-runtime fixed, pending live proof).
3. **Relay M19 synchronous `fs.fsyncSync` / JSON stores on the single JS thread.** Several M19 durable stores
   still commit synchronously via `fs.fsyncSync`/`renameSync` + `.bak` + readback (`DS:27-57,95-135`); the same
   JS thread serves M7 fan-out and HTTP. The measured blocker was the projects store: a 401 KB `projects.json` write
   froze the event loop for **240-420 ms** (`S:109-114` records the measurement), which can stall any viewer
   or keystroke output on the loop. The relay half of HAR-42 is deployed (`c064e71`: `durableJsonWriteAsync`,
   per-file write chains, volatile-field dedupe so liveness-only pushes do not rewrite the 401 KB file while
   durable changes await the async write); live proof pending HAR-40. Other M19 `writeJsonState` call sites
   (attention episodes, commands, transcripts, uploads meta, pins, rename intents) remain synchronous on the
   same loop. **Restored blocker** (measured, code-runtime fixed pending live proof).
   [T] DS:27-57, 95-135; S:90-131, 1260, 3129, 3696, 5015-5045.
   *Effect:* a projects/manifest durable write freezes relay fan-out; measured **240-420 ms** per 401 KB write.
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

## 3. Existing measurements (2026-12-03 client/attach pass; NOT the per-hop lag baseline)

**Per-hop lag baseline: NOT YET MEASURED.** HAR-40 PR #42 (`75dd33e`, head `8e35da1`; earlier `9a4eccc`) is
deployed in the muxd runtime (`muxd.py` sha `2C37CCE8...`, pid 37752 healthy; `MUX_INSTRUMENT=1`,
`muxd.instr.log` capture present); Leaf70's live baseline capture is still pending.
Do not cite the numbers below - or any partial probe - as that baseline. A partial relay-hop-only probe
on main `c064e71` (2026-12-11, page `?instr=1`) gave one attach relay-to-first-output 12.5 / 39.2 ms and
input `relayReceiveToDispatchMs` p50 0.30 / p95 0.44 / p99 0.46 / max 0.67 ms over n=37; it covers only the
relay hop and is not the per-hop baseline.

Vantage: owner's Chrome, public internet, 390x844, DPR 2. Read-only; no session mutated.

- Cold attach: TTFB 379 ms, DOMContentLoaded 843 ms, load 850 ms, first-paint/FCP 596 ms, HTML 131,607 B.
- Reconnect: close -> new socket **1096 ms**; create -> open 70 ms; open -> first data 1 ms.
- Idle (12 s, terminal view, grid local, not pinned): **0 outgoing, 0 incoming frames** - no idle self-agitation at rest.
- Client costs: `mouseGuard.ingestOutput` 2.82 ms per 64 KiB; threads walk 0.1-0.3 ms and render 1.4-3.3 ms at
  37 rows / 0 scrollback.

These older numbers show the machine is quiet at rest, so the lag is **queueing and cold starts**, not a busy
loop; the per-hop ranking stays provisional until the HAR-40 baseline lands.

---

## 4. Fix ordering (dependency order ruled 2026-12-10; status 2027-01-02)

Ordered by dependency, not by guessed impact. Do not claim the per-hop lag baseline until Leaf70 captures it
after the HAR-40 deploy.

1. **HAR-40 — harden `?instr=1` and capture the live mobile baseline.** Per-process monotonic hop deltas
   (page recv, relay recv/dispatch, muxd ws_recv/dispatch, PTY write, paint), an input correlation id
   (`i` -> echo/paint), an overhead check, and muxd INSTR capture. **Status:** PR #42
   (https://github.com/asajid2-cell/local-retrieval/pull/42, branch `worktree-har-40-muxd-instr`; current head
   `8e35da1e401bc1bb53695c2ee20fb85d19bfecec`, earlier `9a4eccc061bdc225b114d1d79b19a1ddf1034b03`; merged main
   `75dd33e` on 2027-01-02). Page+relay halves proven live on `c064e71` (2026-12-11); muxd host rid join +
   `MUX_INSTRUMENT` env-file/file-log capture are merged and deployed at `75dd33e` (`muxd.py` sha `2C37CCE8...`,
   pid 37752 healthy; `MUX_INSTRUMENT=1`). Leaf70's baseline capture is still pending. **Baseline is NOT yet
   measured.**
2. **HAR-41 — decouple the muxd serial dispatch loop (M10).** Give muxd a non-blocking / per-session input
   lane so a slow handler cannot hold another session's input (input off the serial `async for`, per-session
   writer/priority queue). Prove: p99 `t_handler_start - t_ws_recv` (local monotonic) on session A while B
   does an 800 KB attach or stalled tee/kill; target **< 5 ms p99** on A and mobile p95 keystroke RTT < 250 ms.
   **Status:** PR #36 merged `c609fc8` and deployed in the muxd runtime at that merge (`muxd.py` sha
   `EE263F0E...` matched `c609fc8`); the later HAR-40 runtime deploy at `75dd33e` (`muxd.py` sha `2C37CCE8...`,
   pid 37752 healthy) supersedes it; live instrumented proof pending HAR-40 baseline.
3. **HAR-42 — remove sync fsyncs from hot loops (M11/M16 owner loop + M19 relay projects fsync).** Owner
   `size`/`sizeAck`/`child`/`activity`: schedule/debounce manifest saves off the read loop, coalescing bursts
   and flushing in `finally`; relay projects store: async durable write with `.bak` recovery parity, per-file
   serialization, and volatile-field dedupe. Prove: count `durable_json_write` per keystroke (target 0 on the
   sync path); measure relay event-loop delay p99 and muxd dispatch wait during a projects write/manifest save
   (HAR-40 instrument). **Status:** code-runtime complete (both halves merged and deployed: muxd
   `OwnerManifestDebouncer` PR #12/`381060d`; relay `c064e71` `durableJsonWriteAsync` + per-file chains +
   dedupe; HAR-40 runtime at `75dd33e`, `muxd.py` sha `2C37CCE8...`). Live proof pending HAR-40 baseline.
   Residual M19 sync `writeJsonState` sites (attention, commands, transcripts, uploads meta, pins, rename intents)
   remain on the relay loop.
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

- muxd dispatch-queue wait distribution under real multi-session load: **not measured**; HAR-40 PR #42
  (`75dd33e`) is deployed in the muxd runtime (`muxd.py` sha `2C37CCE8...`, pid 37752 healthy); Leaf70's
  live baseline is pending.
- `state_lock` hold time and manifest size on the live box (intents count, disk latency): **not measured**;
  HAR-42's `OwnerManifestDebouncer` removes the owner-loop save from the hot path in code/runtime, and live
  proof is pending HAR-40.
- xterm write-queue bounds and parse backlog (internal, [U]).
- Whether `MUX_AUTHZ_MODE` is `audit` or `enforce` in the deployed muxd: **resolved = audit** (read from the deployed `muxd.env`), so typed input is unsigned and skips the durable double-fsync path; that path is dormant until `enforce`.
- The C# MuxTee apply/ack latency on the console side (only the 250 ms resize backstop was sampled) [U].
- Whether the lease conduit's `{t:'lease'}` frames are ignored by the deployed muxd (this branch has no handler) [U].
- Relay M19 remaining sync stores' live p99 event-loop block and the residual `writeJsonState` cost after the
  projects store moved to async (pending HAR-40 proof).

The HAR-40 instrument is merged on main (PR #42) and deployed in the muxd runtime at `75dd33e`; Leaf70's
baseline is pending; until then every per-hop number and the ranking above remain provisional.
