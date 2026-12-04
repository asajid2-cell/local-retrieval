'use strict';
// VOICE TYPING INTO THE TERMINAL.
//
// The report (owner, 2026-12-04, from a phone): "Voice typing duplicates inputs and leads to insane
// outputs."
//
// The mobile forwarder owns the helper textarea and forwards DELTAS against a baseline. Browser dictation
// does not deliver a word once: it delivers a composition (interim updates while the recogniser refines
// the phrase) and then the committed text, and keyboards also re-commit the phrase as an input event.
// Two things in the forwarder turn that into duplication:
//
//  1. A COMPOSITION COMMIT THAT REPLACES TEXT IS RE-ANCHORED INSTEAD OF APPLIED. Gboard/Apple rewrite the
//     dictated phrase at commit (auto-capitalisation, auto-punctuation, a corrected word): the field goes
//     "hello" -> "Hello". The commit arrives as compositionend, whose event carries no inputType, so
//     taFlushDelta() sees the baseline shrink and treats it as a LOST baseline - it drops the five
//     deletions and sends "Hello" as an append. The host receives "helloHello": the word is duplicated.
//     Measured below.
//
//  2. THE COMMIT INPUT IS CLASSIFIED AS A PASTE. Chrome/Safari deliver the committed text as an
//     `input` whose inputType is `insertFromComposition`; the forwarder's /^insertFrom/ paste branch
//     resets the baseline AND clears the helper textarea, so the field loses the dictated line and the
//     next event re-sends it.
//
// The invariant: one committed phrase is exactly one set of edits, so the host's line equals what the
// field says - no duplicated word, no second send.
const test = require('node:test');
const assert = require('node:assert/strict');
const { RelayHarness, freePort, launchBrowser } = require('./harness');

const INSTALL = 'npm install --save-dev playwright --package-lock=false\nnpx playwright install chromium';
const SESSION = 'phone';

let browser = null, browserError = null;
test.before(async () => {
  try { browser = await launchBrowser(); } catch (e) { browserError = e; }
});
test.after(async () => { if (browser) await browser.close(); });

async function withPhone(t, fn) {
  if (!browser) { t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`); return; }
  const harness = new RelayHarness();
  let host = null, context = null;
  try {
    harness.fixedPort = await freePort();
    harness.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${harness.fixedPort}`;
    await harness.start();
    host = await harness.connectHost([{
      name: SESSION, alive: true, created: Date.now(), cols: 60, rows: 30,
      hasCommand: false, shellOnly: true, ready: true,
    }]);
    context = await browser.newContext({
      viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, locale: 'en-US',
    });
    context.setDefaultTimeout(15000);
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${harness.port}/?s=${SESSION}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window._sessions && window._sessions.some(s => s.name === 'phone'));
    await page.evaluate(() => connect('phone'));
    await page.waitForFunction(() => !!document.querySelector('#term .xterm-helper-textarea'));
    await page.waitForTimeout(400);
    await page.evaluate(() => document.querySelector('#term .xterm-helper-textarea').focus());
    await fn({ harness, host, page });
  } finally {
    if (context) await context.close();
    if (host) host.close();
    await harness.stop();
  }
}

// Everything the host received on the input seam since `mark`.
function inputSince(host, mark) {
  return host.messages.slice(mark)
    .filter(m => m && m.t === 'i')
    .map(m => { try { return Buffer.from(String(m.d || ''), 'base64').toString('utf8'); } catch (e) { return ''; } })
    .join('');
}

// What a phone terminal line looks like after applying the bytes the host received.
function applyBytes(start, bytes) {
  let line = start;
  for (const ch of bytes) {
    if (ch === '\x7f') line = line.slice(0, -1);
    else line += ch;
  }
  return line;
}

// Dispatch the event shapes a dictating keyboard uses at the helper textarea, in page context.
function dictate(page, steps) {
  return page.evaluate(steps => {
    const h = document.querySelector('#term .xterm-helper-textarea');
    const fireComp = (type, props) => h.dispatchEvent(new CompositionEvent(type, Object.assign({ bubbles: true, cancelable: true }, props)));
    const fireInput = (props) => {
      const ev = new InputEvent('input', Object.assign({ bubbles: true, cancelable: true }, props));
      // Some Chromium builds drop inputType from the constructor on this page; the browser's own events
      // always carry it, so pin the field the handler reads.
      if (props.inputType && ev.inputType !== props.inputType) Object.defineProperty(ev, 'inputType', { value: props.inputType });
      h.dispatchEvent(ev);
    };
    for (const s of steps) {
      if (s.op === 'value') h.value = s.v;
      else if (s.op === 'input') { h.value = s.v; fireInput({ inputType: s.inputType, data: s.data, isComposing: !!s.isComposing }); }
      else fireComp(s.type, { data: s.data });
    }
    return h.value;
  }, steps);
}

test('a commit that rewrites the dictated word replaces it on the host, never appends it', async t => {
  await withPhone(t, async ({ host, page }) => {
    await page.evaluate(() => resetTaDelta(true));
    const mark = host.messages.length;
    const field = await dictate(page, [
      // phrase 1: "hello" is dictated and committed
      { type: 'compositionstart', data: '' },
      { op: 'input', inputType: 'insertCompositionText', data: 'hello', isComposing: true, v: 'hello' },
      { type: 'compositionend', data: 'hello' },
      // the keyboard now auto-capitalises the dictated word: a new composition that REWRITES the field
      { type: 'compositionstart', data: '' },
      { op: 'input', inputType: 'insertCompositionText', data: 'Hello', isComposing: true, v: 'Hello' },
      { type: 'compositionend', data: 'Hello' },
    ]);
    const sent = inputSince(host, mark);
    assert.equal(field, 'Hello', 'the field holds the keyboard\'s final text');
    assert.equal(applyBytes('', sent), 'Hello',
      `the host's line must equal the field after a corrected dictation; got ${JSON.stringify(sent)}`);
    assert.ok(!sent.endsWith('helloHello'), 'the corrected word must not be appended after the old one');
  });
});

test('one committed phrase is one send, even when the browser also emits the commit as an input', async t => {
  await withPhone(t, async ({ host, page }) => {
    await page.evaluate(() => resetTaDelta(true));
    const mark = host.messages.length;
    const field = await dictate(page, [
      { type: 'compositionstart', data: '' },
      { op: 'input', inputType: 'insertCompositionText', data: 'hello', isComposing: true, v: 'hello' },
      { type: 'compositionend', data: 'hello' },
      // the browser also delivers the committed text as an input event
      { op: 'input', inputType: 'insertFromComposition', data: 'hello', isComposing: false, v: 'hello' },
    ]);
    await page.waitForTimeout(200);
    const sent = inputSince(host, mark);
    assert.equal(sent, 'hello', `the phrase must reach the host exactly once; got ${JSON.stringify(sent)}`);
    assert.equal(field, 'hello', 'and the commit input must not clear the dictated line');
  });
});
