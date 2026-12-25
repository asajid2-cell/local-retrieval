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
    '✻ Cooking… (46m 39s)',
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

test('a repaint with leading context and changing timer status does not duplicate the real turns', async t => {
  const { h, host } = await boot(t);
  host.sendOutput(SESSION, screen());
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.filter(m => m.role === 'assistant').length === 1 ? true : null;
  }, 'first turn stored');
  for (let i = 0; i < 4; i++) {
    const lines = [
      '  unrelated earlier row',
      '⏺ Paired and drove the set.',
      '',
      `✻ Cooking… (46m ${40 + i}s)`,
      '❯ ',
    ];
    host.sendOutput(SESSION, '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n');
    await new Promise(r => setTimeout(r, 300));
  }
  await new Promise(r => setTimeout(r, 1600));
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const msgs = body.leaves.flatMap(l => l.messages);
  assert.equal(msgs.filter(m => m.role === 'assistant').length, 1,
    `the assistant turn must not duplicate: ${JSON.stringify(msgs.map(m => [m.role, m.text]))}`);
  assert.equal(msgs.filter(m => m.role === 'status').length, 1,
    'the changing timer is one status slot, not one per tick');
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
    return hit ? hit.textContent.trim() : null;
  }), 'stored turn rendered in Threads');
  assert.match(label, /happened while nobody wat/);
});

test('a disappeared transient status is persisted as a change', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-threads-transient-'));
  const { h, host } = await boot(t, stateDir);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ hi',
    '⏺ answer',
    '✻ Thinking… (1s)',
    '❯ ',
  ]));
  await waitThreads(h, d => (d.leaves || []).flatMap(l => l.messages)
    .some(m => m.role === 'status' && /Thinking/.test(m.text)) ? true : null, 'running status stored');
  host.sendOutput(SESSION, redraw([
    '❯ hi',
    '⏺ answer',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /answer/.test(m.text)) && !msgs.some(m => m.role === 'status') ? true : null;
  }, 'transient removed in memory');
  await new Promise(r => setTimeout(r, 2300));
  const saved = JSON.parse(fs.readFileSync(path.join(stateDir, 'threads', `${SESSION}.json`), 'utf8'));
  const msgs = Object.values(saved.leaves || {}).flatMap(l => l.msgs || []);
  assert.ok(msgs.some(m => /answer/.test(m.text)), 'the substantive turn was persisted');
  assert.equal(msgs.filter(m => m.role === 'status').length, 0,
    'transient disappearance alone must mark the leaf dirty and reach disk');
});

test('changed multiline turns with the same first line do not overwrite stored history', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ q',
    '⏺ Result',
    '  alpha',
    '❯ ',
  ]));
  await waitThreads(h, d => (d.leaves || []).flatMap(l => l.messages)
    .some(m => /Result[\s\S]*alpha/.test(m.text)) ? true : null, 'first body stored');
  host.sendOutput(SESSION, redraw([
    '❯ q',
    '⏺ Result',
    '  bravo',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages).filter(m => m.role === 'assistant');
    return msgs.some(m => /alpha/.test(m.text)) && msgs.some(m => /bravo/.test(m.text)) ? true : null;
  }, 'divergent body preserved beside the first');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const assistants = body.leaves.flatMap(l => l.messages).filter(m => m.role === 'assistant');
  assert.ok(assistants.some(m => /alpha/.test(m.text)), 'the first body is not overwritten');
  assert.ok(assistants.some(m => /bravo/.test(m.text)), 'the changed body is preserved as a new turn');
});

test('floating overlap keeps a divergent leading body when later turns match history', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ q',
    '⏺ Result',
    '  alpha',
    '❯ A',
    '⏺ B',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /Result[\s\S]*alpha/.test(m.text)) && msgs.some(m => /B/.test(m.text)) ? true : null;
  }, 'record with alpha, A and B stored');
  host.sendOutput(SESSION, redraw([
    '⏺ Result',
    '  bravo',
    '❯ A',
    '⏺ B',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages).filter(m => m.role === 'assistant');
    return msgs.some(m => /alpha/.test(m.text)) && msgs.some(m => /bravo/.test(m.text)) ? true : null;
  }, 'leading divergent body preserved beside recorded history');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const assistants = body.leaves.flatMap(l => l.messages).filter(m => m.role === 'assistant');
  assert.ok(assistants.some(m => /alpha/.test(m.text)), 'recorded first body survives');
  assert.ok(assistants.some(m => /bravo/.test(m.text)), 'floating-overlap divergent body is not dropped');
});

test('floating overlap keeps a longer prefix-compatible leading body', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ q',
    '⏺ Result',
    '  alpha',
    '❯ A',
    '⏺ B',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /Result[\s\S]*alpha/.test(m.text)) && msgs.some(m => /B/.test(m.text)) ? true : null;
  }, 'record with alpha, A and B stored');
  host.sendOutput(SESSION, redraw([
    '⏺ Result',
    '  alpha completed',
    '❯ new question',
    '❯ A',
    '⏺ B',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /alpha completed/.test(m.text)) && msgs.some(m => /new question/.test(m.text)) ? true : null;
  }, 'longer leading body and unseen turn stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const msgs = body.leaves.flatMap(l => l.messages);
  assert.ok(msgs.some(m => /alpha completed/.test(m.text)), 'longer prefix-compatible body is kept');
  assert.ok(msgs.some(m => /new question/.test(m.text)), 'unseen turn is preserved');
});

test('floating overlap places unseen leading turns around recorded anchors in order', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ AWORD',
    '⏺ BWORD',
    '❯ CWORD',
    '⏺ DWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /DWORD/.test(m.text)) ? true : null;
  }, 'record with A/B/C/D stored');
  host.sendOutput(SESSION, redraw([
    '❯ XWORD',
    '❯ AWORD',
    '❯ YWORD',
    '⏺ BWORD',
    '❯ CWORD',
    '⏺ DWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /XWORD/.test(m.text)) && msgs.some(m => /YWORD/.test(m.text)) ? true : null;
  }, 'leading turns stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const order = body.leaves.flatMap(l => l.messages)
    .map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0])
    .filter(Boolean);
  assert.deepEqual(order.slice(-6), ['XWORD', 'AWORD', 'YWORD', 'BWORD', 'CWORD', 'DWORD']);
});

test('floating leading update targets the nearest preceding compatible turn', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ A',
    '⏺ Result',
    '  alpha',
    '❯ middle',
    '⏺ Result',
    '  alpha',
    '❯ C',
    '⏺ D',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /D/.test(m.text)) && msgs.filter(m => /Result/.test(m.text)).length >= 2 ? true : null;
  }, 'record with two alpha turns stored');
  host.sendOutput(SESSION, redraw([
    '⏺ Result',
    '  alpha completed',
    '❯ new question',
    '❯ C',
    '⏺ D',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /alpha completed/.test(m.text)) && msgs.some(m => /new question/.test(m.text)) ? true : null;
  }, 'longer leading body and unseen question stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const msgs = body.leaves.flatMap(l => l.messages);
  const assistants = msgs.filter(m => m.role === 'assistant').map(m => {
    if (/Result[\s\S]*completed/.test(m.text)) return 'result-completed';
    if (/Result[\s\S]*alpha/.test(m.text)) return 'result-alpha';
    return 'D';
  });
  assert.deepEqual(assistants, ['result-alpha', 'result-completed', 'D']);
  assert.ok(msgs.some(m => /new question/.test(m.text)));
});

test('suppressed repaint does not mutate recorded history', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '⏺ Result',
    '  alpha',
    '⏺ ZWORD',
    '⏺ Result',
    '  alpha completed',
    '⏺ BWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /BWORD/.test(m.text)) && msgs.some(m => /alpha completed/.test(m.text)) ? true : null;
  }, 'record A/Z/A+/B stored');
  host.sendOutput(SESSION, redraw([
    '⏺ XWORD',
    '⏺ Result',
    '  alpha completed',
    '⏺ Result',
    '  alpha completed',
    '⏺ BWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /XWORD/.test(m.text)) ? true : null;
  }, 'repaint leading X stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const msgs = body.leaves.flatMap(l => l.messages);
  const norm = text => /Result[\s\S]*completed/.test(text) ? 'A+'
    : /Result[\s\S]*alpha/.test(text) ? 'A'
      : (text.match(/[A-Z]+WORD/) || [''])[0];
  const seq = msgs.map(m => norm(m.text)).filter(Boolean);
  assert.deepEqual(seq.slice(-5), ['A', 'ZWORD', 'XWORD', 'A+', 'BWORD']);
});

test('exact repeated block followed by a new turn collapses', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ AWORD',
    '⏺ BWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /BWORD/.test(m.text)) ? true : null;
  }, 'record A/B stored');
  host.sendOutput(SESSION, redraw([
    '❯ AWORD',
    '⏺ BWORD',
    '❯ AWORD',
    '⏺ BWORD',
    '❯ CWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /CWORD/.test(m.text)) ? true : null;
  }, 'new C turn stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const order = body.leaves.flatMap(l => l.messages)
    .map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
  assert.deepEqual(order.slice(-3), ['AWORD', 'BWORD', 'CWORD']);
});

test('repeated repaint block preserves a prompt paired with a divergent reply', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ AWORD',
    '⏺ BWORD',
    '❯ CWORD',
    '⏺ DWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /DWORD/.test(m.text)) ? true : null;
  }, 'record A/B/C/D stored');
  host.sendOutput(SESSION, redraw([
    '❯ AWORD',
    '⏺ BWORD',
    '❯ CWORD',
    '⏺ DWORD',
    '❯ AWORD',
    '⏺ BWORD',
    '❯ CWORD',
    '⏺ EWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /EWORD/.test(m.text)) ? true : null;
  }, 'new E reply stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const order = body.leaves.flatMap(l => l.messages)
    .map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
  assert.deepEqual(order, ['AWORD', 'BWORD', 'CWORD', 'DWORD', 'CWORD', 'EWORD']);
});

test('divergent-reply repaint is idempotent across repeated observations and a fresh turn', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  const repaint = [
    '❯ AWORD', '⏺ BWORD',
    '❯ CWORD', '⏺ DWORD',
    '❯ AWORD', '⏺ BWORD',
    '❯ CWORD', '⏺ EWORD',
    '❯ ',
  ];
  host.sendOutput(SESSION, redraw([
    '❯ AWORD', '⏺ BWORD',
    '❯ CWORD', '⏺ DWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /DWORD/.test(m.text)) ? true : null;
  }, 'record A/B/C/D stored');
  host.sendOutput(SESSION, redraw(repaint));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    const order = msgs.map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
    return order.length === 6 && order[4] === 'CWORD' && order[5] === 'EWORD' ? true : null;
  }, 'first divergent repaint stored');
  host.sendOutput(SESSION, redraw(repaint));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    const order = msgs.map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
    return order.length === 6 && order[4] === 'CWORD' && order[5] === 'EWORD' ? true : null;
  }, 'second repaint keeps history');
  host.sendOutput(SESSION, redraw(repaint.slice(0, -1).concat(['❯ FWORD', '❯ '])));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /FWORD/.test(m.text)) ? true : null;
  }, 'fresh F turn stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const order = body.leaves.flatMap(l => l.messages)
    .map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
  assert.deepEqual(order, ['AWORD', 'BWORD', 'CWORD', 'DWORD', 'CWORD', 'EWORD', 'FWORD']);
});

test('repeated repaint with a pending prompt converges and accepts the response', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  const repaintLines = [
    '❯ AWORD', '⏺ BWORD',
    '❯ CWORD', '⏺ DWORD',
    '❯ AWORD', '⏺ BWORD',
    '❯ FWORD',
  ];
  const repaint = repaintLines.concat(['❯ ']);
  host.sendOutput(SESSION, redraw([
    '❯ AWORD', '⏺ BWORD',
    '❯ CWORD', '⏺ DWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /DWORD/.test(m.text)) ? true : null;
  }, 'record A/B/C/D stored');
  host.sendOutput(SESSION, redraw(repaint));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    const order = msgs.map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
    return order.length === 5 && order[4] === 'FWORD' ? true : null;
  }, 'first pending repaint stored');
  host.sendOutput(SESSION, redraw(repaint));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    const order = msgs.map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
    return order.length === 5 && order[4] === 'FWORD' ? true : null;
  }, 'second pending repaint converged');
  host.sendOutput(SESSION, redraw(repaintLines.concat(['⏺ GWORD', '❯ '])));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /GWORD/.test(m.text)) ? true : null;
  }, 'assistant response G stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const order = body.leaves.flatMap(l => l.messages)
    .map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
  assert.deepEqual(order, ['AWORD', 'BWORD', 'CWORD', 'DWORD', 'FWORD', 'GWORD']);
});

test('clipped repaint converges without duplicating pending prompts', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ AWORD', '⏺ BWORD',
    '❯ CWORD', '⏺ DWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /DWORD/.test(m.text)) ? true : null;
  }, 'record A/B/C/D stored');
  const clippedLines = ['⏺ DWORD', '❯ AWORD', '⏺ BWORD', '❯ FWORD'];
  host.sendOutput(SESSION, redraw(clippedLines.concat(['❯ '])));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    const order = msgs.map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
    return order.length === 5 && order[4] === 'FWORD' ? true : null;
  }, 'first clipped repaint stored');
  host.sendOutput(SESSION, redraw(clippedLines.concat(['❯ '])));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    const order = msgs.map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
    return order.length === 5 && order[4] === 'FWORD' ? true : null;
  }, 'second clipped repaint converged');
  host.sendOutput(SESSION, redraw(clippedLines.concat(['⏺ GWORD', '❯ '])));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /GWORD/.test(m.text)) ? true : null;
  }, 'clipped repaint response G stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const order = body.leaves.flatMap(l => l.messages)
    .map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
  assert.deepEqual(order, ['AWORD', 'BWORD', 'CWORD', 'DWORD', 'FWORD', 'GWORD']);
});

test('completed clipped repaint converges when replayed', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ AWORD', '⏺ BWORD',
    '❯ CWORD', '⏺ DWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /DWORD/.test(m.text)) ? true : null;
  }, 'record A/B/C/D stored');
  const repaintLines = ['⏺ DWORD', '❯ AWORD', '⏺ BWORD', '❯ FWORD'];
  host.sendOutput(SESSION, redraw(repaintLines.concat(['❯ '])));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    const order = msgs.map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
    return order.length === 5 && order[4] === 'FWORD' ? true : null;
  }, 'first clipped repaint stored');
  host.sendOutput(SESSION, redraw(repaintLines.concat(['❯ '])));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    const order = msgs.map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
    return order.length === 5 && order[4] === 'FWORD' ? true : null;
  }, 'second clipped repaint converged');
  const completedLines = repaintLines.concat(['⏺ GWORD']);
  host.sendOutput(SESSION, redraw(completedLines.concat(['❯ '])));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    const order = msgs.map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
    return order.length === 6 && order[5] === 'GWORD' ? true : null;
  }, 'completed clipped repaint G stored');
  host.sendOutput(SESSION, redraw(completedLines.concat(['❯ '])));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    const order = msgs.map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
    return order.length === 6 && order[5] === 'GWORD' ? true : null;
  }, 'replayed completed clipped repaint converged');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const order = body.leaves.flatMap(l => l.messages)
    .map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
  assert.deepEqual(order, ['AWORD', 'BWORD', 'CWORD', 'DWORD', 'FWORD', 'GWORD']);
});

test('clipped duplicate context preserves a novel user/assistant pairing', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ AWORD', '⏺ BWORD',
    '❯ CWORD', '⏺ DWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /DWORD/.test(m.text)) ? true : null;
  }, 'record A/B/C/D stored');
  host.sendOutput(SESSION, redraw([
    '❯ AWORD', '⏺ BWORD',
    '❯ CWORD', '⏺ DWORD',
    '❯ AWORD', '⏺ DWORD',
    '❯ AWORD', '⏺ BWORD',
    '❯ FWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /FWORD/.test(m.text)) ? true : null;
  }, 'novel pairing and F stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const order = body.leaves.flatMap(l => l.messages)
    .map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
  assert.deepEqual(order, ['AWORD', 'BWORD', 'CWORD', 'DWORD', 'AWORD', 'DWORD', 'FWORD']);
});

test('floating merge keeps duplicate blocks as ordering anchors', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ AWORD', '⏺ BWORD',
    '❯ CWORD', '⏺ DWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /DWORD/.test(m.text)) ? true : null;
  }, 'record A/B/C/D stored');
  host.sendOutput(SESSION, redraw([
    '❯ XWORD', '⏺ YWORD',
    '❯ AWORD', '⏺ BWORD',
    '❯ ZWORD', '⏺ WWORD',
    '❯ CWORD', '⏺ DWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /WWORD/.test(m.text)) ? true : null;
  }, 'anchored leading history stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const order = body.leaves.flatMap(l => l.messages)
    .map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
  assert.deepEqual(order, ['XWORD', 'YWORD', 'AWORD', 'BWORD', 'ZWORD', 'WWORD', 'CWORD', 'DWORD']);
});

test('covered pending prompt allows a repeated prompt with a second response', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ AWORD', '⏺ BWORD', '❯ CWORD', '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /CWORD/.test(m.text)) ? true : null;
  }, 'pending C stored');
  host.sendOutput(SESSION, redraw([
    '❯ AWORD', '⏺ BWORD', '❯ CWORD',
    '⏺ DWORD', '❯ CWORD', '⏺ EWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /EWORD/.test(m.text)) ? true : null;
  }, 'repeated C and E stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const order = body.leaves.flatMap(l => l.messages)
    .map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
  assert.deepEqual(order, ['AWORD', 'BWORD', 'CWORD', 'DWORD', 'CWORD', 'EWORD']);
});

test('duplicate suppression preserves the reply to a novel user prompt', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ AWORD', '⏺ BWORD',
    '❯ CWORD', '⏺ DWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /DWORD/.test(m.text)) ? true : null;
  }, 'record A/B/C/D stored');
  host.sendOutput(SESSION, redraw([
    '❯ AWORD', '⏺ BWORD',
    '❯ CWORD', '⏺ DWORD',
    '❯ XWORD', '⏺ BWORD',
    '❯ CWORD', '⏺ DWORD',
    '❯ FWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /FWORD/.test(m.text)) ? true : null;
  }, 'novel reply and F stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const order = body.leaves.flatMap(l => l.messages)
    .map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
  assert.deepEqual(order, ['AWORD', 'BWORD', 'CWORD', 'DWORD', 'XWORD', 'BWORD', 'FWORD']);
});

test('clipped-context suppression preserves the response to an aligned pending prompt', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ AWORD', '⏺ BWORD', '❯ CWORD', '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /CWORD/.test(m.text)) ? true : null;
  }, 'pending C stored');
  host.sendOutput(SESSION, redraw([
    '❯ AWORD', '⏺ BWORD', '❯ CWORD',
    '⏺ BWORD', '❯ AWORD', '⏺ BWORD',
    '❯ CWORD', '⏺ EWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /EWORD/.test(m.text)) ? true : null;
  }, 'pending response and E stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const order = body.leaves.flatMap(l => l.messages)
    .map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
  assert.deepEqual(order, ['AWORD', 'BWORD', 'CWORD', 'BWORD', 'CWORD', 'EWORD']);
});

test('floating leading trailing trim preserves the reply to a novel user prompt', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const recPrefix = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
  ];
  const leading = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
  ];
  const overlap = [m('user', 'G'), m('assistant', 'H')];
  const out = sb.MuxThreads.mergeLeadingTurns(recPrefix, leading, x => x, null, overlap)
    .concat(overlap);
  assert.deepEqual(Array.from(out, x => x.text), ['A', 'B', 'C', 'D', 'X', 'B', 'G', 'H']);
});

test('reply protection survives intervening activity rows', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'D')];
  const live = [
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'), m('activity', 'T'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'), m('user', 'F'),
  ];
  const out = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(out, x => x.text), ['X', 'T', 'B', 'F']);
});

test('activity row matching history cannot consume the awaited reply in a duplicate block', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const act = m('activity', 'T');
  const rec = [
    m('user', 'A'), act, m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
  ];
  const live = [
    m('user', 'A'), act, m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'), act, m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'F'),
  ];
  const out = sb.MuxThreads.filterRepaintTail(rec, live, 5);
  assert.deepEqual(Array.from(out, x => x.text), ['X', 'T', 'B', 'F']);
});

test('reply protection initializes across a trailing activity row', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const act = m('activity', 'T');
  const rec = [
    m('user', 'A'), act, m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'), m('activity', 'T'),
  ];
  const live = rec.concat([
    m('assistant', 'B'), m('user', 'C'), m('assistant', 'D'), m('user', 'F'),
  ]);
  const out = sb.MuxThreads.filterRepaintTail(rec, live, rec.length);
  assert.deepEqual(Array.from(out, x => x.text), ['B', 'F']);
});

test('duplicate block ending in activity cannot consume a prompt with divergent reply', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const act = m('activity', 'T');
  const rec = [
    m('user', 'A'), act, m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
  ];
  const live = rec.concat([m('user', 'A'), act, m('assistant', 'Z')]);
  const out = sb.MuxThreads.filterRepaintTail(rec, live, rec.length);
  assert.deepEqual(Array.from(out, x => x.text), ['A', 'T', 'Z']);
});

test('clipped observation preserves reply protection from recorded trailing activity', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const act = m('activity', 'T');
  const rec = [
    m('user', 'A'), act, m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'), m('activity', 'T'),
  ];
  const clippedWithActivity = [
    act, m('assistant', 'B'), m('user', 'C'), m('assistant', 'D'), m('user', 'F'),
  ];
  const clippedWithoutActivity = [
    m('assistant', 'B'), m('user', 'C'), m('assistant', 'D'), m('user', 'F'),
  ];
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec, clippedWithActivity, 1), x => x.text), ['B', 'F']);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec, clippedWithoutActivity, 0), x => x.text), ['B', 'F']);
});

test('clipped observation preserves the reply to a recorded pending prompt', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const act = m('activity', 'T');
  const recWithActivity = [
    m('user', 'A'), act, m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'),
  ];
  const recNoActivity = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'),
  ];
  const live = [m('assistant', 'B'), m('user', 'C'), m('assistant', 'D'), m('user', 'F')];
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(recWithActivity, live, 0), x => x.text), ['B', 'F']);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(recNoActivity, live, 0), x => x.text), ['B', 'F']);
});

test('repeated assistant-ending clipped observation converges', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  let rec = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'),
  ];
  const live = [
    m('assistant', 'B'), m('user', 'C'), m('assistant', 'D'), m('assistant', 'G'),
  ];
  const first = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, x => x.text), ['B', 'G']);
  rec = rec.concat(first);
  const second = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(second, x => x.text), []);
  const third = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(third, x => x.text), []);
});

test('extended assistant-ending clipped observation suppresses prior reply and keeps new turns', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  let rec = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'),
  ];
  const base = [
    m('assistant', 'B'), m('user', 'C'), m('assistant', 'D'), m('assistant', 'G'),
  ];
  const first = sb.MuxThreads.filterRepaintTail(rec, base, 0);
  assert.deepEqual(Array.from(first, x => x.text), ['B', 'G']);
  rec = rec.concat(first);
  const extended = base.concat([m('user', 'H'), m('assistant', 'I')]);
  const out = sb.MuxThreads.filterRepaintTail(rec, extended, 0);
  assert.deepEqual(Array.from(out, x => x.text), ['H', 'I']);
});

test('clipped suffix reconciliation updates a growing assistant reply in place', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  let rec = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'),
  ];
  const base = [
    m('assistant', 'B'), m('user', 'C'), m('assistant', 'D'), m('assistant', 'G'),
  ];
  const first = sb.MuxThreads.filterRepaintTail(rec, base, 0);
  assert.deepEqual(Array.from(first, x => x.text), ['B', 'G']);
  rec = rec.concat(first);
  const grown = base.slice(0, 3).concat([
    m('assistant', 'G\nmore'), m('user', 'H'), m('assistant', 'I'),
  ]);
  const out = sb.MuxThreads.filterRepaintTail(rec, grown, 0);
  assert.deepEqual(Array.from(out, x => x.text), ['H', 'I']);
  assert.ok(rec.some(x => x.text === 'G\nmore'), 'recorded G body updated to the growing body');
  rec = rec.concat(out);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec, grown, 0), x => x.text), []);
});

test('store reports a change when a clipped suffix grows an assistant reply in place', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-grow-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  fake = [m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'D'), m('user', 'X')];
  assert.equal(store.observe('grow-test', snap, 80), true, 'initial observation changed');
  fake = [m('assistant', 'B'), m('user', 'C'), m('assistant', 'D'), m('assistant', 'G')];
  assert.equal(store.observe('grow-test', snap, 80), true, 'clipped observation changed');
  fake = [m('assistant', 'B'), m('user', 'C'), m('assistant', 'D'), m('assistant', 'G\nmore')];
  assert.equal(store.observe('grow-test', snap, 80), true, 'growth-only observation changed');
  const body = store.list('grow-test');
  const texts = body.leaves.flatMap(l => l.messages).map(x => x.text);
  assert.deepEqual(texts, ['A', 'B', 'C', 'D', 'X', 'B', 'G\nmore']);
  store.reset('grow-test');
});

test('clipped novel reply before a repeated pending prompt preserves the prompt', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'),
  ];
  const live = [
    m('assistant', 'D'), m('user', 'C'), m('assistant', 'E'),
  ];
  const first = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, x => x.text), ['D', 'C', 'E']);
  const rec2 = rec.concat(first);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec2, live, 0), x => x.text), []);
});

test('novel reply before repeated pending prompt preserves historical repeated prompt pair', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [
    m('user', 'C'), m('assistant', 'E'),
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'),
  ];
  const live = [
    m('assistant', 'D'), m('user', 'C'), m('assistant', 'E'),
  ];
  const first = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, x => x.text), ['D', 'C', 'E']);
  const rec2 = rec.concat(first);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec2, live, 0), x => x.text), []);
});

test('prefix-compatible historical reply is treated as novel before a pending prompt', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'F'), m('assistant', 'G'), m('user', 'C'),
  ];
  const live = [
    m('assistant', 'B\nmore'), m('user', 'C'), m('assistant', 'E'),
  ];
  const first = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, x => x.text), ['B\nmore', 'C', 'E']);
  const rec2 = rec.concat(first);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec2, live, 0), x => x.text), []);
});

test('afterNovelPendingReply survives intervening activity before the repeated prompt', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const act = m('activity', 'T');
  const rec = [
    m('user', 'C'), m('assistant', 'E'),
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'),
  ];
  const live = [
    m('assistant', 'D'), act, m('user', 'C'), m('assistant', 'E'),
  ];
  const first = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, x => x.text), ['D', 'T', 'C', 'E']);
  const rec2 = rec.concat(first);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec2, live, 0), x => x.text), []);
});

test('recorded activity after pending prompt still enables pending-prompt protection', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const act = m('activity', 'T');
  const rec = [
    m('user', 'C'), m('assistant', 'E'),
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'), act,
  ];
  const live = [
    m('assistant', 'D'), m('user', 'C'), m('assistant', 'E'),
  ];
  const first = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, x => x.text), ['D', 'C', 'E']);
  const rec2 = rec.concat(first);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec2, live, 0), x => x.text), []);
});

test('floating overlap with one conversational turn plus activity is rejected in store merge', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-flt-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const act = m('activity', 'T');
  const snap = { rows: ['x'], type: 'text' };
  fake = [
    m('user', 'C'), m('assistant', 'E'),
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), act,
  ];
  assert.equal(store.observe('flt-test', snap, 80), true, 'initial observation changed');
  const live = [m('assistant', 'D'), m('user', 'C'), act, m('assistant', 'E')];
  fake = live;
  assert.equal(store.observe('flt-test', snap, 80), true, 'clipped observation changed');
  const expected = ['C', 'E', 'A', 'B', 'C', 'T', 'D', 'C', 'T', 'E'];
  assert.deepEqual(store.list('flt-test').leaves.flatMap(l => l.messages).map(x => x.text), expected);
  assert.equal(store.observe('flt-test', snap, 80), false, 'identical replay unchanged');
  assert.deepEqual(store.list('flt-test').leaves.flatMap(l => l.messages).map(x => x.text), expected);
  store.reset('flt-test');
});

test('clipped observation with trailing activity disappearing converges on replay in store merge', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-clipact-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const act = m('activity', 'T');
  const snap = { rows: ['x'], type: 'text' };
  fake = [m('user', 'A'), m('assistant', 'B'), m('user', 'C'), act];
  assert.equal(store.observe('clipact-test', snap, 80), true, 'initial observation changed');
  const live = [m('assistant', 'B'), m('user', 'C'), m('assistant', 'E')];
  fake = live;
  assert.equal(store.observe('clipact-test', snap, 80), true, 'clipped observation changed');
  const expected = ['A', 'B', 'C', 'T', 'E'];
  assert.deepEqual(store.list('clipact-test').leaves.flatMap(l => l.messages).map(x => x.text), expected);
  assert.equal(store.observe('clipact-test', snap, 80), false, 'identical replay unchanged');
  assert.deepEqual(store.list('clipact-test').leaves.flatMap(l => l.messages).map(x => x.text), expected);
  store.reset('clipact-test');
});

test('pending reservation is valid only when the prefix before it is fully suppressed', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec1 = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'X'), m('assistant', 'Y'), m('user', 'C'),
  ];
  const live1 = [m('assistant', 'B'), m('user', 'C'), m('assistant', 'E')];
  const out1 = sb.MuxThreads.filterRepaintTail(rec1, live1, 0);
  assert.deepEqual(Array.from(out1, x => x.text), ['B', 'C', 'E']);
  const rec1b = rec1.concat(out1);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec1b, live1, 0), x => x.text), []);

  const rec2 = [m('user', 'A'), m('assistant', 'B'), m('user', 'C')];
  const live2 = [m('user', 'X'), m('user', 'C'), m('assistant', 'E')];
  const out2 = sb.MuxThreads.filterRepaintTail(rec2, live2, 0);
  assert.deepEqual(Array.from(out2, x => x.text), ['X', 'C', 'E']);
  const rec2b = rec2.concat(out2);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec2b, live2, 0), x => x.text), []);
});

test('consumedDup resets when a new conversational turn is emitted', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
  ];
  const live = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'X'), m('assistant', 'Y'), m('assistant', 'D'),
  ];
  const out = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(out, x => x.text), ['X', 'Y', 'D']);
});

test('reservation validation matches execution suppression after an activity row', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('activity', 'T'),
  ];
  const live = [
    m('activity', 'U'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E'),
  ];
  const first = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, x => x.text), ['U', 'E']);
  const rec2 = rec.slice();
  for (const x of first) {
    const ai = x.__beforeRec ? rec2.indexOf(x.__beforeRec) : -1;
    if (ai >= 0) rec2.splice(ai, 0, x);
    else rec2.push(x);
  }
  assert.deepEqual(Array.from(rec2, x => x.text), ['A', 'U', 'B', 'C', 'T', 'E']);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec2, live, 0), x => x.text), []);
});

test('conversational suffix shortcut preserves novel activity rows', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('activity', 'T'), m('assistant', 'E'),
  ];
  const live = [
    m('assistant', 'B'), m('user', 'C'), m('assistant', 'E'), m('activity', 'U'),
  ];
  const first = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, x => x.text), ['U']);
  const rec2 = rec.concat(first);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec2, live, 0), x => x.text), []);
});

test('conversational suffix shortcut updates a growing reply in place and persists the update', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('activity', 'T'), m('assistant', 'E'),
  ];
  const live = [m('assistant', 'B'), m('user', 'C'), m('assistant', 'E\nmore')];
  let updates = 0;
  const first = sb.MuxThreads.filterRepaintTail(rec, live, 0, false, () => { updates = 1; });
  assert.deepEqual(Array.from(first, x => x.text), []);
  assert.equal(updates, 1, 'onUpdate signaled persistence');
  assert.ok(rec.some(x => x.text === 'E\nmore'), 'recorded E updated in place');
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec, live, 0), x => x.text), []);
});

test('activity sequence reconciliation keeps the longest ordered overlap on extension', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  let rec = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('activity', 'T'), m('assistant', 'E'),
  ];
  const base = [m('assistant', 'B'), m('user', 'C'), m('assistant', 'E')];
  const live1 = base.concat([m('activity', 'U')]);
  const out1 = sb.MuxThreads.filterRepaintTail(rec, live1, 0);
  assert.deepEqual(Array.from(out1, x => x.text), ['U']);
  rec = rec.concat(out1);
  const live2 = base.concat([m('activity', 'U'), m('activity', 'V')]);
  const out2 = sb.MuxThreads.filterRepaintTail(rec, live2, 0);
  assert.deepEqual(Array.from(out2, x => x.text), ['V']);
  rec = rec.concat(out2);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec, live2, 0), x => x.text), []);
});

test('clipped context before a new conversational turn is suppressed after activity disappears', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('activity', 'T'), m('assistant', 'E'),
  ];
  const live = [
    m('assistant', 'B'), m('user', 'C'), m('assistant', 'E'), m('user', 'F'),
  ];
  const first = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, x => x.text), ['F']);
  const rec2 = rec.concat(first);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec2, live, 0), x => x.text), []);
});

test('recorded non-trailing activity is not re-emitted when a trailing activity disappears', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [
    m('user', 'A'), m('assistant', 'B'), m('activity', 'T1'),
    m('user', 'C'), m('assistant', 'E'), m('activity', 'T2'),
  ];
  const live = [
    m('assistant', 'B'), m('activity', 'T1'), m('user', 'C'), m('assistant', 'E'),
  ];
  const first = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, x => x.text), []);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec, live, 0), x => x.text), []);
});

test('pending reply before a repeated prompt is not consumed by suffix shortcut', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [m('user', 'A'), m('assistant', 'B'), m('user', 'C')];
  const live = [
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'),
    m('assistant', 'B\nmore'), m('activity', 'U'), m('user', 'C'), m('assistant', 'E'),
  ];
  const out = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(out, x => x.text), ['B\nmore', 'U', 'C', 'E']);
  const rec2 = rec.concat(out);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec2, live, 0), x => x.text), []);
});

test('existing activity is reconciled through the next conversational boundary', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('activity', 'T'), m('assistant', 'E'), m('activity', 'U'),
  ];
  const live = [
    m('assistant', 'B'), m('user', 'C'), m('assistant', 'E'),
    m('activity', 'U'), m('user', 'F'),
  ];
  const out = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(out, x => x.text), ['F']);
  const rec2 = rec.concat(out);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec2, live, 0), x => x.text), []);
});

test('activity LCS reconciliation keeps a novel row preceding a known row', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('activity', 'T'), m('assistant', 'E'), m('activity', 'U'),
  ];
  const live = [
    m('assistant', 'B'), m('user', 'C'), m('assistant', 'E'),
    m('activity', 'V'), m('activity', 'U'),
  ];
  const out = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(out, x => x.text), ['V']);
  const rec2 = rec.slice();
  for (const x of out) {
    const ai = x.__beforeRec ? rec2.indexOf(x.__beforeRec) : -1;
    if (ai >= 0) rec2.splice(ai, 0, x);
    else rec2.push(x);
  }
  assert.deepEqual(Array.from(rec2, x => x.text), ['A', 'B', 'C', 'T', 'E', 'V', 'U']);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec2, live, 0), x => x.text), []);
});

test('clipped pending reply with activity preserves historical body and repeated prompt in store helper', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [m('user', 'A'), m('assistant', 'B'), m('user', 'C')];
  const live = [
    m('assistant', 'B\nmore'), m('activity', 'U'), m('user', 'C'), m('assistant', 'E'),
  ];
  const out = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(out, x => x.text), ['B\nmore', 'U', 'C', 'E']);
  assert.equal(rec[1].text, 'B', 'historical assistant body is not overwritten');
  const rec2 = rec.concat(out);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec2, live, 0), x => x.text), []);
});

test('suffix shortcut does not mutate historical body on from > 0 repeated turns in store helper', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [m('user', 'continue'), m('assistant', 'Done')];
  const live = [
    m('user', 'continue'), m('assistant', 'Done'),
    m('user', 'continue'), m('assistant', 'Done\n(2nd body)'),
  ];
  const out = sb.MuxThreads.filterRepaintTail(rec, live, 2);
  assert.deepEqual(Array.from(out, x => x.text), ['continue', 'Done\n(2nd body)']);
  assert.equal(rec[1].text, 'Done', 'historical assistant body is not overwritten');
  const rec2 = rec.concat(out);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec2, live, 2), x => x.text), []);

  const recShort = [m('user', 'continue'), m('assistant', 'Done\nfirst')];
  const liveShort = [
    m('user', 'continue'), m('assistant', 'Done\nfirst'),
    m('user', 'continue'), m('assistant', 'Done'),
  ];
  const outShort = sb.MuxThreads.filterRepaintTail(recShort, liveShort, 2);
  assert.deepEqual(Array.from(outShort, x => x.text), ['continue', 'Done']);
  assert.equal(recShort[1].text, 'Done\nfirst');
});

test('recursive suffix reconciliation at from > 0 preserves a new repeated turn in store helper', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'),
    m('activity', 'T'), m('assistant', 'E'),
  ];
  const live = [
    m('assistant', 'B'), m('user', 'C'), m('assistant', 'E'),
    m('user', 'C'), m('assistant', 'E\nmore'),
  ];
  const out = sb.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(out, x => x.text), ['C', 'E\nmore']);
  assert.equal(rec[4].text, 'E', 'historical assistant body is not overwritten');
});

test('pending repeated prompt with extended body is preserved at from > 0 in store helper', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const rec = [m('user', 'A'), m('assistant', 'B'), m('user', 'C')];
  const live = [
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'),
    m('user', 'C\nmore'), m('assistant', 'E'),
  ];
  const out = sb.MuxThreads.filterRepaintTail(rec, live, 3);
  assert.deepEqual(Array.from(out, x => x.text), ['C\nmore', 'E']);
  assert.equal(rec[2].text, 'C', 'historical pending prompt is not overwritten');
  const rec2 = rec.concat(out);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(rec2, live, 3), x => x.text), []);
});

test('activity reconciliation isolates pre-span and cross-turn activities in store helper', () => {
  const vm = require('node:vm');
  const sb = { window: {} };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sb);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const recPre = [
    m('user', 'A'), m('activity', 'T'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'E'),
  ];
  const live = [
    m('assistant', 'B'), m('user', 'C'), m('assistant', 'E'), m('activity', 'T'),
  ];
  const outPre = sb.MuxThreads.filterRepaintTail(recPre, live, 0);
  assert.deepEqual(Array.from(outPre, x => x.text), ['T']);
  const recPre2 = recPre.concat(outPre);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(recPre2, live, 0), x => x.text), []);

  const recCross = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('activity', 'T'), m('assistant', 'E'),
  ];
  const outCross = sb.MuxThreads.filterRepaintTail(recCross, live, 0);
  assert.deepEqual(Array.from(outCross, x => x.text), ['T']);
  const recCross2 = recCross.concat(outCross);
  assert.deepEqual(Array.from(sb.MuxThreads.filterRepaintTail(recCross2, live, 0), x => x.text), []);
});

test('store.observe preserves clipped pending reply and historical body immutability end-to-end', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-r34-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  fake = [m('user', 'A'), m('assistant', 'B'), m('user', 'C')];
  assert.equal(store.observe('r34-clip', snap, 80), true, 'initial observation changed');
  fake = [m('assistant', 'B\nmore'), m('activity', 'U'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r34-clip', snap, 80), true, 'clipped observation changed');
  const texts = () => store.list('r34-clip').leaves.flatMap(l => l.messages).map(x => x.text);
  assert.deepEqual(texts(), ['A', 'B', 'C', 'B\nmore', 'U', 'C', 'E']);
  assert.equal(store.observe('r34-clip', snap, 80), false, 'identical replay unchanged');
  assert.deepEqual(texts(), ['A', 'B', 'C', 'B\nmore', 'U', 'C', 'E']);
  store.reset('r34-clip');
});

test('store.observe preserves repeated turn with changed body end-to-end', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-r34b-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  fake = [m('user', 'continue'), m('assistant', 'Done')];
  assert.equal(store.observe('r34-turn', snap, 80), true, 'initial observation changed');
  fake = [
    m('user', 'continue'), m('assistant', 'Done'),
    m('user', 'continue'), m('assistant', 'Done\n(2nd body)'),
  ];
  assert.equal(store.observe('r34-turn', snap, 80), true, 'second repeated turn changed');
  const texts = () => store.list('r34-turn').leaves.flatMap(l => l.messages).map(x => x.text);
  assert.deepEqual(texts(), ['continue', 'Done', 'continue', 'Done\n(2nd body)']);
  assert.equal(store.observe('r34-turn', snap, 80), false, 'identical replay unchanged');
  assert.deepEqual(texts(), ['continue', 'Done', 'continue', 'Done\n(2nd body)']);
  store.reset('r34-turn');
});

test('store.observe protects clipped pending reply without activity end-to-end', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-r35-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  fake = [m('user', 'A'), m('assistant', 'B'), m('user', 'C')];
  assert.equal(store.observe('r35-clip', snap, 80), true, 'initial observation changed');
  fake = [m('assistant', 'B\nmore'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r35-clip', snap, 80), true, 'clipped observation changed');
  const texts = () => store.list('r35-clip').leaves.flatMap(l => l.messages).map(x => x.text);
  assert.deepEqual(texts(), ['A', 'B', 'C', 'B\nmore', 'C', 'E']);
  assert.equal(store.observe('r35-clip', snap, 80), false, 'identical replay unchanged');
  assert.deepEqual(texts(), ['A', 'B', 'C', 'B\nmore', 'C', 'E']);
  store.reset('r35-clip');
});

test('store.observe preserves repeated full turn with grown reply end-to-end', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-r35b-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  fake = [m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r35-turn', snap, 80), true, 'initial observation changed');
  fake = [
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E'),
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E\nmore'),
  ];
  assert.equal(store.observe('r35-turn', snap, 80), true, 'repeated turn changed');
  const texts = () => store.list('r35-turn').leaves.flatMap(l => l.messages).map(x => x.text);
  assert.deepEqual(texts(), ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'E\nmore']);
  assert.equal(store.observe('r35-turn', snap, 80), false, 'identical replay unchanged');
  assert.deepEqual(texts(), ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'E\nmore']);
  store.reset('r35-turn');
});

test('store.observe preserves matched-gap novel activity and replay stability end-to-end', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-r35c-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  fake = [m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r35-act', snap, 80), true, 'initial observation changed');
  fake = [m('assistant', 'B'), m('user', 'C'), m('activity', 'T'), m('assistant', 'E')];
  assert.equal(store.observe('r35-act', snap, 80), true, 'novel activity changed');
  const texts = () => store.list('r35-act').leaves.flatMap(l => l.messages).map(x => x.text);
  assert.deepEqual(texts(), ['A', 'B', 'C', 'T', 'E']);
  assert.equal(store.observe('r35-act', snap, 80), false, 'identical replay unchanged');
  assert.deepEqual(texts(), ['A', 'B', 'C', 'T', 'E']);
  store.reset('r35-act');
});

test('store.observe preserves growing repeated turn followed by novel prompt end-to-end', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-r36a-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  fake = [m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r36a', snap, 80), true, 'initial observation changed');
  fake = [
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E'),
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E\nmore'),
    m('user', 'F'),
  ];
  assert.equal(store.observe('r36a', snap, 80), true, 'repeated turn changed');
  const texts = () => store.list('r36a').leaves.flatMap(l => l.messages).map(x => x.text);
  assert.deepEqual(texts(), ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'E\nmore', 'F']);
  assert.equal(store.observe('r36a', snap, 80), false, 'identical replay unchanged');
  assert.deepEqual(texts(), ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'E\nmore', 'F']);
  store.reset('r36a');
});

test('store.observe preserves floating leading novel activity end-to-end', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-r36b-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  fake = [m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r36b', snap, 80), true, 'initial observation changed');
  fake = [m('user', 'A'), m('assistant', 'B'), m('activity', 'T'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r36b', snap, 80), true, 'floating activity changed');
  const texts = () => store.list('r36b').leaves.flatMap(l => l.messages).map(x => x.text);
  assert.deepEqual(texts(), ['A', 'B', 'T', 'C', 'E']);
  assert.equal(store.observe('r36b', snap, 80), false, 'identical replay unchanged');
  assert.deepEqual(texts(), ['A', 'B', 'T', 'C', 'E']);
  store.reset('r36b');
});

test('store.observe orders novel activity before known activity in same gap end-to-end', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-r36c-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  fake = [
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'),
    m('activity', 'U'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r36c', snap, 80), true, 'initial observation changed');
  fake = [
    m('assistant', 'B'), m('user', 'C'),
    m('activity', 'T'), m('activity', 'U'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r36c', snap, 80), true, 'ordered activity changed');
  const texts = () => store.list('r36c').leaves.flatMap(l => l.messages).map(x => x.text);
  assert.deepEqual(texts(), ['A', 'B', 'C', 'T', 'U', 'E']);
  assert.equal(store.observe('r36c', snap, 80), false, 'identical replay unchanged');
  assert.deepEqual(texts(), ['A', 'B', 'C', 'T', 'U', 'E']);
  store.reset('r36c');
});

test('store.observe blocks floating pending-overlap mutation end-to-end', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-r36d-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  fake = [m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'D'), m('user', 'X')];
  assert.equal(store.observe('r36d', snap, 80), true, 'initial observation changed');
  fake = [m('assistant', 'B\nmore'), m('user', 'C'), m('assistant', 'D'), m('user', 'X'), m('assistant', 'E')];
  assert.equal(store.observe('r36d', snap, 80), true, 'clipped pending observation changed');
  const texts = () => store.list('r36d').leaves.flatMap(l => l.messages).map(x => x.text);
  assert.deepEqual(texts(), ['A', 'B\nmore', 'C', 'D', 'X', 'E']);
  assert.equal(store.observe('r36d', snap, 80), false, 'converged replay unchanged');
  assert.deepEqual(texts(), ['A', 'B\nmore', 'C', 'D', 'X', 'E']);
  assert.equal(store.observe('r36d', snap, 80), false, 'converged replay unchanged');
  store.reset('r36d');
});

test('store.observe keeps gap-0 novel activity separate from later-gap activity end-to-end', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-r36e-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  fake = [m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('activity', 'T'), m('assistant', 'E')];
  assert.equal(store.observe('r36e', snap, 80), true, 'initial observation changed');
  fake = [m('activity', 'T'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r36e', snap, 80), true, 'gap-0 activity changed');
  const texts = () => store.list('r36e').leaves.flatMap(l => l.messages).map(x => x.text);
  assert.deepEqual(texts(), ['A', 'T', 'B', 'C', 'T', 'E']);
  assert.equal(store.observe('r36e', snap, 80), false, 'identical replay unchanged');
  assert.deepEqual(texts(), ['A', 'T', 'B', 'C', 'T', 'E']);
  store.reset('r36e');
});

test('store.observe preserves activity-bearing growing repeat and trailing prompt end-to-end', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-r37a-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  fake = [m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r37a', snap, 80), true, 'initial observation changed');
  fake = [
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E'),
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('activity', 'T'),
    m('assistant', 'E\nmore'), m('user', 'F'),
  ];
  assert.equal(store.observe('r37a', snap, 80), true, 'activity-bearing repeat changed');
  const texts = () => store.list('r37a').leaves.flatMap(l => l.messages).map(x => x.text);
  assert.deepEqual(texts(), ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'T', 'E\nmore', 'F']);
  assert.equal(store.observe('r37a', snap, 80), false, 'identical replay unchanged');
  assert.deepEqual(texts(), ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'T', 'E\nmore', 'F']);
  store.reset('r37a');
});

test('store.observe floating activity across gap does not duplicate historical assistant end-to-end', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-r37b-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  fake = [m('user', 'A'), m('assistant', 'B'), m('activity', 'T'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r37b', snap, 80), true, 'initial observation changed');
  fake = [m('activity', 'T'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r37b', snap, 80), true, 'floating activity changed');
  const texts = () => store.list('r37b').leaves.flatMap(l => l.messages).map(x => x.text);
  assert.deepEqual(texts(), ['A', 'T', 'B', 'T', 'C', 'E']);
  assert.equal(store.observe('r37b', snap, 80), false, 'identical replay unchanged');
  assert.deepEqual(texts(), ['A', 'T', 'B', 'T', 'C', 'E']);
  store.reset('r37b');
});

test('store.observe keeps duplicate suppression and floating activity edge cases end-to-end', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-r37c-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  const texts = key => store.list(key).leaves.flatMap(l => l.messages).map(x => x.text);

  fake = [
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E'),
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E\nmore'),
  ];
  assert.equal(store.observe('r37c', snap, 80), true);
  fake = fake.concat([
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E'), m('user', 'F'),
  ]);
  assert.equal(store.observe('r37c', snap, 80), true);
  assert.deepEqual(texts('r37c'), ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'E\nmore', 'F']);
  assert.equal(store.observe('r37c', snap, 80), false);
  assert.deepEqual(texts('r37c'), ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'E\nmore', 'F']);
  store.reset('r37c');

  fake = [
    m('user', 'A'), m('activity', 'T'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'), m('user', 'G'), m('assistant', 'H'),
  ];
  assert.equal(store.observe('r37d', snap, 80), true);
  fake = [
    m('user', 'A'), m('activity', 'T'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'), m('user', 'X'), m('activity', 'T'),
    m('assistant', 'B'), m('user', 'C'), m('assistant', 'D'),
    m('user', 'G'), m('assistant', 'H'),
  ];
  assert.equal(store.observe('r37d', snap, 80), true);
  assert.deepEqual(texts('r37d'), ['A', 'T', 'B', 'C', 'D', 'X', 'T', 'B', 'C', 'D', 'G', 'H']);
  assert.equal(store.observe('r37d', snap, 80), false);
  assert.deepEqual(texts('r37d'), ['A', 'T', 'B', 'C', 'D', 'X', 'T', 'B', 'C', 'D', 'G', 'H']);
  store.reset('r37d');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha'),
    m('user', 'C'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r37e', snap, 80), true);
  fake = [
    m('user', 'Q2'), m('assistant', 'Result\nalpha completed'),
    m('user', 'new'), m('user', 'C'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r37e', snap, 80), true);
  assert.deepEqual(texts('r37e'), ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'new', 'C', 'D']);
  assert.equal(store.observe('r37e', snap, 80), false);
  assert.deepEqual(texts('r37e'), ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'new', 'C', 'D']);
  store.reset('r37e');

  fake = [
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'),
    m('activity', 'U'), m('activity', 'V'), m('activity', 'U'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r37f', snap, 80), true);
  fake = [
    m('assistant', 'B'), m('user', 'C'), m('activity', 'V'),
    m('activity', 'T'), m('activity', 'U'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r37f', snap, 80), true);
  assert.deepEqual(texts('r37f'), ['A', 'B', 'C', 'U', 'V', 'T', 'U', 'E']);
  assert.equal(store.observe('r37f', snap, 80), false);
  assert.deepEqual(texts('r37f'), ['A', 'B', 'C', 'U', 'V', 'T', 'U', 'E']);
  store.reset('r37f');

  fake = [
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'),
    m('activity', 'T'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r37g', snap, 80), true);
  fake = [
    m('text', 'stale context'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r37g', snap, 80), false);
  assert.deepEqual(texts('r37g'), ['A', 'B', 'C', 'T', 'E']);
  store.reset('r37g');
});

test('store.observe matches shortened floating overlap and activity order end-to-end', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-r38a-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  const texts = key => store.list(key).leaves.flatMap(l => l.messages).map(x => x.text);

  fake = [m('user', 'A'), m('assistant', 'B'), m('activity', 'U'), m('user', 'C'), m('assistant', 'E\nmore')];
  assert.equal(store.observe('r38a', snap, 80), true);
  fake = [m('user', 'A'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r38a', snap, 80), false);
  assert.deepEqual(texts('r38a'), ['A', 'B', 'U', 'C', 'E\nmore']);
  store.reset('r38a');

  fake = [m('user', 'A'), m('activity', 'U'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r38b', snap, 80), true);
  fake = [
    m('user', 'A'), m('activity', 'T'), m('activity', 'U'),
    m('assistant', 'B'), m('activity', 'V'), m('user', 'C'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r38b', snap, 80), true);
  assert.deepEqual(texts('r38b'), ['A', 'T', 'U', 'B', 'V', 'C', 'E']);
  assert.equal(store.observe('r38b', snap, 80), false);
  assert.deepEqual(texts('r38b'), ['A', 'T', 'U', 'B', 'V', 'C', 'E']);
  store.reset('r38b');
});

test('store.observe matches blockAt greedy guard and floating activity boundaries end-to-end', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-r38c-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  const texts = key => store.list(key).leaves.flatMap(l => l.messages).map(x => x.text);

  fake = [
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'),
    m('assistant', 'E'), m('user', 'F'), m('assistant', 'G'),
  ];
  assert.equal(store.observe('r38c', snap, 80), true);
  fake = fake.concat([
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'),
    m('assistant', 'E\nmore'), m('user', 'F'),
  ]);
  assert.equal(store.observe('r38c', snap, 80), true);
  assert.deepEqual(texts('r38c'), ['A', 'B', 'C', 'E', 'F', 'G', 'A', 'B', 'C', 'E\nmore', 'F']);
  assert.equal(store.observe('r38c', snap, 80), false);
  store.reset('r38c');

  fake = [m('user', 'A'), m('activity', 'T'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r38d', snap, 80), true);
  fake = [m('activity', 'T'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r38d', snap, 80), true);
  assert.deepEqual(texts('r38d'), ['A', 'T', 'B', 'T', 'C', 'E']);
  assert.equal(store.observe('r38d', snap, 80), false);
  store.reset('r38d');

  fake = [m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r38e', snap, 80), true);
  fake = [m('assistant', 'B'), m('user', 'C'), m('status', 'T'), m('assistant', 'E')];
  assert.equal(store.observe('r38e', snap, 80), true);
  assert.deepEqual(texts('r38e'), ['A', 'B', 'C', 'T', 'E']);
  assert.equal(store.observe('r38e', snap, 80), false);
  store.reset('r38e');

  fake = [
    m('user', 'A'), m('activity', 'U'), m('activity', 'V'),
    m('activity', 'U'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r38f', snap, 80), true);
  fake = [
    m('user', 'A'), m('activity', 'V'), m('activity', 'T'),
    m('activity', 'U'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r38f', snap, 80), true);
  assert.deepEqual(texts('r38f'), ['A', 'U', 'V', 'T', 'U', 'B', 'C', 'E']);
  assert.equal(store.observe('r38f', snap, 80), false);
  store.reset('r38f');
});

test('store.observe orders trailing floating activities and allows mixed shrink/growth end-to-end', t => {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-r39-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(m => ({ ...m })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; });
  const store = createThreadStore(tmp);
  const m = (role, text) => ({ role, text, lead: '', kind: 'text' });
  const snap = { rows: ['x'], type: 'text' };
  const texts = key => store.list(key).leaves.flatMap(l => l.messages).map(x => x.text);

  fake = [m('user', 'A'), m('activity', 'U'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r39a', snap, 80), true);
  fake = [m('user', 'A'), m('activity', 'T'), m('activity', 'U'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r39a', snap, 80), true);
  assert.deepEqual(texts('r39a'), ['A', 'T', 'U', 'B', 'C', 'E']);
  assert.equal(store.observe('r39a', snap, 80), false);
  assert.deepEqual(texts('r39a'), ['A', 'T', 'U', 'B', 'C', 'E']);
  store.reset('r39a');

  fake = [m('user', 'A'), m('assistant', 'B'), m('user', 'C\nmore'), m('assistant', 'E')];
  assert.equal(store.observe('r39b', snap, 80), true);
  fake = [m('user', 'A'), m('user', 'C'), m('assistant', 'E\nmore')];
  assert.equal(store.observe('r39b', snap, 80), true);
  assert.deepEqual(texts('r39b'), ['A', 'B', 'C\nmore', 'E\nmore']);
  assert.equal(store.observe('r39b', snap, 80), false);
  assert.deepEqual(texts('r39b'), ['A', 'B', 'C\nmore', 'E\nmore']);
  store.reset('r39b');

  fake = [m('user', 'A'), m('assistant', 'X'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r39c', snap, 80), true);
  fake = [m('user', 'A'), m('activity', 'T'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r39c', snap, 80), true);
  assert.deepEqual(texts('r39c'), ['A', 'X', 'T', 'C', 'E']);
  assert.equal(store.observe('r39c', snap, 80), false);
  assert.deepEqual(texts('r39c'), ['A', 'X', 'T', 'C', 'E']);
  store.reset('r39c');

  fake = [m('user', 'A'), m('activity', 'T'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r39d', snap, 80), true);
  fake = [m('user', 'A'), m('activity', 'T'), m('user', 'C'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r39d', snap, 80), false);
  assert.deepEqual(texts('r39d'), ['A', 'T', 'C', 'E']);
  assert.equal(store.observe('r39d', snap, 80), false);
  assert.deepEqual(texts('r39d'), ['A', 'T', 'C', 'E']);
  store.reset('r39d');

  fake = [m('user', 'A'), m('status', 'U'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r39e', snap, 80), true);
  fake = [m('status', 'T'), m('status', 'U'), m('user', 'C'), m('assistant', 'E')];
  assert.equal(store.observe('r39e', snap, 80), true);
  assert.deepEqual(texts('r39e'), ['A', 'T', 'U', 'C', 'E']);
  assert.equal(store.observe('r39e', snap, 80), false);
  assert.deepEqual(texts('r39e'), ['A', 'T', 'U', 'C', 'E']);
  store.reset('r39e');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q3'), m('assistant', 'X'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r40a', snap, 80), true);
  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q3'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r40a', snap, 80), true);
  assert.deepEqual(texts('r40a'),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'Q3', 'X', 'Q4', 'D']);
  assert.equal(store.observe('r40a', snap, 80), false);
  assert.deepEqual(texts('r40a'),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'Q3', 'X', 'Q4', 'D']);
  store.reset('r40a');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q3'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r40c', snap, 80), true);
  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q3'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r40c', snap, 80), true);
  assert.deepEqual(texts('r40c'),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'Q3', 'Result\nalpha completed', 'Q4', 'D']);
  assert.equal(store.observe('r40c', snap, 80), false);
  assert.deepEqual(texts('r40c'),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'Q3', 'Result\nalpha completed', 'Q4', 'D']);
  store.reset('r40c');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r40d', snap, 80), true);
  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r40d', snap, 80), true);
  assert.deepEqual(texts('r40d'),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'Q4', 'D']);
  assert.equal(store.observe('r40d', snap, 80), false);
  assert.deepEqual(texts('r40d'),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'Q4', 'D']);
  store.reset('r40d');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r41a', snap, 80), true);
  const r41Ids = new Map(store.list('r41a').leaves[0].messages.map(x => [x.text, x.id]));
  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r41a', snap, 80), true);
  const r41Rows = store.list('r41a').leaves[0].messages;
  assert.deepEqual(r41Rows.map(x => x.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(r41Rows[1].id, r41Ids.get('Result\nalpha completed'));
  assert.equal(r41Rows[5].id, r41Ids.get('D'));
  assert.notEqual(r41Rows[3].id, r41Ids.get('Result\nalpha completed'));
  assert.equal(store.observe('r41a', snap, 80), false);
  assert.deepEqual(store.list('r41a').leaves[0].messages.map(x => x.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  store.reset('r41a');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q2'), m('assistant', 'B'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r41b', snap, 80), true);
  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'), m('assistant', 'B'),
    m('user', 'Q1'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r41b', snap, 80), true);
  assert.deepEqual(texts('r41b'), ['Q1', 'Result\nalpha completed', 'Q2', 'B', 'Q4', 'D']);
  assert.equal(store.observe('r41b', snap, 80), false);
  assert.deepEqual(texts('r41b'), ['Q1', 'Result\nalpha completed', 'Q2', 'B', 'Q4', 'D']);
  store.reset('r41b');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q2'), m('assistant', 'B'),
    m('activity', 'T'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r41c', snap, 80), true);
  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'), m('assistant', 'B'),
    m('activity', 'T'),
    m('user', 'Q1'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r41c', snap, 80), true);
  assert.deepEqual(texts('r41c'), ['Q1', 'Result\nalpha completed', 'Q2', 'B', 'T', 'Q4', 'D']);
  assert.equal(store.observe('r41c', snap, 80), false);
  assert.deepEqual(texts('r41c'), ['Q1', 'Result\nalpha completed', 'Q2', 'B', 'T', 'Q4', 'D']);
  store.reset('r41c');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r42a', snap, 80), true);
  const r42Ids = new Map(store.list('r42a').leaves[0].messages.map(x => [x.text, x.id]));
  fake = [
    m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r42a', snap, 80), true);
  let r42Rows = store.list('r42a').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(r42Rows[1].id, r42Ids.get('Result\nalpha completed'));
  assert.notEqual(r42Rows[3].id, r42Ids.get('Result\nalpha completed'));
  assert.equal(store.observe('r42a', snap, 80), false);
  assert.deepEqual(store.list('r42a').leaves[0].messages.map(x => x.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  store.reset('r42a');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r42b', snap, 80), true);
  const r42Ids2 = new Map(store.list('r42b').leaves[0].messages.map(x => [x.text, x.id]));
  fake = [
    m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r42b', snap, 80), true);
  r42Rows = store.list('r42b').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(r42Rows[1].id, r42Ids2.get('Result\nalpha'));
  assert.notEqual(r42Rows[3].id, r42Ids2.get('Result\nalpha'));
  assert.equal(store.observe('r42b', snap, 80), false);
  assert.deepEqual(store.list('r42b').leaves[0].messages.map(x => x.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  store.reset('r42b');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha v1'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r42c', snap, 80), true);
  const r42Ids3 = new Map(store.list('r42c').leaves[0].messages.map(x => [x.text, x.id]));
  fake = [
    m('user', 'Q2'), m('assistant', 'Result\nalpha'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r42c', snap, 80), true);
  r42Rows = store.list('r42c').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'Result\nalpha v1', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(r42Rows[1].id, r42Ids3.get('Result\nalpha v1'));
  assert.notEqual(r42Rows[3].id, r42Ids3.get('Result\nalpha v1'));
  assert.equal(store.observe('r42c', snap, 80), false);
  assert.deepEqual(store.list('r42c').leaves[0].messages.map(x => x.text),
    ['Q1', 'Result\nalpha v1', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  store.reset('r42c');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r42d', snap, 80), true);
  const r42Ids4 = new Map(store.list('r42d').leaves[0].messages.map(x => [x.text, x.id]));
  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r42d', snap, 80), true);
  r42Rows = store.list('r42d').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'Result\nalpha', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(r42Rows[1].id, r42Ids4.get('Result\nalpha'));
  assert.notEqual(r42Rows[3].id, r42Ids4.get('Result\nalpha'));
  assert.equal(store.observe('r42d', snap, 80), false);
  store.reset('r42d');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha v1'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r42e', snap, 80), true);
  const r42Ids5 = new Map(store.list('r42e').leaves[0].messages.map(x => [x.text, x.id]));
  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha v1 done'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r42e', snap, 80), true);
  r42Rows = store.list('r42e').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'Result\nalpha v1 done', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(r42Rows[1].id, r42Ids5.get('Result\nalpha v1'));
  assert.notEqual(r42Rows[3].id, r42Ids5.get('Result\nalpha v1'));
  assert.equal(store.observe('r42e', snap, 80), false);
  store.reset('r42e');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r43a', snap, 80), true);
  const r43Ids = new Map(store.list('r43a').leaves[0].messages.map(x => [x.text, x.id]));
  fake = [
    m('assistant', 'Result\nalpha completed'),
    m('user', 'Q1'), m('assistant', 'Result\nalpha new'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r43a', snap, 80), true);
  r42Rows = store.list('r43a').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'Result\nalpha completed', 'Q1', 'Result\nalpha new', 'Q4', 'D']);
  assert.equal(r42Rows[0].id, r43Ids.get('Q1'));
  assert.equal(r42Rows[1].id, r43Ids.get('Result\nalpha'));
  assert.notEqual(r42Rows[2].id, r43Ids.get('Q1'));
  assert.notEqual(r42Rows[3].id, r43Ids.get('Result\nalpha'));
  assert.equal(store.observe('r43a', snap, 80), false);
  assert.deepEqual(store.list('r43a').leaves[0].messages.map(x => x.text),
    ['Q1', 'Result\nalpha completed', 'Q1', 'Result\nalpha new', 'Q4', 'D']);
  store.reset('r43a');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha v1'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r43b', snap, 80), true);
  const r43Ids2 = new Map(store.list('r43b').leaves[0].messages.map(x => [x.text, x.id]));
  fake = [
    m('user', 'Q1'), m('assistant', 'Other'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r43b', snap, 80), true);
  r42Rows = store.list('r43b').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'Result\nalpha v1', 'Other', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(r42Rows[0].id, r43Ids2.get('Q1'));
  assert.equal(r42Rows[1].id, r43Ids2.get('Result\nalpha v1'));
  assert.notEqual(r42Rows[2].id, r43Ids2.get('Result\nalpha v1'));
  assert.equal(store.observe('r43b', snap, 80), false);
  store.reset('r43b');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha v1'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r43c', snap, 80), true);
  const r43Ids3 = new Map(store.list('r43c').leaves[0].messages.map(x => [x.text, x.id]));
  fake = [
    m('user', 'Q2'), m('assistant', 'Other'), m('assistant', 'Result\nalpha'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r43c', snap, 80), true);
  r42Rows = store.list('r43c').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'Result\nalpha v1', 'Q2', 'Other', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(r42Rows[1].id, r43Ids3.get('Result\nalpha v1'));
  assert.equal(store.observe('r43c', snap, 80), false);
  store.reset('r43c');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha completed'),
  ];
  assert.equal(store.observe('r43d', snap, 80), true);
  fake = [
    m('assistant', 'Result\nalpha'), m('user', 'X'), m('assistant', 'Y'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha completed'),
  ];
  assert.equal(store.observe('r43d', snap, 80), true);
  assert.deepEqual(texts('r43d'),
    ['Q1', 'Result\nalpha', 'X', 'Y', 'Q2', 'Result\nalpha completed']);
  assert.equal(store.observe('r43d', snap, 80), false);
  store.reset('r43d');

  fake = [
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'),
    m('assistant', 'D'), m('user', 'G'), m('assistant', 'H'),
  ];
  assert.equal(store.observe('r43e', snap, 80), true);
  fake = [
    m('user', 'A'), m('assistant', 'B'), m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'), m('activity', 'T'), m('assistant', 'Y'),
    m('user', 'C'), m('assistant', 'D'), m('user', 'G'), m('assistant', 'H'),
  ];
  assert.equal(store.observe('r43e', snap, 80), true);
  assert.deepEqual(texts('r43e'), ['A', 'B', 'C', 'D', 'X', 'T', 'Y', 'G', 'H']);
  assert.equal(store.observe('r43e', snap, 80), false);
  store.reset('r43e');

  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('activity', 'T'), m('assistant', 'D'),
    m('user', 'G'), m('assistant', 'H'),
  ];
  assert.equal(store.observe('r43f', snap, 80), true);
  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('activity', 'T'), m('assistant', 'D'),
    m('user', 'X'), m('assistant', 'Y'),
    m('user', 'C'), m('activity', 'T'), m('assistant', 'D'),
    m('user', 'G'), m('assistant', 'H'),
  ];
  assert.equal(store.observe('r43f', snap, 80), true);
  assert.deepEqual(texts('r43f'), ['A', 'B', 'C', 'T', 'D', 'X', 'Y', 'G', 'H']);
  assert.equal(store.observe('r43f', snap, 80), false);
  store.reset('r43f');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r44a', snap, 80), true);
  const r44Ids = new Map(store.list('r44a').leaves[0].messages.map(x => [x.text, x.id]));
  fake = [
    m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha'),
    m('user', 'Qx'), m('assistant', 'Y'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r44a', snap, 80), true);
  r42Rows = store.list('r44a').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'Qx', 'Y', 'Q4', 'D']);
  assert.equal(r42Rows[1].id, r44Ids.get('Result\nalpha completed'));
  assert.equal(r42Rows[3].id, r44Ids.get('Result\nalpha'));
  assert.equal(store.observe('r44a', snap, 80), false);
  store.reset('r44a');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r44b', snap, 80), true);
  const r44Ids2 = new Map(store.list('r44b').leaves[0].messages.map(x => [x.text, x.id]));
  fake = [
    m('activity', 'T'),
    m('assistant', 'Result\nalpha completed'),
    m('user', 'Q1'), m('assistant', 'Result\nalpha new'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r44b', snap, 80), true);
  r42Rows = store.list('r44b').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'T', 'Result\nalpha completed', 'Q1', 'Result\nalpha new', 'Q4', 'D']);
  assert.equal(r42Rows[0].id, r44Ids2.get('Q1'));
  assert.equal(r42Rows[2].id, r44Ids2.get('Result\nalpha'));
  assert.notEqual(r42Rows[3].id, r44Ids2.get('Q1'));
  assert.notEqual(r42Rows[4].id, r44Ids2.get('Result\nalpha'));
  assert.equal(store.observe('r44b', snap, 80), false);
  store.reset('r44b');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r44c', snap, 80), true);
  const r44Ids3 = new Map(store.list('r44c').leaves[0].messages.map(x => [x.text, x.id]));
  fake = [
    m('assistant', 'Result\nalpha'), m('user', 'Q1'),
    m('assistant', 'Result\nalpha new'), m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r44c', snap, 80), true);
  r42Rows = store.list('r44c').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'Result\nalpha', 'Q1', 'Result\nalpha new', 'Q4', 'D']);
  assert.equal(r42Rows[0].id, r44Ids3.get('Q1'));
  assert.equal(r42Rows[1].id, r44Ids3.get('Result\nalpha'));
  assert.notEqual(r42Rows[2].id, r44Ids3.get('Q1'));
  assert.notEqual(r42Rows[3].id, r44Ids3.get('Result\nalpha'));
  assert.equal(store.observe('r44c', snap, 80), false);
  store.reset('r44c');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r44d', snap, 80), true);
  const r44Ids4 = Array.from(store.list('r44d').leaves[0].messages.map(x => x.id));
  fake = [
    m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha'),
    m('user', 'X'), m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r44d', snap, 80), true);
  r42Rows = store.list('r44d').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'X', 'Q4', 'D']);
  assert.equal(r42Rows[1].id, r44Ids4[1]);
  assert.equal(r42Rows[2].id, r44Ids4[2]);
  assert.equal(r42Rows[3].id, r44Ids4[3]);
  assert.equal(store.observe('r44d', snap, 80), false);
  store.reset('r44d');

  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('activity', 'T'), m('assistant', 'D'),
    m('user', 'G'), m('assistant', 'H'),
  ];
  assert.equal(store.observe('r44e', snap, 80), true);
  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('activity', 'T'), m('assistant', 'D'),
    m('user', 'X'), m('assistant', 'B'),
    m('user', 'C'), m('activity', 'T'), m('assistant', 'D'),
    m('user', 'G'), m('assistant', 'H'),
  ];
  assert.equal(store.observe('r44e', snap, 80), true);
  assert.deepEqual(texts('r44e'), ['A', 'B', 'C', 'T', 'D', 'X', 'B', 'G', 'H']);
  assert.equal(store.observe('r44e', snap, 80), false);
  store.reset('r44e');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha v2 done'),
  ];
  assert.equal(store.observe('r44f', snap, 80), true);
  const r44Ids6 = Array.from(store.list('r44f').leaves[0].messages.map(x => x.id));
  fake = [
    m('assistant', 'Result\nalpha v2'),
    m('user', 'X'), m('assistant', 'Y'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha v2 done'),
  ];
  assert.equal(store.observe('r44f', snap, 80), true);
  r42Rows = store.list('r44f').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'Result\nalpha v2', 'X', 'Y', 'Q2', 'Result\nalpha v2 done']);
  assert.equal(r42Rows[0].id, r44Ids6[0]);
  assert.equal(r42Rows[1].id, r44Ids6[1]);
  assert.equal(r42Rows[4].id, r44Ids6[2]);
  assert.equal(r42Rows[5].id, r44Ids6[3]);
  assert.equal(store.observe('r44f', snap, 80), false);
  store.reset('r44f');

  fake = [m('user', 'Q2'), m('assistant', 'Result\nalpha completed')];
  assert.equal(store.observe('r44g', snap, 80), true);
  fake = [
    m('assistant', 'Result\nalpha'),
    m('user', 'X'), m('assistant', 'Y'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha completed'),
  ];
  assert.equal(store.observe('r44g', snap, 80), true);
  assert.deepEqual(texts('r44g'),
    ['Result\nalpha', 'X', 'Y', 'Q2', 'Result\nalpha completed']);
  assert.equal(store.observe('r44g', snap, 80), false);
  store.reset('r44g');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha'),
  ];
  assert.equal(store.observe('r44h', snap, 80), true);
  fake = [m('user', 'Q2'), m('assistant', 'Result\nalpha completed')];
  assert.equal(store.observe('r44h', snap, 80), true);
  assert.deepEqual(texts('r44h'),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed']);
  assert.equal(store.observe('r44h', snap, 80), false);
  store.reset('r44h');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r45a', snap, 80), true);
  const r45Ids = Array.from(store.list('r45a').leaves[0].messages.map(x => x.id));
  fake = [
    m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'), m('assistant', 'Result\nalpha completed'),
    m('user', 'X'), m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r45a', snap, 80), true);
  r42Rows = store.list('r45a').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'X', 'Q4', 'D']);
  assert.equal(r42Rows[0].id, r45Ids[0]);
  assert.equal(r42Rows[1].id, r45Ids[1]);
  assert.equal(r42Rows[2].id, r45Ids[2]);
  assert.equal(r42Rows[3].id, r45Ids[3]);
  assert.equal(store.observe('r45a', snap, 80), false);
  store.reset('r45a');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q2'), m('assistant', 'B'),
    m('user', 'Q3'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r45b', snap, 80), true);
  const r45Ids2 = Array.from(store.list('r45b').leaves[0].messages.map(x => x.id));
  fake = [
    m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'), m('assistant', 'B'),
    m('user', 'Q3'), m('assistant', 'Result\nalpha completed'),
    m('user', 'X'), m('assistant', 'Y'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r45b', snap, 80), true);
  r42Rows = store.list('r45b').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'B', 'Q3', 'Result\nalpha completed', 'X', 'Y', 'Q4', 'D']);
  assert.deepEqual(r42Rows.slice(0, 6).map(x => x.id), r45Ids2.slice(0, 6));
  assert.equal(store.observe('r45b', snap, 80), false);
  store.reset('r45b');

  fake = [
    m('user', 'Q0'), m('assistant', 'Result\nalpha v1'),
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r45c', snap, 80), true);
  const r45Ids3 = Array.from(store.list('r45c').leaves[0].messages.map(x => x.id));
  fake = [
    m('assistant', 'Result\nalpha'), m('user', 'Q1'),
    m('assistant', 'Result\nalpha new'), m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r45c', snap, 80), true);
  r42Rows = store.list('r45c').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q0', 'Result\nalpha v1', 'Q1', 'Result\nalpha', 'Q1', 'Result\nalpha new', 'Q4', 'D']);
  assert.equal(r42Rows[3].id, r45Ids3[3]);
  assert.notEqual(r42Rows[4].id, r45Ids3[2]);
  assert.notEqual(r42Rows[5].id, r45Ids3[3]);
  assert.equal(store.observe('r45c', snap, 80), false);
  store.reset('r45c');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q2'), m('assistant', 'B'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r45d', snap, 80), true);
  const r45Ids4 = Array.from(store.list('r45d').leaves[0].messages.map(x => x.id));
  fake = [
    m('assistant', 'Result\nalpha v2'), m('user', 'Q1'),
    m('assistant', 'Result\nalpha'), m('user', 'Q2'), m('assistant', 'B'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r45d', snap, 80), true);
  r42Rows = store.list('r45d').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Result\nalpha v2', 'Q1', 'Result\nalpha', 'Q2', 'B', 'Q4', 'D']);
  assert.equal(r42Rows[1].id, r45Ids4[0]);
  assert.equal(r42Rows[2].id, r45Ids4[1]);
  assert.equal(r42Rows[3].id, r45Ids4[2]);
  assert.equal(r42Rows[4].id, r45Ids4[3]);
  assert.equal(store.observe('r45d', snap, 80), false);
  store.reset('r45d');

  fake = [
    m('user', 'Q2'), m('activity', 'T'), m('assistant', 'Result\nalpha completed'),
  ];
  assert.equal(store.observe('r45e', snap, 80), true);
  fake = [
    m('activity', 'T'), m('assistant', 'Result\nalpha'),
    m('user', 'X'), m('assistant', 'Y'),
    m('user', 'Q2'), m('activity', 'T'), m('assistant', 'Result\nalpha completed'),
  ];
  assert.equal(store.observe('r45e', snap, 80), true);
  assert.deepEqual(texts('r45e'),
    ['T', 'Result\nalpha', 'X', 'Y', 'Q2', 'T', 'Result\nalpha completed']);
  assert.equal(store.observe('r45e', snap, 80), false);
  store.reset('r45e');

  fake = [
    m('user', 'Q0'), m('assistant', 'A'),
    m('user', 'Q1'), m('assistant', 'R'),
    m('user', 'Q2'), m('assistant', 'B'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r46a', snap, 80), true);
  const r46Ids = Array.from(store.list('r46a').leaves[0].messages.map(x => x.id));
  fake = [
    m('assistant', 'R'),
    m('user', 'Q0'), m('assistant', 'A'),
    m('user', 'Q1'), m('assistant', 'R'),
    m('user', 'Q2'), m('assistant', 'B'),
    m('user', 'X'), m('assistant', 'Y'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r46a', snap, 80), true);
  r42Rows = store.list('r46a').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['R', 'Q0', 'A', 'Q1', 'R', 'Q2', 'B', 'X', 'Y', 'Q4', 'D']);
  assert.notEqual(r42Rows[0].id, r46Ids[3]);
  for (let i = 1; i <= 6; i++) assert.equal(r42Rows[i].id, r46Ids[i - 1]);
  assert.equal(store.observe('r46a', snap, 80), false);
  store.reset('r46a');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q2'), m('assistant', 'B'),
    m('user', 'Q3'), m('assistant', 'Result\nalpha completed'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r46b', snap, 80), true);
  const r46Ids2 = Array.from(store.list('r46b').leaves[0].messages.map(x => x.id));
  fake = [
    m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'), m('assistant', 'B'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r46b', snap, 80), false);
  r42Rows = store.list('r46b').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'Result\nalpha', 'Q2', 'B', 'Q3', 'Result\nalpha completed', 'Q4', 'D']);
  assert.equal(r42Rows[1].id, r46Ids2[1]);
  assert.equal(r42Rows[5].id, r46Ids2[5]);
  assert.equal(store.observe('r46b', snap, 80), false);
  store.reset('r46b');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q2'), m('assistant', 'B'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r46c', snap, 80), true);
  const r46Ids3 = Array.from(store.list('r46c').leaves[0].messages.map(x => x.id));
  fake = [
    m('assistant', 'Result\nalpha'), m('user', 'Q1'),
    m('assistant', 'Result\nalpha'), m('user', 'Q2'), m('assistant', 'B'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r46c', snap, 80), true);
  r42Rows = store.list('r46c').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Result\nalpha', 'Q1', 'Result\nalpha', 'Q2', 'B', 'Q4', 'D']);
  assert.notEqual(r42Rows[0].id, r46Ids3[1]);
  for (let i = 1; i <= 5; i++) assert.equal(r42Rows[i].id, r46Ids3[i - 1]);
  assert.equal(store.observe('r46c', snap, 80), false);
  store.reset('r46c');

  fake = [
    m('user', 'Q0'), m('assistant', 'A'),
    m('user', 'Q1'), m('assistant', 'R'),
    m('user', 'Q2'), m('assistant', 'B'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r48a', snap, 80), true);
  const r48Ids = Array.from(store.list('r48a').leaves[0].messages.map(x => x.id));
  fake = [
    m('assistant', 'R'),
    m('user', 'Q0'), m('assistant', 'A'),
    m('user', 'Q1'), m('assistant', 'R\ncontinued'),
    m('user', 'Q2'), m('assistant', 'B'),
    m('user', 'X'), m('assistant', 'Y'),
    m('user', 'Q4'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r48a', snap, 80), true);
  r42Rows = store.list('r48a').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['R', 'Q0', 'A', 'Q1', 'R\ncontinued', 'Q2', 'B', 'X', 'Y', 'Q4', 'D']);
  assert.notEqual(r42Rows[0].id, r48Ids[3]);
  for (let i = 1; i <= 6; i++) assert.equal(r42Rows[i].id, r48Ids[i - 1]);
  assert.equal(store.observe('r48a', snap, 80), false);
  store.reset('r48a');

  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'),
  ];
  assert.equal(store.observe('r48b', snap, 80), true);
  fake = [
    m('assistant', 'B\nmore'), m('user', 'C'), m('assistant', 'D'),
    m('user', 'Y'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r48b', snap, 80), true);
  assert.deepEqual(texts('r48b'), ['A', 'B', 'C', 'D', 'X', 'B\nmore', 'Y', 'E']);
  assert.equal(store.observe('r48b', snap, 80), false);
  assert.deepEqual(texts('r48b'), ['A', 'B', 'C', 'D', 'X', 'B\nmore', 'Y', 'E']);
  store.reset('r48b');

  fake = [
    m('user', 'Q1'), m('assistant', 'Result\nalpha'),
    m('user', 'Q2'), m('assistant', 'B'),
    m('user', 'continue'), m('assistant', 'Result\nalpha completed'),
    m('user', 'continue'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r48c', snap, 80), true);
  const r48Ids3 = Array.from(store.list('r48c').leaves[0].messages.map(x => x.id));
  fake = [
    m('assistant', 'Result\nalpha completed'),
    m('user', 'Q2'), m('assistant', 'B'),
    m('user', 'continue'), m('assistant', 'D'),
  ];
  assert.equal(store.observe('r48c', snap, 80), true);
  r42Rows = store.list('r48c').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'B', 'continue', 'Result\nalpha completed', 'continue', 'D']);
  assert.equal(r42Rows[1].id, r48Ids3[1]);
  assert.equal(store.observe('r48c', snap, 80), false);
  store.reset('r48c');

  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'), m('assistant', 'B\nmore'),
    m('activity', 'T'), m('user', 'Y'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r48d', snap, 80), true);
  fake = [
    m('assistant', 'B\nmore'), m('user', 'C'), m('assistant', 'D'),
    m('activity', 'T'), m('user', 'Y'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r48d', snap, 80), false);
  assert.deepEqual(texts('r48d'),
    ['A', 'B', 'C', 'D', 'X', 'B\nmore', 'T', 'Y', 'E']);
  store.reset('r48d');

  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'),
  ];
  assert.equal(store.observe('r48e', snap, 80), true);
  fake = [
    m('assistant', 'B\nmore'), m('user', 'C'), m('assistant', 'D'),
    m('activity', 'T'), m('user', 'Y'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r48e', snap, 80), true);
  assert.deepEqual(texts('r48e'), ['A', 'B', 'C', 'D', 'X', 'B\nmore', 'T', 'Y', 'E']);
  assert.equal(store.observe('r48e', snap, 80), false);
  assert.deepEqual(texts('r48e'), ['A', 'B', 'C', 'D', 'X', 'B\nmore', 'T', 'Y', 'E']);
  store.reset('r48e');

  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'P'), m('assistant', 'B\nmore'),
    m('user', 'X'), m('assistant', 'B\nmore'),
    m('user', 'Y'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r49a', snap, 80), true);
  const r49Ids = Array.from(store.list('r49a').leaves[0].messages.map(x => x.id));
  fake = [
    m('assistant', 'B\nmore'), m('user', 'C'), m('assistant', 'D'),
    m('user', 'P'), m('assistant', 'B\nmore'),
    m('user', 'Y'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r49a', snap, 80), false);
  r42Rows = store.list('r49a').leaves[0].messages;
  assert.deepEqual(r42Rows.map(x => x.text),
    ['A', 'B', 'C', 'D', 'P', 'B\nmore', 'X', 'B\nmore', 'Y', 'E']);
  assert.equal(r42Rows[1].id, r49Ids[1]);
  store.reset('r49a');

  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'B\nmore'),
    m('user', 'X'),
  ];
  assert.equal(store.observe('r49b', snap, 80), true);
  fake = [
    m('assistant', 'B\nmore'), m('user', 'C'), m('assistant', 'B\nmore'),
    m('user', 'Y'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r49b', snap, 80), true);
  assert.deepEqual(texts('r49b'), ['A', 'B', 'C', 'B\nmore', 'X', 'B\nmore', 'Y', 'E']);
  assert.equal(store.observe('r49b', snap, 80), false);
  assert.deepEqual(texts('r49b'), ['A', 'B', 'C', 'B\nmore', 'X', 'B\nmore', 'Y', 'E']);
  store.reset('r49b');

  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('activity', 'T'),
  ];
  assert.equal(store.observe('r50a', snap, 80), true);
  const r50Act = store.list('r50a').leaves[0].messages.find(x => x.role === 'activity').id;
  fake = [m('activity', 'T'), m('assistant', 'D')];
  assert.equal(store.observe('r50a', snap, 80), true);
  assert.deepEqual(texts('r50a'), ['A', 'B', 'C', 'T', 'D']);
  assert.equal(store.list('r50a').leaves[0].messages.find(x => x.text === 'T').id, r50Act);
  assert.equal(store.observe('r50a', snap, 80), false);
  store.reset('r50a');

  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'),
  ];
  assert.equal(store.observe('r50b', snap, 80), true);
  fake = [
    m('assistant', 'N'), m('user', 'C'), m('assistant', 'D'),
    m('assistant', 'G'),
  ];
  assert.equal(store.observe('r50b', snap, 80), true);
  assert.deepEqual(texts('r50b'), ['A', 'B', 'C', 'D', 'X', 'N', 'G']);
  assert.equal(store.observe('r50b', snap, 80), false);
  assert.equal(store.observe('r50b', snap, 80), false);
  assert.deepEqual(texts('r50b'), ['A', 'B', 'C', 'D', 'X', 'N', 'G']);
  fake = [
    m('assistant', 'N'), m('user', 'C'), m('assistant', 'D'),
    m('assistant', 'G'), m('user', 'H'), m('assistant', 'I'),
  ];
  assert.equal(store.observe('r50b', snap, 80), true);
  assert.deepEqual(texts('r50b'), ['A', 'B', 'C', 'D', 'X', 'N', 'G', 'H', 'I']);
  store.reset('r50b');

  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'),
  ];
  assert.equal(store.observe('r52a', snap, 80), true);
  fake = [
    m('assistant', 'N'), m('user', 'C'), m('assistant', 'D'),
    m('activity', 'T'),
  ];
  assert.equal(store.observe('r52a', snap, 80), true);
  assert.deepEqual(texts('r52a'), ['A', 'B', 'C', 'D', 'X', 'N', 'T']);
  assert.equal(store.observe('r52a', snap, 80), false);
  assert.equal(store.observe('r52a', snap, 80), false);
  assert.deepEqual(texts('r52a'), ['A', 'B', 'C', 'D', 'X', 'N', 'T']);
  store.reset('r52a');

  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'),
  ];
  assert.equal(store.observe('r52b', snap, 80), true);
  fake = [
    m('assistant', 'N'),
    m('user', 'A'), m('assistant', 'B'),
    m('assistant', 'M'),
    m('user', 'C'), m('assistant', 'D'),
    m('assistant', 'G'),
  ];
  assert.equal(store.observe('r52b', snap, 80), true);
  assert.deepEqual(texts('r52b'), ['A', 'B', 'C', 'D', 'X', 'N', 'M', 'G']);
  assert.equal(store.observe('r52b', snap, 80), false);
  assert.equal(store.observe('r52b', snap, 80), false);
  assert.deepEqual(texts('r52b'), ['A', 'B', 'C', 'D', 'X', 'N', 'M', 'G']);
  store.reset('r52b');

  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'F'), m('activity', 'T'), m('activity', 'U'),
    m('activity', 'T\nmore'), m('activity', 'V'),
  ];
  assert.equal(store.observe('r54a', snap, 80), true);
  fake = [
    m('assistant', 'D'),
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'F'), m('activity', 'T\nmore'), m('activity', 'U'),
    m('activity', 'T\nmore'),
  ];
  assert.equal(store.observe('r54a', snap, 80), true);
  assert.deepEqual(texts('r54a'),
    ['A', 'B', 'C', 'D', 'F', 'T\nmore', 'U', 'T\nmore', 'V']);
  assert.equal(store.observe('r54a', snap, 80), false);
  assert.deepEqual(texts('r54a'),
    ['A', 'B', 'C', 'D', 'F', 'T\nmore', 'U', 'T\nmore', 'V']);
  store.reset('r54a');

  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'), m('user', 'X'),
  ];
  assert.equal(store.observe('r55a', snap, 80), true);
  fake = [
    m('activity', 'U'), m('assistant', 'D'),
    m('user', 'A'), m('assistant', 'B'), m('user', 'X'),
  ];
  assert.equal(store.observe('r55a', snap, 80), true);
  assert.deepEqual(texts('r55a'), ['A', 'B', 'C', 'D', 'U', 'X']);
  assert.equal(store.observe('r55a', snap, 80), false);
  assert.equal(store.observe('r55a', snap, 80), false);
  assert.deepEqual(texts('r55a'), ['A', 'B', 'C', 'D', 'U', 'X']);
  store.reset('r55a');

  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'), m('user', 'X'),
  ];
  assert.equal(store.observe('r55b', snap, 80), true);
  fake = [
    m('activity', 'U'), m('assistant', 'D'),
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'X'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r55b', snap, 80), true);
  assert.deepEqual(texts('r55b'), ['A', 'B', 'C', 'D', 'U', 'X', 'E']);
  assert.equal(store.observe('r55b', snap, 80), false);
  assert.equal(store.observe('r55b', snap, 80), false);
  assert.deepEqual(texts('r55b'), ['A', 'B', 'C', 'D', 'U', 'X', 'E']);
  store.reset('r55b');

  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'),
    m('user', 'X'), m('activity', 'T'),
  ];
  assert.equal(store.observe('r56a', snap, 80), true);
  fake = [
    m('user', 'A'), m('assistant', 'B'), m('activity', 'T'),
    m('assistant', 'D'), m('user', 'X'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r56a', snap, 80), true);
  assert.deepEqual(texts('r56a'), ['A', 'B', 'C', 'D', 'X', 'T', 'E']);
  assert.equal(store.observe('r56a', snap, 80), false);
  assert.equal(store.observe('r56a', snap, 80), false);
  assert.deepEqual(texts('r56a'), ['A', 'B', 'C', 'D', 'X', 'T', 'E']);
  store.reset('r56a');

  fake = [
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'D'), m('user', 'X'),
  ];
  assert.equal(store.observe('r56b', snap, 80), true);
  fake = [
    m('activity', 'T'), m('assistant', 'D'),
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'X'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r56b', snap, 80), true);
  assert.deepEqual(texts('r56b'), ['A', 'B', 'C', 'D', 'T', 'X', 'E']);
  fake = [
    m('activity', 'T\nmore'), m('assistant', 'D'),
    m('user', 'A'), m('assistant', 'B'),
    m('user', 'X'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r56b', snap, 80), true);
  assert.deepEqual(texts('r56b'), ['A', 'B', 'C', 'D', 'T\nmore', 'X', 'E']);
  assert.equal(store.observe('r56b', snap, 80), false);
  store.reset('r56b');

  fake = [
    m('user', 'X'), m('assistant', 'B'),
    m('user', 'A1'), m('assistant', 'A2'),
    m('activity', 'T'),
    m('user', 'C'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r40b', snap, 80), true);
  fake = [
    m('user', 'A1'), m('assistant', 'A2'), m('activity', 'T'),
    m('user', 'X'), m('assistant', 'B'),
    m('user', 'C'), m('assistant', 'E'),
  ];
  assert.equal(store.observe('r40b', snap, 80), false);
  assert.deepEqual(texts('r40b'), ['X', 'B', 'A1', 'A2', 'T', 'C', 'E']);
  assert.equal(store.observe('r40b', snap, 80), false);
  assert.deepEqual(texts('r40b'), ['X', 'B', 'A1', 'A2', 'T', 'C', 'E']);
  store.reset('r40b');
});

test('duplicate scanning reserves a pending prompt until its response arrives', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ AWORD', '⏺ BWORD',
    '❯ CWORD', '⏺ DWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /DWORD/.test(m.text)) ? true : null;
  }, 'record A/B/C/D stored');
  const pendingLines = [
    '❯ AWORD', '⏺ BWORD', '❯ CWORD', '⏺ DWORD',
    '❯ AWORD', '⏺ BWORD', '❯ CWORD',
  ];
  host.sendOutput(SESSION, redraw(pendingLines.concat(['❯ '])));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    const order = msgs.map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
    return order.length === 5 && order[4] === 'CWORD' ? true : null;
  }, 'pending C prompt stored');
  host.sendOutput(SESSION, redraw(pendingLines.concat(['⏺ DWORD', '❯ '])));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    const order = msgs.map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
    return order.length === 6 && order[5] === 'DWORD' ? true : null;
  }, 'pending C response D stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const order = body.leaves.flatMap(l => l.messages)
    .map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
  assert.deepEqual(order, ['AWORD', 'BWORD', 'CWORD', 'DWORD', 'CWORD', 'DWORD']);
});

test('floating merge reserves overlap occurrences for the caller', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ AWORD',
    '❯ AWORD',
    '⏺ BWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.filter(m => /AWORD/.test(m.text)).length >= 2 && msgs.some(m => /BWORD/.test(m.text)) ? true : null;
  }, 'record A/A/B stored');
  host.sendOutput(SESSION, redraw([
    '❯ XWORD',
    '❯ AWORD',
    '⏺ YWORD',
    '❯ AWORD',
    '⏺ BWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /XWORD/.test(m.text)) && msgs.some(m => /YWORD/.test(m.text)) ? true : null;
  }, 'leading X/A/Y stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const order = body.leaves.flatMap(l => l.messages)
    .map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
  assert.deepEqual(order.slice(-5), ['XWORD', 'AWORD', 'YWORD', 'AWORD', 'BWORD']);
});

test('floating merge suppresses an exact duplicate repaint suffix independently of LCS', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ AWORD',
    '⏺ BWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /BWORD/.test(m.text)) ? true : null;
  }, 'record A/B stored');
  host.sendOutput(SESSION, redraw([
    '❯ XWORD',
    '❯ AWORD',
    '⏺ YWORD',
    '❯ AWORD',
    '❯ AWORD',
    '⏺ BWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /XWORD/.test(m.text)) && msgs.some(m => /YWORD/.test(m.text)) ? true : null;
  }, 'leading X/A/Y/A stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const order = body.leaves.flatMap(l => l.messages)
    .map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0]).filter(Boolean);
  assert.deepEqual(order.slice(-5), ['XWORD', 'AWORD', 'YWORD', 'AWORD', 'BWORD']);
});

test('floating overlap keeps a legitimate repeated turn separated from the overlap', async t => {
  const { h, host } = await boot(t);
  const redraw = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
  host.sendOutput(SESSION, redraw([
    '❯ AWORD',
    '⏺ BWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /BWORD/.test(m.text)) ? true : null;
  }, 'record A/B stored');
  host.sendOutput(SESSION, redraw([
    '❯ XWORD',
    '❯ AWORD',
    '⏺ YWORD',
    '❯ AWORD',
    '⏺ BWORD',
    '❯ ',
  ]));
  await waitThreads(h, d => {
    const msgs = (d.leaves || []).flatMap(l => l.messages);
    return msgs.some(m => /XWORD/.test(m.text)) && msgs.some(m => /YWORD/.test(m.text)) ? true : null;
  }, 'leading turns stored');
  const body = await h.json('GET', `/api/threads/${SESSION}`);
  const order = body.leaves.flatMap(l => l.messages)
    .map(m => (m.text.match(/[A-Z]+WORD/) || [''])[0])
    .filter(Boolean);
  assert.deepEqual(order.slice(-5), ['XWORD', 'AWORD', 'YWORD', 'AWORD', 'BWORD']);
});

// ---- frames that carry no news -------------------------------------------------------------------
const FRAME_CASES = [
  ['a still screen the aligner cannot settle does not grow the record', [
    [['user', 'Q3'], ['assistant', 'R3'], ['user', 'Q5']],
    ...Array(6).fill([['user', 'Q3'], ['user', 'Q3'], ['assistant', 'R3'], ['assistant', 'R3']]),
  ], ['Q3', 'R3', 'Q5', 'R3']],
  ['a redraw caught after an old prompt does not ask it again', [
    [['user', 'p1'], ['assistant', 'r2'], ['activity', 'd3']],
    [['activity', 'd3'], ['user', 'p4'], ['assistant', 'r5']],
    [['activity', 'd3'], ['user', 'p4']],
    [['activity', 'd3'], ['user', 'p4'], ['assistant', 'r5']],
    [['activity', 'd3'], ['user', 'p4'], ['assistant', 'r5'], ['user', 'p6']],
  ], ['p1', 'r2', 'd3', 'p4', 'r5', 'p6']],
  ['a redraw cut mid-body keeps the whole reply', [
    [['user', 'p1'], ['assistant', 'r1\none\ntwo'], ['user', 'p2']],
    [['user', 'p1'], ['assistant', 'r1\none']],
    [['user', 'p1'], ['assistant', 'r1\none\ntwo'], ['user', 'p2']],
  ], ['p1', 'r1\none\ntwo', 'p2']],
  ['a redraw after the screen scrolled is measured against the scrolled screen', [
    [['user', 'p1'], ['assistant', 'r2'], ['assistant', 'r3']],
    [['assistant', 'r2'], ['assistant', 'r3']],
    [['assistant', 'r2']],
    [['assistant', 'r2'], ['assistant', 'r3']],
  ], ['p1', 'r2', 'r3']],
  ['a row that blinks does not duplicate its neighbours', [
    ...Array(4).fill([
      [['user', 'Q4'], ['assistant', 'R4'], ['activity', 'T2']],
      [['user', 'Q4'], ['activity', 'T2']],
    ]).flat(),
  ], ['Q4', 'R4', 'T2']],
  ['a repeated prompt that lands under the old one is still news', [
    [['user', 'continue'], ['assistant', 'done']],
    [['user', 'continue'], ['assistant', 'done'], ['user', 'continue']],
    [['assistant', 'done'], ['user', 'continue'], ['assistant', 'done again']],
  ], ['continue', 'done', 'continue', 'done again']],
  ['a command run again after a jump is kept, and its history is not rewritten', [
    [['user', 'p1'], ['activity', 'Bash(npm test)'], ['assistant', 'r2']],
    [['activity', 'Bash(npm test)\nfail'], ['assistant', 'r4']],
  ], ['p1', 'Bash(npm test)', 'r2', 'Bash(npm test)\nfail', 'r4']],
  ['the same command run again after a jump is kept', [
    [['user', 'p1'], ['activity', 'Bash(npm test)'], ['assistant', 'r2']],
    [['activity', 'Bash(npm test)'], ['assistant', 'r4']],
  ], ['p1', 'Bash(npm test)', 'r2', 'Bash(npm test)', 'r4']],
  ['a finished command does not rewrite the earlier one above it', [
    [['user', 'p1'], ['activity', 'cmd'], ['activity', 'cmd\nfail']],
    [['activity', 'cmd\nfail'], ['assistant', 'r2']],
    [['activity', 'cmd'], ['activity', 'cmd\nfail'], ['assistant', 'r2'], ['user', 'p3']],
    [['activity', 'cmd\nfail'], ['assistant', 'r2'], ['user', 'p3'], ['activity', 'cmd']],
  ], ['p1', 'cmd', 'cmd\nfail', 'r2', 'p3', 'cmd']],
  ['an odd replay that a new row lands under does not repeat its activity', [
    [['user', 'A'], ['assistant', 'B'], ['user', 'C'], ['assistant', 'D'], ['user', 'X'], ['activity', 'T']],
    [['user', 'A'], ['assistant', 'B'], ['activity', 'T'], ['assistant', 'D'], ['user', 'X'], ['assistant', 'E']],
    [['user', 'A'], ['assistant', 'B'], ['activity', 'T'], ['assistant', 'D'], ['user', 'X'], ['assistant', 'E'], ['user', 'F']],
  ], ['A', 'B', 'C', 'D', 'X', 'T', 'E', 'F']],
];
function frameStore(t) {
  const { createThreadStore, MuxThreads } = require('../thread-store');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-frames-'));
  const originalInspect = MuxThreads.inspectScreen;
  let fake = [];
  MuxThreads.inspectScreen = () => ({ messages: fake.map(r => ({ role: r[0], text: r[1], lead: '', kind: 'text' })) });
  t.after(() => { MuxThreads.inspectScreen = originalInspect; fs.rmSync(tmp, { recursive: true, force: true }); });
  const store = createThreadStore(tmp);
  return {
    reset: name => store.reset(name),
    observe(name, frame) { fake = frame; return store.observe(name, { rows: ['x'], type: 'text' }, 80); },
    texts: name => store.list(name).leaves.flatMap(l => l.messages).map(m => m.text),
  };
}
for (const [name, frames, want] of FRAME_CASES) {
  test('store: ' + name, t => {
    const s = frameStore(t);
    for (const f of frames) s.observe('frames', f);
    assert.deepEqual(s.texts('frames'), want);
    assert.equal(s.observe('frames', frames[frames.length - 1]), false, 'a still screen is not a change');
    s.reset('frames');
  });
}

// A screen is a window onto a conversation that only grows at the bottom. Walk random conversations
// through sliding windows, streamed replies, half-drawn frames and blinking rows; what is remembered must
// be exactly what was shown, in order, once.
function frameWalk(seed, step) {
  const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  const truth = [];
  let id = 0;
  for (let t = 0; t < 2 + rnd(4); t++) {
    truth.push(['user', 'p' + (++id)]);
    for (let k = 0; k < 1 + rnd(3); k++) {
      if (rnd(3) === 0) truth.push(['activity', 'd' + (++id)]);
      truth.push(['assistant', 'r' + (++id) + (rnd(2) ? '\nb1\nb2' : '')]);
    }
  }
  let end = 0;
  while (end < truth.length) {
    const from = Math.max(0, end - 1 - rnd(5));
    end = Math.min(truth.length, end + 1 + rnd(3));
    const frame = truth.slice(from, end), want = truth.slice(0, end).map(r => r[1]);
    const last = frame[frame.length - 1];
    if (last[1].includes('\n') && rnd(2)) {
      const half = [last[0], last[1].split('\n').slice(0, 2).join('\n')];
      step(frame.slice(0, -1).concat([half]), want.slice(0, -1).concat([half[1]]));
    }
    step(frame, want);
    if (frame.length > 1) step(frame.slice(0, 1 + rnd(frame.length - 1)), want);
    step(frame, want);
    if (frame.length > 2) {
      const gone = 1 + rnd(frame.length - 2);
      step(frame.filter((_, i) => i !== gone), want);
      step(frame, want);
    }
  }
}

test('store: every window of a growing conversation is remembered once, in order', t => {
  const s = frameStore(t);
  for (let seed = 1; seed <= 200; seed++) {
    const log = [];
    frameWalk(seed * 7919, (frame, want) => {
      log.push(frame.map(r => r[1]).join(' | '));
      s.observe('walk', frame);
      assert.deepEqual(s.texts('walk'), want, 'seed ' + seed + '\n' + log.join('\n'));
    });
    s.reset('walk');
  }
});

// ---- real screens --------------------------------------------------------------------------------
// The cases above hand the merge ready-made messages. These hand the SEGMENTER the rows the app draws
// (shapes read from the gateway's own components), because that is where tool rows get their real roles.
const RULE = '\u2500'.repeat(40);
const COMPOSER = ['', RULE, '\u276f ', RULE, '\u23f5\u23f5 bypass permissions on (shift+tab to cycle)'];
const RULE80 = '\u2500'.repeat(80);
const PILL = (row, words) => row.padEnd(80).slice(0, Math.floor((78 - words.length - 2) / 2)) + ' ' + words + ' \u2193 ';
const SCREEN_CASES = [
  ['a tool result replaces its Running row', [
    ['\u276f fix it', '', '\u25cf Bash(npm test)', '  \u23bf  Running\u2026'],
    ['\u276f fix it', '', '\u25cf Bash(npm test)', '  \u23bf  12 passed'],
    ['\u276f fix it', '', '\u25cf Bash(npm test)', '  \u23bf  12 passed', '', '\u25cf Done.'],
  ], ['\u276f fix it', '\u23fa Bash(npm test)', '\u23bf  12 passed', '\u23fa Done.']],
  ['a tool row whose bullet blinks off stays its own row', [
    ['\u276f fix it', '', '\u25cf On it.', '', '\u25cf browse - execute (MCP)(code: 1)', '  \u23bf  Running\u2026'],
    ['\u276f fix it', '', '\u25cf On it.', '', '  browse - execute (MCP)(code: 1)', '  \u23bf  Running\u2026'],
    ['\u276f fix it', '', '\u25cf On it.', '', '\u25cf browse - execute (MCP)(code: 1)', '  \u23bf  ok'],
  ], ['\u276f fix it', '\u23fa On it.', '\u23fa browse - execute (MCP)(code: 1)', '\u23bf  ok']],
  ['a read group counts up in place and keeps its row when finished without a bullet', [
    ['\u276f look', '', '\u25cf Sure.', '', '\u25cf Reading 1 file\u2026 (ctrl+o to expand)'],
    ['\u276f look', '', '\u25cf Sure.', '', '  Reading 2 files\u2026 (ctrl+o to expand)'],
    ['\u276f look', '', '\u25cf Sure.', '', '  Read 2 files (ctrl+o to expand)', '', '\u25cf Found it.'],
  ], ['\u276f look', '\u23fa Sure.', '\u23fa Read 2 files (ctrl+o to expand)', '\u23fa Found it.']],
  ['indented prose after a blank row stays in its message', [
    ['\u276f explain', '', '\u25cf First part.', '', '  Second part (see below).', '', '  - a list'],
  ], ['\u276f explain', '\u23fa First part.\n\nSecond part (see below).\n\n- a list']],
  ['scrolling up does not ask the pinned prompt again', [
    ['\u276f one', '', '\u25cf first', '', '\u276f two', '', '\u25cf second'],
    ['\u276f one', '', PILL('\u25cf first', 'Jump to bottom')],
    ['\u276f one', PILL('  tail of something', '2 new messages')],
    ['\u276f two', '', '\u25cf second', '', '\u25cf third'],
  ], ['\u276f one', '\u23fa first', '\u276f two', '\u23fa second', '\u23fa third']],
  ['a reply longer than the screen stays one reply', [
    ['\u276f write', '', '\u25cf l1', '  l2', '  l3', '  l4'],
    ['  l2', '  l3', '  l4', '  l5', '  l6'],
    ['  l5', '  l6', '  l7', '', '\u276f thanks'],
  ], ['\u276f write', '\u23fa l1\nl2\nl3\nl4\nl5\nl6\nl7', '\u276f thanks']],
  ['a prompt asked again after /clear is recorded', [
    ['\u276f hi', '', '\u25cf hello', '', '\u276f bye', '', '\u25cf later'],
    ['\u276f /clear', '  \u23bf  (no content)'],
    ['\u276f /clear', '  \u23bf  (no content)', '', '\u276f hi', '', '\u25cf hello again'],
  ], ['\u276f hi', '\u23fa hello', '\u276f bye', '\u23fa later', '\u276f /clear', '\u23bf  (no content)', '\u276f hi', '\u23fa hello again']],
  ['a later result does not replace an earlier one when its call scrolled off', [
    ['\u276f check files', '', '\u23fa Bash(ls)', '  \u23bf  took (12s)'],
    ['  \u23bf  /workspace', '', '\u23fa Everything is in /workspace.'],
  ], ['\u276f check files', '\u23fa Bash(ls)', '\u23bf  took (12s)', '\u23bf  /workspace', '\u23fa Everything is in /workspace.']],
  ['a running result is finished in place when its call scrolled off', [
    ['\u276f go', '', '\u23fa Bash(ls)', '  \u23bf  part one', '     (3s \u00b7 timeout 2m)'],
    ['  \u23bf  all of it', '', '\u23fa Done.'],
  ], ['\u276f go', '\u23fa Bash(ls)', '\u23bf  all of it', '\u23fa Done.']],
  ['the same command run again keeps both results', [
    ['\u276f go', '', '\u23fa Bash(ls)', '  \u23bf  a.txt'],
    ['\u23fa Bash(ls)', '  \u23bf  b.txt', '', '\u23fa Done.'],
  ], ['\u276f go', '\u23fa Bash(ls)', '\u23bf  a.txt', '\u23fa Bash(ls)', '\u23bf  b.txt', '\u23fa Done.']],
  ['a read group after another call is a new group', [
    ['\u276f go', '', '\u23fa Read 1 file (ctrl+o to expand)', '', '\u23fa Bash(ls)', '  \u23bf  a.txt'],
    ['\u23fa Read 2 files (ctrl+o to expand)', '', '\u23fa All done.'],
  ], ['\u276f go', '\u23fa Read 1 file (ctrl+o to expand)', '\u23fa Bash(ls)', '\u23bf  a.txt', '\u23fa Read 2 files (ctrl+o to expand)', '\u23fa All done.']],
  ['a reply after a tool does not grow the one before it', [
    ['\u276f go', '', '\u23fa Let me check', '', '\u23fa Bash(ls)', '  \u23bf  a.txt'],
    ['\u23fa Let me check the tests too.'],
  ], ['\u276f go', '\u23fa Let me check', '\u23fa Bash(ls)', '\u23bf  a.txt', '\u23fa Let me check the tests too.']],
  ['a thought after a tool does not grow the one before it', [
    ['\u276f go', '', '\u2234 Checking logs', '', '\u23fa Bash(ls)', '  \u23bf  a.txt'],
    ['\u2234 Checking logs for crash', '', '\u23fa Found it.'],
  ], ['\u276f go', '\u2234 Checking logs', '\u23fa Bash(ls)', '\u23bf  a.txt', '\u2234 Checking logs for crash', '\u23fa Found it.']],
  ['a shorter prompt is not the longer one half drawn', [
    ['\u276f check the build', '', '\u23fa Bash(ls)', '  \u23bf  Interrupted'],
    ['\u276f check'],
  ], ['\u276f check the build', '\u23fa Bash(ls)', '\u23bf  Interrupted', '\u276f check']],
  ['a cleared screen between two frames does not hide that the next is old', [
    ['\u276f hi', '', '\u23fa Hello', '  you', '', '\u276f bye', '', '\u23fa Goodbye'],
    [],
    ['\u276f hi'],
    ['\u2722 Boogieing\u2026'],
    ['\u276f hi', '', '\u23fa Hello'],
    ['\u276f hi', '', '\u23fa Hello', '  you', '', '\u276f bye', '', '\u23fa Goodbye'],
  ], ['\u276f hi', '\u23fa Hello\nyou', '\u276f bye', '\u23fa Goodbye']],
  ['a reply that quotes the scroll pill is recorded', [
    ['\u276f hi', '', '\u23fa Hello'],
    ['\u276f hi', '', '\u23fa Hello', '', '\u276f what?', '', '\u23fa It shows Jump to bottom \u2193'],
  ], ['\u276f hi', '\u23fa Hello', '\u276f what?', '\u23fa It shows Jump to bottom \u2193']],
  ['the pill is not part of the row it covers', [
    ['\u276f hi', PILL('\u23fa Hello', '3 new messages')],
  ], ['\u276f hi', '\u23fa Hello']],
  ['tree output is a result, not a reply', [
    ['\u276f go', '', '\u23fa Bash(tree)', '', '  \u23bf  src/', '     \u2514 index.js'],
  ], ['\u276f go', '\u23fa Bash(tree)', '\u23bf  src/', '\u2514 index.js']],
  ['prose that opens with a call stays prose, and keeps its own bullets', [
    ['\u276f go', '', '\u25cf Light: \u25cf on', '', '  Read(path) loads bytes.'],
  ], ['\u276f go', '\u23fa Light: \u25cf on\n\nRead(path) loads bytes.']],
  ['two commands that both say Running are two commands', [
    ['\u276f go', '', '\u23fa Bash(one)', '  \u23bf  Running\u2026'],
    ['\u23fa Bash(one)', '  \u23bf  first', '', '\u23fa Next.', '', '\u23fa Bash(two)', '  \u23bf  Running\u2026'],
  ], ['\u276f go', '\u23fa Bash(one)', '\u23bf  first', '\u23fa Next.', '\u23fa Bash(two)', '\u23bf  Running\u2026']],
  ['the same command under a cut-off row keeps both results', [
    ['\u276f go', '', '\u23fa Bash(ls)', '  \u23bf  a.txt'],
    ['  rest of a reply', '', '\u23fa Bash(ls)', '  \u23bf  b.txt', '', '\u23fa Done.'],
  ], ['\u276f go', '\u23fa Bash(ls)', '\u23bf  a.txt', 'rest of a reply', '\u23fa Bash(ls)', '\u23bf  b.txt', '\u23fa Done.']],
  ['a row that comes into view when output shrinks goes above the rows it sits on', [
    ['\u276f one', '', '\u23fa first'],
    ['\u23fa Sure.', '', '\u23fa Bash(ls)', '  \u23bf  a', '     b', '     (5s)'],
    ['\u276f two', '', '\u23fa Sure.', '', '\u23fa Bash(ls)', '  \u23bf  a.txt'],
  ], ['\u276f one', '\u23fa first', '\u276f two', '\u23fa Sure.', '\u23fa Bash(ls)', '\u23bf  a.txt']],
  ['scrolling up is recognised when the pill covers a rule or typographic prose', [
    ['\u276f one', '', '\u25cf first', '', '\u276f two', '', '\u25cf second'],
    ['\u276f one', RULE80.slice(0, 31) + ' Jump to bottom \u2193 ' + RULE80.slice(49)],
    ['\u276f one', PILL('\u25cf \u201calpha\u201d \u2014 \u201cbeta\u201d \u2014 done', 'Jump to bottom')],
    ['\u276f one', PILL('\u25cf \u6f22\u5b57', 'Jump to bottom').replace(/ {2}(?= Jump)/, ''), '  \u25fb a task', '  \u25fb another task'],
  ], ['\u276f one', '\u23fa first', '\u276f two', '\u23fa second']],
  ['a centred quote of the pill does not stop later turns being recorded', [
    ['\u276f hi', '', '\u23fa Hello'],
    ['\u276f hi', '', '\u23fa Hello', '', PILL('\u276f what does it do, this', 'Jump to bottom'), '', '\u23fa It scrolls.'],
    ['\u276f hi', '', '\u23fa Hello', '', PILL('\u276f what does it do, this', 'Jump to bottom'), '', '\u23fa It scrolls.', '', '\u276f thanks'],
  ], ['\u276f hi', '\u23fa Hello', '\u276f what does it do, this    Jump to bottom \u2193', '\u23fa It scrolls.', '\u276f thanks']],
  ['a result with no call on screen does not finish an earlier parallel one', [
    ['\u276f both', '', '\u23fa Bash(one)', '  \u23bf  Running\u2026', '', '\u23fa Bash(two)', '  \u23bf  done2'],
    ['  \u23bf  done3', '', '\u23fa All finished.'],
  ], ['\u276f both', '\u23fa Bash(one)', '\u23bf  Running\u2026', '\u23fa Bash(two)', '\u23bf  done2', '\u23bf  done3', '\u23fa All finished.']],
];
for (const [name, frames, want] of SCREEN_CASES) {
  test('store screen: ' + name, t => {
    const { createThreadStore } = require('../thread-store');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-screens-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const store = createThreadStore(tmp);
    for (const f of frames) for (let again = 0; again < 2; again++) {
      store.observe('screens', { type: 'normal', rows: f.concat(COMPOSER).map((text, i) => ({ i, text })) }, 80);
    }
    assert.deepEqual(store.list('screens').leaves.flatMap(l => l.messages).map(m => m.text), want);
    store.reset('screens');
  });
}
