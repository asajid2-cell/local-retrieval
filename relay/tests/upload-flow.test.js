'use strict';
// T11: a photo taken from the phone must reach the session and be viewable, on the tabs the owner
// actually uses - teed local tabs. Those have NO chat session id ('' by design), so the insertion
// fence, which used to demand a non-empty sessionId at every layer, refused every insert on them.
// These tests pin the transport (upload -> list -> raw -> rendered preview) and the fence: an exact
// tab epoch (generationId) is the local tab's whole identity, while anything stale or malformed
// still fails closed and a chat tab keeps passing its real sessionId through.
const test = require('node:test');
const assert = require('node:assert/strict');
const { RelayHarness, freePort, launchBrowser, waitFor, leaseCommands, ackLeased } = require('./harness');

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64');

function localTab(extra = {}) {
  return {
    name: 'tab-abc', alive: true, created: Date.now(), lastOut: Date.now(), cols: 80, rows: 24,
    hasCommand: false, shellOnly: true, ready: true, owner: true, kind: 'local-tab',
    sessionId: '', generationId: 'gabc123', aliases: [], tail: '', ...extra,
  };
}

async function harnessFor(t, session) {
  const h = new RelayHarness();
  h.fixedPort = await freePort();
  h.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${h.fixedPort}`;
  await h.start(); t.after(() => h.stop());
  const host = await h.connectHost([session]);
  t.after(() => host.close());
  return { h, host };
}

async function queueUpload(h, session = 'tab-abc', name = 'shot.png') {
  const up = await h.upload(`/api/upload?session=${encodeURIComponent(session)}&keep=0&name=${encodeURIComponent(name)}`, PNG);
  assert.equal(up.status, 200, up.text);
  assert.ok(up.body && up.body.uploadId, 'upload id missing');
  return up.body.uploadId;
}

function insertBody(uploadId, overrides = {}) {
  return {
    type: 'fetchfile', uploadId, filename: 'shot.png', keep: false,
    muxName: 'tab-abc', sessionId: '', generationId: 'gabc123', insert: 'path',
    intentId: 'fetch-file-' + Math.random().toString(16).slice(2),
    ...overrides,
  };
}

test('a teed tab insert is accepted with its epoch as the identity, and the PC gets both', async t => {
  const { h } = await harnessFor(t, localTab());
  const uploadId = await queueUpload(h);
  const queued = await h.json('POST', '/api/app-commands', insertBody(uploadId));
  assert.ok(queued.id, 'command not queued');
  const leased = await leaseCommands(h);
  const cmd = leased.find(c => c.id === queued.id);
  assert.ok(cmd, 'fetchfile command never reached the PC bridge');
  assert.equal(cmd.type, 'fetchfile');
  assert.equal(cmd.sessionId, '', 'a teed tab sends its empty session id, not a fabricated one');
  assert.equal(cmd.generationId, 'gabc123', 'the epoch is what the PC re-checks against the live tab');
  assert.equal(cmd.uploadId, uploadId);
  assert.equal(cmd.insert, 'path');
  await ackLeased(h, cmd, { ok: true, onPc: true });
  const after = await h.json('GET', `/api/app-commands/${encodeURIComponent(cmd.id)}`);
  assert.equal(after.status, 'done');
  assert.match(after.detail, /inserted into the mux prompt/);
});

test('a chat tab still carries its real sessionId through the same command', async t => {
  const { h } = await harnessFor(t, localTab({ kind: 'shell', sessionId: 'chat-9', generationId: 'gchat' }));
  const uploadId = await queueUpload(h);
  const queued = await h.json('POST', '/api/app-commands',
    insertBody(uploadId, { sessionId: 'chat-9', generationId: 'gchat' }));
  const cmd = (await leaseCommands(h)).find(c => c.id === queued.id);
  assert.equal(cmd.sessionId, 'chat-9');
  await ackLeased(h, cmd, { ok: true });
});

test('the fence fails closed: no epoch, or a malformed session id, is refused before queueing', async t => {
  const { h } = await harnessFor(t, localTab());
  const uploadId = await queueUpload(h);
  const noEpoch = await h.request('POST', '/api/app-commands', insertBody(uploadId, { generationId: '' }));
  assert.equal(noEpoch.status, 400, 'insertion without an epoch must be refused');
  const badSid = await h.request('POST', '/api/app-commands', insertBody(uploadId, { sessionId: 'bad id!' }));
  assert.equal(badSid.status, 400, 'a malformed session id must be refused');
});

test('upload from the phone is viewable: tile, listing, raw bytes, and a real rendered preview', async t => {
  let browser;
  try { browser = await launchBrowser(); } catch (e) { t.skip('Chromium unavailable: ' + (e && e.message)); return; }
  t.after(() => browser.close());
  const { h } = await harnessFor(t, localTab());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(`http://127.0.0.1:${h.fixedPort}/?s=tab-abc`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => (window._sessions || []).some(s => s.name === 'tab-abc'));
  await page.evaluate(() => connect('tab-abc'));
  await page.evaluate(() => openUpload());
  await page.waitForSelector('#uploaddlg[open]');
  await page.setInputFiles('#fileinput', { name: 'shot.png', mimeType: 'image/png', buffer: PNG });
  await waitFor(async () => (await page.locator('.wstile').count()) > 0, 'uploaded tile rendered');

  const listed = await h.json('GET', '/api/uploads?session=tab-abc');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].image, true);
  assert.equal(listed[0].size, PNG.length, 'the relay stored every byte');
  const raw = await h.request('GET', `/api/uploads/${encodeURIComponent(listed[0].id)}/raw`);
  assert.equal(raw.status, 200, 'the uploaded file must be readable back');

  await page.locator('.wstile').first().click();
  await page.waitForSelector('.wsdetail');
  const preview = await waitFor(() => page.evaluate(() => {
    const img = document.querySelector('.wspreview img');
    return img && img.naturalWidth ? { w: img.naturalWidth, h: img.naturalHeight } : null;
  }), 'the preview image actually rendered');
  assert.deepEqual(preview, { w: 1, h: 1 });

  // The insert leaves through the relay queue; the PC bridge here is the test itself.
  await page.getByRole('button', { name: 'Add to prompt' }).click();
  const leased = await waitFor(async () => {
    const cmds = await leaseCommands(h);
    return cmds.find(c => c.type === 'fetchfile') || null;
  }, 'insert command reached the bridge');
  assert.equal(leased.sessionId, '');
  assert.equal(leased.generationId, 'gabc123');
  await ackLeased(h, leased, { ok: true, onPc: true });
  await waitFor(() => page.evaluate(() => !document.getElementById('uploaddlg').open), 'dialog closes on confirmation');
  const uploads = await h.json('GET', '/api/uploads?session=tab-abc');
  assert.equal(uploads[0].onPc, true, 'the workspace marks the file as present on the PC');
});
