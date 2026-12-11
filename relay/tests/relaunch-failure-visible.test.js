'use strict';
// HAR-50: a refused relaunch (muxd `create REFUSED: ...`, or a PC bridge command that fails) must hand its
// status and detail back to the page, and a failed command must be readable by its intent id so a page
// that lost the response can still show why.
const test = require('node:test');
const assert = require('node:assert/strict');
const { RelayHarness } = require('./harness');

const REFUSAL = 'create REFUSED: fresh session identity has not been captured';
function dormant(name, id) {
  return { name, alive: false, created: 1000, lastOut: 1000, cols: 100, rows: 30, hasCommand: true, shellOnly: false, ready: false, kind: 'dormant', sessionId: id, aliases: [] };
}
async function boot(t, sessions) {
  const h = new RelayHarness();
  await h.start();
  t.after(async () => h.stop());
  const host = await h.connectHost(sessions);
  t.after(() => host.close());
  await h.json('POST', '/api/projects', { schemaVersion: 3, decks: [], collections: [], allChats: [], runningSessions: [], runningVerified: true });
  return { h, host };
}

test('HAR-50 a muxd create refusal reaches the relaunch response with its detail', async t => {
  const { h, host } = await boot(t, [dormant('refused', 'refused-id')]);
  const post = h.request('POST', '/api/sessions/refused/relaunch', { intentId: 'relaunch-har50-a' });
  const create = await host.waitFor(m => m.t === 'create' && m.s === 'refused', 'relaunch create');
  host.sendCreateResult(create, { ok: false, created: false, detail: REFUSAL });
  const res = await post;
  assert.equal(res.status, 409);
  assert.equal(res.body.ok, false);
  assert.ok(res.body.error, 'a human-readable error');
  assert.equal(res.body.detail, REFUSAL, 'the refusal text is carried verbatim');
});

test('HAR-50 a failed PC-bridge relaunch carries a non-empty failure detail', async t => {
  // No saved command and a requested identity: the relaunch is routed through the PC bridge.
  const { h } = await boot(t, [{ name: 'bridged', alive: false, created: 1000, lastOut: 1000, cols: 100, rows: 30, hasCommand: false, shellOnly: false, ready: false, kind: 'dormant', sessionId: '', aliases: [] }]);
  const intentId = 'relaunch-har50-b';
  const post = h.request('POST', '/api/sessions/bridged/relaunch', { intentId, sessionId: 'abc123-session', tool: 'claude' });
  // The bridge consumer leases the startmux command and reports failure.
  const { leaseCommands, ackLeased } = require('./harness');
  let leased = [];
  for (let i = 0; i < 40 && !leased.length; i++) {
    leased = await leaseCommands(h);
    if (!leased.length) await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(leased.length, 1, 'the startmux command was queued');
  await ackLeased(h, leased[0], { ok: false });
  const res = await post;
  assert.equal(res.status, 409);
  assert.match(res.body.error, /refused/i);
  assert.ok(res.body.detail, 'failure detail present, not blank');
});
