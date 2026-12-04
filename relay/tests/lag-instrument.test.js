'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const WebSocket = require('ws');
const { RelayHarness, FakeHost, sleep } = require('./harness');

const session = { name: 'work', alive: true, created: 1, lastOut: 1, cols: 80, rows: 24,
  hasCommand: false, shellOnly: true, ready: true, kind: 'shell', sessionId: '', sessionUuid: 'u', aliases: [] };

async function exercise(t, env) {
  const h = new RelayHarness(env); await h.start(); t.after(() => h.stop());
  const host = new FakeHost(h.port); await host.connect(); t.after(() => host.close());
  host.sendHello([session]);
  const viewer = new WebSocket(`ws://127.0.0.1:${h.port}/ws?session=work`);
  await once(viewer, 'open'); t.after(() => viewer.close());
  const sb = await host.waitFor(m => m.t === 'sb', 'scrollback'); host.sendScrollback('work', '', sb);
  viewer.send('ix');
  const input = await host.waitFor(m => m.t === 'i', 'plain input');
  assert.equal(input.d, Buffer.from('x').toString('base64'));
  host.sendOutput('work', 'x');
  await sleep(50);
  return h.stdout;
}

test('instrument off preserves plain input without INSTR output', async t => {
  const stdout = await exercise(t, {});
  assert.equal(stdout.includes('INSTR '), false);
});

test('instrumented plain input reports relay forwarding and first echo timings', async t => {
  const stdout = await exercise(t, { MUX_INSTRUMENT: '1' });
  const records = stdout.split(/\r?\n/).filter(line => line.startsWith('INSTR ')).map(line => JSON.parse(line.slice(6)));
  assert.ok(records.some(r => r.path === 'input' && r.relayForwardMs >= 0));
  assert.ok(records.some(r => r.path === 'input-echo' && r.relaySendToFirstEchoMs >= 0));
});
