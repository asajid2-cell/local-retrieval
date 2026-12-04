'use strict';
// Leaf-bar GEOMETRY: the chip a reader taps must name the cell the app's own boxes occupy.
//
// The carousel is the gateway's LeafWorkspaceDialog/LeafCarousel: Box paddingX={2} gap={1},
//   W = min(20, max(8, columns - 14))
//   row = "  ‹ " + items.map(padW).join(" ") + " › All N"
// A hit is an SGR pointer report into the pty at the tapped leaf's buffer cell, so a wrong column is a
// different leaf and a wrong row is a different line of the conversation. These tests pin the four
// geometry cases that a live carousel actually produces: a box that is completely full, a bar whose row
// exists only on the live screen while the mirror is scrolled back, an identical bar repainted on a new
// row, and the inverse-drawn current leaf.
const test = require('node:test');
const assert = require('node:assert/strict');
const { RelayHarness, freePort, launchBrowser } = require('./harness');

const INSTALL = 'npm install --save-dev playwright --package-lock=false\nnpx playwright install chromium';

const COLS_HOST = 120, ROWS_HOST = 40;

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

async function startHarness() {
  const harness = new RelayHarness();
  harness.fixedPort = await freePort();
  harness.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${harness.fixedPort}`;
  await harness.start();
  return harness;
}

function sentInput(host, mark) {
  return host.messages.slice(mark)
    .filter(m => m && m.t === 'i')
    .map(m => Buffer.from(String(m.d || ''), 'base64').toString('utf8')).join('');
}

// The SGR press the page emitted. Row/column are 1-based here; the buffer is 0-based.
function sgrClick(sent) {
  const m = /\x1b\[<0;(\d+);(\d+)M\x1b\[<0;(\d+);(\d+)m/.exec(sent);
  assert.ok(m, `expected one SGR click pair, got ${JSON.stringify(sent)}`);
  return { col1: Number(m[1]), row1: Number(m[2]), colUp: Number(m[3]), rowUp: Number(m[4]) };
}

// ---- (a) a box that is exactly full: the gap to the arrow is the only separator ----------------------
test('geometry (a): a single item exactly W columns wide taps its own cell', async t => {
  if (!browser) { t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`); return; }
  const harness = await startHarness();
  let host = null, context = null;
  try {
    host = await harness.connectHost([{
      name: 'exact', alive: true, created: Date.now(), cols: COLS_HOST, rows: ROWS_HOST,
      owner: 'muxtee', gridOwner: 'local', hasCommand: false, shellOnly: true, ready: true,
    }]);
    const opened = await openThreads(harness, 'exact');
    context = opened.context;
    const page = opened.page;

    const geo = await page.evaluate(() => ({ rows: term.rows, cols: term.cols }));
    const Wl = Math.min(20, Math.max(8, geo.cols - 14));
    // The NAME itself is Wl columns: the box is completely full, so the next cell is the right arrow's gap.
    const name = 'h'.repeat(Wl);
    const barText = '  \u2039 ' + name + ' \u203a All 1';
    const screenRow = geo.rows - 2;
    host.sendOutput('exact', '\x1b[2J\x1b[H' + `\x1b[${screenRow};1H` + barText);
    await page.waitForTimeout(700);

    const chips = await page.evaluate(() =>
      [...document.querySelectorAll('#threadnav .tchip.leaf')].map(b => b.textContent.trim()));
    assert.deepEqual(chips, [name], `a full-width box must yield exactly one chip, got ${JSON.stringify(chips)}`);

    const mark = host.messages.length;
    await page.locator('#threadnav .tchip.leaf').nth(0).click();
    await page.waitForTimeout(400);
    const got = sgrClick(sentInput(host, mark));

    const open = barText.indexOf('\u2039');
    assert.equal(got.col1, open + 2 + 1,
      `chip column ${got.col1} must be the item's first cell (buffer col ${open + 2}, 1-based ${open + 3})`);
    assert.equal(got.row1, screenRow, `chip row ${got.row1} must be the row the bar is painted on (${screenRow})`);
    assert.deepEqual([got.colUp, got.rowUp], [got.col1, got.row1], 'press and release must name the same cell');
  } finally {
    if (context) await context.close();
    if (host) host.close();
    await harness.stop();
  }
});

// ---- (b) a bar that lives only on the live screen while the mirror is scrolled back -----------------
test('geometry (b): a bar scrolled off the mirror is tapped on the live screen at its live row', async t => {
  if (!browser) { t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`); return; }
  const harness = await startHarness();
  let host = null, context = null;
  try {
    host = await harness.connectHost([{
      name: 'scrolled', alive: true, created: Date.now(), cols: COLS_HOST, rows: ROWS_HOST,
      owner: 'muxtee', gridOwner: 'local', hasCommand: false, shellOnly: true, ready: true,
    }]);
    const opened = await openThreads(harness, 'scrolled');
    context = opened.context;
    const page = opened.page;

    const geo = await page.evaluate(() => ({ rows: term.rows, cols: term.cols }));
    assert.equal(geo.rows, ROWS_HOST, 'fixture geometry: the mirror is a 40-row screen');
    const Wl = Math.min(20, Math.max(8, geo.cols - 14));
    const items = ['Leaf 51: NEOGATE', '22 GatewayHead', '86 hydrogen'].map(s => (s + ' '.repeat(Wl)).slice(0, Wl));
    const barText = '  \u2039 ' + items.join(' ') + ' \u203a All 3';

    // Five rows of scrollback: buffer indices 0..44, live screen 5..44, so the bar at buffer row 40 is
    // live screen row 36 and the mirror can be scrolled back by exactly five.
    // Clear any banner the session printed before this fixture, so the scrollback is exactly five rows.
    const body = Array.from({ length: ROWS_HOST + 5 }, (_, i) => `out ${i}`).join('\r\n');
    host.sendOutput('scrolled', '\x1b[3J\x1b[2J\x1b[H' + body);
    await page.waitForTimeout(500);
    const before = await page.evaluate(() => ({
      baseY: term.buffer.active.baseY, viewportY: term.buffer.active.viewportY, len: term.buffer.active.length,
    }));
    assert.deepEqual([before.baseY, before.viewportY, before.len], [5, 5, ROWS_HOST + 5],
      `the fixture must hold 5 rows of scrollback with the mirror live, got ${JSON.stringify(before)}`);

    // The bar is a LIVE-screen cell at buffer row 40 (live row 40 - 5 + 1 = 36).
    host.sendOutput('scrolled', `\x1b[36;1H` + barText);
    await page.waitForTimeout(700);

    await page.evaluate(() => term.scrollLines(-5));
    await page.waitForTimeout(250);
    const scrolled = await page.evaluate(() => ({ baseY: term.buffer.active.baseY, viewportY: term.buffer.active.viewportY }));
    assert.deepEqual(scrolled, { baseY: 5, viewportY: 0 }, `mirror must be 5 rows back, got ${JSON.stringify(scrolled)}`);

    const mark = host.messages.length;
    await page.locator('#threadnav .tchip.leaf').nth(1).click();
    await page.waitForTimeout(400);
    const got = sgrClick(sentInput(host, mark));
    const after = await page.evaluate(() => ({ baseY: term.buffer.active.baseY, viewportY: term.buffer.active.viewportY }));
    assert.equal(after.viewportY, after.baseY,
      `a tap must bring the mirror back to the live screen, got ${JSON.stringify(after)}`);
    assert.equal(got.row1, 40 - 5 + 1,
      `the SGR row must be the bar's LIVE row (${40 - 5 + 1}), not the viewport-relative row`);
    assert.equal(got.col1, barText.indexOf('\u2039') + 2 + Wl + 1 + 1,
      'and its column must be the second item on the live row');
  } finally {
    if (context) await context.close();
    if (host) host.close();
    await harness.stop();
  }
});

// ---- (c) identical labels repainted on a new row: the chip follows the row, not the label ----------
test('geometry (c): a bar repainted at a new row taps the new row', async t => {
  if (!browser) { t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`); return; }
  const harness = await startHarness();
  let host = null, context = null;
  try {
    host = await harness.connectHost([{
      name: 'repaint', alive: true, created: Date.now(), cols: COLS_HOST, rows: ROWS_HOST,
      owner: 'muxtee', gridOwner: 'local', hasCommand: false, shellOnly: true, ready: true,
    }]);
    const opened = await openThreads(harness, 'repaint');
    context = opened.context;
    const page = opened.page;

    const geo = await page.evaluate(() => ({ rows: term.rows, cols: term.cols }));
    const Wl = Math.min(20, Math.max(8, geo.cols - 14));
    const items = ['Leaf 51: NEOGATE', '22 GatewayHead', '86 hydrogen'].map(s => (s + ' '.repeat(Wl)).slice(0, Wl));
    const barText = '  \u2039 ' + items.join(' ') + ' \u203a All 3';

    // Same labels, same order, same active flags - only the row moved. The old chip must not keep row 35.
    host.sendOutput('repaint', '\x1b[2J\x1b[H' + `\x1b[35;1H` + barText);
    await page.waitForTimeout(600);
    host.sendOutput('repaint', '\x1b[2J\x1b[H' + `\x1b[40;1H` + barText);
    await page.waitForTimeout(600);

    const mark = host.messages.length;
    await page.locator('#threadnav .tchip.leaf').nth(1).click();
    await page.waitForTimeout(400);
    const got = sgrClick(sentInput(host, mark));
    assert.equal(got.row1, 40, `chip clicked stale row ${got.row1} instead of the repainted row 40`);
  } finally {
    if (context) await context.close();
    if (host) host.close();
    await harness.stop();
  }
});

// ---- (d) the current leaf is the inverse-drawn box, and only that one -------------------------------------------------
test('geometry (d): the SGR-7 item is the one active chip', async t => {
  if (!browser) { t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`); return; }
  const harness = await startHarness();
  let host = null, context = null;
  try {
    host = await harness.connectHost([{
      name: 'inverse', alive: true, created: Date.now(), cols: COLS_HOST, rows: ROWS_HOST,
      owner: 'muxtee', gridOwner: 'local', hasCommand: false, shellOnly: true, ready: true,
    }]);
    const opened = await openThreads(harness, 'inverse');
    context = opened.context;
    const page = opened.page;

    const geo = await page.evaluate(() => ({ rows: term.rows, cols: term.cols }));
    const Wl = Math.min(20, Math.max(8, geo.cols - 14));
    const items = ['Leaf 51: NEOGATE', '22 GatewayHead', '86 hydrogen'].map(s => (s + ' '.repeat(Wl)).slice(0, Wl));
    const barInv = '  \u2039 ' + items[0] + ' \x1b[7m' + items[1] + '\x1b[27m ' + items[2] + ' \u203a All 3';
    host.sendOutput('inverse', '\x1b[2J\x1b[H' + `\x1b[${geo.rows};1H` + barInv);
    await page.waitForTimeout(700);

    const active = await page.evaluate(() =>
      [...document.querySelectorAll('#threadnav .tchip.leaf.active')].map(b => b.textContent.trim()));
    assert.deepEqual(active, ['22 GatewayHead'],
      `exactly the inverse box must be active, got ${JSON.stringify(active)}`);
    const total = await page.evaluate(() => document.querySelectorAll('#threadnav .tchip.leaf').length);
    assert.equal(total, items.length, 'one chip per box, none merged');
  } finally {
    if (context) await context.close();
    if (host) host.close();
    await harness.stop();
  }
});

// ---- (e) two adjacent boxes both exactly W wide: the stride is W+1, and a shared gap ---------------------
// The box layout is [item W][gap 1][item W], so the second item starts W+1 columns after the first. A
// parser that advances by W lands on the gap column; its `lead` correction still puts the LABEL at the
// same column, so a column-only assertion cannot see it. What moves is the text: the box is read one
// character short (the gap is inside the box slice instead of the name), and a third bogus box appears
// at the tail. Both are asserted here, at the exact second-item column a tap must hit.
test('geometry (e): adjacent full-width items keep the W+1 stride and the second box\'s name', async t => {
  if (!browser) { t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`); return; }
  const harness = await startHarness();
  let host = null, context = null;
  try {
    host = await harness.connectHost([{
      name: 'adjacent', alive: true, created: Date.now(), cols: COLS_HOST, rows: ROWS_HOST,
      owner: 'muxtee', gridOwner: 'local', hasCommand: false, shellOnly: true, ready: true,
    }]);
    const opened = await openThreads(harness, 'adjacent');
    context = opened.context;
    const page = opened.page;

    const geo = await page.evaluate(() => ({ rows: term.rows, cols: term.cols }));
    const Wl = Math.min(20, Math.max(8, geo.cols - 14));
    const first = 'a'.repeat(Wl), second = 'b'.repeat(Wl);   // each box completely full
    const barText = '  \u2039 ' + first + ' ' + second + ' \u203a All 2';
    const screenRow = geo.rows - 2;
    host.sendOutput('adjacent', '\x1b[2J\x1b[H' + `\x1b[${screenRow};1H` + barText);
    await page.waitForTimeout(700);

    const chips = await page.evaluate(() =>
      [...document.querySelectorAll('#threadnav .tchip.leaf')].map(b => b.textContent.trim()));
    assert.deepEqual(chips, [first, second],
      `the two full-width boxes must parse as exactly their own names, got ${JSON.stringify(chips)}`);

    const mark = host.messages.length;
    await page.locator('#threadnav .tchip.leaf').nth(1).click();
    await page.waitForTimeout(400);
    const got = sgrClick(sentInput(host, mark));
    const open = barText.indexOf('\u2039');
    const secondCol0 = open + 2 + Wl + 1;      // [gap][first W][gap] then the second box
    assert.equal(got.col1, secondCol0 + 1,
      `second box column ${got.col1} must be ${secondCol0 + 1}; a W stride walks into its gap`);
    assert.equal(got.row1, screenRow, `chip row ${got.row1} must be the row the bar is painted on (${screenRow})`);
  } finally {
    if (context) await context.close();
    if (host) host.close();
    await harness.stop();
  }
});
