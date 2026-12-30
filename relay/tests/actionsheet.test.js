'use strict';
// T9: the ONE keyboard sheet. Typing, the key grid, local scrolling and the mouse pad used to live in five
// different places (quickkeys strip, Keys view, keybar, compose dialog, pad). They are now four sections of
// one popup, opened from one pinned bar button. This file asserts the STATE MODEL and the BYTES:
//   sheet ∈ {closed, open(section)}; pointer ∈ {off,on}; keyboard ∈ {closed,up}
//   * pointer and sheet are mutually exclusive, and the pad hands back to the sheet;
//   * Type raises the soft keyboard; Keys/Scroll/Pointer leave it closed; closing closes it;
//   * opening or switching sends ZERO input frames, and the terminal refits ONCE per open, never per switch;
//   * every key leaves through the signed seam with exactly the terminal bytes;
//   * local scroll sends nothing; the wheel is opt-in and only when the app armed the mouse;
//   * Escape while typing goes to the app and never doubles as close;
//   * keyboard-up frees the key area and never changes the column count.
const test = require('node:test');
const assert = require('node:assert/strict');
const { RelayHarness, freePort, launchBrowser, waitFor } = require('./harness');

const INSTALL = 'npm install --save-dev playwright --package-lock=false\nnpx playwright install chromium';
const TEST_TIMEOUT_MS = 15000;
const SESSION = 'sheet';
const ARMED = '\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h';
const ALT = '\x1b[?1049h';

let browser = null, browserError = null;
test.before(async () => { try { browser = await launchBrowser(); } catch (e) { browserError = e; } });
test.after(async () => { if (browser) await browser.close(); });

async function boot(t, opts = {}) {
  if (!browser) { t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`); return null; }
  const harness = new RelayHarness();
  harness.fixedPort = await freePort();
  harness.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${harness.fixedPort}`;
  await harness.start();
  const sessions = opts.sessions || [
    { name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: false, shellOnly: true, ready: true, owner: true },
    { name: 'other', alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: false, shellOnly: true, ready: true, owner: true },
  ];
  const host = await harness.connectHost(sessions);
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US',
  });
  context.setDefaultTimeout(TEST_TIMEOUT_MS);
  // Record every frame the page puts on its socket: a 'v' is a grid-size report, which is the resize.
  await context.addInitScript(() => {
    window.__out = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) { try { window.__out.push(String(d)); } catch (e) {} return send.call(this, d); };
  });
  const page = await context.newPage();
  t.after(async () => { try { await context.close(); } catch (e) {} try { host.close(); } catch (e) {} try { await harness.stop(); } catch (e) {} });
  await page.goto(`http://127.0.0.1:${harness.fixedPort}/?s=${SESSION}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(s => window._sessions && window._sessions.some(x => x.name === s), SESSION);
  await page.evaluate(s => connect(s), SESSION);
  await waitFor(() => host.messages.some(m => m.t === 'sb' && m.s === SESSION), 'scrollback request');
  host.sendScrollback(SESSION, 'boot\n');
  await waitFor(async () => {
    const text = await page.locator('#status').innerText();
    return text.includes(SESSION) && text.includes('live') ? text : null;
  }, 'live terminal status');
  await page.waitForFunction(() => !!document.querySelector('#term .xterm-helper-textarea'));
  await page.waitForTimeout(700);
  return { harness, host, context, page };
}

const bytes = m => Buffer.from(String(m.d || ''), 'base64').toString('latin1');
const inputFrames = (host, mark) => host.messages.slice(mark).filter(m => m && m.t === 'i').map(bytes);
const inputSince = (host, mark) => inputFrames(host, mark).join('');
const viewFrames = page => page.evaluate(() => window.__out.filter(s => s[0] === 'v'));
const sheetOpen = page => page.evaluate(() => document.getElementById('app').classList.contains('sheet-open'));
const sheetVisible = page => page.evaluate(() => !document.getElementById('actionsheet').hidden);
const section = page => page.evaluate(() => document.getElementById('actionsheet').dataset.section || '');
const helperFocused = page => page.evaluate(() =>
  !!(document.activeElement && document.activeElement.classList.contains('xterm-helper-textarea')));
const textFocused = page => page.evaluate(() =>
  !!(document.activeElement && document.activeElement.id === 'sheettext'));

async function openSheet(page) {
  await page.locator('#sheetbtn').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  await page.waitForTimeout(450);   // one refit settles
}
async function go(page, name) {
  await page.locator(`[data-sheet="${name}"]`).click();
  await page.waitForFunction(s => document.getElementById('actionsheet').dataset.section === s, name);
  await page.waitForTimeout(120);
}

// ---------------------------------------------------------------------------------------------------
// 1. The state model. One popup, section switching is free, pointer and sheet never coexist.
test('one popup: open/switch/close, pointer exclusivity, and zero bytes on open or switch', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page, host } = ctx;
  try {
    assert.equal(await sheetOpen(page), false, 'the sheet starts closed');
    let mark = host.messages.length;

    await openSheet(page);
    assert.equal(await sheetVisible(page), true, 'opening shows the sheet');
    assert.equal(await section(page), 'type', 'the sheet opens on the remembered/default section');
    assert.equal(await textFocused(page), true, 'Type is an explicit invitation to type: the composer has focus');

    for (const name of ['keys', 'scroll', 'pointer', 'type']) {
      await page.locator(`[data-sheet="${name}"]`).click();
      await page.waitForFunction(s => document.getElementById('actionsheet').dataset.section === s, name);
    }
    assert.deepEqual(inputFrames(host, mark), [], 'opening or switching sections must send zero input frames');

    // Keyboard policy: Type raises it, the command sections put it away. (Entering a section that is
    // ALREADY active is click-focus on the tab itself - that is the browser's, not the sheet's, so the
    // focus assertion is made after a REAL transition into Type.)
    await go(page, 'keys');
    await go(page, 'type');
    assert.equal(await textFocused(page), true, 'Type focuses the composer (the soft keyboard)');
    for (const name of ['keys', 'scroll', 'pointer']) {
      await go(page, name);
      assert.equal(await textFocused(page), false, `${name} must not leave the composer focused`);
      assert.equal(await helperFocused(page), false, `${name} must not focus the terminal textarea`);
    }

    // Pointer hands the screen to the pad; sheet and pad are mutually exclusive.
    await go(page, 'pointer');
    await page.locator('#sheetpointergo').click();
    await page.waitForFunction(() => document.getElementById('app').classList.contains('padmode'));
    assert.equal(await page.evaluate(() => document.getElementById('app').classList.contains('sheet-open')), false,
      'the sheet must leave when the pad takes the screen');
    assert.equal(await page.evaluate(() => document.getElementById('actionsheet').hidden), true,
      'the sheet is not merely behind the pad - it is closed');

    // The pad's keyboard chip returns to the same sheet, and the pad leaves.
    await page.locator('#padkb').click();
    await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
    assert.equal(await page.evaluate(() => document.getElementById('app').classList.contains('padmode')), false,
      'returning to the sheet must turn the pad off (one popup ever)');
    assert.equal(await section(page), 'pointer', 'the pad hands back to the Pointer section');

    // Closing closes the keyboard too.
    await go(page, 'type');
    assert.equal(await textFocused(page), true);
    await page.locator('#sheetclose').click();
    await page.waitForFunction(() => document.getElementById('actionsheet').hidden);
    assert.equal(await textFocused(page), false, 'closing the sheet must close the soft keyboard');

    // The pinned button toggles.
    await page.locator('#sheetbtn').click();
    await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
    await page.locator('#sheetbtn').click();
    await page.waitForFunction(() => document.getElementById('actionsheet').hidden);

    // A hardware Escape, when nothing is editable, is a plain way out.
    await openSheet(page);
    await go(page, 'keys');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.getElementById('actionsheet').hidden);

    // A view switch and a session switch both drop the sheet.
    await openSheet(page);
    await page.evaluate(() => setMobileView('threads'));
    await page.waitForFunction(() => document.getElementById('actionsheet').hidden);
    await page.evaluate(() => setMobileView('terminal'));
    await openSheet(page);
    await page.evaluate(() => connect('other'));
    await page.waitForFunction(() => document.getElementById('actionsheet').hidden);
    await page.waitForTimeout(150);
    assert.deepEqual(inputFrames(host, mark), [], 'state traffic alone must never write into a session');
  } finally { /* boot registers teardown */ }
});

// ---------------------------------------------------------------------------------------------------
// 2. One refit per OPEN, never per section switch or key press, and every key's exact bytes.
test('one refit per open; section switches and key presses resize nothing; keys send exact bytes', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page, host } = ctx;
  try {
    const geom = () => page.evaluate(() => {
      const r = s => { const b = document.querySelector(s).getBoundingClientRect(); return [Math.round(b.top), Math.round(b.height)]; };
      return { term: r('#term'), sheet: r('#actionsheet'), app: Math.round(document.querySelector('#app').getBoundingClientRect().height) };
    });
    const before = await geom();
    const vBefore = (await viewFrames(page)).length;

    await openSheet(page);
    // ONE refit per OPEN: both of the open's timers go through the same size gate, so a settle that agrees
    // sends nothing extra. (Section switches are asserted below with no further frames at all.)
    const vOpen = await viewFrames(page);
    assert.equal(vOpen.length - vBefore, 1, `opening must refit exactly once (one 'v' frame), got ${vOpen.length - vBefore}`);
    const open = await geom();
    assert.ok(open.term[1] < before.term[1], 'the sheet must take its room from the terminal, not cover it');

    await go(page, 'keys');
    const keysGeom = await geom();
    assert.deepEqual(keysGeom, open, 'switching to Keys must not move anything');

    const cases = [
      ['Esc', () => page.locator('#actionsheet .shpanel.active .key.core', { hasText: /^Esc$/ }).first(), '\x1b'],
      ['Tab', () => page.locator('#actionsheet .shpanel.active .key.core', { hasText: /^Tab$/ }).first(), '\t'],
      ['Shift-Tab', () => page.locator('#actionsheet .shpanel.active .key.core', { hasText: /⇧Tab/ }).first(), '\x1b[Z'],
      ['Enter', () => page.locator('#actionsheet .shpanel.active .key.core', { hasText: /⏎/ }).first(), '\r'],
      ['Up', () => page.locator('#actionsheet .shpanel.active .key.core', { hasText: /↑/ }).first(), '\x1b[A'],
      ['Down', () => page.locator('#actionsheet .shpanel.active .key.core', { hasText: /↓/ }).first(), '\x1b[B'],
      ['Left', () => page.locator('#actionsheet .shpanel.active .key.core', { hasText: /←/ }).first(), '\x1b[D'],
      ['Right', () => page.locator('#actionsheet .shpanel.active .key.core', { hasText: /→/ }).first(), '\x1b[C'],
      ['Ctrl-C', () => page.locator('#actionsheet .shpanel.active .key', { hasText: /^\^C$/ }).first(), '\x03'],
    ];
    for (const [label, loc, want] of cases) {
      const mark = host.messages.length;
      await loc().tap();
      await page.waitForTimeout(150);
      assert.equal(inputSince(host, mark), want, `${label}: got ${JSON.stringify(inputSince(host, mark))}, want ${JSON.stringify(want)}`);
      assert.deepEqual(await geom(), open, `${label} moved the layout`);
    }
    // Sticky Ctrl combines with the next key once, then is spent.
    let mark = host.messages.length;
    await page.locator('#actionsheet .shpanel.active .key.mod-ctrl').tap();
    await page.locator('#actionsheet .shpanel.active .key.core', { hasText: /↑/ }).first().tap();
    await page.waitForTimeout(150);
    assert.equal(inputSince(host, mark), '\x1b[1;5A', 'Ctrl+Up');
    mark = host.messages.length;
    await page.locator('#actionsheet .shpanel.active .key.core', { hasText: /↑/ }).first().tap();
    await page.waitForTimeout(150);
    assert.equal(inputSince(host, mark), '\x1b[A', 'the modifier must not stick');

    // A burst of Esc must all arrive.
    mark = host.messages.length;
    for (let i = 0; i < 4; i++) await page.locator('#actionsheet .shpanel.active .key.core', { hasText: /^Esc$/ }).first().tap();
    await page.waitForTimeout(250);
    assert.equal(inputSince(host, mark), '\x1b'.repeat(4), 'four Esc taps');

    // A real SECTION SWITCH must still add no size report. (Proven by the explicit switch + wait below.)
    await go(page, 'keys');
    await go(page, 'scroll');
    assert.equal((await viewFrames(page)).length, vOpen.length, 'section switches must send no size report');
    // Switching modes and pressing keys never adds a resize report. (Back on the Keys section first.)
    await go(page, 'keys');
    const vAfterKeys = (await viewFrames(page)).length;
    for (const label of ['nav', 'Fn', '{ }', '^']) { await page.locator('#actionsheet .shpanel.active .kmode', { hasText: label }).tap(); await page.waitForTimeout(200); }
    assert.equal((await viewFrames(page)).length, vAfterKeys, 'section/key traffic must send no further size reports');
    assert.deepEqual(await geom(), open, 'mode switching must not move the layout');
  } finally { /* boot registers teardown */ }
});

// ---------------------------------------------------------------------------------------------------
// 3. Type: compose then send through the paste seam; Escape while typing goes to the APP.
test('Type sends the composed text (with and without Enter) and Escape goes to the app, not the close', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page, host } = ctx;
  try {
    await openSheet(page);   // opens on Type
    assert.equal(await section(page), 'type');

    let mark = host.messages.length;
    await page.locator('#sheettext').fill('hello world');
    await page.locator('#sheetsendenter').click();
    const got = await waitFor(() => { const s = inputSince(host, mark); return s.includes('\r') ? s : null; }, 'composed send');
    assert.equal(got, 'hello world\r', 'Send+Enter must paste the text then send Enter');
    assert.equal(await page.evaluate(() => document.getElementById('sheettext').value), '', 'the composer clears after a send');

    mark = host.messages.length;
    await page.locator('#sheettext').fill('plain');
    await page.locator('#sheetsend').click();
    const only = await waitFor(() => { const s = inputSince(host, mark); return s.includes('plain') ? s : null; }, 'send without enter');
    assert.equal(only, 'plain', 'Send must not append Enter');

    // Escape while typing is the app's key - and the sheet stays open.
    mark = host.messages.length;
    await page.locator('#sheettext').focus();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    assert.equal(inputSince(host, mark), '\x1b', 'Escape while typing must reach the app as ONE ESC byte');
    assert.equal(await sheetOpen(page), true, 'Escape while typing must never double as close');

    // Shift+Enter is a newline in the composer.
    await page.locator('#sheettext').fill('');
    await page.locator('#sheettext').focus();
    await page.keyboard.type('a');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('b');
    assert.equal(await page.evaluate(() => document.getElementById('sheettext').value), 'a\nb', 'Shift+Enter inserts a newline');
  } finally { /* boot registers teardown */ }
});

// ---------------------------------------------------------------------------------------------------
// 4. Scroll: local scrollback only by default; the wheel is an explicit opt-in and only when armed.
test('scroll drives this device; the wheel is opt-in and only reaches an armed app', async t => {
  const lines = Array.from({ length: 200 }, (_, i) => `SCROLL line ${String(i + 1).padStart(3, '0')}`);
  const ctx = await boot(t, {
    sessions: [{ name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 24, hasCommand: true, shellOnly: false, ready: true, owner: true }],
  });
  if (!ctx) return;
  const { page, host } = ctx;
  try {
    host.sendOutput(SESSION, lines.join('\r\n') + '\r\n');
    await page.waitForFunction(() => term.buffer.active.baseY > 50, null, { timeout: 4000 });
    await page.evaluate(() => term.scrollToBottom());
    await page.waitForTimeout(200);
    await openSheet(page);
    await go(page, 'scroll');
    const vy0 = await page.evaluate(() => term.buffer.active.viewportY);
    let mark = host.messages.length;
    await page.locator('#actionsheet [data-scroll="up"]').tap();
    await page.waitForFunction(v => term.buffer.active.viewportY < v, vy0, { timeout: 3000 });
    assert.deepEqual(inputFrames(host, mark), [], 'a local scroll must send nothing');
    await page.locator('#actionsheet [data-scroll="bottom"]').tap();
    await page.waitForFunction(v => term.buffer.active.viewportY >= v, vy0, { timeout: 3000 });

    // Armed app + the opt-in box = one wheel report at the pointer.
    host.sendOutput(SESSION, ALT + ARMED);
    await page.waitForTimeout(300);
    await page.locator('#sheetwheel').check();
    mark = host.messages.length;
    await page.locator('#actionsheet [data-scroll="up"]').tap();
    const frames = await waitFor(() => { const f = inputFrames(host, mark); return f.length ? f : null; }, 'wheel report');
    assert.equal(frames.length, 1, `one scroll action must be one frame, got ${JSON.stringify(frames)}`);
    assert.match(frames[0], /^\x1b\[<64;\d+;\d+M$/, `the opt-in scroll must be an SGR wheel-up at a cell: ${JSON.stringify(frames[0])}`);

    // Unarmed app: even ticked, nothing can reach its stdin.
    host.sendOutput(SESSION, '\x1b[?1000l\x1b[?1002l\x1b[?1003l');
    await page.waitForTimeout(300);
    mark = host.messages.length;
    await page.locator('#actionsheet [data-scroll="down"]').tap();
    await page.waitForTimeout(250);
    assert.deepEqual(inputFrames(host, mark), [], 'an unarmed app must never receive a wheel report');
  } finally { /* boot registers teardown */ }
});

// ---------------------------------------------------------------------------------------------------
// 5. Keyboard-up: the sheet loses its key rows, the terminal gains exactly that, columns unchanged.
test('keyboard-up frees exactly the key area and never changes the column count', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  try {
    await openSheet(page);
    await go(page, 'keys');
    const before = await page.evaluate(() => {
      // The key area is everything the keyboard-up rule hides: the grabber, the section header and the key
      // grid. Measure that whole block against the sheet, so the assertion is about the room it promises.
      const sheet = document.getElementById('actionsheet');
      const parts = [...sheet.querySelectorAll('#sheetgrab, .sheet-head, .shkeys')]
        .filter(el => el.closest('.shpanel.active') || !el.closest('.shpanel'));
      const keyH = parts.reduce((n, el) => n + el.getBoundingClientRect().height, 0);
      return {
        termH: document.getElementById('term').getBoundingClientRect().height,
        sheetH: sheet.getBoundingClientRect().height,
        keyH, cols: term.cols,
      };
    });
    assert.ok(before.keyH > 0, 'the Keys section must show its chrome and key grid with the keyboard closed');

    // The soft keyboard is a real visualViewport inset on a phone; headless Chromium has none, so apply the
    // class applyViewport() sets from that inset. The LAYOUT response is what this asserts.
    await page.evaluate(() => document.documentElement.classList.add('kb-open'));
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const after = await page.evaluate(() => ({
      termH: document.getElementById('term').getBoundingClientRect().height,
      sheetH: document.getElementById('actionsheet').getBoundingClientRect().height,
      cols: term.cols,
    }));
    assert.equal(after.cols, before.cols, 'the keyboard must never change the column count');
    assert.ok(after.sheetH < before.sheetH, 'the sheet must collapse while typing');
    const freed = after.termH - before.termH, lost = before.sheetH - after.sheetH;
    assert.ok(Math.abs(freed - lost) <= 2,
      `the freed height must be exactly what the sheet gave up (term +${freed.toFixed(1)}px, sheet -${lost.toFixed(1)}px)`);
    // The sheet collapses past its own key chrome: with the keyboard up it is the composer row alone. So the
    // terminal must gain MORE than the key block, and the key grid must be gone from the layout.
    assert.ok(freed > before.keyH - 2,
      `the terminal must gain at least the key chrome it hid (+${freed.toFixed(1)}px, key block ${before.keyH.toFixed(1)}px)`);
    assert.equal(await page.evaluate(() => { const g = document.querySelector('#actionsheet .shpanel.active .shkeys'); return !g || g.getBoundingClientRect().height === 0; }), true,
      'the key grid must leave the layout while typing');

    await page.evaluate(() => document.documentElement.classList.remove('kb-open'));
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const restored = await page.evaluate(() => ({
      termH: document.getElementById('term').getBoundingClientRect().height,
      cols: term.cols,
    }));
    assert.ok(Math.abs(restored.termH - before.termH) <= 2, 'dropping the keyboard must give the room back');
    assert.equal(restored.cols, before.cols, 'columns still unchanged');
  } finally { /* boot registers teardown */ }
});

// ---------------------------------------------------------------------------------------------------
// 5. The Type composer is a real iOS-safe text field. Tapping it on a phone under 16px font-size makes
// iOS Safari auto-zoom the page; that visualViewport change re-enters applyViewport while the keyboard is
// presenting, and the keyboard flashes open and closed (live report: "the prompt bar opens the keyboard
// and instantly closes it"). The helper textarea and the composer already carry this rule; the sheet's
// composer shipped with an invalid font shorthand that fell back to 13.3px monospace.
test('the Type prompt bar is at least 16px so iOS does not auto-zoom the page', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await openSheet(page);
  await go(page, 'type');
  const size = await page.evaluate(() =>
    parseFloat(getComputedStyle(document.getElementById('sheettext')).fontSize));
  assert.ok(size >= 16,
    `the prompt bar must be at least 16px to avoid iOS auto-zoom, got ${size}`);
});

// iOS Safari only raises the soft keyboard for a focus() that runs INSIDE the user gesture. A timer after
// the click drops the activation, leaving the field focused without a keyboard - the next tap then races
// the keyboard open/shut. This asserts the focus is already on #sheettext by the time the click dispatch
// reaches a listener registered after the sheet's own (i.e. synchronously, before any timer could fire).
test('switching to Type focuses the prompt bar synchronously inside the click', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await openSheet(page);
  await go(page, 'keys');
  await page.evaluate(() => {
    window.__focusAfterTypeClick = null;
    const sh = document.getElementById('actionsheet');
    sh.addEventListener('click', () => {
      const a = document.activeElement;
      window.__focusAfterTypeClick = a && a.id || '';
    }, { once: true });
  });
  await page.locator('[data-sheet="type"]').click();
  await page.waitForFunction(() => document.getElementById('actionsheet').dataset.section === 'type');
  assert.equal(await page.evaluate(() => window.__focusAfterTypeClick), 'sheettext',
    'the Type activation must focus #sheettext synchronously in the click (iOS needs the gesture)');
});

// The sheet can also be opened ON Type from closed (the pinned button, with mux_sheet_section saved as
// type). The same in-gesture guarantee must hold there: a bubble listener on document runs in the click
// dispatch right after the button's own handler, before any timer could fire.
test('opening the sheet on Type focuses the prompt bar synchronously inside the click', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await page.evaluate(() => {
    LS.set('mux_sheet_section', 'type');
    window.__focusAfterOpen = null;
    document.addEventListener('click', () => {
      const a = document.activeElement;
      window.__focusAfterOpen = a && a.id || '';
    }, { once: true });
  });
  await page.locator('#sheetbtn').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  assert.equal(await page.evaluate(() => window.__focusAfterOpen), 'sheettext',
    'opening the sheet on Type must focus #sheettext synchronously in the click (iOS needs the gesture)');
});

// ---------------------------------------------------------------------------------------------------
// 6. The iOS keyboard on a PANNED visual viewport. When the keyboard rises for a field near the bottom -
// the sheet's prompt bar sits at the very bottom of the page - Safari also pans the visual viewport down
// (offsetTop > 0) to reveal the field. The keyboard inset is the HEIGHT the visual viewport loses;
// counting the pan inside the inset made height + offsetTop come back to ~innerHeight, so kb-open never
// engaged while the prompt bar was being revealed, and the shell (sized at layout y = 0) slid out of the
// visible window together with the focused textarea. Live report: the keyboard opens and immediately
// closes. Chromium headless has no soft keyboard, so these tests stub the real visualViewport's metrics and
// dispatch its own 'resize' event through the page's real handler.
async function iosKeyboard(page, step) {
  await page.evaluate(({ innerHeight, height, offsetTop }) => {
    const vv = window.visualViewport;
    if (!window.__kbSpy) {
      window.__kbSpy = { scrolls: [] };
      window.scrollTo = function (...a) { window.__kbSpy.scrolls.push(a); };
    }
    Object.defineProperty(vv, 'height', { value: height, configurable: true });
    Object.defineProperty(vv, 'offsetTop', { value: offsetTop, configurable: true });
    Object.defineProperty(vv, 'scale', { value: 1, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: innerHeight, configurable: true });
    vv.dispatchEvent(new Event('resize'));
  }, step);
}

test('a rising, panned keyboard keeps kb-open on and the Type prompt bar focused and in view', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  try {
    await page.locator('#sheetbtn').click();
    await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'sheettext',
      'the sheet opens on Type with the prompt bar focused');

    // The keyboard rises in steps; at each step the visual viewport shrinks AND Safari pans it down to
    // reveal the low prompt bar (height + offsetTop never equals a plain inset).
    for (const step of [
      { innerHeight: 844, height: 760, offsetTop: 20 },   // 84px loss: under the 140px keyboard threshold
      { innerHeight: 844, height: 650, offsetTop: 120 },  // 194px loss: keyboard, even with the pan
      { innerHeight: 844, height: 560, offsetTop: 200 },  // 284px
      { innerHeight: 844, height: 504, offsetTop: 230 },  // 340px, settled
    ]) {
      await iosKeyboard(page, step);
      await page.waitForTimeout(40);
    }
    await page.waitForTimeout(520);   // past the open's 60ms/360ms refits and the rAF re-anchor
    const st = await page.evaluate(() => {
      const t = document.getElementById('sheettext');
      const r = t.getBoundingClientRect();
      return {
        focused: document.activeElement === t,
        kbOpen: document.documentElement.classList.contains('kb-open'),
        appH: document.getElementById('app').style.height,
        rect: { top: Math.round(r.top), bottom: Math.round(r.bottom) },
        scrolls: (window.__kbSpy && window.__kbSpy.scrolls) || [],
      };
    });
    assert.equal(st.focused, true, 'the prompt bar must keep focus through the keyboard viewport change');
    assert.equal(st.kbOpen, true, 'the keyboard inset is the visual viewport HEIGHT LOSS; a pan must not cancel it');
    assert.equal(st.appH, '504px', 'the shell takes the visible height');
    assert.ok(st.rect.top >= 0 && st.rect.bottom <= 504 + 1,
      `the prompt bar must stay inside the visible viewport (504px), got ${JSON.stringify(st.rect)}`);
    assert.ok(st.scrolls.some(a => a[0] === 0 && a[1] === 0),
      'a panned visual viewport must be re-anchored to the top with window.scrollTo(0,0)');

    // Typing reaches the prompt: keys land in the focused prompt bar, not the terminal.
    await page.keyboard.type('hi there');
    assert.equal(await page.evaluate(() => document.getElementById('sheettext').value), 'hi there',
      'typing must reach the focused prompt bar');

    // Dismissing the keyboard restores the shell and drops kb-open without stealing focus.
    await iosKeyboard(page, { innerHeight: 844, height: 844, offsetTop: 0 });
    await page.waitForTimeout(120);
    const after = await page.evaluate(() => ({
      kbOpen: document.documentElement.classList.contains('kb-open'),
      appH: document.getElementById('app').style.height,
      header: document.querySelector('#actionsheet .sheet-head').getBoundingClientRect().height,
      focused: document.activeElement && document.activeElement.id,
    }));
    assert.equal(after.kbOpen, false, 'dismissing the keyboard drops kb-open');
    assert.equal(after.appH, '844px', 'dismissing the keyboard restores the shell height');
    assert.ok(after.header > 0, 'the sheet header returns when the keyboard is gone');
    assert.equal(after.focused, 'sheettext', 'dismissing the keyboard does not steal focus from the prompt bar');
  } finally { /* boot registers teardown */ }
});

test('tapping the prompt bar directly and a panning keyboard keeps it focused without kb-open flapping', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  try {
    await openSheet(page);
    await page.evaluate(() => document.getElementById('sheettext').blur());
    assert.equal(await page.evaluate(() => document.activeElement === document.getElementById('sheettext')), false);
    await page.locator('#sheettext').tap();
    assert.equal(await page.evaluate(() => document.activeElement === document.getElementById('sheettext')), true,
      'a direct tap focuses the prompt bar');
    // Keyboard present + panning; kb-open must never flap off once the height loss passes the threshold.
    const seen = [];
    for (const step of [
      { innerHeight: 844, height: 700, offsetTop: 60 },   // 144px loss
      { innerHeight: 844, height: 600, offsetTop: 160 },  // 244px
      { innerHeight: 844, height: 504, offsetTop: 260 },  // 340px
    ]) {
      await iosKeyboard(page, step);
      await page.waitForTimeout(60);
      seen.push(await page.evaluate(() => ({
        kbOpen: document.documentElement.classList.contains('kb-open'),
        focused: document.activeElement === document.getElementById('sheettext'),
      })));
    }
    for (let i = 0; i < seen.length; i++) {
      assert.equal(seen[i].kbOpen, true, `step ${i}: the keyboard must read as open once the height loss exceeds 140px`);
      assert.equal(seen[i].focused, true, `step ${i}: focus must not be stolen during keyboard presentation`);
    }
  } finally { /* boot registers teardown */ }
});
