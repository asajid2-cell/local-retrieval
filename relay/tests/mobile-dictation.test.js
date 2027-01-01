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
const { RelayHarness, freePort, launchBrowser, waitFor } = require('./harness');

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
// A real browser fires beforeinput (with the field still in its PRE-EDIT state) before every input event;
// the forwarder reads that pre-edit value to tell a rewrite of known text from a silently reset field.
function dictate(page, steps) {
  return page.evaluate(steps => {
    const h = document.querySelector('#term .xterm-helper-textarea');
    const fireComp = (type, props) => h.dispatchEvent(new CompositionEvent(type, Object.assign({ bubbles: true, cancelable: true }, props)));
    const fireBefore = (props) => {
      const ev = new InputEvent('beforeinput', Object.assign({ bubbles: true, cancelable: true }, props));
      if (props.inputType && ev.inputType !== props.inputType) Object.defineProperty(ev, 'inputType', { value: props.inputType });
      h.dispatchEvent(ev);
    };
    const fireInput = (props) => {
      const ev = new InputEvent('input', Object.assign({ bubbles: true, cancelable: true }, props));
      // Some Chromium builds drop inputType from the constructor on this page; the browser's own events
      // always carry it, so pin the field the handler reads.
      if (props.inputType && ev.inputType !== props.inputType) Object.defineProperty(ev, 'inputType', { value: props.inputType });
      h.dispatchEvent(ev);
    };
    for (const s of steps) {
      if (s.op === 'value') h.value = s.v;
      else if (s.op === 'input') { fireBefore({ inputType: s.inputType, data: s.data }); h.value = s.v; fireInput({ inputType: s.inputType, data: s.data, isComposing: !!s.isComposing }); }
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
    await waitFor(() => inputSince(host, mark).includes('Hello'), 'the corrected word reaches the host');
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

// HAR-53 r6: voice typing directly into the terminal prompt (owner, 2026-12-31: "voice typing directly
// into the prompt bar just duplicates utterances": "this is me voice typing into the prom" + "this is me,
// voice typing into the prompt bar as you can see"). iOS dictation re-transcribes the WHOLE phrase on
// every update: a plain input event (insertText, no composition) whose value rewrites the field from the
// start and whose data carries the full new phrase. The shared prefix says this is a rewrite of the tail,
// not a lost baseline, so the diff (backspaces + new tail) has to be applied; the old append-only
// re-anchor put the whole new phrase after the interim one.
test('dictation revisions that rewrite the phrase replace the tail instead of appending it (HAR-53 r6)', async t => {
  await withPhone(t, async ({ host, page }) => {
    await page.evaluate(() => resetTaDelta(true));
    const mark = host.messages.length;
    const interim = 'this is me voice typing into the prom';
    const revised = 'this is me, voice typing into the prompt bar as you can see';
    const field = await dictate(page, [
      { op: 'input', inputType: 'insertText', data: interim, isComposing: false, v: interim },
      { op: 'input', inputType: 'insertText', data: revised, isComposing: false, v: revised },
    ]);
    await waitFor(() => inputSince(host, mark).includes('as you can see'), 'the revision reaches the host');
    const sent = inputSince(host, mark);
    assert.equal(field, revised, 'the field holds the last revision');
    assert.equal(applyBytes('', sent), revised,
      `the host's line must equal the field after a dictation revision; got ${JSON.stringify(sent)}`);
    assert.ok(!sent.includes(interim + revised), 'the revision must replace the interim phrase, never append it');
  });
});

// HAR-53 PR #28 review (Dot Round 1 + Round 2): the dictation rewrite may only delete when the field it
// is rewriting is the baseline the forwarder actually sent. After a SILENT reset (the field cleared behind
// the forwarder's back) any typed insert - even a longer one that starts with the stale baseline's first
// characters - is a new utterance on an empty field, so it must stay an append-only re-anchor.
test('a longer, same-prefix insertion after a silent reset stays an append-only re-anchor (HAR-53 r6)', async t => {
  await withPhone(t, async ({ host, page }) => {
    await page.evaluate(() => resetTaDelta(true));
    const mark = host.messages.length;
    // baseline: "hello" sent to the host, then the field is cleared behind the forwarder (no event).
    await dictate(page, [
      { op: 'input', inputType: 'insertText', data: 'hello', isComposing: false, v: 'hello' },
    ]);
    await waitFor(() => inputSince(host, mark).includes('hello'), 'the baseline reaches the host');
    const before = host.messages.length;
    const typed = 'heyy there';   // cp=2 ('he'), 10 chars > 5, data === v - but pre-edit is '' not 'hello'
    const field = await dictate(page, [
      { op: 'value', v: '' },
      { op: 'input', inputType: 'insertText', data: typed, isComposing: false, v: typed },
    ]);
    await waitFor(() => inputSince(host, before).length > 0, 'the reset insert reaches the host');
    const out = inputSince(host, before);
    assert.equal(field, typed, 'the field holds the new utterance');
    assert.ok(!out.includes('\x7f'), `a silent reset must never emit backspaces; got ${JSON.stringify(out)}`);
    assert.equal(applyBytes('hello', out), 'hello' + typed,
      'the new utterance is appended to the stale line, never swapped into it');
  });
});

// HAR-53 PR #28 review (Dot Round 3): the pre-edit snapshot is evidence for ONE edit only. A canceled
// beforeinput (defaultPrevented), or a snapshot an input never followed, must not be consumed by a later
// input that arrives with no beforeinput of its own after a silent reset.
test('a canceled or expired beforeinput snapshot never authorises a dictation rewrite (HAR-53 r6)', async t => {
  await withPhone(t, async ({ host, page }) => {
    await page.evaluate(() => resetTaDelta(true));
    const mark = host.messages.length;
    await dictate(page, [{ op: 'input', inputType: 'insertText', data: 'hello', isComposing: false, v: 'hello' }]);
    await waitFor(() => inputSince(host, mark).includes('hello'), 'the baseline reaches the host');
    const before = host.messages.length;
    const field = await page.evaluate(() => {
      const h = document.querySelector('#term .xterm-helper-textarea');
      // a beforeinput the page CANCELS - its snapshot must not survive as edit evidence
      const cancel = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: 'x' });
      h.dispatchEvent(cancel); cancel.preventDefault();
      // the field is cleared silently, then one insert arrives with NO beforeinput of its own
      h.value = '';
      const typed = 'heyy there';
      h.value = typed;
      const input = new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: typed });
      Object.defineProperty(input, 'inputType', { value: 'insertText' });
      h.dispatchEvent(input);
      return h.value;
    });
    await waitFor(() => inputSince(host, before).length > 0, 'the insert reaches the host');
    const out = inputSince(host, before);
    assert.equal(field, 'heyy there', 'the field holds the new utterance');
    assert.ok(!out.includes('\x7f'), `a canceled pre-edit snapshot must not authorise deletes; got ${JSON.stringify(out)}`);
    assert.equal(applyBytes('hello', out), 'helloheyy there', 'the new utterance is appended to the stale line');
    // A same-task MISMATCHED beforeinput (event data 'x', the input carries the whole new utterance) is no
    // evidence either - checked synchronously, without waiting for any timer.
    const beforeM = host.messages.length;
    const fieldM = await page.evaluate(() => {
      const h = document.querySelector('#term .xterm-helper-textarea');
      const be = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: 'x' });
      h.dispatchEvent(be);
      h.value = '';
      const typed = 'heyy theZZ there more';
      h.value = typed;
      const input = new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: typed });
      Object.defineProperty(input, 'inputType', { value: 'insertText' });
      h.dispatchEvent(input);
      return h.value;
    });
    await waitFor(() => inputSince(host, beforeM).length > 0, 'the mismatched insert reaches the host');
    const outM = inputSince(host, beforeM);
    assert.equal(fieldM, 'heyy theZZ there more', 'the field holds the new utterance');
    assert.ok(!outM.includes('\x7f'), `a mismatched pre-edit snapshot must not authorise deletes; got ${JSON.stringify(outM)}`);
    assert.equal(applyBytes('heyy there', outM), 'heyy there' + 'heyy theZZ there more',
      'the new utterance is appended to the stale line');
    // An ORPHAN beforeinput (uncanceled, never followed by an input): one within the TTL is dropped at the
    // end of its task, and one older than the TTL expires. Both inserts are LONGER diverging same-prefix
    // values (the shape that would otherwise pass the rewrite gate) after a silent reset.
    const orphan = async (typed, delayMs) => {
      const before2 = host.messages.length;
      const f = await page.evaluate(({ typed, delayMs }) => new Promise(res => {
        const h = document.querySelector('#term .xterm-helper-textarea');
        const orphan = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: 'x' });
        h.dispatchEvent(orphan);
        setTimeout(() => {
          h.value = '';
          h.value = typed;
          const input = new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: typed });
          Object.defineProperty(input, 'inputType', { value: 'insertText' });
          h.dispatchEvent(input);
          res(h.value);
        }, delayMs);
      }), { typed, delayMs });
      await waitFor(() => inputSince(host, before2).length > 0, 'the orphan-scenario insert reaches the host');
      return { field: f, out: inputSince(host, before2) };
    };
    const withinTtl = await orphan('heyy theXX much longer', 30);   // longer than 'heyy there' (10 -> 22)
    assert.equal(withinTtl.field, 'heyy theXX much longer', 'the field holds the new utterance');
    assert.ok(!withinTtl.out.includes('\x7f'),
      `an orphan pre-edit snapshot inside the TTL must not authorise deletes; got ${JSON.stringify(withinTtl.out)}`);
    assert.equal(applyBytes('heyy there', withinTtl.out), 'heyy there' + 'heyy theXX much longer',
      'the new utterance is appended to the stale line');
    const afterExpiry = await orphan('heyy theXX much longZZ and more', 700);   // 22 -> 32, diverges at cp 20
    assert.ok(!afterExpiry.out.includes('\x7f'),
      `an expired pre-edit snapshot must not authorise deletes; got ${JSON.stringify(afterExpiry.out)}`);
    assert.equal(applyBytes('heyy theXX much longer', afterExpiry.out),
      'heyy theXX much longer' + 'heyy theXX much longZZ and more', 'the new utterance is appended to the stale line');
  });
});

test('a reset with no shared prefix still re-anchors instead of deleting (HAR-24 rule unchanged)', async t => {
  await withPhone(t, async ({ host, page }) => {
    await page.evaluate(() => resetTaDelta(true));
    const mark = host.messages.length;
    // The field held "hello world"; it is reset behind our back and the next insert shares nothing with
    // the stale baseline - that stays an append-only re-anchor (no burst of DELs).
    const baseline = host.messages.length;
    await dictate(page, [
      { op: 'input', inputType: 'insertText', data: 'hello world', isComposing: false, v: 'hello world' },
    ]);
    await waitFor(() => host.messages.slice(baseline).some(m => m && m.t === 'i'), 'the first phrase reaches the host');
    const before = host.messages.length;
    const sent = await dictate(page, [
      { op: 'value', v: '' },
      { op: 'input', inputType: 'insertText', data: ' ', isComposing: false, v: ' ' },
    ]);
    await waitFor(() => inputSince(host, before).length > 0, 'the reset insert reaches the host');
    const out = inputSince(host, before);
    assert.equal(sent, ' ', 'the field holds only the new insert');
    assert.ok(!out.includes('\x7f'), `a reset insert must not emit backspaces; got ${JSON.stringify(out)}`);
    assert.equal(applyBytes('hello world', out), 'hello world ', 'the stale line is extended, never eaten');
    assert.ok(inputSince(host, mark).length > 0);
    // HAR-53 PR #28 review (Gemini Web Neon High): the reset insert can also START WITH the same character
    // as the stale baseline (after an HAR-24 re-anchor the baseline even starts with a space). That shares a
    // prefix (cp > 0) but its data is the single typed char, not a longer phrase - it must stay an
    // append-only re-anchor, never a DEL burst.
    const baseline2 = host.messages.length;
    await dictate(page, [
      { op: 'value', v: ' hello world' },
      { op: 'input', inputType: 'insertText', data: ' hello world', isComposing: false, v: ' hello world' },
    ]);
    await waitFor(() => host.messages.slice(baseline2).some(m => m && m.t === 'i'), 'the second phrase reaches the host');
    const before2 = host.messages.length;
    const sent2 = await dictate(page, [
      { op: 'value', v: '' },
      { op: 'input', inputType: 'insertText', data: ' ', isComposing: false, v: ' ' },
    ]);
    await waitFor(() => inputSince(host, before2).length > 0, 'the same-first-char reset insert reaches the host');
    const out2 = inputSince(host, before2);
    assert.equal(sent2, ' ', 'the field holds only the new insert');
    assert.ok(!out2.includes('\x7f'), `a same-first-char reset insert must not emit backspaces; got ${JSON.stringify(out2)}`);
    assert.equal(applyBytes(' hello world', out2), ' hello world ', 'the stale line is extended, never eaten');
  });
});
