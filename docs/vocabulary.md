# Vocabulary and the PC/web boundary (HAR-35)

"mux" used to name three things (the tee, the host daemon, the product), so "is this the Win32 app or the relay?" was ambiguous. The coupling between the halves is correct and stays; only the words change. One repo, two halves.

## Glossary

| Word | Means | Components |
|---|---|---|
| **mux** / the **mux side** | everything on the PC | `muxtee` (tee, `app/native/MuxTee`), `muxd` (host daemon, `muxd/muxd.py`), `muxrun`/`muxctl` (`muxd/`), the WinUI app (`app/`) |
| **multiplex** | everything on the web | the relay (`relay/server.js`) and the phone/browser page (`relay/public/`) |
| **mux session** | a terminal hosted by muxd on the PC | listed by muxd as `sessions` |
| **PC tab** | a local terminal teed by muxtee and mirrored to the web | `localTab` in the session list |

Rules: never write "the mux" for a side; say "the mux side" or name the component (muxd, muxtee, the app). Never write "multiplex" for the PC. UI copy that names the PC says "your PC"; it names the web half "multiplex" only where the user must tell halves apart. Splitting the repos is explicitly not the plan.

## Boundary contract

The boundary is exactly two things: the **command channel** and **session identity**. Nothing else crosses it.

### 1. Command channel (relay queues, the PC consumes)
Note: the consumer of the queue is the WinUI app's `RemoteBridge`, not muxd; muxd is reached over the host WebSocket (section 3).
- Enqueue: web owner `POST /api/app-commands` (`relay/server.js:2959`); poll an outcome with `GET /api/app-commands/:id` (`:3334`).
- Lease: PC consumer `POST /api/app-commands/lease` (`:3222`) with `{owner, limit<=16, waitMs}`; the relay claims pending commands and marks them `leased` with `leaseOwner/leaseToken/leaseExpiresAt` (`:3152`, serialised at `:2836`). Expired leases revert to `pending` (`:3157-3159`).
- Ack: `POST /api/app-commands/:id/ack` (`:3268`) reports `done`/`failed` with the lease token.
- Handshake/auth: lease and ack are admitted only from loopback (`isTrustedLocal`, `:178`) carrying the `x-mux-command-bridge` header (`COMMAND_BRIDGE_HEADER`, `:202`, enforced `:212-216`). The header lives in `~/.config/mux/command-bridge.header` (`relay/ops/README.md`, "The command-bridge credential"). The PC sends it over ssh+curl: `app/native/CodexLocalRetrieval.Core/Remote/RemoteBridge.cs:908-913`.
- The write lease itself is not the relay's: muxd decides roles/aclRevision/leaseEpoch; the relay is a conduit (`relay/server.js:24-26`, `:2689`).

### 2. Session identity (PC to phone)
- muxd builds the session list (`sess_list()`) and sends it in the WS `hello` (`muxd/muxd.py:6633`) and in every `sessions` frame (`:6664`, `:6790`, ...). The manifest is `sessions.json` (`manifest_payload`, `:4423`).
- The relay validates it (`m.t === 'hello'` `relay/server.js:3847`, `m.t === 'sessions'` `:3957`), normalises it (`:600-660`) and keeps it in `hostSessions` (`:416`). The page reads only `hostSessions`.
- Agent/shell truth (`agentTruth`, `agentStateSource`) is produced on the PC (`muxd/muxd.py:2381`, `:4856`), advertised by cap `agentTruth` (`:1445`) and only normalised, never invented, by the relay (`relay/server.js:655-657`). Truth flows PC to phone; leases flow relay to PC.

### 3. Host link verbs (relay to muxd)
Frames per the header of `muxd/muxd.py:8-10`: `create`, `kill`, `rename`, `resize`, `ls` (also a one-shot first frame, `:6470`). Handlers: `create` `:6749`, `kill` `:6992`. Caps list: `:1445`.

### 4. Lease/ack resize (grid ownership)
- The relay requests a grid with `requestTabGrid` (`relay/server.js:5254`): `resize{s, epoch, owner, cols, rows}`, epoch = host `gridEpoch + 1`; the request is pending until committed.
- muxd holds state in `owner_request_grid` (`muxd/muxd.py:4093`) and does not move the grid until the tee answers.
- The tee (muxtee) answers `sizeAck{epoch, ok, cols, rows, paneCols, paneRows}` (`app/native/MuxTee/MuxLink.cs:236-240`); muxd commits in `owner_size_ack` (`muxd/muxd.py:4118`, dispatch `:5012`).
- The commit surfaces back to the relay as `gridOwner`/`gridEpoch` in the next `sessions` frame; the relay clears its pending request when the epoch matches (`relay/server.js:3957-3998`). A refusal arrives as `gridAck` (`:4075`).

## UI copy to apply (follow-up, after the campaign PRs merge)
Not changed here because `relay/public/*` is under concurrent edit. Evidence: `grep -rniE "the mux\b|mux session|mux name|mux prompt|mux generation" relay/public relay/server.js`.

| Location | Current | Change |
|---|---|---|
| `relay/public/index.html:5634` | "It is not a mux session and cannot be relaunched from the web." | "It is a local PC terminal, not a PC-hosted session, so it cannot be relaunched from the web." |
| `relay/public/index.html:5648` | "...or open locally with mux" | "...or open it on your PC with muxrun" |
| `relay/public/index.html:5975` | "restarts the mux session on your PC" | "restarts the session on your PC" |
| `relay/public/index.html:6017` | "stops the listed PC-hosted mux generations" | "stops the listed PC-hosted sessions" |
| `relay/public/index.html:6107` | comment "multiplex tab (mux session)" | "web tab (PC session)" |
| `relay/public/projects.html:616` | "verified chat identity and mux name" | "verified chat identity and session name" |
| `relay/public/projects.html:1159` | "N mux session(s) blocked/stale" | "N PC session(s) blocked/stale" |
| `relay/public/projects.html:355`, `:1095` | comments "mux session name", "mux-tab" | "PC session name"; leave the `mux-tab` identifier |
| `relay/server.js:3071` | comment "start the mux session here" | "start the PC session here" |
| `relay/server.js:3315` | detail "inserted into the mux prompt" | "inserted into the session prompt" (also update `relay/tests/upload-flow.test.js:66`) |
| `relay/tests/resume-picker-dom.test.js:151` | message "must name the mux" | "must name the session" |

Page titles already say "multiplex" (`index.html:9`, `chats.html:7`, `projects.html:7`, `reader.html:7`); keep. Identifiers (`muxName`, `mux-tab`, `x-mux-command-bridge`) are wire/storage names and must not be renamed.
