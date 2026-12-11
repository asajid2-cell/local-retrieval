'use strict';
// The phone MOUSE PAD. A phone has no pointer and no scroll, so the Terminal view could not reach a TUI's
// hard-to-reach cells or a leaf the carousel had scrolled past. The pad is the terminal surface turned into
// a relative trackpad: a crosshair moves, a tap clicks the cell under it through the SHIPPED click seam
// (clickPtyCell: arm state, carousel proof, owner proof, leak latch), a drag moves the crosshair and sends
// nothing, and two fingers scroll at the crosshair through the shipped wheel seam.
//
// Every case here is driven through a real browser on a phone viewport, and asserts the BYTES THE HOST
// RECEIVES: a gesture that looks right on screen but sends nothing (or the wrong cell) is the defect.
const test = require('node:test');
const assert = require('node:assert/strict');
const { RelayHarness, freePort, launchBrowser, waitFor, HOST_CAPS } = require('./harness');

const INSTALL = 'npm install --save-dev playwright --package-lock=false\nnpx playwright install chromium';
const TEST_TIMEOUT_MS = 15000;
const SESSION = 'pad';

const ARMED = '\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h';   // a TUI taking the mouse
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

async function enablePad(page) {
  // T9: the pad is reached through the ONE keyboard sheet now - the quickkeys strip has a single pinned
  // button, and the sheet's Pointer section hands the screen to the shipped pad. The pad itself is
  // unchanged, so every gesture assertion below is exactly as it was.
  await page.locator('#sheetbtn').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  await page.locator('[data-sheet="pointer"]').click();
  await page.locator('#sheetpointergo').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('padmode'));
  await page.waitForTimeout(250);   // the chrome leaves and the pane re-fits
}

async function padEvent(page, kind, touches) {
  await page.locator('#padui').dispatchEvent(kind, { touches, bubbles: true, cancelable: true });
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

async function tapAt(page, x, y) {
  await padEvent(page, 'touchstart', [touch(x, y)]);
  await padEvent(page, 'touchend', []);
}

// Pan and zoom SETTLE over frames: scrollLeft is fractional, and a font change re-runs the fit. Read the
// geometry only once two consecutive polls agree (cap 1s) so a 1-column off-by-one cannot be a race between
// the gesture and the paint. The expected cell is then derived from that settled geometry, never hardcoded.
async function settleGeom(page, cap = 1000) {
  const read = () => page.evaluate(() => {
    const scr = document.querySelector('#term .xterm-screen').getBoundingClientRect();
    const el = document.getElementById('term');
    return [scr.left, scr.width, el.scrollLeft, term.cols, term.rows].map(n => Number(n).toFixed(3)).join('|');
  });
  let prev = null;
  const t0 = Date.now();
  while (Date.now() - t0 < cap) {
    const cur = await read();
    if (prev !== null && cur === prev) return cur;
    prev = cur;
    await page.waitForTimeout(50);
  }
  return prev;
}

// The cell the pointer is VISUALLY over at the geometry as it reads now - the same mapping bufferCellAt
// applies, written independently here so the assertion is against geometry, not against a delta.
function cellUnderPoint(page, point) {
  return page.evaluate(p => {
    const scr = document.querySelector('#term .xterm-screen').getBoundingClientRect();
    const el = document.getElementById('term');
    const cellW = scr.width / term.cols, cellH = scr.height / term.rows;
    const col = Math.max(0, Math.min(term.cols - 1, Math.floor((p.x - scr.left) / cellW)));
    const row = Math.max(0, Math.min(term.rows - 1, Math.floor((p.y - scr.top) / cellH)));
    return { col, row, cellW, scrollCells: el.scrollLeft / cellW };
  }, point);
}

// Fit classes (tabfit/pan/rowpan) are written on LATER frames: entry grows the pane and exit shrinks it, and
// applyPan lands after the click. Reading className once at each side therefore compares a transient 'pan'
// and fails on a race, not on product behaviour. Poll until two consecutive reads agree (the settle), cap
// 1.5s; pad-owned `padmode` is excluded from the class set and asserted directly instead.
async function stableChrome(page, cap = 1500) {
  const snap = () => page.evaluate(() => {
    const tokens = el => (el ? el.className : '').split(/\s+/).filter(Boolean)
      .filter(c => c !== 'padmode').sort().join(' ');
    const sels = ['.brand', '.top-actions', '#tabwrap', '#status', '#keybar', '#quickkeys', '#mobileNav'];
    const chrome = {};
    for (const s of sels) {
      const el = document.querySelector(s);
      chrome[s] = el ? getComputedStyle(el).display : 'missing';
    }
    return {
      app: tokens(document.getElementById('app')),
      term: tokens(document.getElementById('term')),
      pad: {
        app: document.getElementById('app').classList.contains('padmode'),
        term: document.getElementById('term').classList.contains('padmode'),
      },
      chrome,
    };
  });
  let prev = null;
  const t0 = Date.now();
  while (Date.now() - t0 < cap) {
    const cur = await snap();
    if (prev && JSON.stringify(prev) === JSON.stringify(cur)) return cur;
    prev = cur;
    await page.waitForTimeout(50);
  }
  return prev;
}

const SGR_PAIR = /^\x1b\[<0;(\d+);(\d+)M\x1b\[<0;\1;\2m$/;

// ---------------------------------------------------------------------------------------------------
// 1. Entry and exit: the chrome leaves and comes back exactly, and there is no way to be trapped in it.
test('entry hides the chrome, exit restores the exact classes, and every exit works', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [
      { name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: false, shellOnly: true, ready: true, owner: true },
      { name: 'other', alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: false, shellOnly: true, ready: true, owner: true },
    ],
  });
  if (!ctx) return;
  const { page } = ctx;
  try {
    const baseline = await stableChrome(page);      // pre-entry settled visibility, for the restore check

    await enablePad(page);
    const during = await stableChrome(page);        // settled with the pad on (`padmode` stripped)

    assert.equal(during.pad.app, true, '#app must carry padmode while the pad is on');
    assert.equal(during.pad.term, true, '#term must carry padmode while the pad is on');
    for (const [sel, display] of Object.entries(during.chrome)) {
      if (display === 'missing') continue;
      assert.equal(display, 'none', `pad mode must hide ${sel} (got ${display})`);
    }
    assert.equal(await page.locator('#padexit').isVisible(), true, 'the exit chip must be visible in pad mode');
    assert.equal(await page.locator('#padui').isVisible(), true, 'the pad surface must be visible in pad mode');

    // Exit 1: the chip.
    await page.click('#padexit');
    const after = await stableChrome(page);
    assert.equal(after.pad.app, false, 'exit must clear padmode from #app');
    assert.equal(after.pad.term, false, 'exit must clear padmode from #term');
    // The pad owns `padmode`, not the fit: compare the settled NON-pad class set it entered with, and the
    // settled chrome visibility it was opened over. Both sides are read only after they stop changing.
    assert.equal(after.app, during.app, 'exit must restore #app non-pad classes once the fit settles');
    assert.equal(after.term, during.term, 'exit must restore #term non-pad classes once the fit settles');
    assert.deepEqual(after.chrome, baseline.chrome, 'the chrome the pad hid must return to its pre-entry visibility');
    assert.equal(await page.evaluate(() => document.getElementById('padui').hidden), true, 'the pad surface must be hidden after exit');

    // Exit 2: hardware Escape.
    await enablePad(page);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('app').classList.contains('padmode'));

    // Exit 3: a view switch.
    await enablePad(page);
    await page.evaluate(() => setMobileView('threads'));
    await page.waitForFunction(() => !document.getElementById('app').classList.contains('padmode'));

    // Back to the Terminal view (the pad toggle only exists there, by design).
    await page.evaluate(() => setMobileView('terminal'));
    await page.waitForFunction(() => document.getElementById('app').classList.contains('mobile-view-terminal'));

    // Exit 4: a session switch.
    await enablePad(page);
    await page.evaluate(() => connect('other'));
    await page.waitForFunction(() => !document.getElementById('app').classList.contains('padmode'));

    // Exit 5: a reload never restores it (it is never persisted).
    await enablePad(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!document.getElementById('sheetbtn'));
    const afterReload = await page.evaluate(() => ({
      padmode: document.getElementById('app').classList.contains('padmode'),
      ui: document.getElementById('padui').hidden,
    }));
    assert.equal(afterReload.padmode, false, 'a reload must not restore pad mode');
    assert.equal(afterReload.ui, true, 'a reload must leave the pad surface hidden');
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 2. An armed pane: one tap = exactly one SGR press+release at the pointed cell; a drag sends nothing.
test('an armed tap sends one SGR press+release at the crosshair; a drag sends zero frames', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: false }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, ALT + ARMED);
    await page.waitForTimeout(300);
    await enablePad(page);

    const point = await crossPoint(page);
    const cell = await crossCell(page, point);
    assert.ok(cell, 'the crosshair must sit over a terminal cell');

    let mark = host.messages.length;
    await tapAt(page, point.x, point.y);
    const frames = await waitFor(() => {
      const f = inputFrames(host, mark);
      return f.length ? f : null;
    }, 'tap report');
    assert.equal(frames.length, 1, `a tap must be ONE input frame, got ${JSON.stringify(frames)}`);
    const m = SGR_PAIR.exec(frames[0]);
    assert.ok(m, `the tap is not an SGR press+release pair: ${JSON.stringify(frames[0])}`);
    assert.equal(Number(m[1]), cell.col + 1, 'reported column must be the pointed column');
    assert.equal(Number(m[2]), cell.row - cell.vy + 1, 'reported row must be the pointed viewport row');

    // A drag moves the crosshair and must never compose a click.
    mark = host.messages.length;
    const p0 = await crossPoint(page);
    await padEvent(page, 'touchstart', [touch(p0.x, p0.y)]);
    await padEvent(page, 'touchmove', [touch(p0.x + 40, p0.y)]);
    await padEvent(page, 'touchend', []);
    await page.waitForTimeout(250);
    assert.deepEqual(inputFrames(host, mark), [], 'a drag must send no input frames');
    const p1 = await crossPoint(page);
    assert.ok(p1.x > p0.x + 30, `the drag must move the crosshair (was ${p0.x}, now ${p1.x})`);
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 3. A bare shell can never receive a mouse report: inert chip, zero frames.
test('a bare shell shows the inert chip and sends zero frames', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: false, shellOnly: true, ready: true, owner: true }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    await enablePad(page);
    const chip = page.locator('#padchip');
    assert.equal(await chip.isVisible(), true, 'an inert pad must say why, not silently no-op');
    assert.match(await chip.innerText(), /has not armed pointer input/, 'the chip must name the arm state');

    const mark = host.messages.length;
    const point = await crossPoint(page);
    await tapAt(page, point.x, point.y);
    await page.waitForTimeout(250);
    assert.deepEqual(inputFrames(host, mark), [], 'a shell stdin must never receive an SGR report');
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 4. Ownership proofs: an owner-backed app clicks without an arm; a leaked report then blocks everything.
test('an unarmed owner app clicks via the owner proof; an echo latches the leak and stops the pad', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: true }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    await enablePad(page);
    const point = await crossPoint(page);
    const cell = await crossCell(page, point);

    // No DECSET has arrived, but the session row is a visible owner with a command: owner proof.
    let mark = host.messages.length;
    await tapAt(page, point.x, point.y);
    let frames = await waitFor(() => {
      const f = inputFrames(host, mark);
      return f.length ? f : null;
    }, 'owner-proof tap report');
    assert.equal(frames.length, 1, `an owner-proof tap must send one frame, got ${JSON.stringify(frames)}`);
    assert.ok(SGR_PAIR.test(frames[0]), `owner-proof report is not a press+release: ${JSON.stringify(frames[0])}`);
    assert.equal(Number(SGR_PAIR.exec(frames[0])[1]), cell.col + 1, 'owner-proof column');

    // The session echoes our own report straight back: nothing consumed it.
    host.sendOutput(SESSION, frames[0]);
    await page.waitForFunction(() => window.__muxMouseGuard.stats().blocked === true, null, { timeout: 4000 });
    assert.equal(await page.evaluate(() => window.__muxMouseGuard.leakBlocked()), true, 'the leak latch must be set');
    assert.match(await page.locator('#padchip').innerText(), /paused/, 'the chip must say pointer input is paused');

    mark = host.messages.length;
    await tapAt(page, point.x, point.y);
    await page.waitForTimeout(300);
    assert.deepEqual(inputFrames(host, mark), [], 'a latched pad must send nothing until a fresh DECSET');
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 4b. The teed-tab case: launched as a plain shell, agent typed in afterwards. hasCommand is false and
// shellOnly is true, and the app never sends a DECSET - but it consumes SGR clicks (the carousel proves
// it). Fresh process truth naming a descendant BELOW the tab's child is the proof that authorises the tap.
test('an unarmed shell-launched agent clicks via process proof, not hasCommand', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    caps: [...HOST_CAPS, 'agentTruth'],
    sessions: [{
      name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24,
      hasCommand: false, shellOnly: true, ready: true, owner: true, kind: 'local-tab', childPid: 500,
      agentStateSource: 'process',
      agentTruth: { procAlive: true, cpuActiveRecent: false, exe: 'claude.exe', agentPid: 8123,
                    checkedUtc: new Date().toISOString() },
    }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    await enablePad(page);
    // The relay derives this from fresh truth + childPid; if it never reached the page the tap below
    // would be inert for the wrong reason, so pin the fact the rule reads.
    const proved = await page.evaluate(() => {
      const s = window._sessions && window._sessions.find(x => x.name === 'pad');
      return s ? { agentUnderShell: s.agentUnderShell, shellOnly: s.shellOnly } : null;
    });
    assert.deepEqual(proved, { agentUnderShell: true, shellOnly: true },
      'the row must carry process proof for a shell-launched agent');

    const point = await crossPoint(page);
    const cell = await crossCell(page, point);
    const mark = host.messages.length;
    await tapAt(page, point.x, point.y);
    const frames = await waitFor(() => {
      const f = inputFrames(host, mark);
      return f.length ? f : null;
    }, 'process-proof tap report');
    assert.equal(frames.length, 1, `a process-proven tap must send one frame, got ${JSON.stringify(frames)}`);
    assert.ok(SGR_PAIR.test(frames[0]), `report is not a press+release: ${JSON.stringify(frames[0])}`);
    assert.equal(Number(SGR_PAIR.exec(frames[0])[1]), cell.col + 1, 'process-proof column');
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 5. Scroll: armed = one wheel report per notch at the crosshair; unarmed = local scrollback only.
test('armed two-finger scroll sends one wheel per notch; unarmed scroll moves the viewport only', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: false }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, ALT + ARMED);
    await page.waitForTimeout(300);
    await enablePad(page);

    const point = await crossPoint(page);
    const cell = await crossCell(page, point);
    const mark = host.messages.length;
    await padEvent(page, 'touchstart', [touch(point.x, point.y, 1), touch(point.x, point.y + 40, 2)]);
    await padEvent(page, 'touchmove', [touch(point.x, point.y + 120, 1), touch(point.x, point.y + 160, 2)]);
    await padEvent(page, 'touchend', []);
    const frames = await waitFor(() => {
      const f = inputFrames(host, mark);
      return f.length ? f : null;
    }, 'wheel report');
    assert.equal(frames.length, 1, `one notch must be one frame, got ${JSON.stringify(frames)}`);
    const m = /^\x1b\[<(64|65);(\d+);(\d+)M$/.exec(frames[0]);
    assert.ok(m, `the scroll is not an SGR wheel report: ${JSON.stringify(frames[0])}`);
    assert.equal(m[1], '64', 'a finger dragged down must scroll up (button 64)');
    assert.equal(Number(m[2]), cell.col + 1, 'the wheel must name the crosshair column');
    assert.equal(Number(m[3]), cell.row - cell.vy + 1, 'the wheel must name the crosshair row');
  } finally {
    await teardown(ctx);
  }
});

// Three fingers are this device's scrollback, ALWAYS - even when the app has taken the mouse. An app that
// asks for the wheel is free to ignore it; without this escape a phone cannot reach rows below the pane
// (or a button at the bottom of the app's screen), and two-finger scrolling would look simply dead.
test('three-finger scroll moves the local viewport even when the app takes the mouse', async t => {
  const lines = Array.from({ length: 200 }, (_, i) => `SCROLL line ${String(i + 1).padStart(3, '0')}`);
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: false, shellOnly: true, ready: true, owner: true }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    // The app takes the mouse (two-finger goes to it as a wheel report) and paints a normal buffer with
    // real scrollback, which is the shape the gateway transcript has.
    host.sendOutput(SESSION, ARMED);
    host.sendOutput(SESSION, lines.join('\r\n') + '\r\n');
    await page.waitForFunction(() => term.buffer.active.baseY > 50, null, { timeout: 4000 });
    await page.evaluate(() => { term.scrollToBottom(); });
    await page.waitForTimeout(200);
    await enablePad(page);
    const vy0 = await page.evaluate(() => term.buffer.active.viewportY);
    const point = await crossPoint(page);
    const mark = host.messages.length;
    await padEvent(page, 'touchstart', [touch(point.x, point.y, 1), touch(point.x, point.y + 20, 2), touch(point.x, point.y + 40, 3)]);
    await padEvent(page, 'touchmove', [touch(point.x, point.y + 120, 1), touch(point.x, point.y + 140, 2), touch(point.x, point.y + 160, 3)]);
    await padEvent(page, 'touchend', []);
    await page.waitForFunction(v0 => term.buffer.active.viewportY < v0, vy0, { timeout: 4000 }).catch(async () => {
      const d = await page.evaluate(() => ({ vy: term.buffer.active.viewportY, base: term.buffer.active.baseY, type: term.buffer.active.type }));
      throw new Error('three-finger local scroll did not move the viewport: ' + JSON.stringify({ vy0, ...d }));
    });
    assert.deepEqual(inputFrames(host, mark), [],
      'the local scrollback gesture must not send the app a wheel report');
  } finally {
    await teardown(ctx);
  }
});

test('unarmed two-finger scroll moves only the local scrollback', async t => {
  const lines = Array.from({ length: 200 }, (_, i) => `SCROLL line ${String(i + 1).padStart(3, '0')}`);
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: false, shellOnly: true, ready: true, owner: true }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    // Paint real output so the mirror HAS scrollback, then pin it live at the bottom.
    host.sendOutput(SESSION, lines.join('\r\n') + '\r\n');
    await page.waitForFunction(() => term.buffer.active.baseY > 50, null, { timeout: 4000 });
    await page.evaluate(() => { term.scrollToBottom(); });
    await page.waitForTimeout(200);
    await enablePad(page);
    const vy0 = await page.evaluate(() => term.buffer.active.viewportY);
    const point = await crossPoint(page);
    const mark = host.messages.length;
    await padEvent(page, 'touchstart', [touch(point.x, point.y, 1), touch(point.x, point.y + 40, 2)]);
    await padEvent(page, 'touchmove', [touch(point.x, point.y + 120, 1), touch(point.x, point.y + 160, 2)]);
    await padEvent(page, 'touchend', []);
    await page.waitForFunction(v0 => term.buffer.active.viewportY < v0, vy0, { timeout: 4000 }).catch(async () => {
      const d = await page.evaluate(() => ({
        vy: term.buffer.active.viewportY, base: term.buffer.active.baseY,
        type: term.buffer.active.type, len: term.buffer.active.length,
      }));
      throw new Error('local scrollback did not move: ' + JSON.stringify({ vy0, ...d }));
    });
    assert.deepEqual(inputFrames(host, mark), [], 'an unarmed scroll must forward nothing');
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 6. Geometry: a panned grid reports the cell under the crosshair, not a stale one; zoom re-maps too.
test('a panned tap reports the visually pointed cell, and zooming re-maps the crosshair', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 200, rows: 50, hasCommand: true, shellOnly: false, ready: true, owner: true }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    await enablePad(page);
    const pan = await page.evaluate(() => {
      const el = document.getElementById('term');
      return { pan: el.classList.contains('pan'), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
    });
    assert.ok(pan.scrollWidth > pan.clientWidth, 'the 200-column grid must overflow the phone pane so panning is real');

    const point = await crossPoint(page);
    let mark = host.messages.length;
    await tapAt(page, point.x, point.y);
    let frames = await waitFor(() => {
      const f = inputFrames(host, mark);
      return f.length ? f : null;
    }, 'pre-pan tap');
    let m = SGR_PAIR.exec(frames[0]);
    assert.ok(m, `pre-pan tap is not an SGR pair: ${JSON.stringify(frames[0])}`);
    const colBefore = Number(m[1]), rowBefore = Number(m[2]);

    // Pan the mirror by ten cells' worth of pixels, then wait for the pane to SETTLE before reading the
    // geometry or tapping. The crosshair does not move, so the cell under it does - and that cell is derived
    // from the settled scrollLeft, not assumed to be colBefore+10 (a fractional pan can really land either).
    await page.evaluate(() => {
      const el = document.getElementById('term');
      const scr = el.querySelector('.xterm-screen').getBoundingClientRect();
      const cellW = scr.width / term.cols;
      el.scrollLeft += 10 * cellW;
    });
    await settleGeom(page);
    const expectPan = await cellUnderPoint(page, point);
    assert.equal(Math.round(expectPan.scrollCells), 10, 'the fixture must actually be a ten-cell pan');
    const panned = await crossCell(page, point);
    mark = host.messages.length;
    await tapAt(page, point.x, point.y);
    frames = await waitFor(() => {
      const f = inputFrames(host, mark);
      return f.length ? f : null;
    }, 'post-pan tap');
    m = SGR_PAIR.exec(frames[0]);
    assert.ok(m, `post-pan tap is not an SGR pair: ${JSON.stringify(frames[0])}`);
    assert.equal(Number(m[1]), expectPan.col + 1, 'the panned tap must name the column whose cell contains the crosshair');
    assert.equal(Number(m[2]), panned.row - panned.vy + 1, 'the panned tap row must track the same mapping');
    assert.equal(expectPan.row, panned.row - panned.vy, 'the derived row must be the cell row under the crosshair');
    assert.equal(Number(m[2]), rowBefore, 'a horizontal pan must not move the row');

    // A font change is a new cell; settle the re-fit, then the next tap must use the NEW geometry rather
    // than a cached pixel mapping - again asserted against the settled cell, exactly.
    await page.evaluate(() => setFont(fontSize + 2));
    await settleGeom(page);
    const expectZoom = await cellUnderPoint(page, point);
    const zoomed = await crossCell(page, point);
    mark = host.messages.length;
    await tapAt(page, point.x, point.y);
    frames = await waitFor(() => {
      const f = inputFrames(host, mark);
      return f.length ? f : null;
    }, 'post-zoom tap');
    m = SGR_PAIR.exec(frames[0]);
    assert.ok(m, `post-zoom tap is not an SGR pair: ${JSON.stringify(frames[0])}`);
    assert.equal(Number(m[1]), expectZoom.col + 1, 'a zoomed tap must report the freshly mapped column');
    assert.equal(Number(m[2]), zoomed.row - zoomed.vy + 1, 'a zoomed tap must report the freshly mapped row');
    assert.equal(expectZoom.row, zoomed.row - zoomed.vy, 'the derived zoomed row must be the cell under the crosshair');
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 7. A grid wider than the pane. The .xterm-screen rect is the WHOLE 138-column grid (828px in the field
// report), most of it outside a 390px phone. The pad must park and clamp the pointer on the VISIBLE
// intersection, or the crosshair sits off-screen and a tap names a column the user cannot see - which is
// the one rule the pad exists to keep.
test('a grid wider than the pane keeps the crosshair and its tap on screen', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 138, rows: 40, hasCommand: true, shellOnly: false, ready: true, owner: true }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  const geom = () => page.evaluate(() => {
    const scr = document.querySelector('#term .xterm-screen').getBoundingClientRect();
    const termR = document.getElementById('term').getBoundingClientRect();
    const cross = document.getElementById('padcross');
    return {
      scr: { left: scr.left, right: scr.right, width: scr.width },
      term: { left: termR.left, right: termR.right, top: termR.top, bottom: termR.bottom },
      cross: { x: parseFloat(cross.style.left), y: parseFloat(cross.style.top) },
      vw: innerWidth, vh: innerHeight, cols: term.cols,
    };
  });
  const inside = (g, x, y) =>
    x >= 0 && x <= g.vw && y >= 0 && y <= g.vh
    && x >= g.term.left && x <= g.term.right && y >= g.term.top && y <= g.term.bottom;
  try {
    await enablePad(page);
    let g = await geom();
    assert.ok(g.scr.width > g.term.right - g.term.left + 20,
      `the fixture must be a grid wider than the pane (screen ${g.scr.width}px, pane ${g.term.right - g.term.left}px)`);
    assert.ok(inside(g, g.cross.x, g.cross.y),
      `the initial crosshair must be on screen and in the pane (cross ${g.cross.x},${g.cross.y}; viewport ${g.vw}x${g.vh}; pane ${JSON.stringify(g.term)})`);

    // Shove the pointer hard right and down: a clamp must stop it at the visible edge, not the grid's.
    await padEvent(page, 'touchstart', [touch(g.cross.x, g.cross.y)]);
    await padEvent(page, 'touchmove', [touch(g.cross.x + 400, g.cross.y + 400)]);
    await padEvent(page, 'touchend', []);
    await page.waitForTimeout(100);
    g = await geom();
    assert.ok(inside(g, g.cross.x, g.cross.y),
      `after a hard drag the crosshair must stay on screen and in the pane (cross ${g.cross.x},${g.cross.y})`);

    // A tap at that extreme must name a cell whose own client x is inside the pane and the viewport.
    const mark = host.messages.length;
    await tapAt(page, g.cross.x, g.cross.y);
    const frames = await waitFor(() => {
      const f = inputFrames(host, mark);
      return f.length ? f : null;
    }, 'extreme tap report');
    const m = SGR_PAIR.exec(frames[0]);
    assert.ok(m, `extreme tap is not an SGR pair: ${JSON.stringify(frames[0])}`);
    const cell = await page.evaluate(col1 => {
      const scr = document.querySelector('#term .xterm-screen').getBoundingClientRect();
      const termR = document.getElementById('term').getBoundingClientRect();
      const cellW = scr.width / term.cols;
      const x = scr.left + (col1 - 1) * cellW;
      return { x, right: x + cellW, termLeft: termR.left, termRight: termR.right, vw: innerWidth };
    }, Number(m[1]));
    assert.ok(cell.x >= cell.termLeft - 1 && cell.right <= cell.termRight + 1,
      `the tapped cell must be inside the pane (cell ${cell.x}-${cell.right}, pane ${cell.termLeft}-${cell.termRight})`);
    assert.ok(cell.x >= 0 && cell.x <= cell.vw,
      `the tapped cell must be inside the viewport (cell left ${cell.x}, viewport ${cell.vw})`);
  } finally {
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------------
// 8. Offline: the pad is local state, so the exit works with the socket gone.
test('the pad exits while the relay socket is down', async t => {
  const ctx = await boot(t, {
    session: SESSION,
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: false, shellOnly: true, ready: true, owner: true }],
  });
  if (!ctx) return;
  const { page } = ctx;
  try {
    await enablePad(page);
    await page.evaluate(() => { try { ws && ws.close(); } catch (e) {} });
    await page.waitForTimeout(200);
    await page.click('#padexit');
    await page.waitForFunction(() => !document.getElementById('app').classList.contains('padmode'));
    assert.equal(await page.locator('#padui').isHidden(), true, 'the pad surface must close without a socket');
  } finally {
    await teardown(ctx);
  }
});
