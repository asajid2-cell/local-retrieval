'use strict';
// Adversarial P0/P1 regressions for the phone threads leaf bar and carousel tap path.
// Owned by council-neon. Each test fails on commit 05863e8 for the defect named in its title.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { RelayHarness, freePort, launchBrowser } = require('./harness');

const INSTALL = 'npm install --save-dev playwright --package-lock=false\nnpx playwright install chromium';

function loadThreads() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8');
  const sandbox = {}; sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox.MuxThreads;
}

const COLS = 209, W = Math.min(20, Math.max(8, COLS - 14));
const pad = s => (s + ' '.repeat(W)).slice(0, W);
const bar = (items, all = items.length) => '  \u2039 ' + items.map(pad).join(' ') + ' \u203a All ' + all;

// ---- P1 parser regressions -----------------------------------------------------------------------------

test('P1: vanishing bar - truncated matriarch ellipsis, truncated state suffix, and parens must parse', () => {
  const T = loadThreads();
  const cases = [
    {
      name: 'truncated unnumbered matriarch with ellipsis',
      text: bar(['harmonizer-suite-lo\u2026', '22 GatewayHead']),
      want: ['harmonizer-suite-lo\u2026', '22 GatewayHead'],
    },
    {
      name: 'unnumbered matriarch with truncated state suffix',
      text: bar(['sndo \u00b7 wo\u2026', '22 GatewayHead']),
      wantCount: 2,
    },
    {
      name: 'numbered leaf containing parentheses',
      text: bar(['Leaf 1: main', '22 fix (v2)']),
      want: ['Leaf 1: main', '22 fix (v2)'],
    },
  ];
  for (const c of cases) {
    const lb = T.inspectScreen([{ i: 50, text: c.text }], 'normal', COLS).chrome.leafBar;
    assert.ok(lb, `${c.name}: expected parsed leafBar, got null for ${JSON.stringify(c.text)}`);
    if (c.want) {
      assert.deepEqual(Array.from(lb.leaves, l => l.label), c.want, c.name);
    } else {
      assert.equal(lb.leaves.length, c.wantCount, c.name);
    }
  }
});

test('P1: prose as leaf bar - angle-bracket tags/URLs and prefix before ‹ must not parse or hijack carousel', () => {
  const T = loadThreads();
  const prose = [
    '  <div>',
    '  <AlternateScreen>',
    '  <https://example.com/foo>',
    '  Step 1 check: \u2039 deploy-check \u203a',
  ];
  for (const text of prose) {
    for (const cols of [COLS, undefined]) {
      const lb = T.inspectScreen([{ i: 40, text }], 'normal', cols).chrome.leafBar;
      assert.equal(lb, null, `cols=${cols} must not parse prose as leafBar: ${JSON.stringify(text)} -> ${JSON.stringify(lb && lb.leaves.map(l => l.label))}`);
    }
  }
  // A standalone tag above a real carousel must never hijack chrome.leafBar.
  const rows = [
    { i: 35, text: '  <div>' },
    { i: 40, text: bar(['Leaf 51: NEOGATE', '22 GatewayHead']) },
  ];
  const lb = T.inspectScreen(rows, 'normal', COLS).chrome.leafBar;
  assert.ok(lb, 'real carousel at row 40 must still be found');
  assert.equal(lb.row, 40, `real carousel at row 40 was hijacked by row ${lb.row} (${JSON.stringify(lb.leaves.map(l => l.label))})`);
  assert.deepEqual(Array.from(lb.leaves, l => l.label), ['Leaf 51: NEOGATE', '22 GatewayHead']);
});

// ---- P0 / P1 browser regressions -----------------------------------------------------------------------

let browser = null, browserError = null;
test.before(async () => { try { browser = await launchBrowser(); } catch (e) { browserError = e; } });
test.after(async () => { if (browser) await browser.close(); });

async function openThreads(harness, name, viewport = { width: 900, height: 844 }) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  context.setDefaultTimeout(15000);
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${harness.port}/?s=${encodeURIComponent(name)}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window._sessions && window._sessions.length > 0);
  await page.evaluate(n => connect(n), name);
  await page.waitForFunction(() => !!document.querySelector('#term .xterm-helper-textarea'));
  await page.waitForTimeout(300);
  await page.evaluate(() => setMobileView('threads'));
  await page.waitForTimeout(250);
  return { context, page };
}

test('P0: leak-latch bypass - echoing shell must block subsequent carousel leaf taps until re-armed', async t => {
  if (!browser) { t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`); return; }
  const harness = new RelayHarness();
  let host = null, context = null;
  try {
    harness.fixedPort = await freePort();
    harness.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${harness.fixedPort}`;
    await harness.start();
    host = await harness.connectHost([{
      name: 'echoing', alive: true, created: Date.now(), cols: 120, rows: 40,
      owner: 'muxtee', gridOwner: 'local', hasCommand: false, shellOnly: true, ready: true,
    }]);
    const opened = await openThreads(harness, 'echoing', { width: 900, height: 844 });
    context = opened.context;
    const page = opened.page;

    const geo = await page.evaluate(() => ({ rows: term.rows, cols: term.cols }));
    const Wl = Math.min(20, Math.max(8, geo.cols - 14));
    const items = ['Leaf 51: NEOGATE', '22 GatewayHead', '86 hydrogen'].map(s => (s + ' '.repeat(Wl)).slice(0, Wl));
    const barText = ('  \u2039 ' + items.join(' ') + ' \u203a All 3').slice(0, geo.cols);
    // Unarmed teed pane (no DECSET) with painted carousel.
    host.sendOutput('echoing', '\x1b[2J\x1b[H' + `\x1b[${geo.rows};1H` + barText);
    await page.waitForTimeout(600);

    // Tap 1: proven carousel sends one SGR click pair.
    const mark1 = host.messages.length;
    await page.locator('#threadnav .tchip.leaf').nth(1).click();
    await page.waitForTimeout(300);
    const sent1 = host.messages.slice(mark1)
      .filter(m => m && m.t === 'i')
      .map(m => Buffer.from(String(m.d || ''), 'base64').toString('utf8')).join('');
    assert.match(sent1, /\x1b\[<0;\d+;\d+M\x1b\[<0;\d+;\d+m/, `first tap on unarmed carousel must send SGR click, got ${JSON.stringify(sent1)}`);

    // Shell echoes the SGR report back -> leak detector must latch blocked=true.
    host.sendOutput('echoing', sent1);
    await page.waitForTimeout(300);
    const stats = await page.evaluate(() => window.__muxMouseGuard.stats());
    assert.equal(stats.blocked, true, `echo must trip mouseGuard.blocked, stats=${JSON.stringify(stats)}`);

    // Tap 2: MUST be refused; zero SGR bytes may be forwarded while blocked.
    const mark2 = host.messages.length;
    await page.locator('#threadnav .tchip.leaf').nth(2).click();
    await page.waitForTimeout(300);
    const sent2 = host.messages.slice(mark2)
      .filter(m => m && m.t === 'i')
      .map(m => Buffer.from(String(m.d || ''), 'base64').toString('utf8')).join('');
    assert.equal(sent2, '', `carousel tap bypassed blocked leak-latch and forwarded ${JSON.stringify(sent2)}`);
  } finally {
    if (context) await context.close();
    if (host) host.close();
    await harness.stop();
  }
});

test('P0: wrong-row tap - repainting identical leaf labels on a new row must update chip tap coordinates', async t => {
  if (!browser) { t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`); return; }
  const harness = new RelayHarness();
  let host = null, context = null;
  try {
    harness.fixedPort = await freePort();
    harness.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${harness.fixedPort}`;
    await harness.start();
    host = await harness.connectHost([{
      name: 'shift', alive: true, created: Date.now(), cols: 120, rows: 40,
      owner: 'muxtee', gridOwner: 'local', hasCommand: false, shellOnly: true, ready: true,
    }]);
    const opened = await openThreads(harness, 'shift', { width: 900, height: 844 });
    context = opened.context;
    const page = opened.page;

    const geo = await page.evaluate(() => ({ rows: term.rows, cols: term.cols }));
    const Wl = Math.min(20, Math.max(8, geo.cols - 14));
    const items = ['Leaf 51: NEOGATE', '22 GatewayHead', '86 hydrogen'].map(s => (s + ' '.repeat(Wl)).slice(0, Wl));
    const barText = ('  \u2039 ' + items.join(' ') + ' \u203a All 3').slice(0, geo.cols);

    const rowA = geo.rows - 5;
    const rowB = geo.rows;
    host.sendOutput('shift', '\x1b[2J\x1b[H' + `\x1b[${rowA};1H` + barText);
    await page.waitForTimeout(600);
    // Move the identical carousel to rowB (same labels, same active flags).
    host.sendOutput('shift', '\x1b[2J\x1b[H' + `\x1b[${rowB};1H` + barText);
    await page.waitForTimeout(600);

    const mark = host.messages.length;
    await page.locator('#threadnav .tchip.leaf').nth(1).click();
    await page.waitForTimeout(300);
    const sent = host.messages.slice(mark)
      .filter(m => m && m.t === 'i')
      .map(m => Buffer.from(String(m.d || ''), 'base64').toString('utf8')).join('');
    const m = /\x1b\[<0;(\d+);(\d+)M\x1b\[<0;(\d+);(\d+)m/.exec(sent);
    assert.ok(m, `expected SGR click pair, got ${JSON.stringify(sent)}`);
    assert.equal(Number(m[2]), rowB, `chip clicked stale row ${m[2]} (old rowA=${rowA}) instead of current rowB=${rowB}`);
  } finally {
    if (context) await context.close();
    if (host) host.close();
    await harness.stop();
  }
});

test('P1: leafKey wipe and scroll jump - transient loss of inverse highlight must not jump scrolled reader to bottom', async t => {
  if (!browser) { t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`); return; }
  const harness = new RelayHarness();
  let host = null, context = null;
  try {
    harness.fixedPort = await freePort();
    harness.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${harness.fixedPort}`;
    await harness.start();
    host = await harness.connectHost([{
      name: 'scrolljump', alive: true, created: Date.now(), cols: 120, rows: 40,
      owner: 'muxtee', gridOwner: 'local', hasCommand: false, shellOnly: true, ready: true,
    }]);
    const opened = await openThreads(harness, 'scrolljump', { width: 390, height: 844 });
    context = opened.context;
    const page = opened.page;

    const geo = await page.evaluate(() => ({ rows: term.rows, cols: term.cols }));
    const Wl = Math.min(20, Math.max(8, geo.cols - 14));
    const items = ['Leaf 51: NEOGATE', '22 GatewayHead', '86 hydrogen'].map(s => (s + ' '.repeat(Wl)).slice(0, Wl));
    let body = '\x1b[2J\x1b[H';
    for (let k = 1; k <= 16; k++) {
      body += `\u276f Question ${k}\r\n\u23fa Answer ${k} with enough text to wrap across multiple lines on a 390px phone screen.\r\n`;
    }
    const barInv = '  \u2039 ' + items[0] + ' \x1b[7m' + items[1] + '\x1b[27m ' + items[2] + ' \u203a All 3';
    host.sendOutput('scrolljump', body + `\x1b[${geo.rows};1H` + barInv);
    await page.waitForTimeout(600);

    const before = await page.evaluate(() => {
      const h = document.querySelector('#threads');
      h.scrollTop = 0;
      return { scrollTop: h.scrollTop, scrollHeight: h.scrollHeight, clientHeight: h.clientHeight };
    });
    assert.ok(before.scrollHeight > before.clientHeight + 400, `list must overflow vertically, got ${JSON.stringify(before)}`);

    // Transient repaint of the same carousel row without inverse highlight.
    const barNoInv = '  \u2039 ' + items.join(' ') + ' \u203a All 3';
    host.sendOutput('scrolljump', `\x1b[${geo.rows};1H\x1b[2K` + barNoInv);
    await page.waitForTimeout(500);

    const after = await page.evaluate(() => {
      const h = document.querySelector('#threads');
      return { scrollTop: h.scrollTop, scrollHeight: h.scrollHeight, clientHeight: h.clientHeight };
    });
    assert.ok(after.scrollTop <= 80,
      `transient missing inverse wiped DOM and jumped scrollTop from ${before.scrollTop} to ${after.scrollTop} (scrollHeight=${after.scrollHeight})`);
  } finally {
    if (context) await context.close();
    if (host) host.close();
    await harness.stop();
  }
});

// ---- R1 / R2 / R3 follow-up parser regressions (against 2e520e2) ---------------------------------------

test('R1: numbered chevron prose - parenthesised or punctuated prose inside ‹ › must not parse', () => {
  const T = loadThreads();
  const prose = [
    '  \u2039 2 steps (see docs) \u203a',
    '  \u2039 100 ms (ok)!       \u203a',
    '  \u2039 3 errors; retry?   \u203a',
  ];
  for (const text of prose) {
    for (const cols of [COLS, undefined]) {
      const lb = T.inspectScreen([{ i: 40, text }], 'normal', cols).chrome.leafBar;
      assert.equal(lb, null,
        `cols=${cols} must not parse chevron prose as leafBar: ${JSON.stringify(text)} -> ${JSON.stringify(lb && lb.leaves.map(l => l.label))}`);
    }
  }
});

test('R2: angle-bracket numbered prose - <200 OK> and <1 file changed> must not parse or hijack carousel', () => {
  const T = loadThreads();
  const prose = [
    '  <200 OK>',
    '  <1 file changed>',
  ];
  for (const text of prose) {
    for (const cols of [COLS, undefined]) {
      const lb = T.inspectScreen([{ i: 40, text }], 'normal', cols).chrome.leafBar;
      assert.equal(lb, null,
        `cols=${cols} must not parse angle-bracket prose as leafBar: ${JSON.stringify(text)} -> ${JSON.stringify(lb && lb.leaves.map(l => l.label))}`);
    }
  }
  const rows = [
    { i: 35, text: '  <200 OK>' },
    { i: 40, text: bar(['Leaf 51: NEOGATE', '22 GatewayHead']) },
  ];
  const lb = T.inspectScreen(rows, 'normal', COLS).chrome.leafBar;
  assert.ok(lb, 'real carousel at row 40 must still be found');
  assert.equal(lb.row, 40, `real carousel at row 40 was hijacked by row ${lb.row} (${JSON.stringify(lb.leaves.map(l => l.label))})`);
  assert.deepEqual(Array.from(lb.leaves, l => l.label), ['Leaf 51: NEOGATE', '22 GatewayHead']);
});

test('R3: paren symmetry - Leaf N: and matriarch names with balanced parens must parse', () => {
  const T = loadThreads();
  const cases = [
    {
      name: 'fixed-width carousel with Leaf N: and numbered parens',
      text: bar(['Leaf 1: fix (v2)', '22 fix (v2)']),
      cols: COLS,
      want: ['Leaf 1: fix (v2)', '22 fix (v2)'],
    },
    {
      name: 'spaced chevron bar with Leaf N: and numbered parens',
      text: '  \u2039 Leaf 1: fix (v2)  22 fix (v2)  \u203a',
      cols: undefined,
      want: ['Leaf 1: fix (v2)', '22 fix (v2)'],
    },
    {
      name: 'single-item matriarch with parens and All 1',
      text: '  \u2039 matriarch (v2)  \u203a All 1',
      cols: COLS,
      want: ['matriarch (v2)'],
    },
  ];
  for (const c of cases) {
    const lb = T.inspectScreen([{ i: 50, text: c.text }], 'normal', c.cols).chrome.leafBar;
    assert.ok(lb, `${c.name}: expected parsed leafBar, got null for ${JSON.stringify(c.text)} (cols=${c.cols})`);
    assert.deepEqual(Array.from(lb.leaves, l => l.label), c.want, c.name);
  }
});
