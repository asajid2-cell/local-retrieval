# Mux phone page - state-machine inventory

Source: `relay/public/index.html` (6336 lines, one inline `<script>` from :1203), `relay/public/threads.js`,
`relay/public/input-continuity.js`, and `relay/server.js` only for the wire protocol. Branch
`head/grid-ownership-proof` @ 3a3bdaa. Read-only; nothing edited. Bare `NNNN` is index.html; `S:` is server.js,
`T:` is threads.js, `IC:` is input-continuity.js. "unverified" means I could not confirm it in code. The
`seed` line at :5039 and a few other expressions are redacted in my viewer.

The page is one global-scope script, so every machine reads and writes shared `let`s. The machines below are
independent only in the sense that each has its own state variable; the coupling is listed at the end.

## Cadence of everything that runs on its own (lag budget)

| Cadence | What | Anchor |
|---|---|---|
| every xterm render frame | `applyScrollAffordance` (memoised); `renderThreads(false)` when on the threads view | 4895, 4899 |
| every output frame | `noteSessionOutput` -> `mouseGuard.ingestOutput` (per-byte JS loop), `predictReconcile` if a guess is pending | 5058, 4342, 2465 |
| 40 ms after each write drain | `schedulePaintVerify` -> `verifyTerminalPaint('post-write')` | 2509, 2211 |
| 250 ms | `syncPausedOverlay` | 2853 |
| 1.5 s | `watchTerminalSurface` (layout and hit-test reads, drift check) | 6305 |
| 2 s | freeze/wedge watchdog + `verifyTerminalPaint('watchdog')` | 2530 |
| 4 s | `loadSessions` (full tab DOM rebuild); visible only | 6298, 5153 |
| 5 s | fleet poll (only on fleet view) | 1236 |
| 8 s | `pollAppSync` | 5309 |
| 20 s | `pollHealth` | 6333 |
| 30 s | `'h'` heartbeat | 5086 |

---

## M1. View / router (mobile views plus chrome flags)
- **Purpose:** choose which surface is visible (terminal, threads, keys, session list, fleet).
- **States:** `mobileView` in `sessions|fleet|threads|terminal|keys` (1209-1210). The desktop has no view
  (`isMobile()` false, 1816). Chrome flags are `#app.zen` (6225), `.nonav` (6215), `.kb-on` (6209), `kb-open`
  (3876), `#copyview` open with `#app[inert]` (6278), and `<dialog>` open with inert (5612).
- **Events:** nav buttons (1822), media-query change (1843), `connect()` (5000), the narrow-grid "Read the
  conversation" button (3087), fullscreen change (6234), the keybar and nav toggles.
- **Transitions:**

| Event | Guard | Effect |
|---|---|---|
| `setMobileView(v)` | v valid | set `mobileView` (1225); persist `mux_mobile_view` (1226); toggle classes; start or stop fleet poll (1234-1242); `renderThreads(true)` if threads (1243); `updateMeta` (1245) |
| same | mobile and v is not sessions/fleet | after 60 ms: `applyViewport()`, `healTerminalSurface` only if `wasTerminalHidden`, `term.focus()` (1251) |
| `connect()` | mobile and view is not threads | force `terminal` (5000) |
| view = `threads` | none | `#term` is display:none, so xterm stops painting (comment 1768; the display rule itself unverified) |

- **Persistence:** `mux_mobile_view`, `mux_keybar`, `mux_nav_hidden`. No URL state except `?s=<session>` on load (6297).
- **Invariants:** the size chip is blank unless the terminal or keys view is up (4144). The threads view never
  triggers the heal, because `wasTerminalHidden` covers only sessions and fleet (1224).
- **Hazards:** a no-persist re-set (media query, boot) must not heal (1250). Returning from threads relies on
  the 60 ms `applyViewport`, not a heal.

## M2. WebSocket lifecycle (connect, reconnect, send queue)
- **States:** `ws` (null / CONNECTING / OPEN / closed), `current`, `intentional`, `reconnectDelay`,
  `reconnectTimer` (2890). `attachGeneration` (4965) is the stale-callback guard.
- **Events:** `connect()` (4976), `onopen` (5050), `onmessage` (5055), `onclose` (5065), `visibilitychange`
  (5083), `online` (5088), `loadSessions` (5141).

| From | Event [guard] | To / effect |
|---|---|---|
| any | `connect(name)` [attachBlocker truthy] | `stopAttach` (4979, 4941): `current=null`, `mux_last=null`, status warn |
| any | `connect(name)` | `++attachGeneration`; close old ws with `onclose=null` (4984); `current=name`; **ws is null until the parser drain finishes** (<= 2.5 s, 4974, 5004) |
| CONNECTING | `onopen` [`fresh()`] | `reconnectDelay=1000`; `scheduleViewportFit(0)`; `inputQueue.reconnect(name)` (5053) |
| OPEN | `onclose` [fresh, not intentional] | `closeRefusal`: code 1008 or 1013 -> `stopAttach` (4952); else `scheduleReconnect` (5076) |
| OPEN | `onclose` code 1012 | `reconnectDelay=500` plus toast (5075) |
| closed | `scheduleReconnect` | no-op if tab hidden (4960); else timer(`reconnectDelay`), then `delay*=1.7` capped at 10 s (4962-4963) |
| closed | tab visible or `online` | immediate `connect(current,true)` with `reconnectDelay=1000` |

- **`send(t,d)`** (2917): `ws` OPEN -> `ws.send(t+d)`. Else if `t==='i'` and `inputQueue` -> `capture`. Else
  `dropped`. The queue is plaintext, TTL 15 s, cap 4096 B (IC:18-19), scope-tagged, and only exists if a
  signer exists (2899). `send` also calls `predictAdd` for a printable single char outside alt-screen (2926).
- **Persistence:** `mux_last` (4986), `mux_devid`, `mux_devlabel` (read only; setter not found).
- **Invariants:** every `ws.on*` handler is gated by `fresh()` (5043). Non-`i` frames are never queued (2910).
- **Hazards (inferred):** `stopAttach` clears `mux_last`, and the 4 s poll re-attaches `choices[0]` when
  `!current` (5141-5145). A refusal that is not an `attachBlocker` case can therefore loop connect, refuse,
  poll roughly every 4 s. A same-session retry skips `term.reset()` (5005) and relies on the server replaying CLEAR
  (comment 2558; S:4407).

## M3. Session switch
- **States:** `prevName` vs `name` inside `connect` (4981), plus per-session memory.
- **Transitions:** `prevName !== name` resets `_paintReady`, all `size*` flags, grid owner/epoch, `_gridBusy`,
  and cancels `_takeTimer` (5009-5013); `soleTerminal=true, soleTerminalKnown=false` (5025);
  `lastViewportReport=''` (5026). Always: `clearTermWriteQueue`, clear freeze state (4988-4991), `resetTaDelta`
  (4994), `newLines=0`. `mouseGuard.reset(prevName===name)` (5007): same session keeps modes, a different one
  wipes them, and the leak latch always clears.
- **Kept across a switch:** `threadAccum` per session (5014-5017), `read` (2892), `tabFontScale`/`tabFitMode`
  (global, not per session).
- **Hazard:** `tabFitPane*`, `tabFitRejected`, `tabFitZoomKey`, `appliedFont`, `predict.*` and `_narrow*` are
  **not** reset on a switch. They are cleared only by `fitTabOwnedGrid` when it finds the grid un-owned (3113).

## M4. Attach / paint lifecycle (render surface health)
- **States:** `_paintReady` (3460), `rendererKind` `webgl|dom` (1875), `paintHealTimer`, and the throttles
  `lastPaintRecoverAt`, `lastWebglBlankCheckAt`, `integrityHealAt`, `staleWidthLast*`, `_rendererSyncAt`,
  `_rendererRepairTimer`.
- **First `'d'` after attach** (3410-3420): `healTerminalPaint` twice (second on rAF); `fitTabOwnedGrid`;
  `applyPan`. It deliberately does not run the fault detector, which escalates to a server `'R'` limited to
  one per 10 s per viewer (3413-3416; S:5246-5256).
- **Later `'d'`:** only if geometry or ownership changed (3421-3431): `scheduleRendererRepair` (next rAF and
  280 ms, 2284), `schedulePaintHeal(20)`, fit, pan.
- **Fault detector** (`verifyTerminalPaint`, 2162): WebGL blank check (at most 1/s), lost rows, stale width
  (alt buffer, DOM renderer only, 10 s retry). Any fault -> `healDetectedPaintFault` (2135):
  `recoverTerminalPaint` (2 s throttle, skipped within 1.5 s of a viewport resize, 2066-2071) +
  `scheduleViewportFit(0)` + **server repaint `'R'`**.
- **`healTerminalSurface(reason)`** (2225) is the common transition entry: `syncRendererGeometry`,
  `scheduleViewportFit(0)`, `schedulePaintHeal(60)`. Callers: font, zoom, tabfit, keybar, navtoggle, zen,
  fullscreen, copyview close, mobile view, integrity watch.
- **WebGL fallback:** context loss disposes the addon and uses DOM (1891); a blank after heal also falls back (2154-2159).
- **Invariants:** DOM-row checks return null under WebGL (2097, 1903). The WebGL canvas bitmap must equal
  `dims.device.canvas` (2261).
- **Hazards:** `schedulePaintVerify` and `schedulePaintHeal` share one timer (2194, 2212), so a verify can
  cancel a pending heal. `healDetectedPaintFault` calls `scheduleViewportFit` and `'R'`, i.e. paint health feeds
  the sizing and server paths (see coupling).

### M4b. Write pump (output to xterm)
- **States:** `termWriting` (2444), `termWriteQueue`, `termWriteEpoch` (2445), `terminalWriteActive` (2446),
  `termWriteStartedAt` (2453), `_wedgeStrikes` (2452), `termWriteViewportState`.
- **Flow:** `onmessage` -> (`isFrozen()` ? buffer : `enqueueTermWrite`) (5059-5060). `enqueueTermWrite` slices
  to 64 KiB (2442), runs `predictReconcile` first, then `pumpTermWrite` (2472). One `term.write` is in flight at
  a time. On its callback: if the queue is non-empty, `setTimeout(pump,0)` (and `schedulePaintVerify(20)`
  at most every 250 ms); else `restoreTermViewport(..,'write')`, `schedulePaintVerify(40)`,
  `scheduleTerminalSurfaceAlign` (mobile and winSize.rows > viewportFit.rows+1), `showJump` (2494-2511).
- **Epoch:** `clearTermWriteQueue` (2454) bumps the epoch, so stale-epoch chunks are skipped (2474, 2494).
- **Watchdog (2 s):** in-flight > 4 s -> force-clear (2536-2540); second strike or empty queue ->
  `reloadTerminal(true)` = full re-attach (2543). The 1.5 s pill check calls `reloadTerminal` (4927).
- **Hazard:** a flush of a large frozen buffer (up to 4 MiB, 2959) enqueues in one go, so one long drain
  followed by one restore.

### M4c. Viewport-restore (scroll anchoring during writes)
`viewportRestore{Raf,Generation,Owner,CarriesWriteState,Applying}` (1906-1907), `userScrollSerial`,
`userScrolledAt`. `restoreTermViewport` (2404) runs in a rAF and aborts if the generation or scroll serial
changed. A wheel, pointerdown on `.xterm-viewport`, or a non-programmatic `onScroll` calls `noteUserScroll`
(2392, 4901, 4906), which cancels the restore. `viewportRestoreApplying` is the re-entry guard (4901, 4917).
If it was at bottom and the user scrolled less than 500 ms ago, it uses `scrollToLine`, not bottom (2426).

## M5. Grid ownership (local vs owned, lease, epoch/ack)
- **States** (relay-committed, carried by `'d'`, parsed at 3366-3374): `sizeGridOwner` `local|mine|other`,
  `sizeGridEpoch` (2940), derived `sizePinned`, `sizeMine` (from the committed owner when present, else legacy
  `m.mode`), `sizeTabOwned`, `sizeLocal`. Client-pending: `_gridBusy` `null|'take'|'release'` (3459),
  `_takeTimer` (8 s: 3574, 3651, 3714), `_reReqTimer` (120 ms, 3625). `isTeedTab()` (3641) comes from the
  session list (`s.owner`).
- **Events:** chip tap -> `cycleSize` (3658); `takeGrid` (3545); `releaseGrid` (3642); `onControl('d')` (3358);
  viewport change or font change while owned; `checkOwnedCellDrift` (3598).

| From | Event [guard] | To |
|---|---|---|
| local | tap, teed tab, `tabFitPaneMode==='unreadable'` or fit already tried | `_gridBusy='take'` -> rAF -> set whole-pixel font (3556) -> `withNativeCell` -> `sendViewport(dim)` then `send('P','')` (3563-3565) |
| `take` | `'d'` with `gridOwner==='mine'` | `_gridBusy=null`; clear timer (3367, 3379); stamp `__muxLastAckAt` (3400) |
| `take` | 8 s timeout, not mine and not pinned | toast "cannot take the grid yet", force `tabFitMode='fill'` (3574-3585) |
| `take` | `send('P')` returns dropped | clear busy, toast (3565-3571) |
| mine | tap | `_gridBusy='release'`; `send('P','0')` (3645) |
| `release` | `'d'` owner local and not pinned | clear busy (3381) |
| other | tap | `takeGrid` (3667) |
| mine | pane or font change (>1 px) | `requestNativeRemeasure` (3143) -> `sendViewport` (no 'P'; relay re-pins on changed 'v', S:5230-5238) |
| mine | painted width > pane + 1 cell, 3 s after ack, 2.5 s ratchet | `requestNativeRemeasure` (3615-3618) |

- **Server half:** `'P'` -> `pinToDevice` -> `requestTabGrid` sends `{t:'resize',epoch,owner,cols,rows}` to the
  host and sets `st.gridReq` (S:5141-5160, 5258). It publishes only after the host's ack; `gridReq` clears when
  `gridEpoch` matches (S:3911-3913). Every `'v'` calls `recompute`, which re-sends `'d'` to **all** viewers
  (S:5219-5240, 5093-5136). A request can sit unresolved until the host reconnects (S:3828 comment, unverified).
- **Persistence:** none for ownership (relay `pins` file is server-side). `tabFitMode` -> `mux_tab_fit`.
- **Invariants:** a take is a request; ownership is only what `'d'` says (3369-3374). `sendViewport` is silent
  when owned and the report equals `term.cols x rows` (3529). While `_gridBusy`, `cycleSize` returns at once (3662).
- **Hazards (self-re-entering):** take -> `'d'` -> `term.resize` -> `fitTabOwnedGrid` (owned branch) ->
  `requestNativeRemeasure` -> `'v'` -> server re-pin -> new `'d'`. It terminates only through the >1 px pane
  delta (3140), the 3 s settle and the 2.5 s ratchet, and the server's `wantReq` test (S:5232).

## M6. Mouse arm + leak latch
- **State** (closure in `createMouseGuard`, 4303): `modes` (what we will forward), `xtermModes` (what xterm
  believes), `blocked` (leak latch), `pending` (<= 32 reports, 1500 ms window, 4305-4307), `tail` (64 B),
  `focusOn`. Public: `inputAllowed = !blocked && tracking()` (4423), `leakBlocked` (4426), `mouseActive` (4428).
- **Events:** output frame (`ingestOutput`, 4337), `noteForwarded` (4398), `reset` (4417).

| From | Event | To |
|---|---|---|
| unarmed | DECSET 9/1000/1002/1003 or 1006, off->on | `modes[m]=true`, **`blocked=false`** (4364) |
| armed | DECRST | `delete modes[m]`, `delete xtermModes[m]` (4367) |
| armed | a chunk contains a forwarded press/release text within 1.5 s | `blocked=true`, `modes={}`, `tail=[]`, `pending=[]` (4384-4392); `noteSessionOutput` sends DECRST (4457) |
| blocked | genuine off->on DECSET | re-armed |
| any | `reset(keep)` | `blocked=false`, `pending=[]`; modes cleared unless keep (4418-4419). Called on every `connect` (5007) |

- **Consumers:** `term.onData` (4466: `stripMouseReports(d, inputAllowed())`; clicks go to `noteForwarded` then
  `sendMouseInput`); `clickForwardable = appTakesMouse() || ownerClickPane()` (4005; owner click needs
  `s.hasCommand && !s.shellOnly` from the session list, 4002); `ownerPress` mousedown/mouseup (4702-4762, the
  decision is made at press and carried in `press.forward`); wheel router (4058); `clickPtyCell` (1394, honours
  `leakBlocked` even for carousel taps, 1400-1404). Wheel reports are not registered with the leak detector (4396).
- **Persistence:** none.
- **Invariants:** `blocked` clears only by a genuine DECSET or a re-attach. Wheel needs the arm
  (`sendOwnerWheel`, 4037), clicks may use the owner path. A forwarded click is always registered (4472, 4758, 1427).
- **Hazards:** `ingestOutput` is a per-byte closure scan of every output frame on the main thread (4342-4370).
  The echo search is per chunk only (4380-4381), so an echo split across frames is missed (code reading, untested).
  `xtermModes` may stay set after a leak, so xterm still reports and selection stays off (4313-4318).

## M7. Input / IME delta forwarder (mobile) + desktop `onData`
- **State:** `_taLast`, `_taComposing`, `_taComposingFromBaseline`, `_taCommittedValue`, `_taCommittedAt` (2614);
  `mods` sticky ctrl/alt/shift (2891).
- **Transitions:** `compositionstart` -> composing (baseline flag set, 2679-2687); `compositionend` -> flush with
  `trusted = fromBaseline && value non-empty`, stamp the commit (2690-2701); `input` -> paste resync, composing
  ignore, or flush; a duplicate within 250 ms of a commit is swallowed (2713); `keydown` of a special key
  (xterm-owned) -> `resetTaDelta(true)` (2724-2728); blur and `connect` reset (2733, 4994).
- **Delta rule:** deletes only on a delete inputType, unless trusted or replacement (2647-2654); output is
  `\x7f*back + add` -> `send('i')` (2665). It is installed once; the `dataset.muxDelta` guard makes re-calls
  idempotent (2673, 3390).
- **Gate:** the whole machine is off when not `isMobile()` or with `?legacyinput=1` (2616, 2676).
- **Hazards:** `send('i')` -> `predictAdd` only for `length===1` (4577), so IME commits and deltas are not
  predicted. Typing clears an `autoFreeze` and flushes the frozen buffer (2663, 4503).

## M8. Viewport / zoom / fit (pane-owned fit ladder)
**8a. Measure and report** (3794-3860). Triggers: `ResizeObserver(#term)` (3912), `visualViewport.resize` (3904),
`orientationchange` (3913), `applyViewport` (3878), `connect` (5001, 5028), `healTerminalSurface`, `doFit`,
`onopen`, and view change. `scheduleViewportFit` -> timer -> 2x rAF -> `runViewportMeasure(generation)`: needs a
visible surface (>= 120x80, 3806); the same key must hold across 2 frames **and** 150 ms (3801, 3840-3846);
then `reportViewport` (3812): dedupe against `lastViewportReport` and the socket (3815), `send('v')`, then
**`fitTabOwnedGrid(); applyPan(); updateMeta(); updateSizeBtn(); applyScrollAffordance()`** (3824-3826).
The `seed` in the ws URL pre-marks the first report as already sent (5047).

**8b. Fit ladder `fitTabOwnedGrid`** (3104). Entry classes: not owned (restore `appliedFont=fontSize`, clear
latches, 3113); `weOwn` (1:1 at `round(fontSize)`, never searched, 3128); `paneOwns` (`sizeTabOwned && !sizePinned`).
Pane-owned branches, in order: **zoom** (`tabFontScale!==1`: one solve per `zoomKey`, 3171-3205), **unreadable**
(mobile and fit font < 10 px: pin 11 px and show the notice, 3214-3228), **fill / fit search** (rejected-size
latch `tabFitRejected`, 3233-3252). Tap ladder for teed or pane-owned tabs: fill -> fit -> take (3671-3680); unreadable -> take at once.
`appliedFont` is what the renderer uses; `fontSize` is the stored preference (3004).
**8c. Pan and align:** `applyPan` toggles `.pan` (3255); `alignTerminalSurface` toggles `.rowpan` and anchors the
last content row (3284-3356).
- **Persistence:** `mux_font` (4119, 4134), `mux_tab_font` (4127), `mux_tab_fit` (3580, 3672, 3693). No URL.
- **Invariants:** an overflowed size is not retried until the pane moves > 24 px or the zoom or mode key changes
  (3152-3156). The owning device never pans (3269). Font bounds: 8-32 pane-owned search, 8-48 owned, 11-20 stored.
- **Hazards (self-re-entering):** the fit changes `fontSize` -> `healTerminalSurface` -> `scheduleViewportFit`
  -> `reportViewport` -> `fitTabOwnedGrid` (3252-3253, 3824). `.pan` or `.rowpan` adds a scrollbar -> the
  `ResizeObserver` fires. The code uses the 24 px threshold, `scheduleTabFitFollowup` (3025) and the
  once-per-`zoomKey` solve to damp this; the damping is documented in comments at 3018-3024, 3149-3151.

## M9. Scroll / pan / freeze / selection
- **State:** `selectMode` (explicit Sel), `autoFreeze` (drag-latched), `_frozenBuf/_frozenBytes/_frozenLost`
  (2955-2960), `forceSel{active,moved,anchor,last}` (4566), `ownerPress` (4682), `newLines` (4819), `_pausedSince`.
  `isFrozen = selectMode || autoFreeze` (2961).

| Event | Effect |
|---|---|
| `mousedown` (not owner, or force gesture) | `autoFreeze=true` (2799) |
| `onSelectionChange` | has selection -> latch; none -> `maybeUnfreezeSelection` (2765) |
| `mouseup` (document, capture, and `#term`) | unfreeze unless a selection is live; else optional auto-copy (2529, 2803) |
| output frame while frozen | `bufferFrozenOutput`; > 4 MiB drops the oldest and sets `_frozenLost` (2969) |
| unfreeze | `flushFrozen`: lost -> `reloadTerminal(true)` (a re-attach), else enqueue all (2962) |
| typing, Resume pill, jump pill, `forceJumpBottom` | clear freeze and flush (4503, 2832, 4913) |

- `syncPausedOverlay` shows after 350 ms of freeze (2830, polled at 250 ms).
- **Scroll:** `term.onScroll` -> `noteUserScroll` unless it is a programmatic restore (4900); jump pill and
  `scrollPositionLabel` (4821-4883); the label key is memoised and an alt-screen flip calls `predictClear` (4871).
- **Persistence:** `mux_autocopy` only.
- **Invariants:** a live highlight always wins over an unfreeze (2743-2762). While frozen, `mouseGuard` still
  sees every frame (5058). A 2 s watchdog also calls `maybeUnfreezeSelection` (2531).
- **Hazards:** the freeze is invisible to the relay, so the server keeps streaming and the page buffers.
  The `#paused` overlay is a poll-driven mirror, not an event.

## M10. Thread segmenter + leaf carousel
- **State:** `threadAccum[session]` (1315; 400 msgs / 400k chars, 1313-1314), `threadNodes`,
  `threadsRenderedFor`, `threadLeafKey` (1655-1657), `threadsLastSig` (1259), `threadNavSig` (1462), `tuiSig`
  (1531), `threadsRenderTimer` (1774), `lastThreadChrome`. In threads.js: `BUILD` (T:701), `MuxThreads` (T:699+).
- **Gating:** `renderThreads` returns unless `isMobile() && mobileView==='threads'` (1661). Triggers: output arrival,
  debounced 120 ms (1775, 5063); `term.onRender` (4899); view enter (1243); `sendThreadMessage` (1808).
- **Render:** `threadRowsFromBuffer` walks the **whole buffer** with per-row cell probes (1260-1302, up to 60000
  rows if scrollback existed) -> `MuxThreads.inspectScreen` (T:475) -> `accumulateThreads` (1321: overlap
  alignment, trim, collapse transients, group) -> signature -> **patch the changed tail only** (1716-1753).
  The alt buffer shows a "full-screen interface" notice (1691).
- **Leaf key:** keyed by session **and** active leaf; a leaf change needs a positively identified inverse span,
  otherwise the key stands (1671-1685).
- **Leaf tap chain:** `renderThreadNav` (1468, sig-gated) -> `tapThreadLeaf` re-parses the live screen (1437-1454)
  -> `clickPtyCell(row,col,label,true)` (1394). Guards: leak latch refuses (1400); `armed || (fromCarousel &&
  isVisibleOwner)` else refuses (1405); the row must be on the live screen (1416-1424). It then emits an SGR press and release,
  `noteForwarded` and `sendMouseInput` (1425-1428).
- **Segmenter parse:** `parseLeafCarousel` (T:186) needs `cols`, arrow-anchored left and right, box width
  `min(20,max(8,cols-14))` (T:206); `active` comes only from inverse spans (T:222-230).
- **Build gate:** `segmenterMatches()` = `MuxThreads.BUILD === window.__muxBuild` (2569-2571, T:701). A mismatch
  disables chips (1473).
- **Persistence:** none (accumulation is memory only, lost on reload). Composer text is not persisted.
- **Invariants:** a chip is re-resolved from the screen at tap time (1434-1451). A leaf tap is input to the app,
  not navigation (1392). The composer reuses `term.paste` so signing and lease checks still apply (1780).
- **Hazards:** each render is O(buffer rows x probes) on the main thread. `currentLeafBar` repeats the full walk
  per tap. The nav signature includes the whole session list (1476).

## M11. Predictive local echo
- **State:** `predict{chars[], cell, buf}` (4575); overlay `#predict` (`.show`).
- **Transitions:**

| Event | Effect |
|---|---|
| `send('i',d)` [single printable char, not alt-screen, not `selectMode`] | `predictAdd`: anchor on the cursor cell, push, paint (4591, 2926) |
| incoming output chunk | `predictReconcile` runs at **enqueue**, not at write completion (2465). A chunk with ESC, `\r\n\b\x07`, a mismatch at index 0, or `consumed===0` clears; else splice the consumed prefix (4604-4616) |
| alt-screen flip, `toggleSelect`, `resumeFromPause` | `predictClear` (4871, 6033, 2837) |

- **Persistence:** none.
- **Invariants:** the guess is pixels only, never written to xterm (4571-4573).
- **Hazards:** there is **no time-based expiry** in this block (4567-4640). A guess with no echo (no-echo prompt,
  a dropped input) persists until the next output chunk. Not reset on a session switch (M3).

## M12. Session list / tabs / unread poll
- **State:** `window._sessions` (5131), `read` (2892), `menuFor`, fleet. `loadSessions` keeps the last list on a
  fetch failure (5121-5129). It auto-attaches `choices.find(mux_last) || choices[0]` when `!current` (5141-5145).
  `renderTabs` rebuilds the strip's DOM every poll (5153).
- **Persistence:** `mux_read` (5114, throttled 2 s, 5116), `mux_last`. URL `?s=` is consumed once; a missing
  session `replaceState`s it away (5137).
- **Feeds other machines:** `findSession` -> `attachBlocker` (M2), `isVisibleOwner`/`ownerClickPane` (M6),
  `isTeedTab` (M5), `renderThreadNav` (M10).

## Coupling graph (who feeds whom)

| Source machine / variable | Feeds | Via (anchor) |
|---|---|---|
| M2 ws up/down | M5, M8, M4, M7 | `send` drops `'P'` (3565); `'v'` needs OPEN (3537); `onopen` -> `scheduleViewportFit` (5050) |
| M2 `'d'` frame | M5 -> M8 -> M4 | `onControl` (3358): `term.resize`, `fitTabOwnedGrid`, `applyPan`, repair, heal |
| M5 owner flags (`sizePinned/Mine/TabOwned`) | M8 ladder; M6 none; M1 chip | `fitTabOwnedGrid` branch select (3109); `sizeButtonPresentation` (3731) |
| M8 `reportViewport` / `sendViewport` | M2 -> server `recompute` -> `'d'` to **every** viewer -> M5 | S:5219-5240; this is the cross-device lag path |
| M8 font / `appliedFont` | M4 (`healTerminalSurface`, `syncRendererGeometry`), M5 (owned re-measure) | 3137, 3252, 3143 |
| M4 fault detector | M2 (server `'R'`), M8 (`scheduleViewportFit`) | 2135-2139 |
| M4b write pump | M4 (post-write verify), M4c (restore), M9 (`showJump`), M11 (reconcile) | 2465, 2509-2511 |
| M2 output frames | M6 `ingestOutput` (before the freeze gate) -> M6 DECRST via `send` | 5058, 4457 |
| M2 output frames | M9 frozen buffer or M4b; M10 `scheduleThreadsRender`; `markReadLive` (LS write <= 1 per 2 s) | 5059-5063 |
| M6 arm / `leakBlocked` | click path, wheel path, M10 leaf tap, `applyScrollAffordance` hint | 4005, 4083, 1400, 4856 |
| M12 `_sessions` | M6 owner-click, M5 `isTeedTab`, M2 blockers, M10 nav | 3965, 3641, 4933, 1470 |
| M9 freeze | M2 (frames buffered, not written), M4b (burst on flush), M11 (`predictClear`) | 5059, 2966, 2837 |
| M1 `mobileView` | M10 (gate), M8 (`terminalSurfaceVisible` -> `vis` in `'v'`), M4 (heal on return), chip | 1661, 3820, 1250, 4144 |
| M7 input | M2 `send` -> M11 `predictAdd`; M9 (unfreeze on type) | 2665, 2926, 2663 |
| M3 switch | resets M5/M6/M7/M9; **does not** reset M8 latches or M11 | 5009-5026 |

**Lag-relevant loops (all in code, none measured here):**
1. `'v'` -> `recompute` -> `'d'` to all viewers -> M5/M8 re-fit -> new `'v'` (bounded by the guards listed in M5/M8).
2. Paint fault -> `'R'` + `scheduleViewportFit` -> app repaint -> more output -> write pump -> `schedulePaintVerify`.
3. Pan or rowpan scrollbar -> `ResizeObserver` -> `scheduleViewportFit` -> `reportViewport` -> `fitTabOwnedGrid` -> `applyPan`.
4. Per-frame main-thread cost: M6 `ingestOutput` byte loop; per-write `verifyTerminalPaint`; and on the threads view the
   full-buffer walk. All four are worth timing.

## Persistence summary
- **localStorage:** `mux_mobile_view`, `mux_font`, `mux_tab_font`, `mux_tab_fit`, `mux_autocopy`, `mux_read`,
  `mux_last`, `mux_devid`, `mux_devlabel`, `mux_render`, `mux_keybar`, `mux_nav_hidden`, `mux_kmode`,
  `mux_custom`, `mux_wsscope`. `mux_widgets` is deleted on load (2986).
- **URL:** `?s=`, `?mux_render=dom`, `?legacyinput=1`, `?demo`. **sessionStorage:** none (grep found no use).
- **Not persisted:** grid ownership, thread accumulation, freeze buffer, predict, mouse arm, the input queue (memory only, 15 s TTL).
