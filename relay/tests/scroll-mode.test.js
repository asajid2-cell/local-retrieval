'use strict';
// SCROLL MODE (HAR-55). A second pointer policy on the SAME phone pad overlay: the LEFT half of the screen
// is a dedicated scroll wheel (drag there to scroll the active surface quickly with continuous, velocity-
// accelerated wheel semantics), while the RIGHT half stays the existing mouse pad (drag to aim the
// crosshair, tap to click, two fingers to wheel, three fingers to scroll this device). Mouse mode itself is
// untouched (trackpad.test.js pins it). Every assertion here is against the BYTES THE HOST RECEIVES or the
// viewport that actually moved: a gesture that looks right on screen but sends nothing (or the wrong cell)
// is the defect.
const test = require('node:test');
const assert = require('node:assert/strict');
const { RelayHarness, freePort, launchBrowser, waitFor, HOST_CAPS } = require('./harness');

const INSTALL = 'npm install --save-dev playwright --package-lock=false\nnpx playwright install chromium';
const TEST_TIMEOUT_MS = 15000;
const SESSION = 'scroll';

const ARMED = '\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h';   // a TUI taking the mouse
const DISARM = '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l';
const ALT = '\x1b[?1049h';

let browser = null, browserError = null;
test.before(async () => {
  try { browser = await launchBrowser(); } catch (e) { browserError = e; }
});
test.after(async () => { if (browser) await browser.close(); });

function touch(x, y, id = 1) {
  return { identifier: id, clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y };
}

async function boot(t, opts) {
  if (!browser) { t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`); return null; }
  const harness = new RelayHarness();
  harness.fixedPort = await freePort();
  harness.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${harness.fixedPort}`;
  await harness.start();
  const host = await harness.connectHost(opts.sessions, opts.caps ? { caps: opts.caps } : {});
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US',
  });
  context.setDefaultTimeout(TEST_TIMEOUT_MS);
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${harness.fixedPort}/?s=${opts.session}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(s => window._sessions && window._sessions.some(x => x.name === s), opts.session);
  await page.evaluate(s => connect(s), opts.session);
  await waitFor(() => host.messages.some(m => m.t === 'sb' && m.s === opts.session), 'scrollback request');
  host.sendScrollback(opts.session, (opts.scrollback || 'boot') + '\n');
  await waitFor(async () => {
    const text = await page.locator('#status').innerText();
    return text.includes(opts.session) && text.includes('live') ? text : null;
  }, 'live terminal status');
  await page.waitForFunction(() => !!document.querySelector('#term .xterm-helper-textarea'));
  await page.waitForTimeout(300);
  return { harness, host, context, page };
}

async function teardown(ctx) {
  if (!ctx) return;
  try { await ctx.context.close(); } catch (e) {}
  try { ctx.host.close(); } catch (e) {}
  try { await ctx.harness.stop(); } catch (e) {}
}

async function enableScroll(page) {
  await page.locator('#sheetbtn').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  await page.locator('[data-sheet="pointer"]').click();
  await page.locator('#sheetscrollgo').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('scrollmode'));
  await page.waitForTimeout(250);   // the chrome leaves and the pane re-fits
}

async function padEvent(page, kind, touches) {
  await page.locator('#padui').dispatchEvent(kind, { touches, bubbles: true, cancelable: true });
}

// A page-side touch event carrying CHANGEDTOUCHES and, when asked, per-touch targets (including a Text node,
// which iOS Safari can report as Touch.target). Real browsers list every newly started finger in
// changedTouches; the plain padEvent helper above omits it on purpose to keep the fallback path covered.
async function enableMouse(page) {
  await page.locator('#sheetbtn').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  await page.locator('[data-sheet="pointer"]').click();
  await page.locator('#sheetpointergo').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('padmode'));
  await page.waitForTimeout(250);
}

async function fireTouch(page, kind, touches, changed) {
  return await page.evaluate(({ kind, touches, changed }) => {
    const ui = document.getElementById('padui');
    const chipEl = document.getElementById('padswap');
    const ev = new Event(kind, { bubbles: true, cancelable: true });
    const mk = t => {
      const o = { identifier: t.id, clientX: t.x, clientY: t.y, pageX: t.x, pageY: t.y, screenX: t.x, screenY: t.y };
      if (t.tgt === 'text') o.target = chipEl.firstChild;
      else if (t.tgt) o.target = document.querySelector(t.tgt);
      return o;
    };
    ev.touches = touches.map(mk);
    ev.targetTouches = ev.touches;
    ev.changedTouches = (changed || touches).map(mk);
    const ok = ui.dispatchEvent(ev);
    return { ok, prevented: ev.defaultPrevented };
  }, { kind, touches, changed });
}

async function crossPoint(page) {
  return await page.evaluate(() => {
    const el = document.getElementById('padcross');
    return { x: parseFloat(el.style.left), y: parseFloat(el.style.top) };
  });
}

async function crossCell(page, point) {
  return await page.evaluate(p => {
    const c = bufferCellAt(p.x, p.y);
    return c ? { col: c[0], row: c[1], vy: term.buffer.active.viewportY } : null;
  }, point);
}

function inputFrames(host, mark) {
  return host.messages.slice(mark)
    .filter(m => m && m.t === 'i')
    .map(m => Buffer.from(String(m.d || ''), 'base64').toString('latin1'));
}

// Every SGR wheel report in a byte string, in order.
function wheelReports(str) {
  const out = [];
  const re = /\x1b\[<(\d+);(\d+);(\d+)M/g;
  let m;
  while ((m = re.exec(str))) out.push({ button: Number(m[1]), col: Number(m[2]), row: Number(m[3]) });
  return out;
}

async function tapAt(page, x, y) {
  await padEvent(page, 'touchstart', [touch(x, y)]);
  await padEvent(page, 'touchend', []);
}

// Drag on the LEFT half (x well inside the scroll wheel) from y0 to y0+dy in `steps` moves.
async function leftDrag(page, x, y0, dy, steps = 4, gapMs = 0) {
  const pts = [];
  for (let i = 0; i <= steps; i++) pts.push(y0 + Math.round((dy * i) / steps));
  await padEvent(page, 'touchstart', [touch(x, pts[0], 7)]);
  for (let i = 1; i < pts.length; i++) {
    if (gapMs) await page.waitForTimeout(gapMs);
    await padEvent(page, 'touchmove', [touch(x, pts[i], 7)]);
  }
  await padEvent(page, 'touchend', []);
}

const LEFT_X = 70;    // 390px viewport -> divider at 195px
const RIGHT_X = 300;

// ---------------------------------------------------------------------------------------------------
// 1. Entry, exit, mutual exclusion with Mouse mode, and every drop trigger.
test('scroll mode enters from the Pointer section, hides chrome, and every exit + drop works', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [
      { name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: false, shellOnly: true, ready: true, owner: true },
      { name: 'other', alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: false, shellOnly: true, ready: true, owner: true },
    ],
  });
  if (!ctx) return;
  const { page } = ctx;
  const state = () => page.evaluate(() => ({
    appScroll: document.getElementById('app').classList.contains('scrollmode'),
    appPad: document.getElementById('app').classList.contains('padmode'),
    termScroll: document.getElementById('term').classList.contains('scrollmode'),
    termPad: document.getElementById('term').classList.contains('padmode'),
    uiHidden: document.getElementById('padui').hidden,
    uiScroll: document.getElementById('padui').classList.contains('scrollui'),
    splitShown: getComputedStyle(document.getElementById('padsplit')).display !== 'none',
    hint: document.getElementById('padhint').textContent,
    swap: document.getElementById('padswap').textContent,
    exitLabel: document.getElementById('padexit').getAttribute('aria-label'),
    chrome: ['.brand', '.top-actions', '#tabwrap', '#status', '#keybar', '#quickkeys', '#mobileNav']
      .map(s => { const el = document.querySelector(s); return el ? getComputedStyle(el).display : 'missing'; }),
  }));
  try {
    const before = await state();
    assert.deepEqual([before.appScroll, before.appPad, before.termScroll, before.termPad], [false, false, false, false]);

    await enableScroll(page);
    const during = await state();
    assert.equal(during.appScroll, true, '#app must carry scrollmode');
    assert.equal(during.termScroll, true, '#term must carry scrollmode');
    assert.equal(during.appPad, false, 'scroll mode is not mouse mode');
    assert.equal(during.uiHidden, false, 'the shared pad surface must be visible');
    assert.equal(during.uiScroll, true, '#padui must carry scrollui');
    assert.equal(during.splitShown, true, 'the left/right split guide must show');
    assert.match(during.hint, /left: scroll/, 'the hint must teach the split');
    assert.equal(during.swap, 'mouse', 'the swap chip offers the other mode');
    assert.equal(during.exitLabel, 'Exit scroll mode');
    for (const d of during.chrome) if (d !== 'missing') assert.equal(d, 'none', 'scroll mode must hide all chrome');

    // Exit 1: the chip.
    await page.click('#padexit');
    const after = await state();
    assert.deepEqual([after.appScroll, after.appPad, after.termScroll, after.termPad], [false, false, false, false]);
    assert.equal(after.uiHidden, true, 'the overlay must close');
    assert.equal(after.splitShown, false, 'the split guide must not linger');
    assert.equal(after.uiScroll, false, 'scrollui must be cleared on exit');

    // Exit 2: hardware Escape.
    await enableScroll(page);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('app').classList.contains('scrollmode'));

    // Exit 3: a view switch.
    await enableScroll(page);
    await page.evaluate(() => setMobileView('threads'));
    await page.waitForFunction(() => !document.getElementById('app').classList.contains('scrollmode'));
    await page.evaluate(() => setMobileView('terminal'));

    // Exit 4: a session switch.
    await enableScroll(page);
    await page.evaluate(() => connect('other'));
    await page.waitForFunction(() => !document.getElementById('app').classList.contains('scrollmode'));
    await page.evaluate(s => connect(s), SESSION);
    await page.waitForFunction(s => current === s, SESSION);

    // Exit 5: keyboard chip -> Pointer section (one popup ever), and the sheet closes scroll mode.
    await enableScroll(page);
    await page.locator('#padkb').click();
    await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
    assert.equal(await page.evaluate(() => document.getElementById('actionsheet').dataset.section), 'pointer');
    assert.equal((await state()).appScroll, false, 'the sheet must take the screen back from scroll mode');

    // Mutual exclusion + direct switch chip: mouse pad -> scroll -> mouse, never both.
    await page.locator('#sheetpointergo').click();
    await page.waitForFunction(() => document.getElementById('app').classList.contains('padmode'));
    let s = await state();
    assert.deepEqual([s.appPad, s.appScroll], [true, false], 'mouse mode is unchanged');
    assert.equal(s.splitShown, false, 'mouse mode must not draw the scroll split');
    await page.locator('#padswap').click();
    await page.waitForFunction(() => document.getElementById('app').classList.contains('scrollmode'));
    s = await state();
    assert.deepEqual([s.appPad, s.appScroll], [false, true], 'swap chip flips mouse -> scroll');
    assert.equal(s.swap, 'mouse');
    await page.locator('#padswap').click();
    await page.waitForFunction(() => document.getElementById('app').classList.contains('padmode'));
    s = await state();
    assert.deepEqual([s.appPad, s.appScroll], [true, false], 'swap chip flips scroll -> mouse');
    await page.click('#padexit');

    // Exit 6: a reload never restores either mode.
    await enableScroll(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!document.getElementById('sheetbtn'));
    const rl = await state();
    assert.equal(rl.appScroll, false, 'a reload must not restore scroll mode');
    assert.equal(rl.uiHidden, true, 'a reload must leave the overlay hidden');
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 2. Armed app: a LEFT-half drag is a continuous, accelerated wheel at the crosshair cell.
test('an armed left drag sends accelerated wheel reports at the crosshair cell, both directions', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: false }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, ALT + ARMED);
    await page.waitForTimeout(300);
    await enableScroll(page);

    const point = await crossPoint(page);
    const cell = await crossCell(page, point);
    assert.ok(cell, 'the crosshair must sit over a terminal cell');

    // Slow drag: 150px in 10 moves, 60ms apart -> ~1.6x gain, ~2 notches.
    let mark = host.messages.length;
    await leftDrag(page, LEFT_X, 300, 150, 10, 60);
    await page.waitForTimeout(100);
    const slowFrames = inputFrames(host, mark);
    const slowWheels = slowFrames.flatMap(wheelReports).filter(w => w.button === 64);
    assert.ok(slowWheels.length >= 1, `a slow drag must still scroll (frames=${JSON.stringify(slowFrames)})`);
    assert.ok(slowFrames.length >= 1, 'slow drag must produce input frames');

    // Fast flick: same 150px in 3 moves back-to-back -> velocity gain ~3.5-4.5x -> many more notches.
    mark = host.messages.length;
    await leftDrag(page, LEFT_X, 300, 150, 3, 0);
    await page.waitForTimeout(100);
    const fastFrames = inputFrames(host, mark);
    const fastWheels = fastFrames.flatMap(wheelReports).filter(w => w.button === 64);
    assert.ok(fastWheels.length > slowWheels.length,
      `the fast flick must emit MORE notches than the slow drag (slow=${slowWheels.length}, fast=${fastWheels.length})`);
    assert.ok(fastWheels.length >= 3, `a fast 150px flick must scroll quickly (got ${fastWheels.length} notches)`);
    assert.ok(fastFrames.length >= 2, `notches must stream across the drag, not jump once (frames=${fastFrames.length})`);
    // Every report names the crosshair cell: wheel goes to the app at the pointer, exactly like two-finger.
    for (const w of [...slowWheels, ...fastWheels]) {
      assert.equal(w.col, cell.col + 1, 'wheel column must be the crosshair column');
      assert.equal(w.row, cell.row - cell.vy + 1, 'wheel row must be the crosshair viewport row');
    }
    // No click bytes in a left-pane wheel drag.
    const joined = [...slowFrames, ...fastFrames].join('');
    assert.ok(!/\x1b\[<0;/.test(joined), 'a left scroll gesture must never emit a click report');

    // Dragging UP sends button 65 (scroll down), the mirror of finger-down = read-up.
    mark = host.messages.length;
    await leftDrag(page, LEFT_X, 500, -150, 3, 0);
    await page.waitForTimeout(100);
    const upFrames = inputFrames(host, mark);
    const upWheels = upFrames.flatMap(wheelReports);
    assert.ok(upWheels.length >= 2, `an upward drag must scroll down (frames=${JSON.stringify(upFrames)})`);
    assert.ok(upWheels.every(w => w.button === 65), `an upward drag is wheel-down (65), got ${JSON.stringify(upWheels)}`);
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 3. Unarmed bare shell: the left pane scrolls THIS device's scrollback, fast, and writes zero bytes.
test('an unarmed bare shell scrolls local scrollback from the left pane with zero PTY frames', async t => {
  const lines = Array.from({ length: 240 }, (_, i) => `SCROLL line ${String(i + 1).padStart(3, '0')}`);
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: false, shellOnly: true, ready: true, owner: true }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, lines.join('\r\n') + '\r\n');
    await page.waitForFunction(() => term.buffer.active.baseY > 50, null, { timeout: 4000 });
    await page.evaluate(() => { term.scrollToBottom(); });
    await page.waitForTimeout(200);
    await enableScroll(page);
    const vy0 = await page.evaluate(() => term.buffer.active.viewportY);
    const x0 = await crossPoint(page);

    // Left tap is inert: no click, no pointer move, no bytes.
    let mark = host.messages.length;
    await tapAt(page, LEFT_X, 400);
    await page.waitForTimeout(150);
    assert.deepEqual(inputFrames(host, mark), [], 'a tap in the scroll pane must send nothing');
    assert.deepEqual(await crossPoint(page), x0, 'a tap in the scroll pane must not move the crosshair');

    // Left drag scrolls local scrollback (many lines per notch, like the desktop wheel) with no PTY writes.
    mark = host.messages.length;
    await leftDrag(page, LEFT_X, 500, 120, 3, 0);
    await page.waitForFunction(v0 => term.buffer.active.viewportY < v0, vy0, { timeout: 4000 }).catch(async () => {
      const d = await page.evaluate(() => ({ vy: term.buffer.active.viewportY, base: term.buffer.active.baseY }));
      throw new Error('left-pane scroll did not move the local viewport: ' + JSON.stringify({ vy0, ...d }));
    });
    const vy1 = await page.evaluate(() => term.buffer.active.viewportY);
    assert.ok(vy0 - vy1 >= 3, `a short flick must move several lines, not one (moved ${vy0 - vy1})`);
    assert.deepEqual(inputFrames(host, mark), [], 'an unarmed scroll must forward nothing into a shell');
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 4. Region latching: a left-origin drag that crosses the divider stays a scroll and never becomes a
// click or pointer drag; a right-origin drag stays pointer control.
test('the half a touch starts in is latched for the whole gesture', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: false }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, ALT + ARMED);
    await page.waitForTimeout(300);
    await enableScroll(page);
    const point0 = await crossPoint(page);
    const cell = await crossCell(page, point0);

    // Left-origin: start left, slide far across the divider, release. Only wheel bytes; no click; pointer parked.
    let mark = host.messages.length;
    await padEvent(page, 'touchstart', [touch(LEFT_X, 300, 11)]);
    await padEvent(page, 'touchmove', [touch(LEFT_X + 40, 360, 11)]);
    await padEvent(page, 'touchmove', [touch(RIGHT_X, 420, 11)]);
    await padEvent(page, 'touchmove', [touch(350, 480, 11)]);
    await padEvent(page, 'touchend', []);
    await page.waitForTimeout(150);
    const frames = inputFrames(host, mark);
    const wheels = frames.flatMap(wheelReports);
    assert.ok(wheels.length >= 1, `a left-origin drag must scroll even after crossing (frames=${JSON.stringify(frames)})`);
    assert.ok(wheels.every(w => w.button === 64), 'it stays an upward scroll');
    assert.ok(!frames.join('').includes('\x1b[<0;'), 'a left-origin gesture must never click, even across the divider');
    assert.deepEqual(await crossPoint(page), point0, 'a left-origin gesture must never move the pointer');

    // Right-origin: start right, slide across into the left half, release. Pointer moves; zero wheel bytes.
    mark = host.messages.length;
    await padEvent(page, 'touchstart', [touch(RIGHT_X, 400, 12)]);
    await padEvent(page, 'touchmove', [touch(RIGHT_X - 60, 400, 12)]);
    await padEvent(page, 'touchmove', [touch(LEFT_X, 400, 12)]);
    await padEvent(page, 'touchend', []);
    await page.waitForTimeout(150);
    assert.deepEqual(inputFrames(host, mark), [], 'a right-origin drag must not emit scroll reports or clicks');
    const p1 = await crossPoint(page);
    assert.ok(p1.x < point0.x - 30, `the right-origin drag must move the crosshair left (was ${point0.x}, now ${p1.x})`);
    assert.equal(cell.col, (await crossCell(page, point0))?.col, 'sanity: crosshair cell mapping intact');
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 5. The RIGHT half is the mouse: drag aims, tap clicks, two fingers wheel at the crosshair, and a left
// thumb can scroll at the same time as the right thumb aims/clicks (Steam Deck style).
test('the right half keeps mouse behavior and works independently beside a scrolling left thumb', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: false }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, ALT + ARMED);
    await page.waitForTimeout(300);
    await enableScroll(page);
    const p0 = await crossPoint(page);
    assert.ok(p0.x > 195, `the crosshair starts right of the divider (x=${p0.x})`);

    // Right drag moves the crosshair and sends nothing.
    let mark = host.messages.length;
    await padEvent(page, 'touchstart', [touch(RIGHT_X, 400, 21)]);
    await padEvent(page, 'touchmove', [touch(RIGHT_X - 24, 400, 21)]);
    await padEvent(page, 'touchend', []);
    await page.waitForTimeout(200);
    assert.deepEqual(inputFrames(host, mark), [], 'a right-half drag is pointer movement only');
    const p1 = await crossPoint(page);
    assert.ok(p1.x < p0.x - 30, `the right drag must move the crosshair (was ${p0.x}, now ${p1.x})`);
    assert.ok(p1.x > 195, `the right drag parks the crosshair in the pointer half (x=${p1.x})`);

    // Right tap clicks the pointed cell through the shipped click seam.
    const cell = await crossCell(page, p1);
    mark = host.messages.length;
    await tapAt(page, p1.x, p1.y);
    const frames = await waitFor(() => {
      const f = inputFrames(host, mark);
      return f.length ? f : null;
    }, 'right-half tap report');
    assert.equal(frames.length, 1, `a right tap must be one frame, got ${JSON.stringify(frames)}`);
    const m = /^\x1b\[<0;(\d+);(\d+)M\x1b\[<0;\1;\2m$/.exec(frames[0]);
    assert.ok(m, `right tap is not an SGR press+release pair: ${JSON.stringify(frames[0])}`);
    assert.equal(Number(m[1]), cell.col + 1, 'right tap column');
    assert.equal(Number(m[2]), cell.row - cell.vy + 1, 'right tap row');

    // Two thumbs at once: left finger drags (wheel) while right finger taps (click).
    mark = host.messages.length;
    await padEvent(page, 'touchstart', [touch(LEFT_X, 300, 31), touch(p1.x, p1.y, 32)]);
    await padEvent(page, 'touchmove', [touch(LEFT_X, 430, 31), touch(p1.x, p1.y, 32)]);
    await page.waitForTimeout(30);
    await padEvent(page, 'touchend', [touch(LEFT_X, 430, 31)]);   // right finger lifts while left is still down
    await page.waitForTimeout(120);
    await padEvent(page, 'touchend', []);
    await page.waitForTimeout(100);
    const both = inputFrames(host, mark);
    const joined = both.join('');
    const bothWheels = both.flatMap(wheelReports).filter(w => w.button === 64);
    assert.ok(bothWheels.length >= 1, `the left thumb must scroll while the right finger taps (frames=${JSON.stringify(both)})`);
    assert.match(joined, /\x1b\[<0;(\d+);(\d+)M\x1b\[<0;\1;\2m/,
      `the right finger must still click (frames=${JSON.stringify(both)})`);
    assert.equal(bothWheels[0].col, cell.col + 1, 'wheel still targets the crosshair cell');
    assert.deepEqual(await crossPoint(page), p1, 'neither finger moved the pointer');

    // Two-finger wheel on the RIGHT half is the existing mouse-pad wheel.
    mark = host.messages.length;
    await padEvent(page, 'touchstart', [touch(RIGHT_X, 300, 41), touch(RIGHT_X, 360, 42)]);
    await padEvent(page, 'touchmove', [touch(RIGHT_X, 420, 41), touch(RIGHT_X, 480, 42)]);
    await padEvent(page, 'touchend', []);
    const rf = await waitFor(() => {
      const f = inputFrames(host, mark);
      return f.length ? f : null;
    }, 'right two-finger wheel report');
    const rw = wheelReports(rf.join(''));
    assert.equal(rw.length, 1, `two-finger wheel emits one report per notch, got ${JSON.stringify(rf)}`);
    assert.equal(rw[0].button, 64);
    assert.equal(rw[0].col, cell.col + 1, 'right wheel targets the crosshair');
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 6. Unarmed alternate buffer (a pager): left pane sends the page-key fallback, never mouse reports.
test('an unarmed alternate-screen pager gets page keys from the left pane, not mouse reports', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: true }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, ALT);            // alternate screen, mouse NOT armed
    await page.waitForTimeout(300);
    await enableScroll(page);
    let mark = host.messages.length;
    await leftDrag(page, LEFT_X, 300, 200, 3, 0);
    await page.waitForTimeout(150);
    const down = inputFrames(host, mark).join('');
    assert.ok(down.includes('\x1b[5~'), `a downward left drag on a bare pager must PageUp, got ${JSON.stringify(down)}`);
    assert.ok(!/\x1b\[</.test(down), 'an unarmed pager must never receive a mouse report');

    await page.waitForTimeout(150);            // scrollAlternate rate-limits at 90ms
    mark = host.messages.length;
    await leftDrag(page, LEFT_X, 500, -200, 3, 0);
    await page.waitForTimeout(150);
    const up = inputFrames(host, mark).join('');
    assert.ok(up.includes('\x1b[6~'), `an upward left drag must PageDown, got ${JSON.stringify(up)}`);
    assert.ok(!/\x1b\[</.test(up), 'no mouse report on an unarmed pager');
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 7. Mid-drag disarm and the leak latch: a route change stops PTY writes immediately; local scrollback stays.
test('a mid-drag DECRST stops wheel reports; a latched leak blocks all writes from the scroll pane', async t => {
  const lines = Array.from({ length: 240 }, (_, i) => `SCROLL line ${String(i + 1).padStart(3, '0')}`);
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: false }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, ARMED);
    host.sendOutput(SESSION, lines.join('\r\n') + '\r\n');
    await page.waitForFunction(() => term.buffer.active.baseY > 50, null, { timeout: 4000 });
    await page.evaluate(() => { term.scrollToBottom(); });
    await page.waitForTimeout(200);
    await enableScroll(page);

    // Armed: the first part of the drag reports wheel bytes.
    let mark = host.messages.length;
    await padEvent(page, 'touchstart', [touch(LEFT_X, 300, 51)]);
    await padEvent(page, 'touchmove', [touch(LEFT_X, 420, 51)]);
    await page.waitForTimeout(30);
    const first = inputFrames(host, mark).flatMap(wheelReports);
    assert.ok(first.length >= 1, 'an armed left drag must report before the disarm');

    // The app turns its mouse off mid-drag: the rest of THIS drag must write nothing into the app.
    host.sendOutput(SESSION, DISARM);
    await page.waitForTimeout(60);
    mark = host.messages.length;
    const vyBefore = await page.evaluate(() => term.buffer.active.viewportY);
    await padEvent(page, 'touchmove', [touch(LEFT_X, 540, 51)]);
    await padEvent(page, 'touchmove', [touch(LEFT_X, 660, 51)]);
    await padEvent(page, 'touchend', []);
    await page.waitForTimeout(120);
    assert.deepEqual(inputFrames(host, mark), [],
      'after a mid-drag DECRST the scroll pane must fall back to local scrollback with zero PTY frames');
    const vyAfter = await page.evaluate(() => term.buffer.active.viewportY);
    assert.ok(vyAfter < vyBefore, 'the unarmed fallback must still scroll this device locally');

    // Now re-arm and trip the leak latch with a right-side click that the pager echoes back.
    host.sendOutput(SESSION, ARMED);
    await page.waitForTimeout(150);
    const pt = await crossPoint(page);
    mark = host.messages.length;
    await tapAt(page, pt.x, pt.y);
    const clickFrames = await waitFor(() => {
      const f = inputFrames(host, mark);
      return f.length ? f : null;
    }, 'armed right tap for the leak test');
    host.sendOutput(SESSION, clickFrames[0]);     // the echo: nothing consumed it
    await page.waitForFunction(() => window.__muxMouseGuard.leakBlocked() === true, null, { timeout: 4000 });
    assert.match(await page.locator('#padchip').innerText(), /paused/, 'the chip must name the paused pointer input');

    // Once the latch is set, the left pane must not write a single byte into the app, even armed again.
    await page.evaluate(() => { term.scrollToBottom(); });
    const vy2 = await page.evaluate(() => term.buffer.active.viewportY);
    mark = host.messages.length;
    await leftDrag(page, LEFT_X, 600, 200, 3, 0);
    await page.waitForTimeout(150);
    assert.deepEqual(inputFrames(host, mark), [], 'a latched leak must stop every scroll-pane write');
    const vy3 = await page.evaluate(() => term.buffer.active.viewportY);
    assert.ok(vy3 < vy2, 'the latched scroll pane still scrolls this device locally instead of going dead');
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 8. Right-half transitions: a left-thumb lift never corrupts the right gesture; 2->1 right lift resumes
// as a drag without a click; 3->2 re-baselines the centroid and accumulator (no jump).
test('left-thumb lift never alters the right gesture; right 2->1 and 3->2 releases re-baseline', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: false }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, ALT + ARMED);
    await page.waitForTimeout(300);
    await enableScroll(page);
    const p0 = await crossPoint(page);
    const cell = await crossCell(page, p0);

    // A) Left thumb lands, right finger taps, LEFT lifts first: only the right release clicks, once.
    let mark = host.messages.length;
    await padEvent(page, 'touchstart', [touch(LEFT_X, 300, 61), touch(p0.x, p0.y, 62)]);
    await page.waitForTimeout(30);
    await padEvent(page, 'touchend', [touch(p0.x, p0.y, 62)]);   // left lifted, right still down
    await page.waitForTimeout(60);
    assert.deepEqual(inputFrames(host, mark), [], 'the left thumb lifting must not wheel or click');
    await padEvent(page, 'touchend', []);                        // right lifts
    const tapFrames = await waitFor(() => {
      const f = inputFrames(host, mark);
      return f.length ? f : null;
    }, 'tap after the left thumb lifted first');
    assert.equal(tapFrames.length, 1, `a right tap must still be one frame, got ${JSON.stringify(tapFrames)}`);
    const m = /^\x1b\[<0;(\d+);(\d+)M\x1b\[<0;\1;\2m$/.exec(tapFrames[0]);
    assert.ok(m, `not an SGR press+release pair: ${JSON.stringify(tapFrames[0])}`);
    assert.equal(Number(m[1]), cell.col + 1, 'tap column');
    assert.equal(Number(m[2]), cell.row - cell.vy + 1, 'tap row');

    // B) Right two-finger gesture, one finger lifts (2->1): the survivor drags (never wheels, never clicks).
    await padEvent(page, 'touchstart', [touch(300, 300, 71), touch(300, 360, 72)]);
    await padEvent(page, 'touchmove', [touch(300, 360, 71), touch(300, 420, 72)]);
    await page.waitForTimeout(60);
    await padEvent(page, 'touchend', [touch(300, 360, 71)]);     // finger 72 lifted; 71 remains
    mark = host.messages.length;
    const pBefore = await crossPoint(page);
    await padEvent(page, 'touchmove', [touch(316, 360, 71)]);
    await page.waitForTimeout(60);
    assert.deepEqual(inputFrames(host, mark), [], 'after 2->1 the remaining right finger drags; it must not wheel');
    const pAfter = await crossPoint(page);
    assert.ok(pAfter.x > pBefore.x + 20, `the remaining right finger must move the crosshair (${pBefore.x} -> ${pAfter.x})`);
    await padEvent(page, 'touchend', []);
    await page.waitForTimeout(60);
    assert.deepEqual(inputFrames(host, mark), [], 'releasing after a multi-touch transition must never click');

    // C) Right 3->2 release: the centroid/accumulator are re-baselined, so the lifted finger's old position
    // cannot cause a jump.
    await padEvent(page, 'touchstart', [touch(300, 300, 81), touch(300, 340, 82), touch(300, 700, 83)]);
    await padEvent(page, 'touchmove', [touch(300, 330, 81), touch(300, 370, 82), touch(300, 730, 83)]);
    await padEvent(page, 'touchend', [touch(300, 330, 81), touch(300, 370, 82)]);   // 83 lifted, two remain
    const g = await page.evaluate(() => ({
      ids: padGest.ids.slice(), two: padGest.two, three: padGest.three, accY: padGest.accY,
      lastY: padGest.lastY, noClick: padGest.noClick,
    }));
    assert.deepEqual(g.ids.slice().sort(), [81, 82], 'the lifted right id must leave the tracked set');
    assert.equal(g.two, true, 'two fingers remain -> two-finger mode');
    assert.equal(g.three, false, 'three-finger mode must clear when dropping to two');
    assert.equal(g.accY, 0, 'the accumulator must reset on a membership change');
    assert.equal(g.lastY, 350, 'the baseline must be the remaining fingers\' centroid (330+370)/2');
    assert.equal(g.noClick, true, 'click stays suppressed after multi-touch');
    await padEvent(page, 'touchend', []);
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 9. Resize re-anchors both halves without a jump; backgrounding drops stale touch identity; touchcancel
// resets cleanly; the primary left thumb can hand off to a second left thumb.
test('resize re-anchors, visibility clears stale sides, touchcancel resets, left primary hands off', async t => {
  const lines = Array.from({ length: 240 }, (_, i) => `SCROLL line ${String(i + 1).padStart(3, '0')}`);
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: false, shellOnly: true, ready: true, owner: true }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, lines.join('\r\n') + '\r\n');
    await page.waitForFunction(() => term.buffer.active.baseY > 50, null, { timeout: 4000 });
    await page.evaluate(() => { term.scrollToBottom(); });
    await page.waitForTimeout(200);
    await enableScroll(page);

    // A) Resize mid right-drag: the first move after resize re-anchors (no jump), the next one drags again.
    const p0 = await crossPoint(page);
    await padEvent(page, 'touchstart', [touch(300, 400, 91)]);
    await padEvent(page, 'touchmove', [touch(320, 400, 91)]);
    const p1 = await crossPoint(page);
    assert.ok(p1.x > p0.x, 'the right drag moved before the resize');
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await padEvent(page, 'touchmove', [touch(360, 400, 91)]);
    const p2 = await crossPoint(page);
    assert.equal(p2.x, p1.x, 'the first move after a resize only re-anchors (no jump, no movement)');
    await padEvent(page, 'touchmove', [touch(376, 400, 91)]);
    const p3 = await crossPoint(page);
    assert.ok(p3.x > p2.x, 'the drag resumes after the re-anchor (not left dead until a new touchstart)');
    const markEnd = host.messages.length;
    await padEvent(page, 'touchend', []);
    await page.waitForTimeout(60);
    assert.deepEqual(inputFrames(host, markEnd), [], 're-anchored releases never click');

    // B) Resize mid LEFT drag: first move after resize re-anchors (no scroll), the next one scrolls.
    const vy1 = await page.evaluate(() => term.buffer.active.viewportY);
    await padEvent(page, 'touchstart', [touch(LEFT_X, 300, 92)]);
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await padEvent(page, 'touchmove', [touch(LEFT_X, 620, 92)]);
    const vy2 = await page.evaluate(() => term.buffer.active.viewportY);
    assert.equal(vy2, vy1, 'the first left move after a resize re-anchors without scrolling');
    await padEvent(page, 'touchmove', [touch(LEFT_X, 760, 92)]);
    await page.waitForFunction(v => term.buffer.active.viewportY < v, vy1, { timeout: 2000 });
    await padEvent(page, 'touchend', []);

    // C) Backgrounding drops stale touch identity: a reused identifier cannot stay on its old half.
    await padEvent(page, 'touchstart', [touch(320, 400, 95)]);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const afterHidden = await page.evaluate(() => ({ sides: [...touchSides.keys()], mode: scrollMode }));
    await page.evaluate(() => { delete document.hidden; });
    assert.deepEqual(afterHidden.sides, [], 'backgrounding must clear the side map');
    assert.equal(afterHidden.mode, true, 'the mode stays on after backgrounding');
    await padEvent(page, 'touchstart', [touch(LEFT_X, 300, 95)]);   // reused id on the LEFT half
    const relatched = await page.evaluate(() => touchSides.get(95));
    assert.equal(relatched, 'left', 'a reused identifier must be latched afresh on its new half');
    await padEvent(page, 'touchend', []);

    // D) touchcancel resets pending wheel debt and gesture state.
    await padEvent(page, 'touchstart', [touch(LEFT_X, 300, 96)]);
    await page.waitForTimeout(120);
    await padEvent(page, 'touchmove', [touch(LEFT_X, 340, 96)]);    // slow 40px -> sub-notch debt
    await padEvent(page, 'touchcancel', []);
    const vy3 = await page.evaluate(() => term.buffer.active.viewportY);
    await padEvent(page, 'touchstart', [touch(LEFT_X, 300, 97)]);
    await page.waitForTimeout(120);
    await padEvent(page, 'touchmove', [touch(LEFT_X, 340, 97)]);    // fresh drag deepens a CLEAN debt
    assert.equal(await page.evaluate(() => term.buffer.active.viewportY), vy3,
      'a cancelled drag must not leave debt that completes a notch on the next drag');
    await padEvent(page, 'touchmove', [touch(LEFT_X, 400, 97)]);
    await page.waitForFunction(v => term.buffer.active.viewportY < v, vy3, { timeout: 2000 });
    await padEvent(page, 'touchend', []);

    // E) Primary left thumb lifts while a second left thumb remains: it hands off without a jump.
    const vy4 = await page.evaluate(() => term.buffer.active.viewportY);
    await padEvent(page, 'touchstart', [touch(LEFT_X, 300, 101), touch(120, 400, 102)]);
    await padEvent(page, 'touchend', [touch(120, 400, 102)]);       // primary 101 lifted; 102 remains
    await page.waitForTimeout(120);
    await padEvent(page, 'touchmove', [touch(120, 480, 102)]);
    await page.waitForFunction(v => term.buffer.active.viewportY < v, vy4, { timeout: 2000 });
    await padEvent(page, 'touchend', []);
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 10. Direction reversal restarts at baseline gain; a mid-drag disarm+rearm with a sub-notch remainder
// discards the old debt before integrating the next delta.
test('reversal resets velocity before gain; disarm+rearm discards sub-notch route debt', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: false }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, ALT + ARMED);
    await page.waitForTimeout(300);
    await enableScroll(page);

    // A) Fast down drag emits; the FIRST upward move (reversal) must use baseline gain (1.5x), not the stale
    // 4.5x velocity, so 40px produces 60px of debt (no notch) instead of a spike.
    let mark = host.messages.length;
    await padEvent(page, 'touchstart', [touch(LEFT_X, 300, 111)]);
    await padEvent(page, 'touchmove', [touch(LEFT_X, 380, 111)]);
    await padEvent(page, 'touchmove', [touch(LEFT_X, 460, 111)]);
    await page.waitForTimeout(60);
    const down = inputFrames(host, mark).flatMap(wheelReports);
    assert.ok(down.length >= 2, `the fast down drag must emit notches (got ${down.length})`);
    mark = host.messages.length;
    await padEvent(page, 'touchmove', [touch(LEFT_X, 420, 111)]);
    await page.waitForTimeout(80);
    assert.deepEqual(inputFrames(host, mark), [], 'the first reversal move must not spend stale velocity or debt');
    await padEvent(page, 'touchend', []);

    // B) Route debt: slow 40px moves make ~60px of debt each. Disarm then rearm mid-drag -> the debt earned
    // while armed is discarded, so the first post-rearm move emits nothing and only the second completes a notch.
    await padEvent(page, 'touchstart', [touch(LEFT_X, 300, 112)]);
    await page.waitForTimeout(160);
    mark = host.messages.length;
    await padEvent(page, 'touchmove', [touch(LEFT_X, 340, 112)]);
    await page.waitForTimeout(60);
    assert.deepEqual(inputFrames(host, mark), [], 'a slow 40px move alone must not complete a notch');
    await page.waitForTimeout(120);
    host.sendOutput(SESSION, DISARM);
    await page.waitForTimeout(150);
    host.sendOutput(SESSION, ARMED);
    await page.waitForTimeout(150);
    mark = host.messages.length;
    await padEvent(page, 'touchmove', [touch(LEFT_X, 380, 112)]);
    await page.waitForTimeout(80);
    assert.deepEqual(inputFrames(host, mark),
      [], 'after disarm+rearm the old sub-notch debt must be discarded (no notch on the next 40px)');
    await page.waitForTimeout(120);
    await padEvent(page, 'touchmove', [touch(LEFT_X, 420, 112)]);
    const frames = await waitFor(() => {
      const f = inputFrames(host, mark);
      return f.length ? f : null;
    }, 'notch after rearm');
    const wheels = frames.flatMap(wheelReports);
    assert.ok(wheels.length >= 1 && wheels.every(w => w.button === 64), `expected wheel-up after rearm, got ${JSON.stringify(frames)}`);
    await padEvent(page, 'touchend', []);
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 11. Armed alternate buffer: an internal wheel refusal never falls through to page keys; a latched leak
// suppresses every PTY write on the alternate buffer too.
test('armed alt buffer never gets page keys on a refused wheel; leaked alt buffer gets zero PTY frames', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: true }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, ALT + ARMED);
    await page.waitForTimeout(300);
    await enableScroll(page);

    // Stub sendOwnerWheel to decline (e.g. no cell under the crosshair): an armed app must get neither a
    // report nor page keys.
    let mark = host.messages.length;
    await page.evaluate(() => { window.__origSOW = sendOwnerWheel; sendOwnerWheel = () => false; });
    await leftDrag(page, LEFT_X, 300, 240, 3, 0);
    await page.waitForTimeout(120);
    await page.evaluate(() => { sendOwnerWheel = window.__origSOW; delete window.__origSOW; });
    assert.deepEqual(inputFrames(host, mark), [],
      'an armed app whose wheel report was refused must not receive scrollAlternate page keys');

    // Trip the leak latch on the alt buffer: an armed right tap echoed back blocks pointer input; the left
    // pane then writes nothing at all (no SGR, no page keys).
    const pt = await crossPoint(page);
    mark = host.messages.length;
    await tapAt(page, pt.x, pt.y);
    const clickFrames = await waitFor(() => {
      const f = inputFrames(host, mark);
      return f.length ? f : null;
    }, 'armed right tap for the alt leak test');
    host.sendOutput(SESSION, clickFrames[0]);
    await page.waitForFunction(() => window.__muxMouseGuard.leakBlocked() === true, null, { timeout: 4000 });
    assert.equal(await page.evaluate(() => term.buffer.active.type), 'alternate', 'the leak test must run on the alternate buffer');
    mark = host.messages.length;
    await leftDrag(page, LEFT_X, 300, 240, 3, 0);
    await page.waitForTimeout(150);
    assert.deepEqual(inputFrames(host, mark), [],
      'a leak-latched alternate buffer must receive zero scroll-pane PTY writes (no page keys either)');
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 12. A single huge move is capped at 8 notches and leaves no banked backlog for the next event.
test('one huge left move is capped at 8 notches per event and banks no backlog', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: false }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, ALT + ARMED);
    await page.waitForTimeout(300);
    await enableScroll(page);
    const mark = host.messages.length;
    await padEvent(page, 'touchstart', [touch(LEFT_X, 300, 121)]);
    await padEvent(page, 'touchmove', [touch(LEFT_X, 2300, 121)]);      // dy=2000, gain capped at 4.5x
    await page.waitForTimeout(120);
    const first = inputFrames(host, mark);
    assert.equal(first.length, 1, `one move must emit one frame, got ${JSON.stringify(first)}`);
    assert.equal(wheelReports(first[0]).length, 8, 'a single event is capped at 8 notches');
    await padEvent(page, 'touchmove', [touch(LEFT_X, 2305, 121)]);      // tiny same-direction move: must not drain a backlog
    await page.waitForTimeout(120);
    assert.equal(inputFrames(host, mark).length, 1, 'no backlog may remain to emit on the next event');
    await padEvent(page, 'touchend', []);
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 13. Chip touches are owned per finger: a finger on a control chip never becomes a surface gesture, a
// right tap still works while that chip finger is held, and the chip pair never scrolls.
test('a finger on a chip never becomes a surface gesture; right tap works while the chip finger is held', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: false }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, ALT + ARMED);
    await page.waitForTimeout(300);
    await enableScroll(page);
    const p0 = await crossPoint(page);
    const cell = await crossCell(page, p0);
    const mark = host.messages.length;

    // Finger 131 lands on the swap chip (its own target), then finger 132 lands on the right half and taps.
    await page.locator('#padswap').dispatchEvent('touchstart', { touches: [touch(330, 32, 131)], bubbles: true, cancelable: true });
    await padEvent(page, 'touchstart', [touch(330, 32, 131), touch(p0.x, p0.y, 132)]);
    await padEvent(page, 'touchend', [touch(330, 32, 131)]);     // right finger lifts, chip finger still down
    await page.waitForTimeout(80);
    await padEvent(page, 'touchend', []);                        // chip finger lifts
    await page.waitForTimeout(80);

    const frames = await waitFor(() => {
      const f = inputFrames(host, mark);
      return f.length ? f : null;
    }, 'right tap while a chip finger is held');
    assert.equal(frames.length, 1, `the right tap must be one frame, got ${JSON.stringify(frames)}`);
    const m = /^\x1b\[<0;(\d+);(\d+)M\x1b\[<0;\1;\2m$/.exec(frames[0]);
    assert.ok(m, `not an SGR press+release pair: ${JSON.stringify(frames[0])}`);
    assert.equal(Number(m[1]), cell.col + 1, 'tap column');
    assert.equal(Number(m[2]), cell.row - cell.vy + 1, 'tap row');
    assert.deepEqual(await crossPoint(page), p0, 'the chip finger must never move the pointer');
    assert.equal(await page.evaluate(() => [...touchSides.keys()].length), 0, 'the chip finger must never enter the side map');
    assert.equal(await page.evaluate(() => chipIds.size), 0, 'chip ids must be cleaned up on lift');
    assert.equal(await page.evaluate(() => document.getElementById('app').classList.contains('scrollmode')), true,
      'the synthetic chip touch must not exit the mode');
  } finally {
    await teardown(ctx);
  }
});


// ---------------------------------------------------------------------------------------------------
// 14. Mouse mode: a finger that began outside the overlay is never admitted; a new admitted finger beside
// it is a single-pointer drag, not a two-finger wheel.
test('Mouse mode ignores a finger that began outside the overlay (admission applies to move and end too)', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: false }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, ALT + ARMED);
    await page.waitForTimeout(300);
    await enableMouse(page);
    const p0 = await crossPoint(page);
    // Finger 99 is already down before the overlay sees anything; only 98 starts HERE (changedTouches=[98]).
    const start = await fireTouch(page, 'touchstart', [{ x: 100, y: 400, id: 99 }, { x: 300, y: 400, id: 98 }], [{ x: 300, y: 400, id: 98 }]);
    assert.equal(start.prevented, true, 'the admitted surface finger is captured');
    assert.deepEqual(await page.evaluate(() => padGest.ids), [98], 'only the admitted finger enters the pad gesture');
    const mark = host.messages.length;
    await fireTouch(page, 'touchmove', [{ x: 100, y: 470, id: 99 }, { x: 320, y: 400, id: 98 }]);
    await page.waitForTimeout(60);
    const p1 = await crossPoint(page);
    assert.ok(p1.x > p0.x + 20, `the admitted finger drags the crosshair (${p0.x} -> ${p1.x})`);
    const g = await page.evaluate(() => ({ two: padGest.two, three: padGest.three, ids: padGest.ids.slice() }));
    assert.equal(g.two, false, 'the external finger must not turn the drag into a two-finger gesture');
    assert.equal(g.three, false, 'the external finger must not turn the drag into a three-finger gesture');
    assert.deepEqual(g.ids, [98]);
    assert.deepEqual(inputFrames(host, mark), [], 'the external finger must never produce wheel reports');
    // The admitted drag lifts while the external finger is still listed: no survivor, no click from the drag.
    await fireTouch(page, 'touchend', [{ x: 100, y: 470, id: 99 }], []);
    await page.waitForTimeout(60);
    assert.deepEqual(inputFrames(host, mark), [], 'an external survivor can never click');
    assert.equal(await page.evaluate(() => padGest.active), false);
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 15. Reused identifiers start fresh lifetimes (stale half/chip captions cleared); a missed touchend leaves
// no phantom click; a partial touchcancel keeps the surviving thumb tracked, re-anchored and click-free.
test('reused ids reset ownership, missed touchend cannot click, partial cancel re-anchors survivors', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: false }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, ALT + ARMED);
    await page.waitForTimeout(300);
    await enableScroll(page);

    // A) Right finger id 7 misses its touchend; the OS reuses 7 on the LEFT half (changedTouches=[7]).
    await fireTouch(page, 'touchstart', [{ x: 320, y: 300, id: 7 }]);
    assert.deepEqual(await page.evaluate(() => [touchSides.get(7), surfIds.has(7), padGest.active, padGest.ids.slice()]),
      ['right', true, true, [7]]);
    await fireTouch(page, 'touchstart', [{ x: LEFT_X, y: 300, id: 7 }]);
    const stA = await page.evaluate(() => ({ side: touchSides.get(7), surf: [...surfIds], pg: padGest.active, ids: padGest.ids.slice() }));
    assert.equal(stA.side, 'left', 'a reused identifier must re-latch on its new half');
    assert.deepEqual(stA.surf, [7], 'the reused id is admitted afresh as a surface finger');
    assert.equal(stA.pg, false, 'the stale right gesture it used to belong to is gone');
    assert.deepEqual(stA.ids, []);
    await padEvent(page, 'touchend', []);

    // B) Stale CHIP id 8 reused on the right half is an ordinary surface touch now.
    await fireTouch(page, 'touchstart', [{ x: 330, y: 32, id: 8, tgt: '#padswap' }]);
    assert.equal(await page.evaluate(() => chipIds.has(8)), true);
    await fireTouch(page, 'touchstart', [{ x: 300, y: 300, id: 8 }]);
    const stB = await page.evaluate(() => ({ chip: chipIds.has(8), surf: surfIds.has(8), side: touchSides.get(8), ids: padGest.ids.slice() }));
    assert.equal(stB.chip, false, 'a reused id must be re-classified from its new target');
    assert.equal(stB.surf, true);
    assert.equal(stB.side, 'right');
    assert.deepEqual(stB.ids, [8]);
    const p0 = await crossPoint(page); const markB = host.messages.length;
    await fireTouch(page, 'touchmove', [{ x: 316, y: 300, id: 8 }]);
    const p1 = await crossPoint(page);
    assert.ok(p1.x > p0.x + 20, 'the reused surface id drags the crosshair');
    assert.deepEqual(inputFrames(host, markB), [], 'a reused chip id never ghosts a chip tap or wheel');
    await padEvent(page, 'touchend', []);
    await page.waitForTimeout(60);

    // C) Right finger id 1 misses its touchend; a LEFT finger 2 then lands and lifts. That left lift must
    // never be read as the stale right finger's release (no phantom click).
    await fireTouch(page, 'touchstart', [{ x: 300, y: 300, id: 1 }]);
    const markC = host.messages.length;
    await fireTouch(page, 'touchstart', [{ x: LEFT_X, y: 300, id: 2 }]);
    const stC = await page.evaluate(() => ({ pg: padGest.active, ids: padGest.ids.slice(), side: touchSides.get(2) }));
    assert.equal(stC.pg, false, 'the stale pad gesture is pruned when its id is gone from e.touches');
    assert.deepEqual(stC.ids, []);
    assert.equal(stC.side, 'left');
    await fireTouch(page, 'touchend', [], []);
    await page.waitForTimeout(70);
    assert.deepEqual(inputFrames(host, markC), [], 'the left lift after a missed right touchend must not click');

    // D) Partial cancel: left 61 + right 62 down; a touchcancel carries surviving [62] and cancelled [61].
    const pD0 = await crossPoint(page);
    await fireTouch(page, 'touchstart', [{ x: LEFT_X, y: 300, id: 61 }, { x: 300, y: 300, id: 62 }]);
    await page.waitForTimeout(30);
    await fireTouch(page, 'touchcancel', [{ x: 300, y: 300, id: 62 }], [{ x: LEFT_X, y: 300, id: 61 }]);
    const stD = await page.evaluate(() => ({
      side: touchSides.get(62), surf: surfIds.has(62), leftSurf: surfIds.has(61),
      pg: padGest.active, ids: padGest.ids.slice(), anchor: padGest.anchor, noClick: padGest.noClick, leftId: scrollGest.leftId,
    }));
    assert.equal(stD.side, 'right', 'the surviving thumb keeps its half');
    assert.equal(stD.surf, true);
    assert.equal(stD.leftSurf, false, 'the cancelled thumb leaves the admitted set');
    assert.equal(stD.pg, true, 'the survivor stays tracked by the pad gesture');
    assert.deepEqual(stD.ids, [62]);
    assert.equal(stD.anchor, true);
    assert.equal(stD.noClick, true, 'the resuming survivor can never click');
    assert.equal(stD.leftId, null);

    // A fresh LEFT finger landing while the right survivor is still held must not re-arm a click press.
    await fireTouch(page, 'touchstart', [{ x: 300, y: 300, id: 62 }, { x: LEFT_X, y: 400, id: 63 }], [{ x: LEFT_X, y: 400, id: 63 }]);
    const stD2 = await page.evaluate(() => ({ ids: padGest.ids.slice(), noClick: padGest.noClick, active: padGest.active }));
    assert.deepEqual(stD2.ids, [62], 'the left press must not restart the right gesture');
    assert.equal(stD2.noClick, true);
    assert.equal(stD2.active, true);
    // The survivor's first move only re-anchors (no jump); the next one drags the crosshair.
    await fireTouch(page, 'touchmove', [{ x: 330, y: 300, id: 62 }, { x: LEFT_X, y: 400, id: 63 }]);
    assert.deepEqual(await crossPoint(page), pD0, 'first move after cancel only re-anchors');
    await fireTouch(page, 'touchmove', [{ x: 346, y: 300, id: 62 }, { x: LEFT_X, y: 400, id: 63 }]);
    const pD2 = await crossPoint(page);
    assert.ok(pD2.x > pD0.x + 20, 'the survivor drags again after the re-anchor');
    // Lift left first, then right: neither release may click (multi-touch suppression survives the cancel).
    const markD = host.messages.length;
    await fireTouch(page, 'touchend', [{ x: 300, y: 300, id: 62 }], [{ x: LEFT_X, y: 400, id: 63 }]);
    await fireTouch(page, 'touchend', [], [{ x: 300, y: 300, id: 62 }]);
    await page.waitForTimeout(60);
    assert.deepEqual(inputFrames(host, markD), [], 'cancelled-gesture survivors must never click');
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 16. A Mouse<->Scroll swap inside the 60 ms settle window still runs the layout settle (viewport refit +
// terminal surface heal); only the entry recentre is fenced off a swap.
test('a swap inside the 60 ms settle window still refits the terminal', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: false }],
  });
  if (!ctx) return;
  const { page } = ctx;
  try {
    const pre = await page.evaluate(() => {
      window.__fitSpy = 0;
      window.__origApply = window.applyViewport;
      window.applyViewport = function () { window.__fitSpy++; return window.__origApply.apply(this, arguments); };
      setScrollMode(true);                 // entry schedules the 60 ms settle
      setPointerMode('mouse');             // swap lands inside that window
      return { scroll: scrollMode, mouse: padMode };
    });
    assert.equal(pre.scroll, false);
    assert.equal(pre.mouse, true);
    await page.waitForTimeout(180);
    const fits = await page.evaluate(() => window.__fitSpy);
    assert.ok(fits >= 1, `the layout settle must still run on a same-overlay swap (spy=${fits})`);
    await page.evaluate(() => { setPointerMode(false); window.applyViewport = window.__origApply; delete window.__origApply; delete window.__fitSpy; });
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 17. Real touchscreen taps land on the swap and exit chips; a Text-node Touch.target (iOS Safari) on a
// chip is unwrapped so it cannot steal the surface finger of a second thumb.
test('real touchscreen taps drive the chips; a Text-node chip target cannot steal a surface finger', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: false }],
  });
  if (!ctx) return;
  const { page } = ctx;
  try {
    await enableScroll(page);
    // 1) A REAL touchscreen tap on the swap chip synthesizes a click and flips to Mouse mode.
    let b = await page.locator('#padswap').boundingBox();
    await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
    await page.waitForFunction(() => {
      const a = document.getElementById('app'); return a.classList.contains('padmode') && !a.classList.contains('scrollmode');
    }, null, { timeout: 4000 });
    // 2) A second real tap flips back to Scroll mode.
    b = await page.locator('#padswap').boundingBox();
    await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
    await page.waitForFunction(() => document.getElementById('app').classList.contains('scrollmode'), null, { timeout: 4000 });
    // 3) A chip finger whose Touch.target is the chip's TEXT node (iOS Safari), plus a right surface finger:
    // the chip is still recognised (unwrapped), default is NOT prevented, and the surface finger is admitted.
    const res = await page.evaluate(() => {
      const ui = document.getElementById('padui');
      const chipEl = document.getElementById('padswap');
      const txt = chipEl.firstChild;
      const ev = new Event('touchstart', { bubbles: true, cancelable: true });
      ev.touches = [{ identifier: 141, clientX: 330, clientY: 32, target: txt }, { identifier: 142, clientX: 300, clientY: 300 }];
      ev.changedTouches = ev.touches.slice();
      ui.dispatchEvent(ev);
      return { prevented: ev.defaultPrevented, chip: [...chipIds], sides: [...touchSides.keys()], surf: [...surfIds], ids: padGest.ids.slice() };
    });
    assert.equal(res.prevented, false, 'a chip finger beside a surface finger keeps its synthesized click');
    assert.deepEqual(res.chip, [141], 'the Text-node chip target is unwrapped to its button');
    assert.ok(!res.sides.includes(141), 'a chip finger never gets a surface half');
    assert.ok(res.sides.includes(142), 'the surface finger is latched on the right half');
    assert.ok(res.surf.includes(142) && !res.surf.includes(141), 'only the surface finger is admitted');
    assert.deepEqual(res.ids, [142]);
    await fireTouch(page, 'touchend', [], []);
    // 4) A real tap on the exit chip closes the pad from Scroll mode.
    b = await page.locator('#padexit').boundingBox();
    await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
    await page.waitForFunction(() => {
      const a = document.getElementById('app'); return !a.classList.contains('scrollmode') && !a.classList.contains('padmode');
    }, null, { timeout: 4000 });
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 18. Lost releases outside touchstart: a right finger that vanishes silently (no changedTouches entry)
// must never turn a later left lift into a click; a lost 2->1 right finger must re-baseline the survivor
// instead of computing a wheel jump from the old two-finger centroid.
test('a silently lost right finger neither clicks on a left lift nor jumps a surviving right drag', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: false }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, ALT + ARMED);
    await page.waitForTimeout(300);
    await enableScroll(page);

    // A) Left thumb 11 + right finger 12 down. Right's touchend is LOST: the left lift's touchend carries
    // only changedTouches=[11] with touches=[] (12 vanished silently). That must never click.
    await fireTouch(page, 'touchstart', [{ x: LEFT_X, y: 300, id: 11 }, { x: 300, y: 300, id: 12 }]);
    await page.waitForTimeout(30);
    assert.deepEqual(await page.evaluate(() => padGest.ids.slice()), [12]);
    const markA = host.messages.length;
    await fireTouch(page, 'touchend', [], [{ x: LEFT_X, y: 300, id: 11 }]);
    await page.waitForTimeout(70);
    assert.deepEqual(inputFrames(host, markA), [], 'a silently lost right finger must not click when the left thumb lifts');
    const stA = await page.evaluate(() => ({ active: padGest.active, ids: padGest.ids.slice(), two: padGest.two, noClick: padGest.noClick }));
    assert.equal(stA.active, false, 'the lost right gesture is retired, not released');
    assert.deepEqual(stA.ids, []);

    // B) Two right fingers 21 (y=300) + 22 (y=500) down. 22's release is lost; the next touchmove carries
    // only 21, now at y=500 (200px below its start). With the old two-finger centroid this would be a wheel
    // jump; the survivor must instead re-baseline (dy=0 this event, clicks suppressed) and drag afterwards.
    await fireTouch(page, 'touchstart', [{ x: 300, y: 300, id: 21 }, { x: 300, y: 500, id: 22 }]);
    await page.waitForTimeout(30);
    assert.equal(await page.evaluate(() => padGest.two), true);
    const p0 = await crossPoint(page);
    const markB = host.messages.length;
    await fireTouch(page, 'touchmove', [{ x: 300, y: 500, id: 21 }], [{ x: 300, y: 500, id: 21 }]);
    await page.waitForTimeout(60);
    assert.deepEqual(inputFrames(host, markB), [], 'a silently lost 2->1 finger must not emit a wheel jump');
    assert.deepEqual(await crossPoint(page), p0, 'the re-baseline move moves nothing');
    const stB = await page.evaluate(() => ({ active: padGest.active, ids: padGest.ids.slice(), two: padGest.two, noClick: padGest.noClick, lastY: padGest.lastY }));
    assert.equal(stB.active, true);
    assert.deepEqual(stB.ids, [21]);
    assert.equal(stB.two, false, 'the survivor is a single-pointer drag now');
    assert.equal(stB.noClick, true);
    assert.equal(stB.lastY, 500, 'the baseline is the survivor’s own position');
    // The next move drags the crosshair (single pointer), still with zero wheel frames.
    await fireTouch(page, 'touchmove', [{ x: 300, y: 520, id: 21 }], [{ x: 300, y: 520, id: 21 }]);
    const p1 = await crossPoint(page);
    assert.ok(p1.y > p0.y + 20, `the surviving finger drags the crosshair (${p0.y} -> ${p1.y})`);
    assert.deepEqual(inputFrames(host, markB), [], 'no wheel frames from the single-pointer continuation');
    await padEvent(page, 'touchend', []);
    await page.waitForTimeout(60);
    assert.deepEqual(inputFrames(host, markB), [], 'the surviving release after a silent loss must never click');
  } finally {
    await teardown(ctx);
  }
});
