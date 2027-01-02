'use strict';
// HAR-48: taking the grid on a HOSTED (headless, not tee-owned) session must send muxd a resize, must
// report the committed owner to the pinning device (so the chip's spinner can resolve), and a tee-owned
// take that is never acked must fail visibly instead of hanging.
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const WebSocket = require('ws');
const { RelayHarness, FakeHost, HOST_CAPS, sleep, waitFor } = require('./harness');

const GEN = 'gen-hosted-take';
function hosted(name, over = {}) {
  return {
    name, alive: true, created: 1, lastOut: 1, cols: 80, rows: 24,
    hasCommand: true, shellOnly: false, ready: true, kind: 'hosted', owner: false,
    localFirst: false, localViewers: 0, sessionId: name + '-id', generationId: GEN,
    streamBytes: 0, aliases: [], gridOwner: 'local', gridOwnerLabel: '', gridEpoch: 0, ...over,
  };
}
function control(ws) {
  const frames = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    const s = Buffer.from(data).toString();
    if (s[0] === 'd') { try { frames.push(JSON.parse(s.slice(1))); } catch {} }
  });
  return { all: () => frames, last: () => frames[frames.length - 1] };
}
async function boot(t, sessions, env = {}) {
  const h = new RelayHarness(env);
  await h.start();
  t.after(async () => h.stop());
  const host = new FakeHost(h.port);
  await host.connect();
  host.sendHello(sessions, { caps: [...HOST_CAPS] });
  await waitFor(async () => {
    const health = await h.json('GET', '/api/health');
    return health.host && health.host.connected && health.host.protocolOk ? health : null;
  }, 'host accepted', 5000);
  t.after(() => host.close());
  return { h, host };
}
async function attach(t, h, name, cols, rows) {
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws?session=${name}&cols=${cols}&rows=${rows}`);
  const got = control(ws);
  await once(ws, 'open');
  t.after(() => { try { ws.close(); } catch {} });
  await waitFor(() => got.all().length > 0, 'first control frame');
  return { ws, got };
}
const resizes = host => host.messages.filter(m => m.t === 'resize');

test('HAR-48 a take on a hosted session asks muxd for the size and reports the pin as mine', async t => {
  const { h, host } = await boot(t, [hosted('dummy-luna')]);
  const { ws, got } = await attach(t, h, 'dummy-luna', 100, 30);
  ws.send('P');
  await waitFor(() => got.last().mode === 'pinned', 'pinned frame');
  assert.ok(resizes(host).some(r => r.s === 'dummy-luna' && r.cols === 100 && r.rows === 30), 'muxd was asked to resize');
  assert.equal(got.last().gridOwner, 'mine', 'the pinning device sees the grid as its own, so the chip resolves');
  ws.send('P0');
  await waitFor(() => got.last().mode === 'auto', 'released');
  assert.equal(got.last().gridOwner, 'local');
});

test('HAR-48 a pin re-sends the resize even when the relay already believes that size is current', async t => {
  const { h, host } = await boot(t, [hosted('dummy-luna')]);
  const { ws, got } = await attach(t, h, 'dummy-luna', 100, 30);
  await waitFor(() => resizes(host).length >= 1, 'attach-time resize');
  const before = resizes(host).length;
  ws.send('P');
  await waitFor(() => got.last().mode === 'pinned', 'pinned');
  assert.ok(resizes(host).length > before, 'the explicit take is its own request');
});

test('HAR-48 an unacked tee take fails visibly and drops the pin', async t => {
  const tab = hosted('grid-tab', { kind: 'local-tab', owner: true, localFirst: true, localViewers: 1, cols: 120, rows: 30, gridEpoch: 10 });
  const { h, host } = await boot(t, [tab], { MUX_GRID_ACK_MS: '300' });
  const { ws, got } = await attach(t, h, 'grid-tab', 100, 30);
  ws.send('P');
  await waitFor(() => resizes(host).length === 1, 'request sent');
  await waitFor(() => got.all().some(f => f.gridFail), 'a visible failure frame', 3000);
  const f = got.all().find(x => x.gridFail);
  assert.match(f.gridFail, /not confirm|no answer|timed out/i);
  assert.equal(f.mode, 'auto', 'the pin the tee never applied is dropped');
});

const tabOf = over => hosted('grid-tab', { kind: 'local-tab', owner: true, localFirst: true, localViewers: 1, cols: 120, rows: 30, gridEpoch: 10, ...over });
const ack = (host, epoch, ok, extra = {}) => host.ws.send(JSON.stringify({ t: 'gridAck', s: 'grid-tab', epoch, ok, ...extra }));

test('HAR-48 the one retry is also bounded: refusal, retry, no ack -> gridFail and the pin is dropped', async t => {
  const { h, host } = await boot(t, [tabOf()], { MUX_GRID_ACK_MS: '300' });
  const { ws, got } = await attach(t, h, 'grid-tab', 100, 30);
  ws.send('P');
  await waitFor(() => resizes(host).length === 1, 'first request');
  ack(host, resizes(host)[0].epoch, false, { reason: 'stale epoch', gridEpoch: 40 });
  await waitFor(() => resizes(host).length === 2, 'the single retry');
  await waitFor(() => got.all().some(f => f.gridFail), 'the unacked retry fails visibly', 3000);
  assert.equal(resizes(host).length, 2, 'no further retry');
  assert.equal(got.all().find(f => f.gridFail).mode, 'auto');
});

test('HAR-48 a second refusal sets gridFail', async t => {
  const { h, host } = await boot(t, [tabOf()], { MUX_GRID_ACK_MS: '5000' });
  const { ws, got } = await attach(t, h, 'grid-tab', 100, 30);
  ws.send('P');
  await waitFor(() => resizes(host).length === 1, 'first request');
  ack(host, resizes(host)[0].epoch, false, { reason: 'stale epoch', gridEpoch: 40 });
  await waitFor(() => resizes(host).length === 2, 'retry');
  ack(host, resizes(host)[1].epoch, false, { reason: 'no' });
  await waitFor(() => got.all().some(f => f.gridFail), 'refusal reaches the viewer');
  assert.match(got.all().find(f => f.gridFail).gridFail, /refused/);
});

test('HAR-48 an acked retry commits normally and raises no gridFail', async t => {
  const { h, host } = await boot(t, [tabOf()], { MUX_GRID_ACK_MS: '400' });
  const { ws, got } = await attach(t, h, 'grid-tab', 100, 30);
  ws.send('P');
  await waitFor(() => resizes(host).length === 1, 'first request');
  ack(host, resizes(host)[0].epoch, false, { reason: 'stale epoch', gridEpoch: 40 });
  await waitFor(() => resizes(host).length === 2, 'retry');
  const epoch = resizes(host)[1].epoch;
  host.sendSessions([hosted('grid-tab', { kind: 'local-tab', owner: true, localFirst: true, localViewers: 1, cols: 100, rows: 30, gridOwner: 'pin', gridEpoch: epoch, gridOwnerLabel: 'this device' })]);
  await waitFor(() => got.last().gridOwner === 'mine', 'committed');
  await sleep(600);
  assert.equal(got.all().some(f => f.gridFail), false);
  assert.equal(got.last().gridOwner, 'mine', 'the late timer did not undo the commit');
});

test('HAR-48 a take with the PC link down says so and keeps the pin for the re-pin', async t => {
  const { h, host } = await boot(t, [tabOf()]);
  const { ws, got } = await attach(t, h, 'grid-tab', 100, 30);
  host.close();
  await sleep(250);
  ws.send('P');
  await waitFor(() => got.all().some(f => f.gridFail), 'link-down failure', 3000);
  assert.match(got.all().find(f => f.gridFail).gridFail, /link is down/);
  const back = new FakeHost(h.port);
  await back.connect();
  back.sendHello([tabOf({ gridOwner: 'pin', gridEpoch: 41, cols: 100, rows: 30 })], { caps: [...HOST_CAPS, 'watch', 'watchAck'] });
  await sleep(300);
  const before = resizes(back).length;
  ws.send('v' + JSON.stringify({ cols: 96, rows: 28, vis: true, act: 1 }));
  t.after(() => back.close());
  await waitFor(() => resizes(back).length > before, 'the surviving pin re-pins after reconnect', 4000);
});

// HAR-77: the grid timer firing is not proof the tee refused. A slow PC link or a stalled muxd loop
// can land the commit seconds later; muxd then reports gridOwner 'pin' at the failed epoch. If the
// relay only drops the pin (HAR-48), that committed grid has no owner it can attribute and the
// device that actually took it never sees 'mine' again. The late commit must re-adopt the pin.
test('HAR-77 a session-list commit for a timed-out take re-adopts the pin for its device', async t => {
  const { h, host } = await boot(t, [tabOf()], { MUX_GRID_ACK_MS: '300' });
  const { ws, got } = await attach(t, h, 'grid-tab', 100, 30);
  ws.send('P');
  await waitFor(() => resizes(host).length === 1, 'request sent');
  const epoch = resizes(host)[0].epoch;
  await waitFor(() => got.all().some(f => f.gridFail), 'timed out visibly', 3000);
  assert.equal(got.last().mode, 'auto', 'the pin is dropped while nothing has committed');

  host.sendSessions([tabOf({ cols: 100, rows: 30, gridOwner: 'pin', gridEpoch: epoch, gridOwnerLabel: 'this device' })]);
  await waitFor(() => got.last().gridOwner === 'mine', 'late commit adopts the pin back', 3000);
  assert.equal(got.last().gridOwnerLabel, 'this device');
  assert.equal(got.last().gridFail, undefined, 'the failure notice is gone once the commit landed');
});

test('HAR-77 a late ok gridAck for a timed-out take re-adopts the pin', async t => {
  const { h, host } = await boot(t, [tabOf()], { MUX_GRID_ACK_MS: '300' });
  const { ws, got } = await attach(t, h, 'grid-tab', 100, 30);
  ws.send('P');
  await waitFor(() => resizes(host).length === 1, 'request sent');
  const epoch = resizes(host)[0].epoch;
  await waitFor(() => got.all().some(f => f.gridFail), 'timed out visibly', 3000);

  ack(host, epoch, true, { cols: 100, rows: 30 });
  await waitFor(() => got.last().gridOwner === 'mine', 'late ok ack adopts the pin', 3000);
  assert.equal(got.last().gridFail, undefined);
});

test('HAR-77 an unrelated late commit does not adopt the failed request', async t => {
  const { h, host } = await boot(t, [tabOf()], { MUX_GRID_ACK_MS: '300' });
  const { ws, got } = await attach(t, h, 'grid-tab', 100, 30);
  ws.send('P');
  await waitFor(() => resizes(host).length === 1, 'request sent');
  const failedEpoch = resizes(host)[0].epoch;
  await waitFor(() => got.all().some(f => f.gridFail), 'timed out visibly', 3000);

  // A commit at a different epoch (another device's take, or a later one) must not be attributed to
  // the failed request's device.
  host.ws.send(JSON.stringify({ t: 'gridAck', s: 'grid-tab', epoch: failedEpoch + 7, ok: true, cols: 90, rows: 25 }));
  host.sendSessions([tabOf({ cols: 90, rows: 25, gridOwner: 'pin', gridEpoch: failedEpoch + 7, gridOwnerLabel: 'someone else' })]);
  await sleep(300);
  assert.notEqual(got.last().gridOwner, 'mine', 'an unrelated commit is not adopted as this device pin');
});
