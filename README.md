# Multiplex — PC terminals live in any browser

**Keep coding sessions running on your PC, then drive them from your phone or another laptop over a self-hosted browser terminal with live grid-width handoff, fleet glance, and instant session resume.**

![Desktop and phone browsers synced on one live PC session with grid-width handoff](docs/media/multiplex-side-by-side.gif)

*Browser capture against the isolated loopback relay harness with synthetic demo sessions — full 1080p demos at [ahmedsajid.ca/multiplex](https://ahmedsajid.ca/multiplex/).*

## Run it

`relay/` is a standalone Node 22 web app and relay server with an isolated loopback test harness:

```sh
cd relay && npm ci
npm test
```

To run the relay locally against a PC host (`muxd/muxd.py`), matching the host's `MUX_HOST_TOKEN`:

```sh
cd relay && PORT=7682 MUX_HOST_TOKEN=replace-me node server.js
```

---

| | |
|---|---|
| ![Fleet view showing live status and two-line terminal tails across four PC sessions](docs/media/multiplex-fleet-switch.jpg) | ![Projects archive resuming a past session straight into a live browser terminal](docs/media/multiplex-revisit-resume.jpg) |

![Desktop and phone sharing one session while handing off terminal column width](docs/media/multiplex-side-by-side.jpg)

## Why it is hard

Sharing one live terminal between a desktop screen and a phone without garbling line wraps or turning the relay into a trust boundary is where the work sits. `muxd/muxd.py` hosts persistent ConPTY sessions on Windows while `muxd/muxrun.py` and `app/native/MuxTee` mirror already-running local consoles via `AttachConsole` and a VT-to-VK input table, dialing out over WebSocket to `relay/server.js`. Instead of letting browsers fight over terminal dimensions, devices request a resize epoch (`gridOwner` / `gridEpoch`) that `muxd` and `MuxTee` commit atomically before the relay updates viewers. The wire link (`docs/protocol-fields.md`, checked by `relay/tests/protocol-registry.test.js`) negotiates additive capabilities without bumping protocol `4`, switches hot output and input onto binary WebSocket frames (`binaryFrames`), and suppresses frames for unwatched local tabs (`watch` / `watchAck`). The relay refuses local paths and executable command fields on remote requests (`FORBIDDEN_REMOTE_KEYS`), and `relay/ops/deploy-multiplex` installs releases strictly by commit hash and SHA-256 with atomic symlink swap and automatic rollback.

## What you can do in it

- Watch and drive the same live PC terminal from a laptop browser and a phone at the same time.
- Tap the size chip on either screen to take grid ownership and reflow the terminal to that device's column width, then hand it back.
- Type prompts, send modifier keys (`Esc`, `Tab`, `Ctrl`, arrows), scroll, or use a touch pointer pad from one phone keyboard sheet without triggering mobile browser zoom.
- Scan every live hosted session and mirrored local PC tab (`muxtee`) in Fleet view with color-coded attention states and two-line terminal tails before attaching.
- Browse synced project collections (`projects.html`) and archived chats (`chats.html`), read a transcript (`reader.html`), and resume an older session straight into a live terminal tab.
- Upload images or files from a phone directly into an active PC session.

## Where to look in the code

| Area | Path |
|---|---|
| Browser terminal, phone sheet & web views | `relay/public/index.html`, `relay/public/fleet.js`, `relay/public/projects.html`, `relay/public/chats.html`, `relay/public/reader.html` |
| Web relay, WebSocket fan-out & durable state | `relay/server.js`, `relay/durable-state.js`, `relay/screen-model.js`, `relay/lease-conduit.js` |
| PC ConPTY host & console adoption | `muxd/muxd.py`, `muxd/muxrun.py`, `muxd/muxctl.py`, `muxd/host_input_intent.py` |
| Wire protocol & PC/web boundary contract | `docs/protocol-fields.md`, `docs/vocabulary.md`, `relay/tests/protocol-registry.test.js` |
| Content-addressed deploys & health monitor | `relay/ops/deploy-multiplex`, `relay/ops/multiplex-healthcheck`, `relay/ops/README.md` |
| Companion desktop archive & console tee | `app/native/MuxTee/`, `app/native/CodexLocalRetrieval.Core/Remote/` |

## Docs & tests

Start with [`docs/vocabulary.md`](docs/vocabulary.md) for the PC (`mux`) vs web (`multiplex`) split and boundary contract, [`docs/protocol-fields.md`](docs/protocol-fields.md) for the WebSocket capability registry, and [`relay/ops/README.md`](relay/ops/README.md) for self-hosted systemd provisioning and health monitoring.

Run the relay and host suites:

```sh
cd relay && npm test
pytest muxd/tests
```

## Known limits

- The session host (`muxd/`) and console tee (`app/native/MuxTee/`) target Windows ConPTY and Win32 consoles; `relay/` runs on any Linux or Node 22 host.
- The experimental phone Threads view (`relay/public/threads.js`) parses conversation structure directly out of raw terminal rows and still breaks on complex TUI layouts; switch back to Terminal view in the bottom bar whenever exact rendering matters.
- Principal-signed PTY input (`inputDurable`, P-256 proofs over raw bytes) is enforced in host tests while a default self-hosted setup gates access at the edge SSO layer (`hl-auth`) plus per-service bearer tokens.
