# muxd ↔ relay protocol field & capability registry

Every WebSocket frame type, field, and capability string on the muxd (PC host) ↔ relay link is
registered here. This file is the single place to look up what is already taken and the single
place to declare something new.

Enforced by `relay/tests/protocol-registry.test.js`, which reads `muxd/muxd.py` and
`relay/server.js` and fails if either side declares a capability or protocol number this document
does not carry.

- **Protocol number:** `4`

Both sides pin that number as a literal: `PROTOCOL = 4` in `muxd/muxd.py`, and
`REQUIRED_HOST_PROTOCOL = 4` in `relay/server.js`.

## The registry rule

**Add fields and capabilities. Never bump the protocol number.**

The relay does not negotiate a version range — it tests for *exact equality* and hangs up on a
mismatch. `announcedHostProtocol()` (`relay/server.js:213`) returns `null` unless
`announced.protocol === REQUIRED_HOST_PROTOCOL`, and the caller closes the socket with code `1008`
("host hello violated protocol"). `hostProtocolOk()` (`relay/server.js:265`) repeats the same
equality test on every request that needs the host.

So bumping `PROTOCOL` to `5` in muxd does not degrade the pairing — it **bricks** it. The relay
refuses the hello outright, every hosted session disappears from the web UI, and it stays broken
until *both* sides are redeployed simultaneously. Deploys are not simultaneous. Don't do it.

What to do instead:

1. **New frame type** → add a row to [Frame types](#frame-types) and a capability advertising it.
   An unknown `t` is ignored by the receiver's dispatch chain, so an old peer degrades quietly.
2. **New capability** → append the literal to `CAPS` in `muxd/muxd.py:907` and add a row to
   [Capabilities](#capabilities). Gate the feature on `hostSupportsCap('yourCap')`
   (`relay/server.js:271`), never on the protocol number.
3. **New field on an existing frame** → add a row to [Frame fields](#frame-fields). Make it
   optional with a safe default; the peer that has not shipped yet will not send it.
4. **Do not add to `REQUIRED_HOST_CAPS`** unless the capability already ships in a deployed muxd.
   That set is a hard gate — a capability listed there and missing from the host makes every
   create/kill/rename/tail path return `503` until muxd is restarted with the newer build.

Two field surfaces are *closed sets* and reject unknown keys instead of ignoring them. Extending
either one requires landing the muxd side first:

- **`create` frames**: `REMOTE_CREATE_FIELDS` (`muxd/muxd.py:2142`) is an exact allow-list. Any
  extra key trips `remote_create_violation()` and closes the socket with `1008`.
- **Session payloads**: `normalizeHostSession()` (`relay/server.js:171`) rebuilds each session from
  a fixed key list. Unregistered keys are silently dropped (not fatal), so a new session field is
  invisible to the web UI until the relay side is added here and there.

Registry entries describe **wire compatibility only**. Registering a field or capability records
that a name is taken and what shape it carries. It confers no authorization: a frame that names
`principalAuthV1` is not thereby authorized, and muxd still evaluates every proof on its own.

## Capabilities

Advertised by muxd in the `hello` frame's `caps` array, sourced from `CAPS` (`muxd/muxd.py:907`).

**Required** capabilities are members of `REQUIRED_HOST_CAPS` (`relay/server.js:164`); a host
missing any of them fails `hostProtocolOk()` and the relay treats it as protocol-mismatched.
**Optional** capabilities are feature-detected individually via `hostSupportsCap()`.

| Capability | Tier | Meaning |
| --- | --- | --- |
| `create` | required | Host accepts `create` frames and answers with `createResult`. |
| `createAck` | required | `createResult` carries `rid`/`ok`/`created`/`detail`/`retryable` and a `session` object on success — i.e. create is acknowledged, not fire-and-forget. |
| `kill` | required | Host accepts `kill` and answers `killed` + `sessions`. |
| `rename` | required | Host accepts `rename` with a `to` name. |
| `heal` | required | Host accepts `heal` to toggle a session's auto-resume policy. |
| `tail` | required | Host accepts `tail` and answers `tailr` with plain text. |
| `livechat` | optional | Host accepts read-only `livechat` requests for a registered tab and answers `livechatr` with bounded, redacted, role-separated transcript events, stable event ids, stream/file identity, byte cursors and anchors; an optional `fence` kind `livechat` verifies the displayed leaf immediately before composer input. Gate on `hostSupportsCap('livechat')`. |
| `scrollback` | required | Host accepts `sb` requests and answers with a base64 `sb` replay. |
| `ls` | optional | Host can enumerate sessions on demand (local control port). |
| `info` | optional | Host answers an `info` probe with its protocol and caps. |
| `bind` | optional | Host can bind an existing session to a caller and return `bind-ok`. |
| `input` | optional | Host accepts keystroke input frames (`i`) for a live session. |
| `open` | optional | Host can open/adopt a session by identity. |
| `attach` | optional | Host supports viewer attach semantics. |
| `resize` | optional | Host accepts `resize` and applies remote PTY geometry. |
| `owner` | optional | Host reports/steers session ownership (`owner-ok`). |
| `relaunch` | optional | Host honours the `relaunch` flag on `create`. |
| `agentTruth` | optional | Host probes the OS about the session's own process tree and emits `agentTruth` + `agentStateSource` on every session payload. Advisory only: it never replaces `agentState`, and a stale or failed probe degrades to `agentStateSource: "heuristic"`. |
| `resync` | optional | Host emits `resync` when one session's byte-bounded egress queue overflows and its backlog was dropped at a frame boundary. A relay that lacks the handler simply ignores the frame and shows the gap; it is deliberately **not** in `REQUIRED_HOST_CAPS`, so older hosts keep connecting. |
| `inputDurable` | optional | Host admits a relay `i` frame to the PTY only when it carries a principal-signed `input.durable` proof for exactly those bytes on exactly that session, and replays an already-executed intent instead of re-running it. See [`input.durable`](#inputdurable--principal-authorized-pty-input-cap-inputdurable). |

| `killFence` | optional | Local cleanup requests can require an exact session identity and generation; a replacement owner is refused. |
| `relayKillFence` | optional | Required for browser hosted deletion: relay `kill` carries exact `sessionId` (empty only for an unbound shell), nonempty `generationId`, and `rid`. muxd checks under its launch lock and echoes these in `killed` or `killResult`. Old hosts remain viewable but deletion is refused. |
| `inputFence` | optional | Local `input` requests carrying `sessionId` and `generationId` must match the current destination before fresh dispatch. A settled durable intent is replayed without another input effect. |
| `resumeOnly` | optional | A resume-only `create` may reuse the matching live chat/command but cannot take over a different identity or command. |
| `principalRegister` | optional | Host accepts a relay-carried principal registration (`principal` frame, `op: register`) and answers `principalResult` with the granted tuple — `sessionUuid`, `roles`, `aclRevision`, `leaseEpoch`, `leaseHolder`. muxd owns the registry and is the sole authority; the relay only carries the request and the grant back. Registering confers no authorization by itself: muxd still evaluates every `input.durable` proof against the registry. Gate on `hostSupportsCap('principalRegister')` — never assume presence; a host without it is refused (never silently ignored). |
| `binaryFrames` | optional | Host sends and accepts binary websocket frames for the high-rate `o` (session output) and unsigned `i` (input) directions, and binary `r` for a redraw nudge, instead of the JSON + base64 form. The frame is `[version:u8][kind:u8][session-index:u16be][payload]`; the index addresses the host's own `hello.sessions` order, so the two sides must agree on that list before either sends one. A signed `input.durable` frame, `sessions`, `createResult`, `sb` and every other control frame stay JSON — only the two hot paths move. Gate on `hostSupportsCap('binaryFrames')`; when it is absent both sides fall back to the JSON frame the relay has always read. |
| `watch` | optional | Host gates a stream owner's output on demand: the relay sends `{"t":"watch","s":n}` on the first viewer attach and `{"t":"unwatch","s":n}` when the last viewer leaves, and the host forwards `o` frames for that session only while it is watched, relaying the watch state to the owner so a teed PC tab skips frames entirely. The attach's own `sb` request supplies the history. Gate on `hostSupportsCap('watch')`; a host without it forwards output unconditionally, which is today's behaviour. |
| `watchAck` | optional | A stream owner answers every `watch` with `{"t":"watchAck","s":n,"snapshot":<bool>}`, saying whether that watch actually produced a fresh ring snapshot — true only on a real watched-edge flip, false when the owner was already watching, which is muxd re-stating interest after its own state reset. The relay holds a new viewer's history request while a flip is in flight, because the tee's resync will paint that viewer from the new ring and asking `sb` as well sends the same history twice; this answer lets the relay decide at once instead of waiting for a snapshot that is not coming. Absence of the answer is bounded by `MUX_WATCH_ACK_WAIT_MS`, after which the ordinary `sb` request goes out — the relay never waits unbounded on it. Note this cap is only a latency refinement: the relay arms the bounded wait regardless, so an muxd that predates it still reaches a defined paint. |

### Reserved — terminal model (native prong)

Registered ahead of implementation so the names are not taken by anything else. Each is
**optional**: gate on `hostSupportsCap()`, never assume presence.

| Capability | Tier | Meaning |
| --- | --- | --- |
| `snapshot` | optional | Host can emit an authoritative full-screen frame on demand, instead of relying on byte replay to reconstruct a TUI. |
| `sbtext` | optional | Host can return scrollback as decoded text (selection/search) alongside the raw byte replay. |
| `input` | optional | Terminal-model input path — see the `input` row above; the terminal model reuses that literal rather than minting a second one. |

### Reserved — trust amendment

Signed-principal work. All **optional**; all additive on protocol `4`. Registering these does not
authorize anything — muxd remains the sole judge of whether a proof is valid.

| Capability | Tier | Meaning |
| --- | --- | --- |
| `principalAuthV1` | optional | Host verifies an authorized-principal proof carried on a request and rejects input that lacks one. |
| `principalAclV1` | optional | Host evaluates a per-principal access-control list before acting on a request. |
| `muxdSignedOutputV1` | optional | Host signs outbound output/session frames so a viewer can attribute them to this muxd. |
| `muxdWriteLeaseV1` | optional | Host issues and honours exclusive write leases so two principals cannot interleave input on one session. |
| `deferredInputV1` | optional | Host durably reserves an input intent and replays it once, so a retry cannot double-apply it. |

**No downgrade.** A peer that has advertised one of these capabilities on a link must not silently
drop it and continue serving the same request unsigned. Withdrawing a trust capability is a
reconnect (new `hello`, new `caps`), never a mid-link fallback — otherwise an attacker who can
strip a field also strips the proof requirement.

## Frame types

Every frame is a JSON object whose type lives in `t`. Unknown `t` values fall off the end of the
dispatch chain and are ignored.

### muxd → relay (`muxd/muxd.py:3733-3873`, consumed at `relay/server.js:1785-1909`)

| `t` | Purpose |
| --- | --- |
| `hello` | First frame on the link. Announces host label, protocol, caps, and the full session list. Must be accepted before any other frame; otherwise the relay closes with `1008`. |
| `sessions` | Full session-list refresh (heartbeat every 5s, and after any lifecycle change). |
| `o` | Terminal output bytes for one session, base64. |
| `sb` | Scrollback replay answering a relay `sb` request, correlated by `rid`. |
| `createResult` | Acknowledgement of a `create`, correlated by `rid`. |
| `principalResult` | Acknowledgement of a `principal` registration, correlated by `rid`. On success carries the granted tuple the client must cite in every `input.durable` proof; on refusal a stable `code`. |
| `tailr` | Answer to `tail`, correlated by `rid`. |
| `killed` | Confirms the exact requested generation ended. Relay removes projection/viewers only if their current identity still matches; a same-name replacement is preserved. |
| `killResult` | Refused or unconfirmed stop, correlated by `rid`, `s`, `sessionId`, and `generationId`. `uncertain: true` is not terminal success. |
| `resync` | This session's output backlog was dropped at a frame boundary (its per-session egress budget overflowed). Relay repaints that session's viewers with `CLEAR` + a scrollback replay; other sessions are untouched. |
| `livechatr` | Answer to a `livechat` query, correlated by `rid`: normalized structured events plus stream/file identity, cursors, anchors, reset reason and page flags. |
| `fencer` | One-shot composer-fence acknowledgement (`ok`, `code`, `detail`, `key`, `leaf`, `rid`, `channelId`) routed back to the originating relay channel. |

### relay → muxd (`relay/server.js:255,313,674,705,720,2145,2200,2314`)

| `t` | Purpose |
| --- | --- |
| `create` | Create or adopt a session. Closed field set — see the registry rule. |
| `principal` | Register a principal's public key for one session (`op: register`). Carried to muxd, which owns the registry; the relay is a conduit. |
| `i` | Keystroke input bytes for a session, base64. |
| `resize` | Set remote PTY geometry. Sent only when the viewer's dimensions actually change. |
| `sb` | Request a scrollback replay, correlated by `rid`. |
| `tail` | Request the tail of a session as text, correlated by `rid`. |
| `rename` | Rename a session. |
| `heal` | Toggle a session's auto-resume policy. |
| `kill` | Stop a session. |
| `livechat` | Read-only structured transcript event query for a registered tab (`key`, `gen`, `sig`, `after`, or `before`), correlated by `rid`. Gate on `hostSupportsCap('livechat')`. |
| `fence` | One-shot active-leaf composer fence (`kind: "livechat"`, `s`, `rid`, `channelId`, `key`, `leaf`) verified immediately before the correlated composer input. |

### muxd local control port (`LOCAL_PORT`, default 7699)

Loopback-only, used by `muxctl`. Not carried over the relay link, registered here so the `t`
literals stay globally unique: `info`, `ls`, `err`, `killed`, `owner-ok`, `bind-ok`, `created`,
`input-ok`, `i`, `kill`.

## Frame fields

| Frame | Field | Type | Notes |
| --- | --- | --- | --- |
| `hello` | `host` | string | Host label; the relay passes it through `opaqueIdentity()` and falls back to `pc`. |
| `hello` | `protocol` | int | Must equal `4` exactly. |
| `hello` | `caps` | string[] | See [Capabilities](#capabilities). |
| `hello` | `sessions` | object[] | Session payloads; a malformed entry closes the link. |
| `sessions` | `list` | object[] | Full replacement list — not a delta. |
| `sessions` | — | — | **No field added, but the frame itself is a signal.** It arrives every 5s from `pump_status()` (`muxd/muxd.py:5327`), so the relay times it and publishes `host.frameAgeMs` / `host.frameStale` in `/api/health`. A connected host whose frames stop is reported stalled. Do not make this push conditional or skip it when idle: an idle-looking host and a wedged one would become indistinguishable, which is the failure this signal exists to catch. |
| `sessions` | `notice` | string | Optional. Set when a durability step failed (heal/rename/stop not persisted). |
| `o` | `s` | string | Session name. |
| `o` | `d` | string | base64 output bytes. |
| `resync` | `s` | string | Session name. The only field; carries no payload — the replay is what restores the screen. |
| `sb` (both ways) | `s` | string | Session name. |
| `sb` (both ways) | `rid` | string | Correlation id; the relay drops a reply whose `rid` does not match the in-flight request. |
| `sb` → muxd | `max` | int | Byte cap on the replay; defaults to `SB_SEND`. |
| `sb` → relay | `d` | string | base64 replay bytes. |
| `create` | `t`,`s`,`rid` | string | Required. `rid` must match `[A-Za-z0-9._-]{1,128}`. |
| `create` | `cols`,`rows` | int | Optional. Range `20-500` / `8-200`; a bool or out-of-range value closes the link. |
| `create` | `relaunch`,`heal` | bool | Optional flags. |
| `createResult` | `rid`,`s` | string | `s` must match the requested name or the relay fails the create. |
| `createResult` | `ok`,`created`,`retryable` | bool | `retryable` maps to HTTP `503` (uncertain) vs `409` (refused). |
| `createResult` | `detail` | string | Human-readable failure reason; empty on success. |
| `createResult` | `session` | object | Session payload. Required when `ok` is true and must carry the matching `name`. |
| `principal` | `s`,`rid`,`op` | string | Session name, request correlation (like `create`), and operation. `op` is `register`; any other value is refused `principal-invalid`. |
| `principal` | `principalId`,`keyId` | string | Bounded ids (`[A-Za-z0-9._-]{1,128}`). Identify the principal and which of its keys is being registered. |
| `principal` | `publicKeyPem` | string | PEM SubjectPublicKeyInfo; **P-256 (`secp256r1`) only**. A malformed or non-P-256 key is refused `principal-invalid` at muxd. |
| `principal` | `roles` | string[] | Optional; defaults to `["drive"]`. Each role is a bounded id. A role muxd does not recognize grants nothing — `input.durable` requires `drive`. |
| `principalResult` | `ok`,`s`,`rid` | bool,string,string | Correlated like `createResult`. `s` must match the requested session. |
| `principalResult` | `code`,`detail` | string | Refusal code (`principal-invalid`, `principal-key-in-use`, `principal-unknown-session`) plus human detail. |
| `principalResult` | `principalId`,`keyId`,`sessionUuid`,`roles`,`aclRevision`,`leaseEpoch`,`leaseHolder` | id,id,id,string[],int,int,string | The granted tuple on success. The client must cite `instanceId` (from `hello`), `sessionUuid`, `aclRevision`, and `leaseEpoch` in every `input.durable` proof. `sessionUuid` is the durable session identity, **not** `sessionId`. |
| `i` | `s`,`d` | string | Session name; base64 input bytes. |
| `resize` | `s`,`cols`,`rows` | string,int,int | Clamped to `MAX_TERM_COLS` (1000) / `MAX_TERM_ROWS` (300). |
| `tail` | `s`,`rid`,`lines` | string,string,int | `lines` defaults to 40. |
| `tailr` | `rid`,`text` | string | Plain text, not base64. |
| `rename` | `s`,`to` | string | `to` must be a strict mux name and must not already exist. |
| `heal` | `s`,`on` | string,bool | |
| `kill` / `killed` / `killResult` (relay link) | `s`,`rid`,`sessionId`,`generationId` | string | Exact name, request correlation, authoritative identity (may be empty), and nonempty generation. Browser DELETE uses the listed authoritative identity and generation, not an archive alias. |
| `livechat` | `s`,`rid`,`key`,`gen`,`sig`,`after`,`before` | string | Read-only stream query: `key` stream identity, `gen` file identity, `sig` cursor anchor, and mutually exclusive byte cursor `after` (forward) or `before` (backward). |
| `livechatr` | `ok`,`code`,`detail`,`streamKey`,`rootSessionId`,`processSessionId`,`viewedSessionId`,`speaker`,`leaf`,`liveStatus`,`fileId`,`fileSize` | mixed | Stream identity/resolution fields; `code` is stable refusal when `ok` is false. |
| `livechatr` | `events`,`startOffset`,`endOffset`,`startAnchor`,`endAnchor`,`hasOlder`,`hasNewer`,`reset`,`resetReason` | mixed | Role-separated normalized events with stable redacted ids and byte page cursors/anchors; reset reason on stream/file/gen change. |
| `fence` / `fencer` | `s`,`rid`,`channelId`,`kind`,`key`,`leaf`,`ok`,`code`,`detail` | mixed | One-shot active-leaf composer fence and fencer acknowledgement; `key`/`leaf` must match the resolved tab stream/leaf and `rid` correlates the pending input. |
| `killResult` | `ok`,`uncertain`,`detail` | bool,bool,string | `ok: false`; uncertainty maps to retryable HTTP 504. Missing acknowledgement or mere disappearance does not prove completion. |

### Session payload fields

Produced by `session_payload()` (`muxd/muxd.py:2266`), consumed by `normalizeHostSession()`
(`relay/server.js:171`). Both lists must be updated together — the relay's is an allow-list.

`name`, `alive`, `created`, `lastOut`, `cols`, `rows`, `tail`, `heal`, `localViewers`,
`localFirst`, `owner`, `hasCommand`, `shellOnly`, `ready`, `kind`, `sessionId`, `aliases`,
`identityPending`, `agentState`, `agentLabel`, `agentDetail`, `agentConfidence`.

muxd additionally emits `lifecycle`, `childPid`, `needsAttention`, and `lastOutAgeMs`, which the relay
does not forward. It also emits `agentTruth` and `agentStateSource`, which the relay *does* keep: they
survive `normalizeHostSession()` and drive the state dot and the `healEligible` recovery gate on
`/api/sessions` (see below). `kind` is one of `command` / `shell` / `dormant` / `local-tab` (a
muxtee-teed PC tab, a stream owner) / `adopted-local` (a mirrored local session muxd did not start).
The relay keeps `kind` verbatim and derives `localTab` from it for the client; it also sends `tabOwned`
on the viewer size frame when a stream owner's own geometry is in force, so the UI can lock the pin
(§7.1/§7.3). `localTab` and `tabOwned` are relay-computed and never appear on the muxd↔relay wire.

#### Process truth (`agentTruth` capability)

Additive on protocol 4 — a host without the `agentTruth` capability simply omits both fields, and a
consumer must treat their absence as `"heuristic"`.

| Field | Type | Notes |
| --- | --- | --- |
| `agentStateSource` | string | `"process"` when `agentTruth` is a fresh OS answer; `"heuristic"` when the probe is missing, stale, or failed. `agentState` is authoritative either way. |
| `agentTruth` | object | Always present when the capability is advertised; all-falsy (`AGENT_TRUTH_UNKNOWN`) when unknown. |
| `agentTruth.procAlive` | bool | The session's `childPid` process tree is really alive, fenced against pid reuse by the recorded creation time. |
| `agentTruth.cpuActiveRecent` | bool | Subtree kernel+user CPU rose since the previous probe. False on the first probe — absence of evidence, not evidence of idleness. |
| `agentTruth.exe` | string | Image name of the deepest non-ConPTY-host descendant — the process a human would call "the agent". `""` when unknown. |
| `agentTruth.checkedUtc` | string | ISO-8601 `Z` timestamp of the probe that produced this answer; `""` when never probed. |

Probes run on a dedicated bounded executor (`AGENT_TRUTH_MAX_INFLIGHT`), are cached for
`AGENT_TRUTH_TTL` (≥ 10 s), time out at `AGENT_TRUTH_PROBE_TIMEOUT` (≤ 3 s), and are never awaited
on the request path or under the state lock. A wedged probe therefore costs a session its
`"process"` source, never its responsiveness.

`name` is the exception to the allow-list shape: `normalizeHostSession()` validates it as a strict
mux name and rejects the whole session if it fails, but does **not** copy it into the returned
object — the caller keys the session map by it (`relay/server.js:207`). A new session field is not
like `name`; add it to the returned object literal.


### Manifest-only custody fields

Custody TTL fields (`lastAliveUtc`, `custodyExpiresUtc`) exist only in the durable session manifest.
They **must not** appear in `session_payload()` (the relay allow-list at `relay/server.js:171`)
because the relay has no need to see muxd-internal expiry timers and their presence would violate
the payload shape contract.
### Reserved — signed request/response/error shapes (trust amendment)

Optional envelope fields for the capabilities above. Absent unless the peer advertised the
matching capability. Presence of these fields is a *claim*, never a grant — the receiver validates
independently and rejects anything it cannot verify.

| Field | Carried on | Type | Notes |
| --- | --- | --- | --- |
| `principal` | any relay → muxd request | object | Principal claim: stable id plus the proof material muxd verifies. |
| `sig` | any signed frame | string | Detached signature over the canonical frame body. |
| `nonce` | any signed frame | string | Single-use; a replayed nonce is rejected, not re-executed. |
| `ts` | any signed frame | int | Millisecond timestamp for freshness windows. |
| `lease` | `i`, `resize` | string | Write-lease id from `muxdWriteLeaseV1`. Input outside a held lease is refused. |
| `intent` | `i` | string | Durable input-intent id from `deferredInputV1`; replaying the same id must apply the input at most once. |
| `authErr` | any muxd → relay reply | object | Structured refusal: `{ code, detail, retryable }`. Distinct from the human-readable `detail` string so the relay can branch on `code` without parsing prose. |

## Ownership

This file is owned by leaf `r.1.1`. Other campaign leaves — custody-janitor, agent-truth,
output-fairness, and the native terminal-model prong — **append** rows to the tables above. They do
not restructure the document, and they do not change the protocol number.

## `input.durable` — principal-authorized PTY input (cap `inputDurable`)

The relay host link carries `t:"i"` frames. The relay is a conduit, not an authority: such a
frame proves only that *the relay* asked for a write. muxd admits it to the PTY only when it
carries an `auth` object proving a registered principal signed for these exact bytes, on this
exact session, inside the expiry window. A frame without an accepted proof is answered with
`principal-proof-required` and performs **zero** PTY writes.

| Frame | Field | Type | Meaning |
| --- | --- | --- | --- |
| `i` | `auth.op` | string | Must be `input.durable`. |
| `i` | `auth.instanceId` | id | The muxd instance the proof was minted for. |
| `i` | `auth.principalId` | id | Who authorized the write. Becomes the intent scope `principal:<id>`. |
| `i` | `auth.keyId` | id | Which of the principal's keys signed. |
| `i` | `auth.sessionUuid` | id | muxd-generated durable session identity. **Not** `session_id` (the agent transcript/resume identity). |
| `i` | `auth.channelId` | id | Driving channel; checked against the write lease holder. |
| `i` | `auth.intentId` | id | Durable intent key, `[A-Za-z0-9._-]{1,128}`. |
| `i` | `auth.seq` | uint | Monotonic per-channel sequence, covered by the signature. |
| `i` | `auth.aclRevision` | uint | Must equal the grant's current revision; stale ⇒ `principal-acl-stale`. |
| `i` | `auth.leaseEpoch` | uint | Must equal the grant's current epoch; stale ⇒ `principal-lease-stale`. |
| `i` | `auth.issuedAtMs` | uint | Capture time. Max 2 s of future skew. |
| `i` | `auth.expiresAtMs` | uint | 5 s normal, **15 s hard maximum**. A longer window is refused, not clamped. |
| `i` | `auth.bodySha256` | hex(64) | SHA-256 of the decoded `bodyB64` bytes, hashed before anything parses them. |
| `i` | `auth.bodyB64` | base64 | The exact payload bytes. Required — the legacy `d` field is never a substitute. |
| `i` | `auth.sig` | base64 | P-256/SHA-256 signature, pinned 64-byte `r‖s`. DER is not accepted. |

Signed transcript (UTF-8, compact JSON, `separators=(",",":")`):

```
["mux-authz-v1", op, instanceId, principalId, keyId, sessionUuid, channelId,
 seq, leaseEpoch, aclRevision, issuedAtMs, expiresAtMs, intentId, bodySha256]
```

`replayPolicy` and `leaseToken` describe operation semantics and work distribution. They are
**not** authorization: a correct `replayPolicy` says what the operation means if it runs twice,
never who was allowed to run it.

### Refusal codes

| Code | Cause |
| --- | --- |
| `principal-proof-required` | No usable proof was presented at all. |
| `principal-proof-invalid` | Proof present but rejected: bad signature, body/digest mismatch, unknown or inactive key, wrong instance. |
| `principal-proof-expired` | Expired, future-dated, or a lifetime past the 15 s maximum. |
| `principal-session-mismatch` | Signed for a different `sessionUuid`. |
| `principal-not-authorized` | Principal holds no `drive` role on this session. |
| `principal-acl-stale` / `principal-lease-stale` | Cited revision/epoch no longer current. |
| `principal-lease-held` | Another channel holds the write lease. |

### Durable replay

Each executed intent persists `(principalId, keyId, intentId, bodySha256, outcome)` alongside the
fingerprint over `(principalId, keyId, sessionUuid, intentId, bodySha256)`.

| Second arrival | Result |
| --- | --- |
| Same fingerprint, settled (`completed`/`failed`) | Cached result returned; no second PTY write. |
| Different fingerprint | `intent id is already bound to a different payload`. |
| Same fingerprint, outcome never observed | Refused as uncertain and **never** auto-replayed — a client can re-key an intent, but nobody can un-type a command. |

Re-signing after a reconnect changes `issuedAtMs` only; the fingerprint is unchanged, so it is
recognized as the same operation rather than a conflicting one.

## Related wire contracts (outside this registry)

Not everything that crosses between the host PC and the viewer is a WebSocket frame, so not
everything belongs in the tables above. This one has its own document and its own enforcement.

- **`docs/terminal-element-map.md`** - OSC 21338, the gateway's semantic element map. It rides
  inside the VT byte stream (gateway -> muxtee -> muxd -> relay -> viewer) and is stripped before
  it reaches a terminal, so it has no frame type and no capability literal. That is why it is
  deliberately absent from [Frame types](#frame-types) and [Capabilities](#capabilities): adding
  it there would imply a negotiation gate that does not exist. Both files here are mirrors, byte for
  byte: the contract itself (sha256 `0cb88eaf72057b0801a4b9a8eec329f7517b72e8867a5ad0f30970febb8295a5`,
  10769 bytes) and its fixture `docs/element-map-vectors.json`, generated by the gateway codec
  (sha256 `6952c79f5e9877d1366c5d4b20b134ed1cb79e36fee50733930a306b400ba9c8`). If either hash here
  disagrees with the gateway's `contracts/element-map-21338/`, the mirror is stale: re-copy the file
  and update the hash in the same commit. The codec changed, not the registration.
