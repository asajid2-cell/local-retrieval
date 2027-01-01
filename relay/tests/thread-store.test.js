'use strict';
// T10: the conversation must outlive the page. An agent TUI repaints in place, so history is not in the
// byte stream; the only way to keep it is to observe the screen and merge. The relay now runs the SAME
// segmenter on its own screen model, so a reader who reloads - or was never attached - still has the
// turns. These tests drive the real relay with a real agent screen and assert the store, the merge and
// that it survives a relay restart.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RelayHarness, freePort, launchBrowser, waitFor } = require('./harness');

const SESSION = 'tab-thr';

// Captured shape from a live agent screen: the glyph sits at column 0 and body text is indented.
// The frame REPAINTS IN PLACE (home + clear-below), the way an agent TUI does - a plain append would
// scroll the old screen into scrollback and turn this into a test of two screens, not of a repaint.
function screen(replyExtra = '') {
  const lines = [
    '     [10/Nov/2026:22:38:53 "GET /auth/login 200',
    '⏺ Paired and drove the set.',
    '',
    '  What the set did:',
    '',
    '  Two fixes, gated and deployed:',
    ...(replyExtra ? ['  ' + replyExtra] : []),
    '',
    '✻ Cooked for 46m 39s',
    '❯ ',
  ];
  return '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
}

function sessionRow() {
  return {
    name: SESSION, alive: true, created: Date.now(), lastOut: Date.now(), cols: 100, rows: 30,
    hasCommand: true, shellOnly: false, ready: true, owner: true, kind: 'local-tab',
    sessionId: '', generationId: 'gthreads', aliases: [], tail: '',
  };
}

async function boot(t, stateDir) {
  const h = new RelayHarness();
  h.fixedPort = await freePort();
  if (stateDir) h.env.MUX_STATE_DIR = stateDir;
  h.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${h.fixedPort}`;
  await h.start(); t.after(() => h.stop());
  const host = await h.connectHost([sessionRow()]);
  t.after(() => host.close());
  return { h, host };
}

async function waitThreads(h, fn, label) {
  return waitFor(async () => {
    const body = await h.json('GET', `/api/threads/${SESSION}`);
    return fn(body) || null;
  }, label, 10000);
}

test('the relay keeps a conversation no viewer saw', async t => {
  const { h, host } = await boot(t);
  host.sendOutput(SESSION, screen());
  const body = await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    const assistant = msgs.find(m => m.role === 'assistant');
    return assistant && /Paired and drove the set/.test(assistant.text) ? d : null;
  }, 'stored assistant message');
  const msgs = body.leaves.flatMap(l => l.messages);
  assert.ok(msgs.length >= 2, 'the screen is several messages, not one blob');
  assert.ok(body.build, 'the store reports the segmenter build it was rendered with');
});

test('the same screen twice does not duplicate a turn', async t => {
  const { h, host } = await boot(t);
  host.sendOutput(SESSION, screen());
  const first = await waitThreads(h, d => {
    const n = (d.leaves || []).flatMap(l => l.messages).length;
    return n >= 2 ? n : null;
  }, 'first observation stored');
  host.sendOutput(SESSION, screen());
  await new Promise(r => setTimeout(r, 2000));
  const again = await h.json('GET', `/api/threads/${SESSION}`);
  assert.equal(again.leaves.flatMap(l => l.messages).length, first, 'a repaint that changes nothing must append nothing');
});

test('a streaming reply grows in place instead of appending a second copy', async t => {
  const { h, host } = await boot(t);
  host.sendOutput(SESSION, screen(''));
  await waitThreads(h, d => {
    const a = (d.leaves || []).flatMap(l => l.messages).find(m => m.role === 'assistant');
    return a && a.text.includes('Paired') ? true : null;
  }, 'first frame stored');
  host.sendOutput(SESSION, screen('It is enrolled now.'));
  const grown = await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    const assistants = msgs.filter(m => m.role === 'assistant');
    return assistants.length === 1 && /enrolled now/.test(assistants[0].text) ? msgs : null;
  }, 'the grown reply replaced the short one, not duplicated it');
  assert.equal(grown.filter(m => m.role === 'assistant').length, 1);
});

test('the conversation survives a relay restart on the same state directory', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-threads-'));
  const first = await boot(t, stateDir);
  first.host.sendOutput(SESSION, screen('Kept across a restart.'));
  await waitThreads(first.h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /Kept across a restart/.test(m.text)) ? true : null;
  }, 'first run stored the turn');
  await new Promise(r => setTimeout(r, 2200));   // let the debounced write land
  await first.h.stop();
  const second = new RelayHarness();
  second.fixedPort = await freePort();
  second.env.MUX_STATE_DIR = stateDir;
  second.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${second.fixedPort}`;
  await second.start(); t.after(() => second.stop());
  const body = await second.json('GET', `/api/threads/${SESSION}`);
  const msgs = (body.leaves || []).flatMap(l => l.messages);
  assert.ok(msgs.some(m => /Kept across a restart/.test(m.text)), 'history is restored from disk');
});

test('the phone shows stored history its own buffer no longer has', async t => {
  let browser;
  try { browser = await launchBrowser(); } catch (e) { t.skip('Chromium unavailable: ' + (e && e.message)); return; }
  t.after(() => browser.close());
  const { h, host } = await boot(t);
  // The turn happened before any viewer existed.
  host.sendOutput(SESSION, screen('It happened while nobody watched.'));
  await waitThreads(h, d => (d.leaves || []).flatMap(l => l.messages)
    .some(m => /happened while nobody watched/.test(m.text)) ? true : null, 'turn stored server-side');

  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(`http://127.0.0.1:${h.fixedPort}/?s=${SESSION}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(s => (window._sessions || []).some(x => x.name === s), SESSION);
  await page.evaluate(s => connect(s), SESSION);
  await waitFor(() => host.messages.some(m => m.t === 'sb' && m.s === SESSION), 'scrollback request');
  // The live screen the phone paints carries NONE of that turn - just a fresh prompt.
  host.sendScrollback(SESSION, '❯ ', { t: 'sb', s: SESSION, rid: host.messages.filter(m => m.t === 'sb').pop().rid });
  await page.evaluate(() => setMobileView('threads'));
  const label = await waitFor(() => page.evaluate(() => {
    const el = document.getElementById('threads');
    if (!el) return null;
    const hit = Array.from(el.querySelectorAll('.th-msg')).find(n => n.textContent.includes('happened while nobody watched'));
    return hit ? hit.textContent.trim().slice(0, 240) : null;
  }), 'stored turn rendered in Threads');
  assert.match(label, /happened while nobody wat/);
});

const LIVE_CAP = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'har56-live-screen.json'), 'utf8'));

function liveRows(tick) {
  const rows = LIVE_CAP.rows.map(r => Object.assign({}, r));
  for (const r of rows) {
    if (/Nebulizing/.test(r.text)) {
      r.text = r.text.replace(/\(\d+s\b/, '(' + (49 + tick) + 's').replace(/↓\s*[\d.]+k tokens/, '↓ ' + (2.2 + tick / 10).toFixed(1) + 'k tokens');
    }
    if (/Thinking… 4s/.test(r.text)) {
      r.text = r.text.replace(/4s · ~422 tokens/, (4 + tick) + 's · ~' + (422 + tick * 3) + ' tokens');
    }
    if (/in\s*·\s*280 out\s*·\s*context/.test(r.text)) {
      r.text = r.text.replace(/712 in · 280 out/, (712 + tick) + ' in · ' + (280 + tick) + ' out');
    }
  }
  return rows;
}

test('HAR-56 relay store: actual live screen ticks stay one tight history, no footer/spinner duplicates', t => {
  const { createThreadStore } = require('../thread-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-threads-live-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const store = createThreadStore(dir);
  t.after(() => store.reset('tab-live'));
  let firstCount = null;
  let firstIds = null;
  for (let tick = 0; tick <= 40; tick++) {
    store.observe('tab-live', { type: 'normal', rows: liveRows(tick) }, LIVE_CAP.cols);
    const msgs = (store.list('tab-live').leaves || []).flatMap(l => l.messages);
    if (firstCount === null) { firstCount = msgs.length; firstIds = msgs.map(m => m.id); }
    assert.equal(msgs.length, firstCount, `tick ${tick} must not append a duplicate block`);
    assert.deepEqual(msgs.map(m => m.id), firstIds, `tick ${tick} must keep stable ids`);
  }
  const body = store.list('tab-live');
  assert.equal(body.schemaVersion, 2);
  const msgs = (body.leaves || []).flatMap(l => l.messages);
  assert.ok(msgs.length >= 6 && msgs.length <= 12, `captured live screen must be one tight block, got ${msgs.length}`);
  assert.equal(msgs.filter(m => /Nebulizing…/.test(m.text)).length, 0, 'transient spinner is not stored');
  assert.ok(!msgs.some(m => /\bin\s*·\s*\d+(?:\.\d+)?k?\s+out\s*·\s*context\s+\d/.test(m.text)), 'gateway footer is not stored');
  assert.equal(new Set(msgs.map(m => m.id)).size, msgs.length, 'ids are unique');
  assert.equal(msgs.filter(m => m.role === 'peer' && /Peer request from Leaf 34/.test(m.text)).length, 1,
    'the peer header is a single peer message, not swallowed');
});

test('HAR-56 relay store: polluted v1 record is archived read-only and active history starts clean', t => {
  const { createThreadStore } = require('../thread-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-threads-legacy-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const threadsDir = path.join(dir, 'threads');
  fs.mkdirSync(threadsDir, { recursive: true });
  const raw = fs.readFileSync(path.join(__dirname, 'fixtures', 'har56-live-server-v1-excerpt.json'), 'utf8');
  fs.writeFileSync(path.join(threadsDir, 'tab-legacy.json'), raw);
  const store = createThreadStore(dir);
  const listed = store.list('tab-legacy');
  assert.equal(listed.schemaVersion, 2);
  assert.equal((listed.leaves || []).flatMap(l => l.messages).length, 0, 'legacy polluted messages are never hydrated as clean history');
  const backup = path.join(threadsDir, 'tab-legacy.legacy-v1.json');
  assert.equal(fs.readFileSync(backup, 'utf8'), raw, 'raw v1 record is archived byte-for-byte for audit');
  // Fresh observations reconstruct the active record cleanly.
  store.observe('tab-legacy', { type: 'normal', rows: liveRows(0) }, LIVE_CAP.cols);
  const clean = (store.list('tab-legacy').leaves || []).flatMap(l => l.messages);
  assert.ok(clean.length >= 6 && clean.length <= 12, 'fresh active history holds only clean current turns');
  assert.ok(fs.existsSync(backup) && fs.readFileSync(backup, 'utf8') === raw, 'backup remains untouched');
  store.persist('tab-legacy');
  // A fresh process reads the clean v2 active record, not the legacy raw.
  const reloaded = createThreadStore(dir);
  const after = (reloaded.list('tab-legacy').leaves || []).flatMap(l => l.messages);
  assert.equal(after.length, clean.length, 'clean record survives a restart');
  const legacy = store.legacy('tab-legacy');
  assert.equal(legacy && legacy.archived, true, 'legacy archive has a read-only access path');
  assert.ok(legacy.records.some(r => r.file === 'tab-legacy.legacy-v1.json' && r.data), 'legacy endpoint data is preserved');
});

test('HAR-56 relay store: archive failure fails closed and never overwrites the only v1 copy', t => {
  const { createThreadStore } = require('../thread-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-threads-legacy-fail-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const threadsDir = path.join(dir, 'threads');
  fs.mkdirSync(threadsDir, { recursive: true });
  const raw = fs.readFileSync(path.join(__dirname, 'fixtures', 'har56-live-server-v1-excerpt.json'), 'utf8');
  const file = path.join(threadsDir, 'tab-fail.json');
  fs.writeFileSync(file, raw);
  // Force the archive target to be a directory so the backup cannot be created.
  fs.mkdirSync(path.join(threadsDir, 'tab-fail.legacy-v1.json'));
  const store = createThreadStore(dir);
  const listed = store.list('tab-fail');
  assert.equal(listed.schemaVersion, 1, 'unarchived legacy store is not advertised as clean v2');
  assert.ok(listed.legacyError, 'the archive failure is surfaced');
  assert.equal(fs.readFileSync(file, 'utf8'), raw, 'original v1 file is untouched after failed archive');
  assert.equal(store.observe('tab-fail', { type: 'normal', rows: liveRows(0) }, LIVE_CAP.cols), false,
    'observations fail closed while the archive cannot be verified');
  assert.equal(fs.readFileSync(file, 'utf8'), raw, 'no write replaces the original after failed archive');
});

test('HAR-56 relay store: read/parse failure fails closed and retries safely after the file is valid', t => {
  const { createThreadStore } = require('../thread-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-threads-load-fail-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const threadsDir = path.join(dir, 'threads');
  fs.mkdirSync(threadsDir, { recursive: true });
  const file = path.join(threadsDir, 'tab-readfail.json');
  fs.writeFileSync(file, '{not valid json');
  const store = createThreadStore(dir);
  const bad = store.list('tab-readfail');
  assert.equal(bad.schemaVersion, 1, 'an unreadable file is not advertised as clean v2');
  assert.ok(bad.loadError, 'the read/parse failure is surfaced');
  assert.equal(fs.readFileSync(file, 'utf8'), '{not valid json', 'original file is untouched');
  assert.equal(store.observe('tab-readfail', { type: 'normal', rows: liveRows(0) }, LIVE_CAP.cols), false,
    'observations fail closed while the load error stands');
  assert.equal(fs.readFileSync(file, 'utf8'), '{not valid json', 'no write overwrites the unreadable original');
  // File becomes valid (e.g. a transient lock cleared): next load retries safely, archives, and starts clean.
  const raw = fs.readFileSync(path.join(__dirname, 'fixtures', 'har56-live-server-v1-excerpt.json'), 'utf8');
  fs.writeFileSync(file, raw);
  const recovered = store.list('tab-readfail');
  assert.equal(recovered.schemaVersion, 2, 'retry after a valid read migrates cleanly');
  assert.ok(fs.existsSync(path.join(threadsDir, 'tab-readfail.legacy-v1.json')), 'valid legacy record is archived');
  assert.equal(fs.readFileSync(path.join(threadsDir, 'tab-readfail.legacy-v1.json'), 'utf8'), raw);
});

test('HAR-56 relay store: an existing unreadable path (EISDIR) fails closed and retries after repair', t => {
  const { createThreadStore } = require('../thread-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-threads-eisdir-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const threadsDir = path.join(dir, 'threads');
  fs.mkdirSync(threadsDir, { recursive: true });
  const file = path.join(threadsDir, 'tab-dir.json');
  fs.mkdirSync(file);   // readFileSync throws EISDIR on an existing path
  const store = createThreadStore(dir);
  const bad = store.list('tab-dir');
  assert.equal(bad.schemaVersion, 1);
  assert.ok(bad.loadError, 'an unreadable existing path surfaces loadError');
  assert.equal(store.observe('tab-dir', { type: 'normal', rows: liveRows(0) }, LIVE_CAP.cols), false,
    'observations fail closed while the existing path cannot be read');
  fs.rmdirSync(file);
  const raw = fs.readFileSync(path.join(__dirname, 'fixtures', 'har56-live-server-v1-excerpt.json'), 'utf8');
  fs.writeFileSync(file, raw);
  const recovered = store.list('tab-dir');
  assert.equal(recovered.schemaVersion, 2, 'repairing the path allows a safe retry/migration');
  assert.equal(fs.readFileSync(path.join(threadsDir, 'tab-dir.legacy-v1.json'), 'utf8'), raw);
});

test('HAR-60 relay store: repairing a v2 store joins fragments non-destructively and backs up the raw file', t => {
  const { createThreadStore } = require('../thread-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-threads-prehar60-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const threadsDir = path.join(dir, 'threads');
  fs.mkdirSync(threadsDir, { recursive: true });
  const block = [
    { id: 1, role: 'assistant', lead: '●', text: "● Leaf 21's", kind: 'text' },
    { id: 2, role: 'thought', lead: '∴', text: '∴ Thinking · ~1 tokens\n\n.', kind: 'text' },
    { id: 3, role: 'assistant', lead: '●', text: '● fixed-build simulator run got approved with a real mint and is being verified now.', kind: 'text' },
    { id: 4, role: 'user', lead: '❯', text: '❯ Continue', kind: 'text' },
  ];
  const msgs = [];
  for (let i = 0; i < 6; i++) msgs.push(...block.map(m => ({ ...m })));
  const raw = JSON.stringify({ v: 1, schemaVersion: 2, build: 'old-build', leaves: { '': { nextId: 99, msgs } } });
  const file = path.join(threadsDir, 'tab-prehar60.json');
  fs.writeFileSync(file, raw);
  const store = createThreadStore(dir);
  const listed = store.list('tab-prehar60');
  const repaired = listed.leaves.flatMap(l => l.messages);
  assert.equal(repaired.length, 12, '6 repeated 4-message blocks become 6 × 2 messages (joined Leaf reply + Continue); nothing is deleted by repetition');
  assert.match(repaired[0].text, /^● Leaf 21's fixed-build simulator run got approved/);
  assert.equal(repaired.filter(m => /Continue/.test(m.text)).length, 6, 'every recorded Continue turn is preserved');
  const backup = path.join(threadsDir, 'tab-prehar60.pre-har60.json');
  assert.ok(fs.existsSync(backup), 'the raw pre-repair file is retained');
  assert.equal(fs.readFileSync(backup, 'utf8'), raw, 'the backup is byte-identical to the original');
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(onDisk.leaves[''].msgs.length, 12, 'the repaired store is persisted after the verified backup');
  const reloaded = createThreadStore(dir);
  assert.equal(reloaded.list('tab-prehar60').leaves.flatMap(l => l.messages).length, 12, 'a reload keeps the repaired store stable');
  assert.equal(fs.readFileSync(backup, 'utf8'), raw, 'the backup is untouched by later loads');
});

test('HAR-60 resetWithArchive archives the raw store read-back-verified before clearing it', t => {
  const { createThreadStore } = require('../thread-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-threads-reset-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const threadsDir = path.join(dir, 'threads');
  fs.mkdirSync(threadsDir, { recursive: true });
  const raw = JSON.stringify({ v: 1, schemaVersion: 2, build: 'old-build', leaves: { '': { nextId: 9, msgs: [
    { id: 1, role: 'user', lead: '❯', text: '❯ Continue', kind: 'text' },
    { id: 2, role: 'assistant', lead: '●', text: '● repeated polluted frame', kind: 'text' },
    { id: 3, role: 'user', lead: '❯', text: '❯ Continue', kind: 'text' },
    { id: 4, role: 'assistant', lead: '●', text: '● repeated polluted frame', kind: 'text' },
  ] } } });
  const file = path.join(threadsDir, 'tab-reset.json');
  fs.writeFileSync(file, raw);
  const store = createThreadStore(dir);
  assert.equal(store.list('tab-reset').leaves[0].messages.length, 4, 'the polluted store loads as-is');
  const out = store.resetWithArchive('tab-reset');
  assert.equal(out.removed, true);
  assert.ok(out.archived && /\.pre-reset(?:-[0-9a-f]+)?\.json$/.test(out.archived), 'returns the archive file name');
  const backup = path.join(threadsDir, out.archived);
  assert.ok(fs.existsSync(backup), 'the pre-reset archive exists');
  assert.equal(fs.readFileSync(backup, 'utf8'), raw, 'the archive is byte-identical to the raw active file');
  assert.ok(!fs.existsSync(file), 'the active store is cleared only after the archive is verified');
  assert.deepEqual(store.list('tab-reset').leaves, [], 'the in-memory store is empty after reset');
  const again = store.resetWithArchive('tab-reset');
  assert.deepEqual(again, { removed: false, archived: null }, 'a repeat reset is an idempotent no-op');
  // A later observation starts a fresh clean history, and the old archive is untouched by it.
  store.reset('tab-reset');
  assert.equal(fs.readFileSync(backup, 'utf8'), raw, 'the archive survives later store activity');
});

test('HAR-60 POST /api/threads/:name/reset archives and resets via the owner-gated relay route', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-threads-reset-http-'));
  t.after(() => { try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch {} });
  const { h, host } = await boot(t, stateDir);
  host.sendOutput(SESSION, screen('Kept before reset.'));
  await waitThreads(h, d => (d.leaves || []).flatMap(l => l.messages).some(m => /Kept before reset/.test(m.text)) ? true : null, 'turn stored');
  // Deliberately reset BEFORE the debounced write (WRITE_DELAY_MS=1500): the latest in-memory
  // observations must be persisted and archived, not lost when the timer is cancelled.
  const before = await h.json('GET', `/api/threads/${SESSION}`);
  assert.ok(before.leaves.flatMap(l => l.messages).length >= 2, 'store has messages before reset');
  assert.ok(!fs.existsSync(path.join(stateDir, 'threads', SESSION + '.json')), 'no active file yet (pre-debounce reset)');
  const reset = await h.json('POST', `/api/threads/${SESSION}/reset`);
  assert.equal(reset.ok, true);
  assert.equal(reset.name, SESSION);
  assert.equal(reset.removed, true);
  assert.ok(reset.archived && /\.pre-reset/.test(reset.archived), 'the response names the verified archive');
  const archived = path.join(stateDir, 'threads', reset.archived);
  assert.ok(fs.existsSync(archived), 'the archive file is on disk');
  const archivedData = JSON.parse(fs.readFileSync(archived, 'utf8'));
  assert.ok(archivedData.leaves, 'the archive is the raw store JSON');
  assert.ok(JSON.stringify(archivedData.leaves).includes('Kept before reset'), 'the pre-debounce in-memory observation is in the archive');
  const after = await h.json('GET', `/api/threads/${SESSION}`);
  assert.deepEqual(after.leaves, [], 'the active store is empty after reset');
  const again = await h.json('POST', `/api/threads/${SESSION}/reset`);
  assert.equal(again.removed, false, 'a second reset is an idempotent no-op');
  assert.equal(again.archived, null);
  // Fresh observations rebuild a clean history.
  host.sendOutput(SESSION, screen('Fresh after reset.'));
  const rebuilt = await waitThreads(h, d => (d.leaves || []).flatMap(l => l.messages).some(m => /Fresh after reset/.test(m.text)) ? d : null, 'fresh history rebuilt');
  assert.ok(rebuilt.leaves.flatMap(l => l.messages).some(m => /Fresh after reset/.test(m.text)), 'threads rebuild cleanly after reset');
});


test('HAR-60 resetWithArchive flushes latest in-memory observations before archiving (pre-debounce)', t => {
  const { createThreadStore } = require('../thread-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-threads-reset-mem-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const store = createThreadStore(dir);
  const rows = [
    { i: 0, text: '❯ question before debounce', wrapped: false },
    { i: 1, text: '', wrapped: false },
    { i: 2, text: '● assistant reply before debounce', wrapped: false },
  ];
  assert.equal(store.observe('tab-mem', { rows, type: 'normal' }, 100), true, 'observation merged into memory');
  const file = path.join(dir, 'threads', 'tab-mem.json');
  assert.ok(!fs.existsSync(file), 'the debounced write has not landed yet');
  const out = store.resetWithArchive('tab-mem');
  assert.equal(out.removed, true);
  const archived = JSON.parse(fs.readFileSync(path.join(dir, 'threads', out.archived), 'utf8'));
  const texts = (archived.leaves[''].msgs || []).map(m => m.text);
  assert.ok(texts.some(x => /question before debounce/.test(x)) && texts.some(x => /assistant reply before debounce/.test(x)),
    'the latest in-memory history is persisted into the archive before the active store is cleared');
  assert.deepEqual(store.list('tab-mem').leaves, [], 'memory is empty after reset');
});

test('HAR-60 resetWithArchive never overwrites an unreadable store; it archives the raw file as-is', t => {
  const { createThreadStore } = require('../thread-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-threads-reset-bad-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const threadsDir = path.join(dir, 'threads');
  fs.mkdirSync(threadsDir, { recursive: true });
  const file = path.join(threadsDir, 'tab-bad.json');
  const raw = '{not valid json at all';
  fs.writeFileSync(file, raw);
  const store = createThreadStore(dir);
  const listed = store.list('tab-bad');
  assert.ok(listed.loadError, 'the corrupt store reports a load error and fails closed');
  assert.equal(fs.readFileSync(file, 'utf8'), raw, 'the original file is untouched by the failed load');
  const out = store.resetWithArchive('tab-bad');
  assert.equal(out.removed, true);
  const archived = path.join(threadsDir, out.archived);
  assert.ok(fs.existsSync(archived), 'the raw file is archived');
  assert.equal(fs.readFileSync(archived, 'utf8'), raw, 'the archive is the original raw bytes, not an overwritten store');
  assert.ok(!fs.existsSync(file), 'the active file is cleared only after the raw archive verified');
  assert.deepEqual(store.list('tab-bad').leaves, [], 'the errored entry is dropped from memory');
});
