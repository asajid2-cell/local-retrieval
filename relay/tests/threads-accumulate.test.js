'use strict';
// The conversation view must remember what it has seen.
//
// Measured live 2026-11-13 on all six teed tabs: every viewer's xterm buffer held `bufLen === rows` -
// ZERO lines of scrollback. An agent TUI repaints in place with absolute cursor addressing (494 CUP
// sequences, no scroll region, no newline scrolling in muxd's ring), and replaying that whole 240 KB ring
// into a headless xterm yields the same 0 lines. So the history is not in the byte stream at all: no
// replay depth, snapshot size or scrollback setting can recover it, and the mirror is faithful precisely
// because the app never emits it.
//
// That is the "it stops pretty early - it doesn't let us view more than a couple of events back" report.
// The only place it can be answered is the render: accumulate the turns as the screen shows them, and
// render the accumulation. These cases drive `accumulateThreads` directly, which is the rule under test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function fnSrc(name) {
  const i = SRC.indexOf('function ' + name);
  assert.ok(i >= 0, `function ${name} not found`);
  let depth = 0, started = false, j = i;
  for (; j < SRC.length; j++) {
    const c = SRC[j];
    if (c === '{') { depth++; started = true; }
    else if (c === '}') { depth--; if (started && depth === 0) { j++; break; } }
  }
  return SRC.slice(i, j);
}

function harness() {
  const sandbox = {
    current: 'tab-test',
    threadAccum: {},
    THREADS_KEEP: 400,
    THREADS_KEEP_CHARS: 400000,
    window: {},
  };
  // The real grouping is used, so what is asserted is what the phone renders. threads.js installs itself
  // on `window`, which a browser has and node does not - so it is loaded against the sandbox's window
  // instead of required into this module's (empty) global.
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const threadsSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8');
  vm.runInContext(threadsSrc, sandbox);
  assert.ok(sandbox.MuxThreads, 'threads.js installs MuxThreads on the window it is given');
  vm.createContext(sandbox);
  vm.runInContext(
    fnSrc('threadsKey') + '\n'
    + fnSrc('accumulateThreads')
    + '\n;this.accumulate = accumulateThreads;',
    sandbox);
  return sandbox;
}

const msg = (role, text) => ({ role, text, lead: '', kind: 'text' });

test('a turn that scrolls off the screen stays in the conversation', () => {
  const s = harness();
  s.accumulate([msg('user', 'first question'), msg('assistant', 'first answer')]);
  // The app repaints; only the newest turn is on screen now.
  const grown = s.accumulate([msg('assistant', 'second answer')]);
  const texts = grown.map(m => m.text);
  assert.ok(texts.includes('first question'), 'the earliest turn is still there');
  assert.ok(texts.includes('first answer'));
  assert.ok(texts.includes('second answer'), 'and the new one was appended');
  assert.equal(texts.filter(t => t === 'first answer').length, 1, 'nothing is duplicated');
});

test('a streaming reply updates in place instead of appearing twice', () => {
  const s = harness();
  s.accumulate([msg('assistant', 'Working on it')]);
  const mid = s.accumulate([msg('assistant', 'Working on it\n\nHalf done')]);
  assert.equal(mid.filter(m => /Working on it/.test(m.text)).length, 1,
    'a longer body for the SAME turn replaces the shorter one');
  assert.match(mid.find(m => /Working on it/.test(m.text)).text, /Half done/);

  const done = s.accumulate([msg('assistant', 'Working on it\n\nHalf done\n\nFinished')]);
  assert.equal(done.filter(m => /Working on it/.test(m.text)).length, 1);
  assert.match(done.find(m => /Working on it/.test(m.text)).text, /Finished/);
});

test('a screen that still holds the last few turns does not duplicate them', () => {
  const s = harness();
  s.accumulate([msg('user', 'one'), msg('assistant', 'two')]);
  // The next screen still shows both, plus a new turn - the ordinary case where the screen has not
  // scrolled the older turns off yet.
  const out = s.accumulate([msg('user', 'one'), msg('assistant', 'two'), msg('assistant', 'three')]);
  assert.deepEqual(Array.from(out, m => m.text), ['one', 'two', 'three'],
    'the overlap is recognised, so the list is not one copy per repaint');
});

test('two different turns that open the same way are not merged', () => {
  const s = harness();
  s.accumulate([msg('assistant', 'Fix 2 - the sound every frame'), msg('user', 'next')]);
  // A later turn with the same opening line is a DIFFERENT turn: the alignment is positional, so it is
  // appended rather than rewriting history.
  const out = s.accumulate([msg('assistant', 'Fix 2 - the sound every frame'), msg('user', 'again')]);
  assert.equal(out.filter(m => /Fix 2/.test(m.text)).length, 2,
    'matching on the opening alone would erase one of two real turns');
});

test('the accumulation is bounded, and drops the OLDEST turns first', () => {
  const s = harness();
  s.THREADS_KEEP = 5;
  for (let i = 0; i < 12; i++) s.accumulate([msg('assistant', 'turn ' + i)]);
  const out = s.accumulate([msg('assistant', 'turn 12')]);
  assert.ok(out.length <= 5, `the list stays bounded, got ${out.length}`);
  assert.ok(out.some(m => /turn 12/.test(m.text)), 'the newest turn is kept');
  assert.ok(!out.some(m => /turn 0$/.test(m.text)), 'the oldest turns are the ones evicted');
});

test('the character budget bounds a wall of output too', () => {
  const s = harness();
  s.THREADS_KEEP_CHARS = 1000;
  for (let i = 0; i < 10; i++) s.accumulate([msg('tool', 'x'.repeat(400) + ' ' + i)]);
  const out = s.accumulate([msg('assistant', 'newest')]);
  const total = out.reduce((n, m) => n + m.text.length, 0);
  assert.ok(total <= 1400, `the record stays inside its budget, got ${total} chars`);
  assert.ok(out.some(m => m.text === 'newest'), 'and the newest turn still arrives');
});

test('the record is per session, and a switch starts a new one', () => {
  const s = harness();
  s.accumulate([msg('assistant', 'only in A')]);
  s.current = 'tab-other';
  const b = s.accumulate([msg('assistant', 'only in B')]);
  assert.deepEqual(Array.from(b, m => m.text), ['only in B'], 'a different session does not inherit the record');
  // And switching back finds the first session's record still intact.
  s.current = 'tab-test';
  const a = s.accumulate([msg('assistant', 'only in A')]);
  assert.deepEqual(Array.from(a, m => m.text), ['only in A']);
});

// HAR-56 reopened regression: the real live screen has mutable spinner/status + thought token counters and
// gateway footer rows. Replaying the captured 51-row screen across ticks must keep one history, not append
// the whole visible block per repaint.
const LIVE_CAP = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'har56-live-screen.json'), 'utf8'));
function liveScreen(tick) {
  const rows = LIVE_CAP.rows.map(r => Object.assign({}, r));
  for (const r of rows) {
    if (/Nebulizing/.test(r.text)) {
      r.text = r.text.replace(/\(\d+s\b/, '(' + (49 + tick) + 's').replace(/↓\s*[\d.]+k tokens/, '↓ ' + (2.2 + tick / 10).toFixed(1) + 'k tokens');
    }
    if (/Thinking… 4s/.test(r.text)) {
      r.text = r.text.replace(/4s · ~422 tokens/, (4 + tick) + 's · ~' + (422 + tick * 3) + ' tokens');
    }
    if (/in\s*·\s*280 out\s*·\s*context/.test(r.text)) {
      r.text = r.text.replace(/712 in · 280 out/, (712 + tick) + ' in · ' + (280 + tick) + ' out');
    }
  }
  return sInspect(rows);
}
function sInspect(rows) {
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8'), sandbox);
  return sandbox.window.MuxThreads.inspectScreen(rows, 'normal', LIVE_CAP.cols).messages;
}

test('HAR-56 live capture: 50 repaint ticks do not duplicate the visible screen block', () => {
  const s = harness();
  const first = s.accumulate(liveScreen(0));
  const firstIds = Array.from(first, m => m.id);
  assert.ok(first.length >= 6 && first.length <= 12, `expected the captured screen to segment into a tight block, got ${first.length}`);
  for (let tick = 1; tick <= 50; tick++) {
    const next = s.accumulate(liveScreen(tick));
    assert.equal(next.length, first.length, `tick ${tick} must not append a duplicate block`);
    assert.deepEqual(Array.from(next, m => m.id), firstIds, `tick ${tick} must keep stable message ids`);
    assert.equal(next.filter(m => /Nebulizing/.test(m.text)).length, 0, 'transient spinner stays chrome, not a bubble');
  }
  assert.equal(s.threadAccum['tab-test'].msgs.length, first.length, 'raw accumulation stays bounded to the visible turns');
});

test('HAR-56 live capture: a clipped top fragment scrolled off still aligns and only appends the new turn', () => {
  const s = harness();
  const base = s.accumulate(liveScreen(0));
  const raw = liveScreen(0);
  assert.match(raw[0].text, /earlier lines hidden/, 'fixture starts with a clipped top context fragment');
  const nextLive = raw.slice(1).concat([{ role: 'assistant', lead: '●', text: '● Fresh reply after the scroll', kind: 'text' }]);
  const next = s.accumulate(nextLive);
  assert.equal(next.length, base.length + 1, 'the scroll clips the newest prefix but appends only the genuinely new message');
  assert.equal(next.filter(m => /Fresh reply after the scroll/.test(m.text)).length, 1);
  assert.ok(next.some(m => /In handover/.test(m.text)), 'the fuller recorded top context is preserved');
});

test('HAR-56 live capture: reflowed whitespace from a narrower viewport aligns without duplicates', () => {
  const s = harness();
  const base = s.accumulate(liveScreen(0));
  const raw = liveScreen(0).map(m => Object.assign({}, m));
  for (const m of raw) {
    if (m.role === 'tool' || m.role === 'thought') m.text = m.text.replace(/\n/g, '\n   ').replace(/ {2,}/g, ' ');
  }
  const next = s.accumulate(raw);
  assert.equal(next.length, base.length, 'wrap-width differences must not append a second copy');
  assert.deepEqual(Array.from(next, m => m.id), Array.from(base, m => m.id));
});

test('hydration merge leaves one shared tail and appends only newer local turns', () => {
  const s = harness();
  const server = [
    msg('user', 'older one'), msg('assistant', 'older two'), msg('assistant', 'shared tail'),
  ];
  const local = [msg('assistant', 'shared tail'), msg('assistant', 'newer tail')];
  const r = s.MuxThreads.mergeHistory(server, local, { keep: 2000, keepChars: 1000000, nextId: () => 'n' + Math.random() });
  assert.deepEqual(Array.from(r.msgs, m => m.text), ['older one', 'older two', 'shared tail', 'newer tail']);
});
