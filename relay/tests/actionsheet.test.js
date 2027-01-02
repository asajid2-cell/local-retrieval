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
const CLOCK_START_MS = Date.parse('2027-01-02T00:00:00.000Z');
const CLOCK_PAUSE_MS = Date.parse('2027-01-02T00:00:05.000Z');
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
  if (opts.installClock) await page.clock.install({ time: new Date(CLOCK_START_MS) });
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

    // A hardware Escape on the Keys section is the APP'S key (HAR-54): one ESC byte to the session and the
    // sheet stays open - the Keys surface IS the session's keyboard. On the other sections (Scroll, Pointer)
    // a hardware Escape outside an editable field stays a plain way out of the sheet.
    await openSheet(page);
    await go(page, 'keys');
    // Everything since the first mark - section switches, the pointer handoff, the pad keyboard chip, the
    // close button, the pinned toggle and this open on Keys - wrote ZERO input bytes.
    assert.deepEqual(inputFrames(host, mark), [],
      'pointer handoff, pad keyboard chip, close, the pinned toggle and opening on Keys must write zero input frames');
    const mEsc = host.messages.length;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    assert.equal(inputSince(host, mEsc), '\x1b', 'hardware Escape on the Keys section must reach the app as ONE ESC byte');
    assert.equal(await page.evaluate(() => document.getElementById('actionsheet').hidden), false,
      'Escape on Keys must never double as close');
    // The Scroll-section hardware Escape (an ordinary way out) must write ZERO input bytes: mark it here.
    const markTraffic = host.messages.length;
    await go(page, 'scroll');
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
    assert.deepEqual(inputFrames(host, markTraffic), [], 'state traffic alone must never write into a session');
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

// The sheet can also be opened ON Type from closed (the pinned keyboard button always opens Type). The
// same in-gesture guarantee must hold there: a bubble listener on document runs in the click dispatch
// right after the button's own handler, before any timer could fire.
test('opening the sheet on Type focuses the prompt bar synchronously inside the click', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await page.evaluate(() => {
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
// 6. The iOS keyboard on a PANNED visual viewport (HAR-53). When the keyboard rises for a field near the
// bottom - the sheet's prompt bar sits at the very bottom of the page - Safari also pans the visual
// viewport down (offsetTop > 0) to reveal the field. The keyboard inset is the HEIGHT the visual viewport
// loses; counting the pan inside the inset made height + offsetTop come back to ~innerHeight, so kb-open
// never engaged while the prompt bar was being revealed, and the shell (sized at layout y = 0) slid out of
// the visible window together with the focused textarea. The page then re-anchors the panned, unzoomed
// visual viewport to the top with window.scrollTo(0, 0), scoped to the focused Type prompt bar with the
// keyboard up, coalesced, and bounded per keyboard presentation. Chromium has no soft keyboard and its
// scrollTo does not move the visual viewport, so the stub below IS the metre AND the reset: the spied
// scrollTo(0,0) sets the simulated offsetTop back to 0 and fires the visualViewport 'scroll' Safari fires
// when only the pan changes, unless a test asks for a reset that fails (failReset).
async function setKbSpy(page, opts = {}) {
  await page.evaluate(o => {
    window.__kbSpy = window.__kbSpy || { scrolls: [], installed: false };
    window.__kbSpy.failReset = !!o.failReset;
    if (!window.__kbSpy.installed) {
      window.__kbSpy.installed = true;
      window.scrollTo = function (...a) {
        window.__kbSpy.scrolls.push(a);
        if (!window.__kbSpy.failReset && a[0] === 0 && a[1] === 0) {
          const vv = window.visualViewport;
          const restoreInner = window.__kbSpy.restoreInner;
          const restoreScrollY = window.__kbSpy.restoreScrollY;
          if ((vv.offsetTop || 0) !== 0 || (restoreScrollY !== undefined && (window.scrollY || 0) !== restoreScrollY)) {
            if ((vv.offsetTop || 0) !== 0) Object.defineProperty(vv, 'offsetTop', { value: 0, configurable: true });
            // iOS 26.5 also shrinks innerHeight by the pan itself (699 -> 446) and restores it when the
            // pan goes away. A test that replays that geometry asks the stub to restore it the same way
            // Safari does (the reset arrives as visualViewport 'scroll', with no 'resize' event).
            if (restoreInner !== undefined && window.innerHeight !== restoreInner)
              Object.defineProperty(window, 'innerHeight', { value: restoreInner, configurable: true });
            if (restoreScrollY !== undefined && (window.scrollY || 0) !== restoreScrollY)
              Object.defineProperty(window, 'scrollY', { value: restoreScrollY, configurable: true });
            vv.dispatchEvent(new Event('scroll'));   // the visible window is back at the top
          }
        }
      };
    }
  }, { failReset: !!opts.failReset });
}
async function setViewport(page, step) {
  await page.evaluate(({ innerWidth, innerHeight, height, offsetTop, scale, scrollY, clientHeight }) => {
    const vv = window.visualViewport;
    if (innerWidth !== undefined) Object.defineProperty(window, 'innerWidth', { value: innerWidth, configurable: true });
    Object.defineProperty(vv, 'height', { value: height, configurable: true });
    Object.defineProperty(vv, 'offsetTop', { value: offsetTop, configurable: true });
    Object.defineProperty(vv, 'scale', { value: scale === undefined ? 1 : scale, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: innerHeight, configurable: true });
    if (scrollY !== undefined) Object.defineProperty(window, 'scrollY', { value: scrollY, configurable: true });
    if (clientHeight !== undefined) Object.defineProperty(document.documentElement, 'clientHeight', { value: clientHeight, configurable: true });
    vv.dispatchEvent(new Event('resize'));
  }, { innerWidth: step.innerWidth, innerHeight: step.innerHeight, height: step.height, offsetTop: step.offsetTop, scale: step.scale, scrollY: step.scrollY, clientHeight: step.clientHeight });
}
const kbState = page => page.evaluate(() => {
  const t = document.getElementById('sheettext');
  const r = t.getBoundingClientRect();
  const vv = window.visualViewport;
  return {
    focused: document.activeElement === t,
    kbOpen: document.documentElement.classList.contains('kb-open'),
    appH: document.getElementById('app').style.height,
    rect: { top: Math.round(r.top), bottom: Math.round(r.bottom) },
    vv: { h: Math.round(vv.height), ot: Math.round(vv.offsetTop || 0), sc: +(vv.scale || 1) },
    scrolls: (window.__kbSpy && window.__kbSpy.scrolls) || [],
  };
});

test('a rising, panned keyboard keeps kb-open on and the Type prompt bar focused and in view', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  await page.locator('#sheetbtn').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  assert.equal((await kbState(page)).focused, true, 'the sheet opens on Type with the prompt bar focused');

  // 84px loss: under the 140px keyboard threshold -> kb-open stays off. The small pan is still Safari's
  // and is re-anchored once without waiting for kb-open (the R4 simulator finding dropped that gate);
  // the unpanned sample then refills the budget. A broken threshold (for example inset > 0) would turn
  // kb-open on here.
  await setViewport(page, { innerHeight: 844, height: 760, offsetTop: 20 });
  await page.waitForTimeout(150);
  let st = await kbState(page);
  assert.equal(st.kbOpen, false, 'a small height loss (the URL bar) is not a keyboard');
  assert.equal(st.scrolls.length, 1, 'the pan is re-anchored once even without kb-open');
  assert.equal(st.vv.ot, 0, 'the small pan is reset to the top');

  // The keyboard rises in steps; at each step the visual viewport shrinks AND Safari pans it down to
  // reveal the low prompt bar (height + offsetTop never equals a plain inset).
  for (const step of [
    { innerHeight: 844, height: 650, offsetTop: 120 },  // 194px loss: keyboard, even with the pan
    { innerHeight: 844, height: 560, offsetTop: 200 },  // 284px
    { innerHeight: 844, height: 504, offsetTop: 230 },  // 340px, settled
  ]) {
    await setViewport(page, step);
    await page.waitForTimeout(60);
  }
  await page.waitForTimeout(700);   // past the 60ms/360ms refits, the focus re-anchor (320ms) and the retries
  st = await kbState(page);
  assert.equal(st.focused, true, 'the prompt bar must keep focus through the keyboard viewport change');
  assert.equal(st.kbOpen, true, 'the keyboard inset is the visual viewport HEIGHT LOSS; a pan must not cancel it');
  assert.equal(st.appH, '504px', 'the shell takes the visible height');
  assert.equal(st.vv.ot, 0, 'the panned visual viewport must be re-anchored with window.scrollTo(0,0)');
  assert.ok(st.scrolls.length >= 1 && st.scrolls.length <= 4,
    `the re-anchor must be bounded per keyboard presentation, got ${st.scrolls.length} calls`);
  assert.ok(st.scrolls.every(a => a[0] === 0 && a[1] === 0), 're-anchor calls window.scrollTo(0,0)');
  assert.ok(st.rect.top >= 0 && st.rect.bottom <= 504 + 1,
    `the prompt bar must sit inside the visible viewport [0, 504], got ${JSON.stringify(st.rect)}`);

  // Typing reaches the prompt: keys land in the focused prompt bar, not the terminal.
  await page.keyboard.type('hi there');
  assert.equal(await page.evaluate(() => document.getElementById('sheettext').value), 'hi there',
    'typing must reach the focused prompt bar');

  // Dismissing the keyboard drops kb-open, restores the shell, does not steal focus and does not scroll.
  const scrollsBeforeDismiss = st.scrolls.length;
  await setViewport(page, { innerHeight: 844, height: 844, offsetTop: 0 });
  await page.waitForTimeout(600);
  const after = await kbState(page);
  assert.equal(after.kbOpen, false, 'dismissing the keyboard drops kb-open');
  assert.equal(after.appH, '844px', 'dismissing the keyboard restores the shell height');
  assert.equal(after.focused, true, 'dismissing the keyboard does not steal focus from the prompt bar');
  assert.equal(after.scrolls.length, scrollsBeforeDismiss, 'an unpanned dismiss must not call scrollTo again');
  const header = await page.evaluate(() => document.querySelector('#actionsheet .sheet-head').getBoundingClientRect().height);
  assert.ok(header > 0, 'the sheet header returns when the keyboard is gone');
});

test('tapping the prompt bar directly and a panning keyboard keeps it focused without kb-open flapping', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  await openSheet(page);
  await page.evaluate(() => document.getElementById('sheettext').blur());
  assert.equal((await kbState(page)).focused, false, 'the prompt bar starts unfocused');
  await page.locator('#sheettext').tap();
  assert.equal((await kbState(page)).focused, true, 'a direct tap focuses the prompt bar');
  // Keyboard present + panning; kb-open must never flap off once the height loss passes the threshold,
  // focus must stay, and the panned viewport must be re-anchored each time.
  const seen = [];
  for (const step of [
    { innerHeight: 844, height: 700, offsetTop: 60 },   // 144px loss
    { innerHeight: 844, height: 600, offsetTop: 160 },  // 244px
    { innerHeight: 844, height: 504, offsetTop: 260 },  // 340px
  ]) {
    await setViewport(page, step);
    await page.waitForTimeout(260);   // past the rAF re-anchor and the spy's simulated reset
    const s = await kbState(page);
    seen.push({ kbOpen: s.kbOpen, focused: s.focused, ot: s.vv.ot, h: step.height, top: s.rect.top, bottom: s.rect.bottom });
  }
  for (let i = 0; i < seen.length; i++) {
    assert.equal(seen[i].kbOpen, true, `step ${i}: the keyboard must read as open once the height loss exceeds 140px`);
    assert.equal(seen[i].focused, true, `step ${i}: focus must not be stolen during keyboard presentation`);
    assert.equal(seen[i].ot, 0, `step ${i}: the panned visual viewport must be re-anchored`);
    assert.ok(seen[i].top >= 0 && seen[i].bottom <= seen[i].h + 1,
      `step ${i}: the prompt bar must sit inside the visible viewport [0, ${seen[i].h}], got ${JSON.stringify(seen[i])}`);
  }
});

test('a pinch-zoomed visual viewport is neither counted as a keyboard nor re-anchored', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  await page.locator('#sheetbtn').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  // 2x pinch, no keyboard: vv.height is the layout height divided by the scale. The shell keeps the layout
  // height and the pan is the user's - no scrollTo.
  await setViewport(page, { innerHeight: 844, height: 422, offsetTop: 150, scale: 2 });
  await page.waitForTimeout(650);
  let st = await kbState(page);
  assert.equal(st.kbOpen, false, 'a pinched visual viewport is not a keyboard');
  assert.equal(st.appH, '844px', 'a pinch keeps the layout height');
  assert.equal(st.scrolls.length, 0, 'a user pinch pan is never re-anchored');
  // 2x pinch + keyboard: the inset undoes the scale (844 - 252*2 = 340) -> kb-open, the shell shrinks by the
  // inset only, and the pan is still the user's (no scrollTo).
  await setViewport(page, { innerHeight: 844, height: 252, offsetTop: 100, scale: 2 });
  await page.waitForTimeout(650);
  st = await kbState(page);
  assert.equal(st.kbOpen, true, 'a real keyboard still reads through the pinch (scale undone)');
  assert.equal(st.appH, '504px', 'the zoomed shell shrinks by the keyboard inset only');
  assert.equal(st.scrolls.length, 0, 'a zoomed viewport is never re-anchored');
});

test('the re-anchor is scoped to the focused Type prompt bar: another section is left alone', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  await page.locator('#sheetbtn').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  await page.locator('[data-sheet="keys"]').click();
  assert.equal(await section(page), 'keys', 'the Keys section is active');
  assert.equal((await kbState(page)).focused, false, 'Keys does not keep the prompt bar focused');
  await setViewport(page, { innerHeight: 844, height: 504, offsetTop: 230 });
  await page.waitForTimeout(700);
  const st = await kbState(page);
  assert.equal(st.kbOpen, true, 'the keyboard is still measured on any mobile sheet section');
  assert.equal(st.scrolls.length, 0, 'a Keys section without a focused prompt bar is never re-anchored');
});

// iPhone 14 simulator (iOS 26.5) on the r4 build: switching to Threads -> Live and tapping the composer
// ("Message this session...") raised the OS keyboard (vv.height 362, innerHeight 699) and Safari panned the
// page down by 337 to reveal the composer at the bottom of the shell (offsetTop/scrollY 337, innerHeight
// shrinking to 362). The shell stayed anchored at layout y=0 and sized 362px, so #app sat at rect -337..25:
// the whole shell (topbar, threadnav, conversation) was above the visible window and the composer was
// clipped at the top edge. The re-anchor was scoped to the Type sheet's prompt bar only, so the Threads
// composer was never re-anchored. See mobile-input.test.js for the source-shape guard on this scope.
test('tapping the mobile Threads composer re-anchors the panned page so the shell and composer stay in view', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  await page.evaluate(() => { window.__kbSpy.restoreInner = 699; window.__kbSpy.restoreScrollY = 0; });
  await page.evaluate(() => setMobileView('threads'));
  await page.locator('#threadinput').tap();
  assert.equal(await page.evaluate(() => document.activeElement === document.getElementById('threadinput')), true,
    'the tap focuses the Threads composer');
  // Keyboard opens unpanned first, then Safari reveals the composer with a pan (the measured r4 geometry).
  await setViewport(page, { innerHeight: 699, height: 362, offsetTop: 0, clientHeight: 699 });
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => document.getElementById('app').style.height), '362px',
    'the shell is sized to the visible height when the keyboard opens');
  await setViewport(page, { innerHeight: 362, height: 362, offsetTop: 337, scrollY: 337, clientHeight: 699 });
  await page.waitForTimeout(500);
  const st = await page.evaluate(() => {
    const r = document.getElementById('threadinput').getBoundingClientRect();
    const a = document.getElementById('app').getBoundingClientRect();
    const vv = window.visualViewport;
    return {
      focused: document.activeElement === document.getElementById('threadinput'),
      kbOpen: document.documentElement.classList.contains('kb-open'),
      appH: document.getElementById('app').style.height,
      appTop: Math.round(a.top), appBottom: Math.round(a.bottom),
      top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(vv.height),
      ot: Math.round(vv.offsetTop || 0), sy: Math.round(window.scrollY || 0),
      scrolls: (window.__kbSpy && window.__kbSpy.scrolls) || [],
    };
  });
  assert.equal(st.focused, true, 'the composer keeps focus through the presentation');
  assert.equal(st.kbOpen, true, 'the keyboard reads as open');
  assert.equal(st.ot, 0, 'the Threads composer pan is re-anchored (offsetTop back to 0)');
  assert.equal(st.sy, 0, 'the page scroll is back at the top');
  assert.equal(st.appH, '362px', 'the shell is sized to the visible height');
  assert.ok(st.appTop >= 0 && st.appBottom <= st.h + 1,
    `the shell must sit inside the visible window, got ${st.appTop}..${st.appBottom} of ${st.h}`);
  assert.ok(st.top >= 0 && st.bottom <= st.h + 1,
    `the composer must sit inside the visible viewport [0, ${st.h}], got ${st.top}..${st.bottom}`);
  assert.equal(st.scrolls.length, 1, 'window.scrollTo(0,0) is called once');
  assert.deepEqual(st.scrolls[0], [0, 0], 'the re-anchor is window.scrollTo(0,0)');
});

test('a panned Threads view with no focused composer is not re-anchored', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  await page.evaluate(() => setMobileView('threads'));
  await page.evaluate(() => document.getElementById('threadinput').blur());
  await setViewport(page, { innerHeight: 699, height: 504, offsetTop: 230, clientHeight: 699 });
  await page.waitForTimeout(600);
  const st = await page.evaluate(() => ({
    focused: document.activeElement === document.getElementById('threadinput'),
    kbOpen: document.documentElement.classList.contains('kb-open'),
    scrolls: (window.__kbSpy && window.__kbSpy.scrolls) || [],
  }));
  assert.equal(st.focused, false, 'nothing in the Threads view holds focus');
  assert.equal(st.kbOpen, true, 'the keyboard is still measured from the geometry');
  assert.equal(st.scrolls.length, 0, 'a Threads view without a focused composer is left alone');
});

test('a pan that lands after the last resize is caught by the Threads composer 320ms focus check', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  await page.evaluate(() => setMobileView('threads'));
  await setViewport(page, { innerHeight: 699, height: 362, offsetTop: 0, clientHeight: 699 });
  await page.waitForTimeout(120);
  // Blur, then only offsetTop changes: Safari's delayed pan after the last resize, no 'resize' event.
  await page.evaluate(() => {
    document.getElementById('threadinput').blur();
    Object.defineProperty(window.visualViewport, 'offsetTop', { value: 337, configurable: true });
  });
  await page.locator('#threadinput').tap();
  await page.waitForTimeout(560);
  const st = await page.evaluate(() => ({
    focused: document.activeElement === document.getElementById('threadinput'),
    kbOpen: document.documentElement.classList.contains('kb-open'),
    ot: Math.round(window.visualViewport.offsetTop || 0),
    scrolls: (window.__kbSpy && window.__kbSpy.scrolls) || [],
  }));
  assert.equal(st.focused, true, 'the tap keeps the composer focused');
  assert.equal(st.kbOpen, true, 'kb-open stays on');
  assert.equal(st.ot, 0, 'the delayed pan must be re-anchored by the focus check');
  assert.equal(st.scrolls.length, 1, 'the focus check calls window.scrollTo(0,0) exactly once');
});

test('a keyboard-shrunk innerHeight after the Threads composer reset does not flip kb-open off (iOS 26.4.2)', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  await page.evaluate(() => { window.__kbSpy.restoreScrollY = 0; });   // innerHeight stays shrunk, as on the 14 Pro
  await page.evaluate(() => setMobileView('threads'));
  await setViewport(page, { innerHeight: 699, height: 699, offsetTop: 0, clientHeight: 699 });
  await page.waitForTimeout(120);
  await page.locator('#threadinput').tap();
  // iPhone 14 Pro (iOS 26.4.2) measured geometry: keyboard up (vv.height 358) and Safari panned to 337 while
  // innerHeight already read the visible height 358 (not 699 - 337); after scrollTo(0,0) the offsetTop
  // sample reports ot 0 with innerHeight still 358. Measuring the inset against that sample read 0 and
  // flipped kb-open off while the keyboard was on screen (the nav/status stayed, eating shell height).
  await setViewport(page, { innerHeight: 358, height: 358, offsetTop: 337, scrollY: 337, clientHeight: 699 });
  await page.waitForTimeout(500);
  const state = () => page.evaluate(() => ({
    kbOpen: document.documentElement.classList.contains('kb-open'),
    focused: document.activeElement === document.getElementById('threadinput'),
    appH: document.getElementById('app').style.height,
    ot: Math.round(window.visualViewport.offsetTop || 0),
  }));
  let st = await state();
  assert.equal(st.kbOpen, true, 'kb-open stays on after the reset sample with a shrunk innerHeight');
  assert.equal(st.ot, 0, 'the pan is reset');
  assert.equal(st.appH, '358px', 'the shell stays sized to the visible height');
  // A later sample while the keyboard is still up (innerHeight 358, ot 0) must not learn 358 as the resting
  // layout height: that poisoned the baseline and flipped kb-open off on the 14 Pro.
  await setViewport(page, { innerHeight: 358, height: 358, offsetTop: 0, clientHeight: 699 });
  await page.waitForTimeout(150);
  st = await state();
  assert.equal(st.kbOpen, true, 'the shrunk innerHeight is not learned as the resting layout height');
  assert.equal(st.focused, true, 'focus is kept');
  // The keyboard dismisses: the viewport returns to the resting height and kb-open turns off.
  await setViewport(page, { innerHeight: 699, height: 699, offsetTop: 0, clientHeight: 699 });
  await page.waitForTimeout(120);
  st = await state();
  assert.equal(st.kbOpen, false, 'a real dismissal still turns kb-open off');
});

test('the first unpanned keyboard sample with a shrunk innerHeight still reads as a keyboard (iOS 26.4.2)', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  await page.evaluate(() => setMobileView('threads'));
  // A resting sample at the 14 Pro layout height (clientHeight 699): no keyboard, baseline learned 699.
  await setViewport(page, { innerHeight: 699, height: 699, offsetTop: 0, clientHeight: 699 });
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('kb-open')), false,
    'the resting geometry reads as no keyboard');
  // The first keyboard sample may arrive already shrunk and unpanned on iOS 26.4.2: innerHeight == vv.height
  // 358 with offsetTop 0. It must still read as the keyboard (layout viewport 699 - 358), not as a layout
  // change from 699 to 358.
  await setViewport(page, { innerHeight: 358, height: 358, offsetTop: 0, clientHeight: 699 });
  await page.waitForTimeout(150);
  const st = await page.evaluate(() => ({
    kbOpen: document.documentElement.classList.contains('kb-open'),
    appH: document.getElementById('app').style.height,
  }));
  assert.equal(st.kbOpen, true, 'an unpanned, keyboard-shrunk first sample still reads as a keyboard');
  assert.equal(st.appH, '358px', 'the shell is sized to the visible height');
  // Dismissal: back to the resting geometry -> kb-open off.
  await setViewport(page, { innerHeight: 699, height: 699, offsetTop: 0, clientHeight: 699 });
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('kb-open')), false,
    'a real dismissal turns kb-open off');
});

test('a reload with the keyboard still up does not drop kb-open (iOS 26.4.2)', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  // Emulate the page-script start of a reload done while the OS keyboard is still up: innerHeight and
  // the visual viewport are already shrunk to 358 while the layout viewport (clientHeight) reads 695, so
  // the boot initializer must run against the larger clientHeight rather than learning 358. The injection
  // is installed before the reload so the page's own initializer is exercised end to end.
  await page.addInitScript(() => {
    window.__simClientH = 695;
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight');
    Object.defineProperty(Element.prototype, 'clientHeight', {
      configurable: true,
      get() {
        return this === document.documentElement ? window.__simClientH : desc.get.call(this);
      },
    });
    Object.defineProperty(window, 'innerHeight', { value: 358, writable: true, configurable: true });
    if (window.visualViewport) {
      Object.defineProperty(window.visualViewport, 'height', { value: 358, configurable: true });
      Object.defineProperty(window.visualViewport, 'offsetTop', { value: 0, configurable: true });
    }
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof updateKeyboardInset === 'function'
    && document.getElementById('app') && document.getElementById('app').style.height);
  await page.waitForTimeout(120);
  const booted = await page.evaluate(() => ({
    base: _vvBaseH,
    kbOpen: document.documentElement.classList.contains('kb-open'),
    appH: document.getElementById('app').style.height,
  }));
  assert.equal(booted.base, 695, 'the boot initializer takes the larger of shrunk innerHeight and clientHeight');
  assert.equal(booted.kbOpen, true, 'a reload with the keyboard still up reads the keyboard as open');
  assert.equal(booted.appH, '358px', 'the shell is sized to the visible height');
  // A later unpanned sample while the keyboard is still up must not learn 358 as the resting layout height.
  await setViewport(page, { innerHeight: 358, height: 358, offsetTop: 0 });
  await page.waitForTimeout(150);
  const st = await page.evaluate(() => ({
    kbOpen: document.documentElement.classList.contains('kb-open'),
    appH: document.getElementById('app').style.height,
  }));
  assert.equal(st.kbOpen, true, 'a reload with the keyboard still up reads the keyboard as open');
  assert.equal(st.appH, '358px', 'the shell is sized to the visible height');
  // Dismissal at the 695 layout height -> kb-open off.
  await setViewport(page, { innerHeight: 695, height: 695, offsetTop: 0, clientHeight: 695 });
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('kb-open')), false,
    'a real dismissal turns kb-open off');
});

test('mid-keyboard rotation keeps kb-open from layoutH and never learns the shrunk height (iOS 26.4.2)', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  await page.evaluate(() => setMobileView('threads'));
  await setViewport(page, { innerWidth: 390, innerHeight: 695, height: 695, offsetTop: 0, clientHeight: 695 });
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('kb-open')), false,
    'the resting portrait sample is not a keyboard');
  await setViewport(page, { innerWidth: 390, innerHeight: 358, height: 358, offsetTop: 0, clientHeight: 695 });
  await page.waitForTimeout(120);
  let st = await page.evaluate(() => ({
    kbOpen: document.documentElement.classList.contains('kb-open'),
    appH: document.getElementById('app').style.height,
    base: _vvBaseH,
  }));
  assert.equal(st.kbOpen, true, 'the keyboard is up in portrait');
  assert.equal(st.appH, '358px', 'the shell is sized to the visible portrait height');
  assert.equal(st.base, 695, 'the resting portrait baseline is the layout height');
  // Rotate while the keyboard is still up: innerWidth changes (sameW fails), layoutH becomes 390 while
  // innerHeight is shrunk to 160. The baseline must still come from layoutH, not the shrunk innerHeight.
  await setViewport(page, { innerWidth: 844, innerHeight: 160, height: 160, offsetTop: 0, clientHeight: 390 });
  await page.waitForTimeout(150);
  st = await page.evaluate(() => ({
    kbOpen: document.documentElement.classList.contains('kb-open'),
    appH: document.getElementById('app').style.height,
    base: _vvBaseH,
  }));
  assert.equal(st.kbOpen, true, 'rotating mid-keyboard keeps kb-open engaged');
  assert.equal(st.appH, '160px', 'the shell is sized to the visible landscape height');
  assert.notEqual(st.base, 160, 'the keyboard-shrunk landscape innerHeight must not be learned as the baseline');
  // A repeat landscape sample with the keyboard still up must not poison the baseline either.
  await setViewport(page, { innerWidth: 844, innerHeight: 160, height: 160, offsetTop: 0, clientHeight: 390 });
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => _vvBaseH), 695, 'the landscape keyboard sample leaves the baseline untouched');
  // Dismiss in landscape -> kb-open off and the new landscape layout height becomes the baseline.
  await setViewport(page, { innerWidth: 844, innerHeight: 390, height: 390, offsetTop: 0, clientHeight: 390 });
  await page.waitForTimeout(120);
  st = await page.evaluate(() => ({
    kbOpen: document.documentElement.classList.contains('kb-open'),
    appH: document.getElementById('app').style.height,
    base: _vvBaseH,
    baseW: _vvBaseW,
  }));
  assert.equal(st.kbOpen, false, 'dismissal in landscape turns kb-open off');
  assert.equal(st.appH, '390px', 'the shell returns to the landscape visible height');
  assert.equal(st.base, 390, 'the landscape resting height is learned after dismissal');
  assert.equal(st.baseW, 844, 'the landscape width is learned after dismissal');
});

test('rotation that also dismisses the keyboard does not latch the old portrait baseline', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  await page.evaluate(() => setMobileView('threads'));
  await setViewport(page, { innerWidth: 390, innerHeight: 695, height: 695, offsetTop: 0, clientHeight: 695 });
  await page.waitForTimeout(120);
  await setViewport(page, { innerWidth: 390, innerHeight: 358, height: 358, offsetTop: 0, clientHeight: 695 });
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('kb-open')), true,
    'the portrait keyboard is open before rotating');
  // Rotate to landscape with no keyboard: layout 390, innerHeight/vv.height 390. The portrait baseline 695
  // must be gated out by the changed width instead of reading a 305px keyboard at a 390px layout.
  await setViewport(page, { innerWidth: 844, innerHeight: 390, height: 390, offsetTop: 0, clientHeight: 390 });
  await page.waitForTimeout(120);
  const st = await page.evaluate(() => ({
    kbOpen: document.documentElement.classList.contains('kb-open'),
    appH: document.getElementById('app').style.height,
    base: _vvBaseH,
    baseW: _vvBaseW,
  }));
  assert.equal(st.kbOpen, false, 'a rotation that dismisses the keyboard turns kb-open off');
  assert.equal(st.appH, '390px', 'the landscape layout height sizes the shell');
  assert.equal(st.base, 390, 'the landscape resting height is learned');
  assert.equal(st.baseW, 844, 'the landscape width is learned');
});

test('a constant-width vertical layout shrink >140px clears the kb-open latch (HAR-58)', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  await setViewport(page, { innerWidth: 390, innerHeight: 844, height: 844, offsetTop: 0, clientHeight: 844 });
  await page.waitForTimeout(120);
  await setViewport(page, { innerWidth: 390, innerHeight: 504, height: 504, offsetTop: 0, clientHeight: 844 });
  await page.waitForTimeout(120);
  let st = await page.evaluate(() => ({
    kbOpen: document.documentElement.classList.contains('kb-open'),
    appH: document.getElementById('app').style.height,
  }));
  assert.equal(st.kbOpen, true, 'the keyboard latches kb-open before the layout shrink');
  assert.equal(st.appH, '504px', 'the shell is sized to the keyboard-shrunk viewport');
  // Genuine constant-width vertical layout shrink (Split View / multi-window / docked DevTools): both the
  // layout viewport (clientHeight) and innerHeight shrink to 500 with an unpanned, equal visual viewport.
  await setViewport(page, { innerWidth: 390, innerHeight: 500, height: 500, offsetTop: 0, clientHeight: 500 });
  await page.waitForTimeout(220);
  st = await page.evaluate(() => ({
    kbOpen: document.documentElement.classList.contains('kb-open'),
    appH: document.getElementById('app').style.height,
    base: _vvBaseH,
  }));
  assert.equal(st.kbOpen, false, 'a genuine layout shrink clears the stale kb-open latch');
  assert.equal(st.appH, '500px', 'the shell follows the new layout height');
  assert.equal(st.base, 500, 'the new layout height becomes the resting baseline');
  // A real keyboard at the new 500px layout height must still be detected against that fresh baseline.
  await setViewport(page, { innerWidth: 390, innerHeight: 500, height: 260, offsetTop: 0, clientHeight: 500 });
  await page.waitForTimeout(220);
  st = await page.evaluate(() => ({
    kbOpen: document.documentElement.classList.contains('kb-open'),
    appH: document.getElementById('app').style.height,
    base: _vvBaseH,
  }));
  assert.equal(st.kbOpen, true, 'a real keyboard at the new layout height still opens kb-open');
  assert.equal(st.appH, '260px', 'the shell takes the new visible keyboard height');
  assert.equal(st.base, 500, 'the fresh baseline stays the new layout height');
});

test('a pending terminal height write flushes synchronously when the Type prompt bar takes focus (HAR-58)', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  await setViewport(page, { innerHeight: 699, height: 699, offsetTop: 0, clientHeight: 699 });
  await page.waitForTimeout(120);
  await page.evaluate(() => document.querySelector('#term .xterm-helper-textarea').focus());
  assert.equal(await helperFocused(page), true, 'the terminal prompt holds focus');
  const res = await page.evaluate(() => {
    const vv = window.visualViewport;
    Object.defineProperty(vv, 'height', { value: 385, configurable: true });
    Object.defineProperty(vv, 'offsetTop', { value: 0, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 699, configurable: true });
    Object.defineProperty(document.documentElement, 'clientHeight', { value: 699, configurable: true });
    vv.dispatchEvent(new Event('resize'));
    const before = {
      appH: document.getElementById('app').style.height,
      timer: !!_shellDeferTimer,
      kbOpen: document.documentElement.classList.contains('kb-open'),
    };
    document.getElementById('sheetbtn').click();
    const after = {
      appH: document.getElementById('app').style.height,
      timer: !!_shellDeferTimer,
      pending: _shellDeferHeight,
      focused: document.activeElement && document.activeElement.id,
      kbOpen: document.documentElement.classList.contains('kb-open'),
    };
    Object.defineProperty(vv, 'height', { value: 410, configurable: true });
    vv.dispatchEvent(new Event('resize'));
    const follow = {
      appH: document.getElementById('app').style.height,
      timer: !!_shellDeferTimer,
      pending: _shellDeferHeight,
      focused: document.activeElement && document.activeElement.id,
      kbOpen: document.documentElement.classList.contains('kb-open'),
    };
    return { before, after, follow };
  });
  assert.equal(res.before.appH, '699px', 'the terminal-focused height write is deferred');
  assert.equal(res.before.timer, true, 'a deferred shell-height write is pending');
  assert.equal(res.before.kbOpen, true, 'kb-open engages synchronously on the resize');
  assert.equal(res.after.appH, '385px', 'moving focus to Type writes the pending height synchronously');
  assert.equal(res.after.timer, false, 'the Type focus transition clears the pending timer');
  assert.equal(res.after.pending, '', 'the Type focus transition clears the pending height');
  assert.equal(res.after.focused, 'sheettext', 'the Type prompt bar holds focus');
  assert.equal(res.after.kbOpen, true, 'kb-open stays on');
  assert.equal(res.follow.appH, '410px', 'a later geometry sample writes synchronously through the sheet focus');
  assert.equal(res.follow.focused, 'sheettext', 'the prompt bar keeps focus');
  assert.equal(res.follow.kbOpen, true, 'kb-open stays on');
  await page.waitForTimeout(240);
  const settled = await page.evaluate(() => ({
    appH: document.getElementById('app').style.height,
    focused: document.activeElement && document.activeElement.id,
    kbOpen: document.documentElement.classList.contains('kb-open'),
  }));
  assert.equal(settled.appH, '410px', 'no stale deferred 385px write lands after the settle');
  assert.equal(settled.focused, 'sheettext', 'the prompt bar keeps focus past the settle');
  assert.equal(settled.kbOpen, true, 'kb-open stays on past the settle');
});

test('a keyboard rise on the terminal prompt defers the shell height write (HAR-53 r6)', async t => {
  const ctx = await boot(t, { installClock: true }); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  // Resting sample at the 14 Pro layout height: the shell is 699px, kb-open off.
  await setViewport(page, { innerHeight: 699, height: 699, offsetTop: 0, clientHeight: 699 });
  await page.waitForTimeout(120);
  // The terminal prompt (xterm's helper textarea) holds focus, as after a tap on the prompt line.
  await page.evaluate(() => document.querySelector('#term .xterm-helper-textarea').focus());
  assert.equal(await helperFocused(page), true, 'the terminal prompt holds focus');
  const before = await page.evaluate(() => document.getElementById('app').style.height);
  const settleMs = await page.evaluate(() => SHELL_HEIGHT_SETTLE_MS);
  // Pause the page clock at a deterministic timestamp before triggering the keyboard rise; the fixed
  // install time keeps the pause target in the future without a Date.now() browser RPC race.
  // While paused, requestAnimationFrame is frozen too, so never use waitForTimeout/waitForFunction here.
  await page.clock.pauseAt(new Date(CLOCK_PAUSE_MS));
  // The keyboard rises to 385 of the 699 layout. Dispatch and read in the SAME task, the way the page's own
  // resize listener runs: iOS Safari blurs the focused helper textarea when the shell height changes
  // synchronously inside this event, so the write must be deferred out of it (measured on the 14 Pro,
  // iOS 26.4.2: rsz kb=1 -> focusout ~20 ms later -> keyboard closed). kb-open still engages synchronously.
  const immediate = await page.evaluate(() => {
    const vv = window.visualViewport;
    Object.defineProperty(vv, 'height', { value: 385, configurable: true });
    Object.defineProperty(vv, 'offsetTop', { value: 0, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 699, configurable: true });
    Object.defineProperty(document.documentElement, 'clientHeight', { value: 699, configurable: true });
    vv.dispatchEvent(new Event('resize'));
    return {
      appH: document.getElementById('app').style.height,
      kbOpen: document.documentElement.classList.contains('kb-open'),
      focused: document.activeElement && document.activeElement.classList.contains('xterm-helper-textarea'),
      timer: !!_shellDeferTimer,
      pending: _shellDeferHeight,
    };
  });
  assert.equal(immediate.kbOpen, true, 'kb-open still engages synchronously in the resize event');
  assert.equal(immediate.appH, before, 'the shell height write is deferred out of the resize event');
  assert.equal(immediate.focused, true, 'focus stays on the terminal prompt');
  assert.equal(immediate.timer, true, 'a deferred shell-height timer is armed');
  assert.equal(immediate.pending, '385px', 'the deferred write holds the keyboard-shrunk height');
  await page.clock.runFor(settleMs - 1);
  let settled = await page.evaluate(() => ({
    appH: document.getElementById('app').style.height,
    kbOpen: document.documentElement.classList.contains('kb-open'),
    timer: !!_shellDeferTimer,
    pending: _shellDeferHeight,
  }));
  assert.equal(settled.appH, before, 'the write waits until the keyboard settle boundary');
  assert.equal(settled.timer, true, 'the deferred timer is still pending one ms before the boundary');
  assert.equal(settled.pending, '385px', 'the deferred height is still pending one ms before the boundary');
  await page.clock.runFor(1);
  settled = await page.evaluate(() => ({
    appH: document.getElementById('app').style.height,
    kbOpen: document.documentElement.classList.contains('kb-open'),
    timer: !!_shellDeferTimer,
    pending: _shellDeferHeight,
  }));
  assert.equal(settled.appH, '385px', 'the shell is sized to the visible height at the settle boundary');
  assert.equal(settled.kbOpen, true, 'kb-open stays on');
  assert.equal(settled.timer, false, 'the settle timer has cleared');
  assert.equal(settled.pending, '', 'the pending height has cleared');
  assert.equal(await helperFocused(page), true, 'the prompt keeps focus through the deferred write');
  // Dismissal while the prompt is still focused: kb-open turns off at once and the restore write applies
  // after the same settle.
  await setViewport(page, { innerHeight: 699, height: 699, offsetTop: 0, clientHeight: 699 });
  let dismissing = await page.evaluate(() => ({
    appH: document.getElementById('app').style.height,
    kbOpen: document.documentElement.classList.contains('kb-open'),
    timer: !!_shellDeferTimer,
    pending: _shellDeferHeight,
  }));
  assert.equal(dismissing.kbOpen, false, 'a real dismissal turns kb-open off immediately');
  assert.equal(dismissing.appH, '385px', 'the restore write is deferred too');
  assert.equal(dismissing.timer, true, 'a deferred restore timer is armed');
  assert.equal(dismissing.pending, '699px', 'the deferred restore holds the restored height');
  await page.clock.runFor(settleMs - 1);
  dismissing = await page.evaluate(() => ({
    appH: document.getElementById('app').style.height,
    timer: !!_shellDeferTimer,
    pending: _shellDeferHeight,
  }));
  assert.equal(dismissing.appH, '385px', 'the restore write waits until the keyboard settle boundary');
  assert.equal(dismissing.timer, true, 'the restore timer is still pending one ms before the boundary');
  await page.clock.runFor(1);
  settled = await page.evaluate(() => ({
    appH: document.getElementById('app').style.height,
    timer: !!_shellDeferTimer,
    pending: _shellDeferHeight,
  }));
  assert.equal(settled.appH, '699px', 'the shell is restored to the visible height at the settle boundary');
  assert.equal(settled.timer, false, 'the restore timer has cleared');
  assert.equal(settled.pending, '', 'the pending restore height has cleared');
});

test('a dismissal before the settle cancels the pending terminal shell height write', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setViewport(page, { innerHeight: 699, height: 699, offsetTop: 0, clientHeight: 699 });
  await page.waitForTimeout(120);
  await page.evaluate(() => document.querySelector('#term .xterm-helper-textarea').focus());
  // Keyboard rises and is dismissed again inside the settle window.
  await page.evaluate(() => {
    const vv = window.visualViewport;
    Object.defineProperty(vv, 'height', { value: 385, configurable: true });
    Object.defineProperty(vv, 'offsetTop', { value: 0, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 699, configurable: true });
    Object.defineProperty(document.documentElement, 'clientHeight', { value: 699, configurable: true });
    vv.dispatchEvent(new Event('resize'));
    Object.defineProperty(vv, 'height', { value: 699, configurable: true });
    vv.dispatchEvent(new Event('resize'));
  });
  await page.waitForTimeout(320);
  const st = await page.evaluate(() => ({
    appH: document.getElementById('app').style.height,
    kbOpen: document.documentElement.classList.contains('kb-open'),
  }));
  assert.equal(st.kbOpen, false, 'the dismissal sample is the last word on kb-open');
  assert.equal(st.appH, '699px', 'a pending 385px write must not land after the keyboard went away');
});

test('the Type prompt bar keeps the synchronous shell height write (HAR-53 r6)', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await openSheet(page);   // opens on Type with #sheettext focused (the sheet prompt bar)
  assert.equal(await textFocused(page), true, 'the sheet prompt bar holds focus');
  const immediate = await page.evaluate(() => {
    const vv = window.visualViewport;
    Object.defineProperty(vv, 'height', { value: 504, configurable: true });
    Object.defineProperty(vv, 'offsetTop', { value: 0, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
    Object.defineProperty(document.documentElement, 'clientHeight', { value: 844, configurable: true });
    vv.dispatchEvent(new Event('resize'));
    return {
      appH: document.getElementById('app').style.height,
      kbOpen: document.documentElement.classList.contains('kb-open'),
    };
  });
  assert.equal(immediate.kbOpen, true, 'kb-open engages');
  assert.equal(immediate.appH, '504px',
    'the sheet prompt bar path writes the shell height synchronously (verified live keeping focus on the 14 Pro)');
  assert.equal(await textFocused(page), true, 'the sheet prompt bar keeps focus');
});

test('a reset Safari ignores is bounded per keyboard presentation and refills on the next one', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page, { failReset: true });
  await page.locator('#sheetbtn').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  await setViewport(page, { innerHeight: 844, height: 504, offsetTop: 230 });
  // Keep the resize churn going for longer than the retry window: the re-anchor must stop after its budget
  // (and the failed reset must not cost focus or kb-open).
  for (let i = 0; i < 14; i++) {
    await page.evaluate(() => {
      const vv = window.visualViewport;
      Object.defineProperty(vv, 'offsetTop', { value: 230, configurable: true });
      vv.dispatchEvent(new Event('resize'));
    });
    await page.waitForTimeout(100);
  }
  let st = await kbState(page);
  assert.equal(st.focused, true, 'a failing reset does not steal focus');
  assert.equal(st.kbOpen, true, 'kb-open stays on');
  assert.ok(st.scrolls.length >= 1, 'the page tried to re-anchor');
  assert.ok(st.scrolls.length <= 4, `a failing reset is bounded (REANCHOR_MAX), got ${st.scrolls.length} calls`);
  // More resize churn inside the same presentation must not spend another attempt.
  const spent = st.scrolls.length;
  await page.evaluate(() => {
    const vv = window.visualViewport;
    Object.defineProperty(vv, 'offsetTop', { value: 230, configurable: true });
    vv.dispatchEvent(new Event('resize'));
  });
  await page.waitForTimeout(400);
  st = await kbState(page);
  assert.equal(st.scrolls.length, spent, 'the budget does not refill while the keyboard stays up');
  // A fresh keyboard presentation refills the budget (and is bounded again): 4 attempts at 16ms + 3x180ms.
  await setViewport(page, { innerHeight: 844, height: 844, offsetTop: 0 });
  await page.waitForTimeout(150);
  await setViewport(page, { innerHeight: 844, height: 504, offsetTop: 230 });
  await page.waitForTimeout(900);
  const again = await kbState(page);
  assert.ok(again.scrolls.length >= spent + 3, `a new keyboard presentation gets a fresh re-anchor budget, got ${again.scrolls.length - spent} new calls`);
  assert.ok(again.scrolls.length <= spent + 4, 'and the new budget is bounded too');
});

test('a transient 0-height viewport sample keeps the last keyboard state and the re-anchor budget', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page, { failReset: true });
  await page.locator('#sheetbtn').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  await setViewport(page, { innerHeight: 844, height: 504, offsetTop: 230 });
  // Spend the whole per-presentation budget against a reset Safari ignores (16ms + 3x180ms).
  await page.waitForTimeout(1000);
  let st = await kbState(page);
  const spent = st.scrolls.length;
  assert.equal(spent, 4, `a failing reset must spend REANCHOR_MAX attempts, got ${spent}`);
  assert.equal(st.kbOpen, true);
  // A transient invalid sample (backgrounding / rotation): height 0 is not a keyboard dismissal.
  await setViewport(page, { innerHeight: 844, height: 0, offsetTop: 0 });
  await page.waitForTimeout(150);
  st = await kbState(page);
  assert.equal(st.kbOpen, true, 'a 0-height sample keeps the last valid keyboard state');
  assert.equal(st.scrolls.length, spent, 'a 0-height sample must not refill the budget');
  // Back to the valid panned keyboard: the budget is still spent, so nothing more is retried.
  await setViewport(page, { innerHeight: 844, height: 504, offsetTop: 230 });
  await page.waitForTimeout(500);
  st = await kbState(page);
  assert.equal(st.kbOpen, true, 'the keyboard is still open after the sample recovers');
  assert.equal(st.scrolls.length, spent, 'the budget survived the invalid sample and stays spent');
});

test('a pan that lands after the last resize is caught by the 320ms focus check', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  await openSheet(page);
  // The keyboard height loss was reported with NO pan: kb-open on, shell 504px, nothing to re-anchor.
  await setViewport(page, { innerHeight: 844, height: 504, offsetTop: 0 });
  await page.waitForTimeout(120);
  let st = await kbState(page);
  assert.equal(st.kbOpen, true, 'the keyboard height loss reads as kb-open');
  assert.equal(st.vv.ot, 0);
  assert.equal(st.scrolls.length, 0, 'nothing to re-anchor before the pan');
  // Safari pans the visual viewport AFTER the last resize: only offsetTop changes, no resize event fires.
  await page.evaluate(() => {
    document.getElementById('sheettext').blur();
    Object.defineProperty(window.visualViewport, 'offsetTop', { value: 230, configurable: true });
  });
  assert.equal((await kbState(page)).focused, false);
  // The direct tap focuses the prompt bar; its focus check fires 320ms later and re-anchors the delayed pan.
  await page.locator('#sheettext').tap();
  await page.waitForTimeout(560);
  st = await kbState(page);
  assert.equal(st.focused, true, 'the tap keeps the prompt bar focused');
  assert.equal(st.kbOpen, true, 'kb-open stays on');
  assert.equal(st.vv.ot, 0, 'the delayed pan must be re-anchored by the focus check');
  assert.equal(st.scrolls.length, 1, 'the focus check calls window.scrollTo(0,0) exactly once');
});

test('switching to another section while a re-anchor retry is pending stops the retries', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page, { failReset: true });
  await page.locator('#sheetbtn').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  await setViewport(page, { innerHeight: 844, height: 504, offsetTop: 230 });
  await page.waitForTimeout(60);   // attempt 1 landed; the 180ms retry is pending
  let st = await kbState(page);
  assert.ok(st.scrolls.length >= 1 && st.scrolls.length <= 2, `expected the first attempt, got ${st.scrolls.length}`);
  // With the keyboard up the sheet header (and its tabs) is hidden, so switch through the app's own
  // section setter - the same path a tap on a tab would take.
  await page.evaluate(() => sheetSetSection('keys'));
  const afterSwitch = st.scrolls.length;
  await page.waitForTimeout(450);  // the pending retry fires here: reanchorWanted() is false for Keys
  st = await kbState(page);
  assert.equal(await section(page), 'keys');
  assert.equal(st.scrolls.length, afterSwitch, 'a Keys section stops the pending retry');
  // Switching back to Type re-focuses the prompt bar; the focus check resumes the re-anchor, still bounded.
  await page.evaluate(() => sheetSetSection('type'));
  await page.waitForTimeout(900);
  const back = await kbState(page);
  assert.equal(await section(page), 'type');
  assert.equal(back.focused, true, 'Type re-focuses the prompt bar');
  assert.ok(back.scrolls.length > afterSwitch, 'switching back to Type resumes the re-anchor');
  assert.ok(back.scrolls.length <= 4, `the whole presentation stays bounded to REANCHOR_MAX, got ${back.scrolls.length}`);
  assert.equal(back.kbOpen, true, 'kb-open stays on');
});

test('a pan that shrinks innerHeight (iOS 26.5 sim geometry) keeps kb-open on and still re-anchors', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  await page.locator('#sheetbtn').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  // Measured on the iPhone 14 simulator (iOS 26.5): unpanned, the keyboard geometry is innerHeight 699 /
  // vv.height 362 / offsetTop 0; panned, Safari shrinks innerHeight by the pan itself: 446 / 362 /
  // offsetTop 253 (446 + 253 = 699) with scrollY 253. Measuring the keyboard as the shrunken
  // innerHeight - vv.height = 84 would fall under the 140px threshold, flip kb-open off on the very
  // resize that reports the pan, and (while reanchorWanted gated on kb-open) deadlock the re-anchor.
  await setViewport(page, { innerHeight: 699, height: 362, offsetTop: 0 });
  await page.waitForTimeout(120);
  let st = await kbState(page);
  assert.equal(st.kbOpen, true, 'the unpanned keyboard geometry reads as kb-open (337px loss)');
  // The reset stub restores what Safari restores with scrollTo(0,0): the pan goes away, innerHeight
  // returns to 699 and scrollY to 0 - reported as visualViewport 'scroll', with no 'resize' event.
  await page.evaluate(() => { window.__kbSpy.restoreInner = 699; window.__kbSpy.restoreScrollY = 0; });
  // Apply the panned geometry and read kb-open SYNCHRONOUSLY in the same task as the resize dispatch:
  // this is the class the panned resize itself produces, before any rAF/reset can run. (A test that only
  // checked kb-open after the reset would also pass if the class had flapped off on the panned resize.)
  const panned = await page.evaluate(({ innerHeight, height, offsetTop, scrollY }) => {
    const vv = window.visualViewport;
    Object.defineProperty(vv, 'height', { value: height, configurable: true });
    Object.defineProperty(vv, 'offsetTop', { value: offsetTop, configurable: true });
    Object.defineProperty(vv, 'scale', { value: 1, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: innerHeight, configurable: true });
    Object.defineProperty(window, 'scrollY', { value: scrollY, configurable: true });
    vv.dispatchEvent(new Event('resize'));
    return { kbOpen: document.documentElement.classList.contains('kb-open'), ot: Math.round(vv.offsetTop || 0) };
  }, { innerHeight: 446, height: 362, offsetTop: 253, scrollY: 253 });
  assert.equal(panned.kbOpen, true, 'the panned resize itself keeps kb-open on, before any reset can run');
  assert.equal(panned.ot, 253, 'the pan is still in place when the resize has been handled');
  await page.waitForTimeout(500);   // past the rAF re-anchor, its post-reset geometry read and the retry timer
  st = await kbState(page);
  assert.equal(st.kbOpen, true, 'a resize arriving while panned (innerHeight 446) must not flip kb-open off');
  assert.equal(st.focused, true, 'the prompt bar keeps focus through the shrunken-innerHeight pan');
  assert.equal(st.scrolls.length, 1, 'reanchorVisualViewport still calls window.scrollTo(0,0) once');
  assert.deepEqual(st.scrolls[0], [0, 0], 'the re-anchor is window.scrollTo(0,0)');
  assert.equal(st.vv.ot, 0, 'the pan was reset');
  assert.equal(await page.evaluate(() => window.innerHeight), 699, 'the reset restored the layout height');
  assert.ok(st.rect.top >= 0 && st.rect.bottom <= 362 + 1,
    `the prompt bar must sit inside the visible viewport [0, 362], got ${JSON.stringify(st.rect)}`);
  // The same pan predicate drives the inset and the re-anchor: a scrollY-only pan (offsetTop 0) is
  // re-anchored too.
  const beforeScrolls = st.scrolls.length;
  await setViewport(page, { innerHeight: 699, height: 362, offsetTop: 0, scrollY: 253 });
  await page.waitForTimeout(400);
  const syPan = await kbState(page);
  assert.equal(syPan.scrolls.length, beforeScrolls + 1, 'a scrollY-only pan is re-anchored too');
  assert.equal(await page.evaluate(() => window.scrollY), 0, 'the scrollY-only pan is reset');
  assert.equal(syPan.kbOpen, true, 'kb-open stays on through the scrollY-only pan');
});

// HAR-53 REOPEN (live gateway session): the first fix only sized the shell inside applyViewport, i.e.
// only when visualViewport fired 'resize'. On a real session the keyboard can present with NO resize
// event — Safari pans (offsetTop) and fires 'scroll' only — and the keyboard state is then learned from
// the pan sample / the 320ms focus check / the re-anchor callbacks, which read the inset WITHOUT ever
// shrinking #app. kb-open went on, the sheet collapsed to its composer at the bottom of the still-full
// layout height (drawn behind the keyboard, invisible), and keys typed after tapping the prompt-bar
// area went to the terminal. Every geometry sample must size the shell, and a pan-only sample must
// read the keyboard without needing a 'resize'.
test('a keyboard geometry learned only from a pan (no resize event) still sizes the shell and keeps the prompt bar in view', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await setKbSpy(page);
  await page.locator('#sheetbtn').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  assert.equal((await kbState(page)).focused, true, 'the sheet opens on Type with the prompt bar focused');
  const before = await kbState(page);
  assert.equal(before.appH, '844px', 'the shell starts at the layout height');
  // Safari presents the keyboard and pans: the visible height shrinks (695 -> 358) and offsetTop moves,
  // but NO 'resize' event is dispatched — only the pan's 'scroll'. (innerHeight stays the layout height.)
  await page.evaluate(() => {
    const vv = window.visualViewport;
    Object.defineProperty(vv, 'height', { value: 358, configurable: true });
    Object.defineProperty(vv, 'offsetTop', { value: 230, configurable: true });
    Object.defineProperty(vv, 'scale', { value: 1, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 695, configurable: true });
    vv.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(700);   // past the 320ms focus check, the re-anchor rAF and its 180ms retry
  const st = await kbState(page);
  assert.equal(st.focused, true, 'the prompt bar keeps focus');
  assert.equal(st.kbOpen, true, 'the pan-only keyboard reads as kb-open');
  assert.equal(st.appH, '358px', 'the shell must shrink to the visible height even without a resize event');
  assert.equal(st.vv.ot, 0, 'the panned visual viewport is re-anchored');
  assert.ok(st.rect.top >= 0 && st.rect.bottom <= 358 + 1,
    `the prompt bar must sit inside the visible viewport [0, 358], got ${JSON.stringify(st.rect)}`);
  await page.keyboard.type('go');
  assert.equal(await page.evaluate(() => document.getElementById('sheettext').value), 'go',
    'typing reaches the focused prompt bar, not the terminal');
  // Pan-only samples must NOT re-measure the grid: once the height has settled, repeated scroll events
  // at the same geometry send no further viewport ('v') frames. (The height change itself may produce a
  // bounded settled report through the terminal ResizeObserver; a storm would grow with every scroll.)
  const settled = (await viewFrames(page)).length;
  await page.evaluate(() => {
    const vv = window.visualViewport;
    for (let i = 0; i < 20; i++) vv.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(500);
  const afterChurn = (await viewFrames(page)).length;
  assert.ok(afterChurn - settled <= 1,
    `pan-only scroll churn must not re-measure the grid: ${afterChurn - settled} viewport frames after 20 scroll events`);
  // A pinch-zoomed pan-only sample must not read as a keyboard, must keep the layout height, and must
  // never be re-anchored (the zoom is the user's).
  const beforePinch = (await kbState(page)).scrolls.length;
  await page.evaluate(() => {
    const vv = window.visualViewport;
    Object.defineProperty(vv, 'height', { value: 422, configurable: true });
    Object.defineProperty(vv, 'offsetTop', { value: 150, configurable: true });
    Object.defineProperty(vv, 'scale', { value: 2, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
    vv.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(300);
  const pinch = await kbState(page);
  assert.equal(pinch.kbOpen, false, 'a pinched pan-only sample is not a keyboard');
  assert.equal(pinch.appH, '844px', 'a pinched pan-only sample keeps the layout height');
  assert.equal(pinch.scrolls.length, beforePinch, 'a zoomed pan is never re-anchored');
  // A resize after a scroll sample still reaches the normal resize path (no memo collision).
  await page.evaluate(() => {
    const vv = window.visualViewport;
    Object.defineProperty(vv, 'height', { value: 504, configurable: true });
    Object.defineProperty(vv, 'offsetTop', { value: 0, configurable: true });
    Object.defineProperty(vv, 'scale', { value: 1, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
    vv.dispatchEvent(new Event('resize'));
  });
  await page.waitForTimeout(500);
  const resized = await kbState(page);
  assert.equal(resized.kbOpen, true, 'a resize after a scroll sample still reads the keyboard');
  assert.equal(resized.appH, '504px', 'a resize after a scroll sample still sizes the shell');
  // Dismissal restores the layout height.
  await setViewport(page, { innerHeight: 844, height: 844, offsetTop: 0 });
  await page.waitForTimeout(400);
  const dismissed = await kbState(page);
  assert.equal(dismissed.kbOpen, false, 'dismissal drops kb-open');
  assert.equal(dismissed.appH, '844px', 'dismissal restores the layout height');
});

// A live relay reconnects on its own (or the socket opens after the tap that opened the sheet). The
// onopen handler focuses the terminal so a desktop user can type - on a phone that stole focus from the
// open Type sheet's prompt bar and sent the next keys to the session instead of the prompt.
test('a socket (re)connect must not steal focus from the open Type sheet', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await openSheet(page);
  assert.equal(await textFocused(page), true, 'the prompt bar holds focus before the reconnect');
  // Count socket opens so the test proves a second socket actually opened (a no-op connect() would
  // otherwise satisfy the focus assertion without ever running the guarded onopen callback).
  await page.evaluate(() => {
    window.__wsOpens = 0;
    const O = window.WebSocket;
    window.WebSocket = function (...a) { const s = new O(...a); s.addEventListener('open', () => { window.__wsOpens++; }); return s; };
    window.WebSocket.prototype = O.prototype;
  });
  await page.evaluate(s => connect(s), SESSION);
  await page.waitForFunction(() => window.__wsOpens >= 1);
  await page.waitForTimeout(400);
  assert.equal(await textFocused(page), true, 'a reconnect must not move focus off the prompt bar');
  assert.equal(await section(page), 'type', 'the sheet is still open on Type');
  await page.keyboard.type('hi');
  assert.equal(await page.evaluate(() => document.getElementById('sheettext').value), 'hi',
    'keys typed after a reconnect still reach the prompt');
});

// The keyboard button opens the KEYBOARD. It used to reopen the section that was open last (stored in
// mux_sheet_section, now gone). After a visit to Keys (the nav Keys item), Scroll or Pointer (the pad's
// chip opens Pointer) the next tap on the keyboard button landed on a panel with no keyboard and no
// focused prompt - and on Pointer one more tap hit "Open the mouse pad". The button now always opens
// Type; the sheet's own tabs still reach every section, and the nav Keys item and the pad chip keep
// their own behaviour.
test('the keyboard button always opens Type, whatever section was visited last', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  const closed = async () => {
    await page.evaluate(() => sheetClose());
    await page.waitForFunction(() => !document.getElementById('app').classList.contains('sheet-open'));
  };
  for (const sec of ['keys', 'scroll', 'pointer']) {
    await page.evaluate(s => sheetShow(s), sec);
    await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
    assert.equal(await section(page), sec, `sheetShow('${sec}') opens ${sec}`);
    await closed();
    await page.locator('#sheetbtn').click();
    await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
    assert.equal(await section(page), 'type', `after visiting ${sec}, the keyboard button opens Type`);
    assert.equal(await textFocused(page), true, `after visiting ${sec}, the prompt bar holds focus`);
    await closed();
  }
  // The real triggers. The nav Keys item opens Keys without raising the keyboard...
  await page.locator('[data-mobile-view="keys"]').click();
  await page.waitForFunction(() => document.getElementById('actionsheet').dataset.section === 'keys');
  assert.equal(await textFocused(page), false, 'the Keys section leaves the prompt bar unfocused');
  await closed();
  await page.locator('#sheetbtn').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  assert.equal(await section(page), 'type', 'after the nav Keys item, the keyboard button opens Type');
  assert.equal(await textFocused(page), true, 'after the nav Keys item, the prompt bar holds focus');
  await closed();
  // ...and the pad's chip opens Pointer (the pad is the screen; the chip hands back to the sheet).
  await page.evaluate(() => setPointerMode('mouse'));
  await page.waitForFunction(() => { const ui = document.getElementById('padui'); return ui && !ui.hidden; });
  await page.locator('#padkb').click();
  await page.waitForFunction(() => document.getElementById('actionsheet').dataset.section === 'pointer');
  await closed();
  await page.locator('#sheetbtn').click();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  assert.equal(await section(page), 'type', 'after the pad chip, the keyboard button opens Type');
  assert.equal(await textFocused(page), true, 'after the pad chip, the prompt bar holds focus');
});

// A phone tab that goes to the background and comes back (Home, another app, Safari tab switch) fires
// visibilitychange around the visual viewport coming and going. The instrumented live run on the 14 Pro
// logged exactly this: VIS hidden, then VIS visible with the keyboard briefly down (kb-open off) before
// the OS re-presented it - and in both cases the sheet, its section, aria-expanded, focus and the shell
// height must survive untouched. A second live gate failed only because a tap landed on the Pointer
// panel's "Open the mouse pad" (see the test above); no state was lost across the app switch itself.
async function setDocVisibility(page, state) {
  await page.evaluate(s => {
    Object.defineProperty(document, 'visibilityState', { value: s, configurable: true });
    Object.defineProperty(document, 'hidden', { value: s === 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}
const ariaExpanded = page => page.evaluate(() => document.getElementById('sheetbtn').getAttribute('aria-expanded'));

test('the open Type sheet survives a background/foreground with the keyboard up (live Run A)', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await openSheet(page);
  assert.equal(await section(page), 'type', 'the sheet is open on Type');
  assert.equal(await textFocused(page), true, 'the prompt bar is focused');
  await setViewport(page, { innerHeight: 844, height: 358, offsetTop: 0 });   // keyboard up: visible height 358
  await page.waitForTimeout(400);
  let st = await kbState(page);
  assert.equal(st.kbOpen, true, 'kb-open with the keyboard up');
  assert.equal(st.appH, '358px', 'the shell is sized to the visible height');
  // Background: the OS takes the keyboard away while the page is hidden (kb-open goes off)...
  await setDocVisibility(page, 'hidden');
  await setViewport(page, { innerHeight: 844, height: 844, offsetTop: 0 });
  await page.waitForTimeout(250);
  assert.equal(await sheetOpen(page), true, 'the sheet class survives the hidden moment');
  assert.equal(await sheetVisible(page), true, 'the sheet stays laid out while hidden');
  assert.equal(await section(page), 'type', 'still on Type while hidden');
  assert.equal(await ariaExpanded(page), 'true', 'aria-expanded stays true while hidden');
  // ...and foreground: the keyboard comes back.
  await setDocVisibility(page, 'visible');
  await setViewport(page, { innerHeight: 844, height: 358, offsetTop: 0 });
  await page.waitForTimeout(400);
  st = await kbState(page);
  assert.equal(st.focused, true, 'the prompt bar still holds focus after the app switch');
  assert.equal(st.kbOpen, true, 'kb-open is back with the keyboard');
  assert.equal(st.appH, '358px', 'the shell is sized to the visible height again');
  assert.equal(await sheetOpen(page), true, 'the sheet class survives the app switch');
  assert.equal(await sheetVisible(page), true, 'the sheet is visible after the app switch');
  assert.equal(await section(page), 'type', 'the sheet is still on Type');
  assert.equal(await ariaExpanded(page), 'true', 'aria-expanded is still true');
  await page.keyboard.type('ok');
  assert.equal(await page.evaluate(() => document.getElementById('sheettext').value), 'ok',
    'typing still reaches the prompt after the app switch');
});

test('the sheet left open with the keyboard dismissed survives a background/foreground (live Run B)', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page } = ctx;
  await openSheet(page);
  await setViewport(page, { innerHeight: 844, height: 358, offsetTop: 0 });
  await page.waitForTimeout(400);
  assert.equal((await kbState(page)).kbOpen, true, 'keyboard up first');
  // Accessory Done: keyboard down, sheet back to its full tabbed state.
  await setViewport(page, { innerHeight: 844, height: 844, offsetTop: 0 });
  await page.waitForTimeout(400);
  let st = await kbState(page);
  assert.equal(st.kbOpen, false, 'dismissal drops kb-open');
  assert.equal(st.appH, '844px', 'dismissal restores the layout height');
  assert.equal(await sheetOpen(page), true, 'the sheet stays open after dismissal');
  assert.equal(await sheetVisible(page), true, 'the tabbed sheet is visible after dismissal');
  assert.equal(await ariaExpanded(page), 'true', 'aria-expanded stays true');
  // Background then foreground with nothing else happening: the state must be exactly as left.
  await setDocVisibility(page, 'hidden');
  await page.waitForTimeout(250);
  await setDocVisibility(page, 'visible');
  await page.waitForTimeout(400);
  st = await kbState(page);
  assert.equal(st.kbOpen, false, 'kb-open is still off after the app switch');
  assert.equal(st.appH, '844px', 'the shell keeps the layout height');
  assert.equal(await sheetOpen(page), true, 'the sheet class survives the app switch');
  assert.equal(await sheetVisible(page), true, 'the tabbed sheet is still visible');
  assert.equal(await section(page), 'type', 'the sheet is still on Type');
  assert.equal(await ariaExpanded(page), 'true', 'aria-expanded is still true');
  // The sheet's own tabs still work after the switch, and switching back to Type focuses the prompt.
  await go(page, 'keys');
  await go(page, 'type');
  assert.equal(await textFocused(page), true, 'the Type tab still focuses the prompt bar after the app switch');
});

// HAR-54 review (AGY P1): a MODAL owns Escape while the Keys sheet is open. An open copy view / an open
// dialog sets #app inert WITHOUT closing the sheet; the Keys Escape handler must not swallow Escape,
// must not send ESC into the background PTY, and must not stop the modal from closing.
test('a modal owns Escape while the Keys sheet is open (HAR-54 P1)', async t => {
  const ctx = await boot(t); if (!ctx) return;
  const { page, host } = ctx;
  try {
    await openSheet(page);
    await go(page, 'keys');
    const mark = host.messages.length;
    // 1) The copy view (modal overlay, #app inert).
    await page.evaluate(() => openCopyView());
    assert.equal(await page.evaluate(() => document.getElementById('copyview').hidden), false, 'the copy view is open');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => document.getElementById('copyview').hidden), true, 'Escape closes the copy view');
    assert.equal(await page.evaluate(() => document.getElementById('actionsheet').hidden), false,
      'the sheet stays open behind the copy view');
    assert.deepEqual(inputFrames(host, mark), [], 'Escape in the copy view must not send ESC to the PTY');
    // 2) An open dialog (openDialog sets #app inert and shows the modal dialog).
    await page.evaluate(() => openDialog('#composedlg'));
    assert.equal(await page.evaluate(() => !!document.querySelector('dialog[open]')), true, 'the dialog is open');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => !!document.querySelector('dialog[open]')), false, 'Escape closes the dialog');
    assert.equal(await page.evaluate(() => document.getElementById('actionsheet').hidden), false,
      'the sheet stays open behind the dialog');
    assert.deepEqual(inputFrames(host, mark), [], 'Escape in the dialog must not send ESC to the PTY');
    // 3) With the modal gone (and nothing editable focused), Escape on Keys is the app's key again.
    await page.evaluate(() => { const a = document.activeElement; if (a && a.blur) a.blur(); });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    assert.equal(inputSince(host, mark), '\x1b', 'Escape on Keys reaches the app once the modal is gone');
    assert.equal(await page.evaluate(() => document.getElementById('actionsheet').hidden), false,
      'the Keys sheet still stays open on Escape');
  } finally { /* boot registers teardown */ }
});
