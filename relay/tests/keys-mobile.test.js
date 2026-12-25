'use strict';
// The Keys page on a phone. Four things a user reported, each asserted against what the HOST and the
// DOM actually show, not against any flag the page keeps about itself:
//   1. no key press resizes the terminal or shifts the page,
//   2. every key is reachable at 360 CSS px without horizontal scrolling,
//   3. Esc / Tab / arrows / Ctrl chords / Enter reach the gateway as their own bytes,
//   4. the soft keyboard (the xterm helper textarea taking focus) opens only on an explicit focus.
// A soft keyboard cannot be summoned in headless chromium, so "the keyboard opened" is observed as its
// cause: the helper textarea becoming document.activeElement, which is exactly what makes a phone raise it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { RelayHarness, freePort, launchBrowser } = require('./harness');

const INSTALL = 'npm install --save-dev playwright --package-lock=false\nnpx playwright install chromium';
const SESSION = 'keys-m';
const VIEWPORT = { width: 360, height: 740 };
const CUSTOM = [
  { label: 'Auto', seq: '\x1b[Z' }, { label: 'LongLabel12', seq: 'x' },
  { label: 'Another', seq: 'y' }, { label: 'Third one', seq: 'z' },
];

let browser = null, browserError = null;
test.before(async () => { try { browser = await launchBrowser(); } catch (e) { browserError = e; } });
test.after(async () => { if (browser) await browser.close(); });

const bytes = m => Buffer.from(String(m.d || ''), 'base64').toString('latin1');
const inputSince = (host, mark) => host.messages.slice(mark).filter(m => m.t === 'i').map(bytes).join('');

async function open(t) {
  const harness = new RelayHarness();
  harness.fixedPort = await freePort();
  harness.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${harness.fixedPort}`;
  await harness.start();
  const host = await harness.connectHost([{
    name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 30, owner: 'muxtee',
    gridOwner: 'local', hasCommand: false, shellOnly: true, ready: true,
  }]);
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  context.setDefaultTimeout(15000);
  // Record every frame the page puts on its socket: a 'v' frame is the page telling the relay its grid
  // changed size, which is what resizes the shared PTY.
  await context.addInitScript(custom => {
    window.__out = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) { try { window.__out.push(String(d)); } catch (e) {} return send.call(this, d); };
    localStorage.setItem('mux_custom', JSON.stringify(custom));
  }, CUSTOM);
  const page = await context.newPage();
  t.after(async () => { await context.close(); host.close(); await harness.stop(); });
  await page.goto(`http://127.0.0.1:${harness.port}/?s=${SESSION}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window._sessions && window._sessions.length > 0);
  await page.evaluate(n => connect(n), SESSION);
  await page.waitForFunction(() => !!document.querySelector('#term .xterm-helper-textarea'));
  await page.waitForTimeout(800);
  return { harness, host, page };
}

// Start from a blurred page: connecting the terminal legitimately focuses it, and the question is what
// NAVIGATING to Keys does on top of that.
// T9: the Keys nav item opens the ONE keyboard sheet in its Keys section (the old Keys page is gone).
async function goKeys(page) {
  await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
  await page.locator('[data-mobile-view="keys"]').tap();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  await page.waitForTimeout(400);
}

const helperFocused = page => page.evaluate(() =>
  !!(document.activeElement && document.activeElement.classList.contains('xterm-helper-textarea')));
const geometry = page => page.evaluate(() => {
  const r = sel => { const b = document.querySelector(sel).getBoundingClientRect(); return [Math.round(b.top), Math.round(b.height)]; };
  return { term: r('#term'), sheet: r('#actionsheet'), app: Math.round(document.querySelector('#app').getBoundingClientRect().height),
    scrollY: window.scrollY, scrollX: window.scrollX };
});
const viewFrames = page => page.evaluate(() => window.__out.filter(s => s[0] === 'v'));
const mode = (page, label) => page.locator('#actionsheet .shpanel.active .kmode', { hasText: label }).tap();
const coreKey = (page, re) => page.locator('#actionsheet .shpanel.active .key.core', { hasText: re }).first();
const anyKey = (page, re) => page.locator('#actionsheet .shpanel.active .key', { hasText: re }).first();

test('1. no key press resizes the terminal or shifts the page', async t => {
  if (!browser) return t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`);
  const { page } = await open(t);
  await goKeys(page);
  await page.waitForTimeout(500);
  const before = await geometry(page);
  const vBefore = (await viewFrames(page)).length;
  // Every mode tab, then keys. Switching modes swaps the keys under the thumb; nothing else may move.
  for (const label of ['nav', 'Fn', '{ }', '\u2605', '^']) {
    await mode(page, label);
    await page.waitForTimeout(500);
    assert.deepEqual(await geometry(page), before, `mode ${label} moved the page`);
  }
  for (const re of [/^Esc$/, /^Tab$/, /\u2191/, /\u23ce/, /^Ctrl$/, /^Alt$/, /^Shift$/]) {
    await anyKey(page, re).tap();
    await page.waitForTimeout(400);
    assert.deepEqual(await geometry(page), before, `key ${re} moved the page`);
  }
  await page.waitForTimeout(800);
  const after = await viewFrames(page);
  assert.equal(after.length, vBefore, `key presses made the page report a new grid size: ${JSON.stringify(after)}`);
});

test('2. every key is reachable at 360 CSS px without horizontal scrolling', async t => {
  if (!browser) return t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`);
  const { page } = await open(t);
  await goKeys(page);
  for (const label of ['^', 'nav', 'Fn', '{ }', '\u2605']) {
    await mode(page, label);
    await page.waitForTimeout(400);
    const m = await page.evaluate(() => {
      const bad = [];
      for (const b of document.querySelectorAll('#actionsheet .shpanel.active button')) {
        const r = b.getBoundingClientRect();
        if (r.width > 0 && (r.right > 360.5 || r.left < -0.5)) bad.push(`${b.textContent.trim()}@${Math.round(r.left)}-${Math.round(r.right)}`);
      }
      const kb = document.querySelector('#actionsheet');
      return { bad, docW: document.documentElement.scrollWidth, kbW: kb.scrollWidth, kbClient: kb.clientWidth };
    });
    assert.deepEqual(m.bad, [], `mode ${label}: keys outside 0..360: ${m.bad.join(' ')}`);
    assert.ok(m.docW <= 360, `mode ${label}: the page scrolls sideways (scrollWidth ${m.docW})`);
    assert.ok(m.kbW <= m.kbClient, `mode ${label}: the key panel scrolls sideways (${m.kbW} > ${m.kbClient})`);
  }
  // Every key of every mode can be brought under a finger: scroll it into view and hit-test its centre.
  for (const label of ['^', 'nav', 'Fn', '{ }', '\u2605']) {
    await mode(page, label);
    await page.waitForTimeout(300);
    const count = await page.locator('#actionsheet .shpanel.active button').count();
    for (let i = 0; i < count; i++) {
      const hit = await page.evaluate(n => {
        const b = document.querySelectorAll('#actionsheet .shpanel.active button')[n];
        b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const r = b.getBoundingClientRect();
        const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { name: b.textContent.trim(), ok: !!el && (el === b || b.contains(el)), left: r.left, right: r.right };
      }, i);
      assert.ok(hit.ok, `mode ${label}: key "${hit.name}" cannot be hit (covered or off-screen)`);
      assert.ok(hit.left >= -0.5 && hit.right <= 360.5, `mode ${label}: key "${hit.name}" is off the side`);
    }
  }
});

test('3. Esc, Tab, arrows, Ctrl chords and Enter reach the gateway as their own bytes', async t => {
  if (!browser) return t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`);
  const { host, page } = await open(t);
  await goKeys(page);
  const cases = [
    ['Esc', () => coreKey(page, /^Esc$/), '\x1b'],
    ['Tab', () => coreKey(page, /^Tab$/), '\t'],
    ['Shift-Tab', () => coreKey(page, /\u21e7Tab/), '\x1b[Z'],
    ['Enter', () => coreKey(page, /\u23ce/), '\r'],
    ['Up', () => coreKey(page, /\u2191/), '\x1b[A'],
    ['Down', () => coreKey(page, /\u2193/), '\x1b[B'],
    ['Left', () => coreKey(page, /\u2190/), '\x1b[D'],
    ['Right', () => coreKey(page, /\u2192/), '\x1b[C'],
    ['Ctrl-C (^C key)', () => anyKey(page, /^\^C$/), '\x03'],
    ['Ctrl-D (^D key)', () => anyKey(page, /^\^D$/), '\x04'],
  ];
  const seen = {};
  for (const [label, loc, want] of cases) {
    const mark = host.messages.length;
    await loc().tap();
    await page.waitForTimeout(250);
    const got = inputSince(host, mark);
    seen[label] = got;
    assert.equal(got, want, `${label}: the host received ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  }
  // A sticky Ctrl then an arrow is the combined chord, once, and the modifier is spent afterwards.
  let mark = host.messages.length;
  await anyKey(page, /^Ctrl$/).tap();
  await coreKey(page, /\u2191/).tap();
  await page.waitForTimeout(250);
  seen['Ctrl+Up'] = inputSince(host, mark);
  assert.equal(seen['Ctrl+Up'], '\x1b[1;5A', 'Ctrl+Up');
  mark = host.messages.length;
  await coreKey(page, /\u2191/).tap();
  await page.waitForTimeout(250);
  assert.equal(inputSince(host, mark), '\x1b[A', 'Ctrl must not stick after one key');
  // A burst of Esc presses must all arrive: none may be eaten by a focus change between taps.
  mark = host.messages.length;
  for (let i = 0; i < 4; i++) await coreKey(page, /^Esc$/).tap();
  await page.waitForTimeout(300);
  assert.equal(inputSince(host, mark), '\x1b'.repeat(4), 'four Esc taps');
  console.log('KEY BYTES ' + JSON.stringify(seen));
});

test('4. the soft keyboard opens only on explicit focus, never on navigating to Keys or pressing a key', async t => {
  if (!browser) return t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`);
  const { page } = await open(t);
  await goKeys(page);
  assert.equal(await helperFocused(page), false, 'navigating to Keys focused the terminal textarea (soft keyboard opens)');
  // Pressing keys is not an invitation to type either.
  for (const re of [/^Esc$/, /^Tab$/, /\u2191/, /\u23ce/, /^\^C$/]) {
    await anyKey(page, re).tap();
    await page.waitForTimeout(300);
    assert.equal(await helperFocused(page), false, `pressing ${re} raised the soft keyboard`);
  }
  // Explicit focus still works, and while the user is typing the keys must not take the keyboard away.
  await page.evaluate(() => term.focus());
  assert.equal(await helperFocused(page), true, 'explicit focus must still open the keyboard');
  await anyKey(page, /^Esc$/).tap();
  await page.waitForTimeout(300);
  assert.equal(await helperFocused(page), true, 'a key press must not dismiss a keyboard the user opened');
});

test('5. opening Keys or closing the sheet preserves a terminal focus the user already had', async t => {
  if (!browser) return t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`);
  const { page } = await open(t);
  // Type in the terminal (helper focused), then tap the Keys nav: the sheet must open WITHOUT blurring
  // the terminal. The reported trap was Keys nav stealing focus so typing silently stopped.
  await page.evaluate(() => term.focus());
  assert.equal(await helperFocused(page), true, 'explicit terminal focus');
  await page.locator('[data-mobile-view="keys"]').tap();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  await page.waitForTimeout(250);
  assert.equal(await helperFocused(page), true,
    'opening the Keys sheet stole focus from the terminal (typing would stop until the pane was tapped)');
  for (const re of [/^Esc$/, /\u2191/, /^\^C$/]) {
    await anyKey(page, re).tap();
    await page.waitForTimeout(200);
    assert.equal(await helperFocused(page), true, `pressing ${re} in Keys stole terminal focus`);
  }
  await page.locator('#sheetclose').tap();
  await page.waitForFunction(() => document.getElementById('actionsheet').hidden);
  await page.waitForTimeout(200);
  assert.equal(await helperFocused(page), true, 'closing the sheet stole focus from the terminal');
});

test('6. leaving the Type prompt bar blurs the sheet field (not the terminal helper)', async t => {
  if (!browser) return t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`);
  const { page } = await open(t);
  await page.locator('[data-mobile-view="keys"]').tap();
  await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
  await page.locator('[data-sheet="type"]').tap();
  await page.waitForFunction(() => document.getElementById('sheettext') === document.activeElement);
  await page.locator('[data-sheet="keys"]').tap();
  await page.waitForFunction(() => document.getElementById('actionsheet').dataset.section === 'keys');
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id === 'sheettext'), false,
    'leaving Type must blur the sheet composer');
  assert.equal(await helperFocused(page), false, 'leaving Type must not focus the terminal helper');
});
