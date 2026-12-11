'use strict';
// HAR-47: the PC pulls an upload's bytes over the command-bridge credential (no host path, no scp), and a
// failed fetch hands the PC's own detail back instead of the fixed 'file download failed'.
const test = require('node:test');
const assert = require('node:assert/strict');
const { RelayHarness, leaseCommands, ackLeased } = require('./harness');

const BYTES = Buffer.from('PC pull payload \x00\x01\x02 end');
const tab = { name: 'tab-abc', alive: true, created: Date.now(), lastOut: Date.now(), cols: 80, rows: 24,
  hasCommand: false, shellOnly: true, ready: true, owner: true, kind: 'local-tab', sessionId: '', generationId: 'gabc123', aliases: [], tail: '' };

async function boot(t) {
  const h = new RelayHarness();
  await h.start(); t.after(() => h.stop());
  const host = await h.connectHost([tab]); t.after(() => host.close());
  const up = await h.upload('/api/upload?session=tab-abc&keep=0&name=note.bin', BYTES);
  assert.equal(up.status, 200, up.text);
  return { h, id: up.body.uploadId };
}
const bridge = h => ({ 'X-Mux-Command-Bridge': h.commandBridgeToken });

test('upload pull route: 403 without the bridge header, 200 with bytes, 404 when absent', async t => {
  const { h, id } = await boot(t);
  const route = `/api/app-commands/uploads/${id}/note.bin`;
  assert.equal((await h.request('GET', route)).status, 403, 'no credential');
  assert.equal((await h.request('GET', route, undefined, { 'X-Mux-Command-Bridge': 'wrong' })).status, 403, 'wrong credential');
  const ok = await h.request('GET', route, undefined, bridge(h));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['content-type'], 'application/octet-stream');
  assert.equal(Number(ok.headers['content-length']), BYTES.length);
  assert.equal((await h.request('GET', `/api/app-commands/uploads/${id}/missing.bin`, undefined, bridge(h))).status, 404);
  assert.equal((await h.request('GET', '/api/app-commands/uploads/unope-zzz/note.bin', undefined, bridge(h))).status, 404);
});

test('upload pull route rejects traversal and multi-segment names', async t => {
  const { h, id } = await boot(t);
  for (const bad of ['..', '%2e%2e', '..%2Fx', 'a%5Cb', '%2Fetc%2Fpasswd']) {
    const r = await h.request('GET', `/api/app-commands/uploads/${id}/${bad}`, undefined, bridge(h));
    assert.ok(r.status === 400 || r.status === 404, `${bad} -> ${r.status}`);
  }
  const r = await h.request('GET', `/api/app-commands/uploads/..%2F${id}/note.bin`, undefined, bridge(h));
  assert.ok(r.status === 400 || r.status === 404);
});

test('a failed fetchfile keeps the PC detail and exit code', async t => {
  const { h, id } = await boot(t);
  const queued = await h.json('POST', '/api/app-commands', {
    type: 'fetchfile', uploadId: id, filename: 'note.bin', keep: false, muxName: 'tab-abc', sessionId: '',
    generationId: 'gabc123', insert: 'path', intentId: 'fetch-file-har47' });
  const cmd = (await leaseCommands(h)).find(c => c.id === queued.id);
  await ackLeased(h, cmd, { ok: false, detail: 'curl: (22) HTTP 403 from relay', exitCode: 22 });
  const after = await h.json('GET', `/api/app-commands/${encodeURIComponent(cmd.id)}`);
  assert.equal(after.status, 'failed');
  assert.match(after.detail, /^file download failed: /);
  assert.match(after.detail, /HTTP 403 from relay/);
  assert.match(after.detail, /exit code 22/);
});

test('a failed fetchfile with no PC detail still reads as before', async t => {
  const { h, id } = await boot(t);
  const queued = await h.json('POST', '/api/app-commands', {
    type: 'fetchfile', uploadId: id, filename: 'note.bin', keep: false, muxName: 'tab-abc', sessionId: '',
    generationId: 'gabc123', insert: 'path', intentId: 'fetch-file-har47b' });
  const cmd = (await leaseCommands(h)).find(c => c.id === queued.id);
  await ackLeased(h, cmd, { ok: false });
  const after = await h.json('GET', `/api/app-commands/${encodeURIComponent(cmd.id)}`);
  assert.equal(after.detail, 'file download failed');
});

test('a PC detail that already starts with the base text is not prefixed twice', async t => {
  const { h, id } = await boot(t);
  const queued = await h.json('POST', '/api/app-commands', {
    type: 'fetchfile', uploadId: id, filename: 'note.bin', keep: false, muxName: 'tab-abc', sessionId: '',
    generationId: 'gabc123', insert: 'path', intentId: 'fetch-file-har47c' });
  const cmd = (await leaseCommands(h)).find(c => c.id === queued.id);
  await ackLeased(h, cmd, { ok: false, detail: 'file download failed: curl exit 22 (HTTP 404)' });
  const after = await h.json('GET', `/api/app-commands/${encodeURIComponent(cmd.id)}`);
  assert.equal(after.detail.match(/file download failed/gi).length, 1);
  assert.match(after.detail, /curl exit 22 \(HTTP 404\)/);
});
