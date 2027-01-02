'use strict';
// HAR-64: the leaf-handoff notice through the real relay.
//
// The gateway emits an optional top-level `handoff: {active:true, label?, releaseKey}` on its OSC 21338
// element map while a leaf owns the terminal, and clears it by omitting the field. The relay must carry
// that field through clipFrame into the viewer's `E` frame, drop a malformed notice like any other
// corrupt map, and clear the notice when the stream boundary drops the cached map.
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const WebSocket = require('ws');
const { RelayHarness, FakeHost, sleep, waitFor, HOST_CAPS } = require('./harness');

const NAME = 'emap';
const session = {
  name: NAME, alive: true, created: 1, lastOut: 1, cols: 80, rows: 24,
  hasCommand: false, shellOnly: true, ready: true, kind: 'shell',
  sessionId: '', sessionUuid: 's-emap', aliases: [],
};

function makeSequence(frame) {
  const body = Buffer.from(JSON.stringify(frame), 'utf8').toString('base64url');
  return Buffer.concat([Buffer.from('\x1b]21338;', 'latin1'), Buffer.from(body, 'latin1'), Buffer.from('\x1b\\', 'latin1')]);
}

function collect(viewer) {
  const bytes = [];
  const texts = [];
  viewer.on('message', (data, isBinary) => {
    if (isBinary) bytes.push(Buffer.from(data));
    else texts.push(data.toString());
  });
  return { bytes: () => Buffer.concat(bytes), texts: () => texts.slice() };
}
const maps = got => got.texts().filter(s => s[0] === 'E').map(s => JSON.parse(s.slice(1)));

async function boot(t) {
  const h = new RelayHarness();
  await h.start();
  t.after(async () => h.stop());
  const host = new FakeHost(h.port);
  await host.connect();
  t.after(() => host.close());
  host.sendHello([session], { caps: [...HOST_CAPS] });
  return { h, host };
}

async function newestSb(host, before) {
  await waitFor(() => host.messages.filter(m => m.t === 'sb' && m.s === NAME).length > before, 'scrollback request', 8000);
  return host.messages.filter(m => m.t === 'sb' && m.s === NAME).at(-1);
}

async function attach(t, h, host, reply = '') {
  const before = host.messages.filter(m => m.t === 'sb' && m.s === NAME).length;
  const viewer = new WebSocket(`ws://127.0.0.1:${h.port}/ws?session=${NAME}`);
  const got = collect(viewer);
  await once(viewer, 'open');
  t.after(() => viewer.close());
  host.sendScrollback(NAME, reply, await newestSb(host, before));
  await sleep(80);
  return { viewer, got };
}

test('a handoff notice is forwarded to viewers and clears when the next map omits it', async t => {
  const { h, host } = await boot(t);
  const { got } = await attach(t, h, host);

  const handoff = { active: true, label: '#5 probe', releaseKey: 'Ctrl-\\' };
  host.sendOutput(NAME, makeSequence({ v: 1, gen: 1, cols: 80, rows: 24, els: [], handoff }).toString('latin1'));
  await waitFor(() => maps(got).length === 1, 'handoff map forwarded', 8000);
  assert.deepEqual(maps(got)[0], { v: 1, gen: 1, cols: 80, rows: 24, els: [], handoff });

  // The emitter clears by omitting the field entirely (no active:false form), with a new gen.
  host.sendOutput(NAME, makeSequence({ v: 1, gen: 2, cols: 80, rows: 24, els: [] }).toString('latin1'));
  await waitFor(() => maps(got).length === 2, 'clearing map forwarded', 8000);
  assert.deepEqual(maps(got)[1], { v: 1, gen: 2, cols: 80, rows: 24, els: [] });
  assert.equal('handoff' in maps(got)[1], false, 'the cleared frame carries no handoff field');
});

test('a malformed handoff notice drops the whole map frame and never reaches a viewer', async t => {
  const { h, host } = await boot(t);
  const { got } = await attach(t, h, host);

  host.sendOutput(NAME, makeSequence({
    v: 1, gen: 1, cols: 80, rows: 24, els: [],
    handoff: { active: false, releaseKey: 'Ctrl-\\' },
  }).toString('latin1'));
  await sleep(150);
  assert.deepEqual(maps(got), [], 'a malformed handoff must not be forwarded');
  assert.deepEqual(got.texts().filter(s => s[0] === 'E'), []);

  // A valid map still works afterwards.
  host.sendOutput(NAME, makeSequence({ v: 1, gen: 2, cols: 80, rows: 24, els: [] }).toString('latin1'));
  await waitFor(() => maps(got).length === 1, 'later valid map forwarded', 8000);
  assert.equal('handoff' in maps(got)[0], false);
});

test('a viewer attaching while a handoff is current receives the cached notice', async t => {
  const { h, host } = await boot(t);
  const { viewer: first } = await attach(t, h, host);
  const handoff = { active: true, label: '#9', releaseKey: 'Ctrl-\\' };
  host.sendOutput(NAME, makeSequence({ v: 1, gen: 1, cols: 80, rows: 24, els: [], handoff }).toString('latin1'));
  await sleep(120);

  const before = host.messages.filter(m => m.t === 'sb' && m.s === NAME).length;
  const second = new WebSocket(`ws://127.0.0.1:${h.port}/ws?session=${NAME}`);
  const got = collect(second);
  await once(second, 'open');
  t.after(() => second.close());
  host.sendScrollback(NAME, '', await newestSb(host, before));
  await waitFor(() => maps(got).length === 1, 'cached map delivered', 8000);
  assert.deepEqual(maps(got)[0].handoff, handoff, 'the re-sent map keeps the handoff notice');
  first.close();
});

test('a stream boundary drops the cached handoff and tells attached viewers it is gone', async t => {
  const { h, host } = await boot(t);
  const { got } = await attach(t, h, host);

  const handoff = { active: true, label: '#5 probe', releaseKey: 'Ctrl-\\' };
  host.sendOutput(NAME, makeSequence({ v: 1, gen: 7, cols: 80, rows: 24, els: [], handoff }).toString('latin1'));
  await waitFor(() => maps(got).length === 1, 'handoff map forwarded', 8000);

  const beforeSb = host.messages.filter(m => m.t === 'sb' && m.s === NAME).length;
  host.ws.send(JSON.stringify({ t: 'resync', s: NAME }));
  await waitFor(() => host.messages.filter(m => m.t === 'sb' && m.s === NAME).length > beforeSb, 'post-resync scrollback request', 8000);
  host.sendScrollback(NAME, 'PROMPT> \r\n', host.messages.filter(m => m.t === 'sb' && m.s === NAME).at(-1));
  await sleep(120);

  const all = maps(got);
  assert.equal(all.length, 2, 'the boundary sends a clearing map frame');
  assert.equal('handoff' in all[1], false, 'the cleared frame has no handoff');
  assert.equal(all[1].els.length, 0, 'nothing to paint after the boundary');

  // A viewer attaching after the boundary must not receive the pre-boundary handoff map.
  const before2 = host.messages.filter(m => m.t === 'sb' && m.s === NAME).length;
  const second = new WebSocket(`ws://127.0.0.1:${h.port}/ws?session=${NAME}`);
  const got2 = collect(second);
  await once(second, 'open');
  t.after(() => second.close());
  await sleep(120);
  assert.deepEqual(maps(got2), [], 'no cached handoff map after the boundary');
  assert.equal(before2, host.messages.filter(m => m.t === 'sb' && m.s === NAME).length, 'warm model answers the attach');
});
