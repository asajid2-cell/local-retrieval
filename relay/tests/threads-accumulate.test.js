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
    + fnSrc('threadsMessageCompatible') + '\n'
    + fnSrc('threadsAlignOverlap') + '\n'
    + fnSrc('mergeThreadSequences') + '\n'
    + fnSrc('threadsWithLabels') + '\n'
    + fnSrc('accumulateThreads')
    + '\n;this.accumulate = accumulateThreads; this.mergeSeq = mergeThreadSequences;',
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

test('a changing activity clock does not duplicate the turns around it', () => {
  const s = harness();
  s.accumulate([msg('user', 'run the suite'), msg('status', '✻ Working… (1s)')]);
  for (let i = 2; i <= 6; i++) {
    const out = s.accumulate([
      msg('user', 'run the suite'),
      msg('status', `✻ Working… (${i}s)`),
      msg('assistant', 'Done.'),
    ]);
    assert.equal(out.filter(m => m.text === 'run the suite').length, 1,
      `the user turn must not repeat on tick ${i}: ${JSON.stringify(out.map(m => m.text))}`);
    assert.equal(out.filter(m => m.text === 'Done.').length, 1, `the reply must appear once on tick ${i}`);
    assert.ok(out.filter(m => m.role === 'status').length <= 1,
      `at most one activity bubble, got ${out.filter(m => m.role === 'status').length}`);
  }
});

test('repeated elapsed-time status bubbles collapse to one live slot', () => {
  const s = harness();
  let out = null;
  for (let sec = 50; sec < 58; sec++) {
    out = s.accumulate([
      msg('user', 'Run PowerShell: Start-Sleep 120; echo DONE3'),
      msg('status', `${sec}s · timeout 2m)`),
    ]);
  }
  assert.equal(out.filter(m => /timeout 2m/.test(m.text)).length, 1,
    'clock ticks are one bubble, not one per second');
  assert.match(out.find(m => /timeout 2m/.test(m.text)).text, /57s · timeout 2m\)/,
    'the latest clock reading is shown');
  assert.equal(out.filter(m => m.role === 'user').length, 1, 'the user prompt is not duplicated by the clock changes');
});

test('a screen that begins with stale context or repeats its tail does not duplicate turns', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'say hi harmonizer'), msg('assistant', 'Hi harmonizer.'),
    msg('user', 'Test message from iphone'), msg('assistant', 'Got it.'),
  ]);
  const withContext = s.accumulate([
    msg('text', 'old internal thinking line'),
    msg('user', 'say hi harmonizer'), msg('assistant', 'Hi harmonizer.'),
    msg('user', 'Test message from iphone'), msg('assistant', 'Got it.'),
  ]);
  assert.equal(withContext.filter(m => m.text === 'say hi harmonizer').length, 1);
  assert.equal(withContext.filter(m => m.text === 'Hi harmonizer.').length, 1);
  const repeatedScreen = s.accumulate([
    msg('user', 'say hi harmonizer'), msg('assistant', 'Hi harmonizer.'),
    msg('user', 'Test message from iphone'), msg('assistant', 'Got it.'),
    msg('user', 'say hi harmonizer'), msg('assistant', 'Hi harmonizer.'),
    msg('user', 'Test message from iphone'), msg('assistant', 'Got it.'),
  ]);
  assert.equal(repeatedScreen.filter(m => m.text === 'say hi harmonizer').length, 1);
  assert.equal(repeatedScreen.filter(m => m.text === 'Got it.').length, 1);
  assert.equal(repeatedScreen.length, 4, 'the four real turns remain in order');
});

test('stored history merges with page-recorded turns without duplicating pairs', () => {
  const s = harness();
  const earlier = [
    { ...msg('user', 'say hi harmonizer'), id: 's1' },
    { ...msg('assistant', 'Hi harmonizer.'), id: 's2' },
    { ...msg('user', 'Test message from iphone'), id: 's3' },
    { ...msg('assistant', 'Got it.'), id: 's4' },
    { ...msg('thought', 'extra trailing thought'), id: 's5' },
  ];
  const later = [
    { ...msg('user', 'say hi harmonizer'), id: '1' },
    { ...msg('assistant', 'Hi harmonizer.'), id: '2' },
    { ...msg('user', 'Test message from iphone'), id: '3' },
    { ...msg('assistant', 'Got it.'), id: '4' },
    { ...msg('assistant', 'Newest reply.'), id: '5' },
  ];
  const merged = s.mergeSeq(earlier, later);
  assert.equal(merged.filter(m => m.text === 'say hi harmonizer').length, 1);
  assert.equal(merged.filter(m => m.text === 'Got it.').length, 1);
  assert.equal(merged.filter(m => m.text === 'extra trailing thought').length, 1);
  assert.equal(merged.filter(m => m.text === 'Newest reply.').length, 1);
  assert.equal(merged.length, 6);
});

test('the Threads row scan is bounded and the render hook is debounced', () => {
  assert.match(SRC, /const THREAD_SCAN_MAX\s*=\s*\d+/, 'the scan must carry a fixed row cap');
  const max = Number((/const THREAD_SCAN_MAX\s*=\s*(\d+)/.exec(SRC) || [])[1]);
  assert.ok(max > 0 && max <= 2000, `cap should bound the walk, got ${max}`);
  const scan = fnSrc('threadRowsFromBuffer');
  assert.match(scan, /Math\.max\(0,\s*b\.length\s*-\s*THREAD_SCAN_MAX\)/, 'the walk must start at length - cap');
  assert.match(scan, /for\(let i=start;i<b\.length;i\+\+\)/, 'and only visit the tail');
  assert.match(SRC, /term\.onRender\(\(\)=>\{ if\(threadSafeToRender\(\)\) scheduleThreadsRender\(\); \}\)/,
    'term.onRender must coalesce into the 120ms Threads debounce instead of rebuilding per paint');
});

test('a repeated turn with a new body is appended, while an exact duplicate repaint is not', () => {
  const s = harness();
  s.accumulate([msg('user', 'continue'), msg('assistant', 'Done')]);
  const repeated = s.accumulate([
    msg('user', 'continue'), msg('assistant', 'Done'),
    msg('user', 'continue'), msg('assistant', 'Done (2nd body)'),
  ]);
  assert.equal(repeated.filter(m => m.role === 'user' && m.text === 'continue').length, 2);
  assert.deepEqual(
    Array.from(repeated.filter(m => m.role === 'assistant'), m => m.text),
    ['Done', 'Done (2nd body)']);

  const s2 = harness();
  s2.accumulate([msg('assistant', 'A'), msg('assistant', 'B'), msg('assistant', 'C')]);
  const exact = s2.accumulate([
    msg('assistant', 'A'), msg('assistant', 'B'), msg('assistant', 'C'),
    msg('assistant', 'B'), msg('assistant', 'C'),
  ]);
  assert.deepEqual(Array.from(exact, m => m.text), ['A', 'B', 'C'],
    'an exact duplicated tail is a repaint artifact and must not duplicate turns');
});

test('a single wildcard status at an offset never swallows unseen user/assistant turns', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'first question'), msg('assistant', 'first answer'),
    msg('status', '✻ Working… (1s)'),
  ]);
  const out = s.accumulate([
    msg('user', 'second question'), msg('assistant', 'second answer'),
    msg('status', '✻ Working… (2s)'),
  ]);
  assert.equal(out.filter(m => m.role === 'user').length, 2, 'the new user turn is preserved');
  assert.equal(out.filter(m => m.role === 'assistant').length, 2, 'the new assistant turn is preserved');
  assert.ok(out.some(m => m.text === 'second question'));
  assert.ok(out.some(m => m.text === 'second answer'));
});

test('a completed timer summary is durable history, not a collapsing transient', () => {
  const s = harness();
  assert.equal(s.MuxThreads.isTransientStatus(msg('status', '✻ Cooked for 46m')), false,
    'a completed timer summary must stay as history');
  assert.equal(s.MuxThreads.isTransientStatus(msg('status', '✻ Cooked for 12s')), false,
    'a seconds-only completed summary is history');
  assert.equal(s.MuxThreads.isTransientStatus(msg('status', '✻ Cooked for 46m 39s')), false,
    'a compound-duration completed summary is history');
  assert.equal(s.MuxThreads.isTransientStatus(msg('status', '✻ Brewed for 1m 12s')), false,
    'completion syntax does not depend on a verb whitelist');
  assert.equal(s.MuxThreads.isTransientStatus(msg('status', '✻ Whipped for 12s')), false,
    'an unlisted past-tense verb still completes history');
  assert.equal(s.MuxThreads.isTransientStatus(msg('status', '✻ Cooked for 46m 4Xs')), true,
    'a ticking/clock-shaped status is still transient');
  assert.equal(s.MuxThreads.isTransientStatus(msg('status', '✻ Working… (46m)')), true,
    'a running elapsed timer still collapses');
  const collapsed = s.MuxThreads.collapseTransient([
    msg('assistant', 'finished work'),
    msg('status', '✻ Cooked for 12s'),
    msg('user', 'next prompt'),
    msg('status', '✻ Working… (3s)'),
  ]);
  assert.ok(collapsed.some(m => /Cooked for 12s/.test(m.text)), 'seconds completed summary survives before a user turn');
  assert.ok(collapsed.some(m => /Working… \(3s\)/.test(m.text)), 'new running timer appears');
});

test('changed multiline turns with the same first line preserve both bodies', () => {
  const s = harness();
  const first = s.accumulate([msg('assistant', 'Result\nalpha')]);
  assert.equal(first.filter(m => m.role === 'assistant').length, 1);
  const second = s.accumulate([msg('assistant', 'Result\nbravo')]);
  const bodies = second.filter(m => m.role === 'assistant').map(m => m.text);
  assert.ok(bodies.some(t => /alpha/.test(t)), 'first body is preserved');
  assert.ok(bodies.some(t => /bravo/.test(t)), 'equal-length divergent body is preserved as a new turn');
  const third = s.accumulate([msg('assistant', 'Result\nzz')]);
  const bodies3 = third.filter(m => m.role === 'assistant').map(m => m.text);
  assert.ok(bodies3.some(t => /alpha/.test(t)), 'older body survives a shorter divergent body');
  assert.ok(bodies3.some(t => /bravo/.test(t)), 'previous body survives a shorter divergent body');
  assert.ok(bodies3.some(t => /Result\nzz/.test(t)), 'shorter divergent body is preserved, not overwriting history');
});

test('floating alignment preserves distinct unseen user/assistant turns', () => {
  const s = harness();
  s.accumulate([msg('user', 'old one'), msg('assistant', 'old reply')]);
  const out = s.accumulate([
    msg('user', 'new turn'), msg('assistant', 'new reply'),
    msg('user', 'old one'), msg('assistant', 'old reply'),
  ]);
  assert.ok(out.some(m => m.text === 'new turn'), 'unseen user turn is not dropped');
  assert.ok(out.some(m => m.text === 'new reply'), 'unseen assistant turn is not dropped');
  assert.equal(out.filter(m => m.text === 'old one').length, 1, 'old turn is not duplicated');
});

test('floating overlap preserves a divergent multiline turn sharing a first line with history', () => {
  const s = harness();
  s.accumulate([
    msg('assistant', 'Result\nalpha'),
    msg('user', 'A'),
    msg('assistant', 'B'),
  ]);
  const out = s.accumulate([
    msg('assistant', 'Result\nbravo'),
    msg('user', 'A'),
    msg('assistant', 'B'),
  ]);
  const bodies = out.filter(m => m.role === 'assistant').map(m => m.text);
  assert.ok(bodies.some(t => /alpha/.test(t)), 'recorded divergent body survives');
  assert.ok(bodies.some(t => /bravo/.test(t)), 'leading divergent body repeated in floating overlap is preserved');
  assert.equal(out.filter(m => m.text === 'A').length, 1, 'overlap turn is not duplicated');
});

test('floating overlap preserves a longer leading body matched by prefix', () => {
  const s = harness();
  s.accumulate([
    msg('assistant', 'Result\nalpha'),
    msg('user', 'A'),
    msg('assistant', 'B'),
  ]);
  const out = s.accumulate([
    msg('assistant', 'Result\nalpha completed'),
    msg('user', 'new question'),
    msg('user', 'A'),
    msg('assistant', 'B'),
  ]);
  const bodies = out.filter(m => m.role === 'assistant').map(m => m.text);
  assert.ok(bodies.some(t => t === 'Result\nalpha completed'), 'longer prefix-compatible body survives');
  assert.ok(!bodies.includes('Result\nalpha'), 'shorter recorded body is replaced, not duplicated');
  assert.ok(out.some(m => m.text === 'new question'), 'the unseen turn between the anchors is preserved');
  assert.equal(out.filter(m => m.text === 'A').length, 1);
});

test('floating overlap places unseen leading turns around recorded anchors in order', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'),
    msg('assistant', 'B'),
    msg('user', 'C'),
    msg('assistant', 'D'),
  ]);
  const out = s.accumulate([
    msg('user', 'X'),
    msg('user', 'A'),
    msg('user', 'Y'),
    msg('assistant', 'B'),
    msg('user', 'C'),
    msg('assistant', 'D'),
  ]);
  assert.deepEqual(Array.from(out, m => m.text), ['X', 'A', 'Y', 'B', 'C', 'D']);
});

test('floating overlap keeps a legitimate repeated turn separated from the overlap', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'),
    msg('assistant', 'B'),
  ]);
  const out = s.accumulate([
    msg('assistant', 'X'),
    msg('user', 'A'),
    msg('assistant', 'Y'),
    msg('user', 'A'),
    msg('assistant', 'B'),
  ]);
  assert.deepEqual(Array.from(out, m => m.text), ['X', 'A', 'Y', 'A', 'B']);
});

test('floating overlap preserves a longer repeated leading body without mutating the overlap', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'),
    msg('assistant', 'B'),
  ]);
  const out = s.accumulate([
    msg('user', 'A longer'),
    msg('assistant', 'Y'),
    msg('user', 'A'),
    msg('assistant', 'B'),
  ]);
  assert.deepEqual(Array.from(out, m => m.text), ['A longer', 'Y', 'A', 'B']);
});

test('floating merge reserves overlap occurrences for the caller', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'),
    msg('user', 'A'),
    msg('assistant', 'B'),
  ]);
  const out = s.accumulate([
    msg('user', 'X'),
    msg('user', 'A'),
    msg('user', 'Y'),
    msg('user', 'A'),
    msg('assistant', 'B'),
  ]);
  assert.deepEqual(Array.from(out, m => m.text), ['X', 'A', 'Y', 'A', 'B']);
});

test('floating merge suppresses an exact duplicate repaint suffix independently of LCS', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'),
    msg('assistant', 'B'),
  ]);
  const out = s.accumulate([
    msg('user', 'X'),
    msg('user', 'A'),
    msg('user', 'Y'),
    msg('user', 'A'),
    msg('user', 'A'),
    msg('assistant', 'B'),
  ]);
  assert.deepEqual(Array.from(out, m => m.text), ['X', 'A', 'Y', 'A', 'B']);
});

test('suppressed repaint does not mutate recorded history', () => {
  const s = harness();
  s.accumulate([
    msg('assistant', 'Result\nalpha'),
    msg('assistant', 'Z'),
    msg('assistant', 'Result\nalpha completed'),
    msg('assistant', 'B'),
  ]);
  const out = s.accumulate([
    msg('assistant', 'X'),
    msg('assistant', 'Result\nalpha completed'),
    msg('assistant', 'Result\nalpha completed'),
    msg('assistant', 'B'),
  ]);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Result\nalpha', 'Z', 'X', 'Result\nalpha completed', 'B']);
});

test('exact repeated block followed by a new turn collapses', () => {
  const s = harness();
  s.accumulate([msg('user', 'A'), msg('assistant', 'B')]);
  const out = s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'),
  ]);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C']);
});

test('repeated repaint block preserves a prompt paired with a divergent reply', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ]);
  const out = s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'C', 'E']);
});

test('divergent-reply repaint is idempotent across repeated observations and a fresh turn', () => {
  const s = harness();
  const repaint = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ];
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ]);
  let out = s.accumulate(repaint);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'C', 'E']);
  out = s.accumulate(repaint);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'C', 'E']);
  out = s.accumulate(repaint.concat([msg('user', 'F')]));
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'C', 'E', 'F']);
});

test('repeated repaint with a pending prompt converges and accepts the response', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ]);
  const repaint = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'F'),
  ];
  let out = s.accumulate(repaint);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'F']);
  out = s.accumulate(repaint);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'F']);
  out = s.accumulate(repaint);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'F']);
  out = s.accumulate(repaint.concat([msg('assistant', 'G')]));
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'F', 'G']);
});

test('clipped repaint converges without duplicating pending prompts', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ]);
  const clipped = [
    msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'F'),
  ];
  let out = s.accumulate(clipped);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'F']);
  out = s.accumulate(clipped);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'F']);
  out = s.accumulate(clipped.concat([msg('assistant', 'G')]));
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'F', 'G']);
});

test('duplicate scanning reserves a pending prompt until its response arrives', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ]);
  const pending = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'),
  ];
  let out = s.accumulate(pending);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'C']);
  out = s.accumulate(pending.concat([msg('assistant', 'D')]));
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'C', 'D']);
  out = s.accumulate(pending.concat([msg('assistant', 'D')]));
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'C', 'D']);
});

test('completed clipped repaint converges when replayed', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ]);
  const repaint = [
    msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'F'),
  ];
  let out = s.accumulate(repaint);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'F']);
  out = s.accumulate(repaint);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'F']);
  const completed = repaint.concat([msg('assistant', 'G')]);
  out = s.accumulate(completed);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'F', 'G']);
  out = s.accumulate(completed);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'F', 'G']);
});

test('clipped duplicate context preserves a novel user/assistant pairing', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ]);
  const out = s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'F'),
  ]);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'A', 'D', 'F']);
});

test('floating merge keeps duplicate blocks as ordering anchors', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ]);
  const out = s.accumulate([
    msg('user', 'X'), msg('assistant', 'Y'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'Z'), msg('assistant', 'W'),
    msg('user', 'C'), msg('assistant', 'D'),
  ]);
  assert.deepEqual(Array.from(out, m => m.text), ['X', 'Y', 'A', 'B', 'Z', 'W', 'C', 'D']);
});

test('covered pending prompt allows a repeated prompt with a second response', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
  ]);
  const out = s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
    msg('assistant', 'D'), msg('user', 'C'), msg('assistant', 'E'),
  ]);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'C', 'E']);
});

test('duplicate suppression preserves the reply to a novel user prompt', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ]);
  const out = s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'F'),
  ]);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'X', 'B', 'F']);
});

test('clipped-context suppression preserves the response to an aligned pending prompt', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
  ]);
  const out = s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
    msg('assistant', 'B'), msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'B', 'C', 'E']);
});

test('floating leading trailing trim preserves the reply to a novel user prompt', () => {
  const s = harness();
  const recPrefix = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ];
  const leading = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ];
  const overlap = [msg('user', 'G'), msg('assistant', 'H')];
  const out = s.MuxThreads.mergeLeadingTurns(recPrefix, leading, m => m, null, overlap)
    .concat(overlap);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'X', 'B', 'G', 'H']);
});

test('reply protection survives intervening activity rows', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ]);
  const out = s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'), { role: 'activity', text: 'T', lead: '', kind: 'text' },
    msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'F'),
  ]);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'X', 'T', 'B', 'F']);
});

test('activity row matching history cannot consume the awaited reply in a duplicate block', () => {
  const s = harness();
  const act = { role: 'activity', text: 'T', lead: '', kind: 'text' };
  const rec = [
    msg('user', 'A'), act, msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ];
  const live = [
    msg('user', 'A'), act, msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'), act, msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'F'),
  ];
  const out = s.MuxThreads.filterRepaintTail(rec, live, 5);
  assert.deepEqual(Array.from(out, m => m.text), ['X', 'T', 'B', 'F']);
});

test('reply protection initializes across a trailing activity row', () => {
  const s = harness();
  const act = { role: 'activity', text: 'T', lead: '', kind: 'text' };
  const rec = [
    msg('user', 'A'), act, msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'), act,
  ];
  const live = rec.concat([
    msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'D'), msg('user', 'F'),
  ]);
  const out = s.MuxThreads.filterRepaintTail(rec, live, rec.length);
  assert.deepEqual(Array.from(out, m => m.text), ['B', 'F']);
});

test('duplicate block ending in activity cannot consume a prompt with divergent reply', () => {
  const s = harness();
  const act = { role: 'activity', text: 'T', lead: '', kind: 'text' };
  const rec = [
    msg('user', 'A'), act, msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ];
  const live = rec.concat([msg('user', 'A'), act, msg('assistant', 'Z')]);
  const out = s.MuxThreads.filterRepaintTail(rec, live, rec.length);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'T', 'Z']);
});

test('clipped observation preserves reply protection from recorded trailing activity', () => {
  const s = harness();
  const act = { role: 'activity', text: 'T', lead: '', kind: 'text' };
  const rec = [
    msg('user', 'A'), act, msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'), act,
  ];
  const clippedWithActivity = [
    act, msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'D'), msg('user', 'F'),
  ];
  const clippedWithoutActivity = [
    msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'D'), msg('user', 'F'),
  ];
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec, clippedWithActivity, 1), m => m.text), ['B', 'F']);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec, clippedWithoutActivity, 0), m => m.text), ['B', 'F']);
});

test('clipped observation preserves the reply to a recorded pending prompt', () => {
  const s = harness();
  const act = { role: 'activity', text: 'T', lead: '', kind: 'text' };
  const recWithActivity = [
    msg('user', 'A'), act, msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ];
  const recNoActivity = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ];
  const live = [msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'D'), msg('user', 'F')];
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(recWithActivity, live, 0), m => m.text), ['B', 'F']);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(recNoActivity, live, 0), m => m.text), ['B', 'F']);
});

test('repeated assistant-ending clipped observation converges', () => {
  const s = harness();
  let rec = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ];
  const live = [
    msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'D'), msg('assistant', 'G'),
  ];
  const first = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, m => m.text), ['B', 'G']);
  rec = rec.concat(first);
  const second = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(second, m => m.text), []);
  const third = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(third, m => m.text), []);
});

test('extended assistant-ending clipped observation suppresses prior reply and keeps new turns', () => {
  const s = harness();
  let rec = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ];
  const base = [
    msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'D'), msg('assistant', 'G'),
  ];
  const first = s.MuxThreads.filterRepaintTail(rec, base, 0);
  assert.deepEqual(Array.from(first, m => m.text), ['B', 'G']);
  rec = rec.concat(first);
  const extended = base.concat([msg('user', 'H'), msg('assistant', 'I')]);
  const out = s.MuxThreads.filterRepaintTail(rec, extended, 0);
  assert.deepEqual(Array.from(out, m => m.text), ['H', 'I']);
});

test('clipped suffix reconciliation updates a growing assistant reply in place', () => {
  const s = harness();
  let rec = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ];
  const base = [
    msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'D'), msg('assistant', 'G'),
  ];
  const first = s.MuxThreads.filterRepaintTail(rec, base, 0);
  assert.deepEqual(Array.from(first, m => m.text), ['B', 'G']);
  rec = rec.concat(first);
  const grown = base.slice(0, 3).concat([
    msg('assistant', 'G\nmore'), msg('user', 'H'), msg('assistant', 'I'),
  ]);
  const out = s.MuxThreads.filterRepaintTail(rec, grown, 0);
  assert.deepEqual(Array.from(out, m => m.text), ['H', 'I']);
  assert.ok(rec.some(m => m.text === 'G\nmore'), 'recorded G body updated to the growing body');
  rec = rec.concat(out);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec, grown, 0), m => m.text), []);
});

test('clipped novel reply before a repeated pending prompt preserves the prompt', () => {
  const s = harness();
  const rec = [
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
  ];
  const live = [
    msg('assistant', 'D'), msg('user', 'C'), msg('assistant', 'E'),
  ];
  const first = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, m => m.text), ['D', 'C', 'E']);
  const rec2 = rec.concat(first);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2, live, 0), m => m.text), []);
});

test('novel reply before repeated pending prompt preserves historical repeated prompt pair', () => {
  const s = harness();
  const rec = [
    msg('user', 'C'), msg('assistant', 'E'),
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
  ];
  const live = [
    msg('assistant', 'D'), msg('user', 'C'), msg('assistant', 'E'),
  ];
  const first = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, m => m.text), ['D', 'C', 'E']);
  const rec2 = rec.concat(first);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2, live, 0), m => m.text), []);
});

test('prefix-compatible historical reply is treated as novel before a pending prompt', () => {
  const s = harness();
  const rec = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'F'), msg('assistant', 'G'), msg('user', 'C'),
  ];
  const live = [
    msg('assistant', 'B\nmore'), msg('user', 'C'), msg('assistant', 'E'),
  ];
  const first = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, m => m.text), ['B\nmore', 'C', 'E']);
  const rec2 = rec.concat(first);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2, live, 0), m => m.text), []);
});

test('afterNovelPendingReply survives intervening activity before the repeated prompt', () => {
  const s = harness();
  const act = { role: 'activity', text: 'T', lead: '', kind: 'text' };
  const rec = [
    msg('user', 'C'), msg('assistant', 'E'),
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
  ];
  const live = [
    msg('assistant', 'D'), act, msg('user', 'C'), msg('assistant', 'E'),
  ];
  const first = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, m => m.text), ['D', 'T', 'C', 'E']);
  const rec2 = rec.concat(first);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2, live, 0), m => m.text), []);
});

test('recorded activity after pending prompt still enables pending-prompt protection', () => {
  const s = harness();
  const act = { role: 'activity', text: 'T', lead: '', kind: 'text' };
  const rec = [
    msg('user', 'C'), msg('assistant', 'E'),
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'), act,
  ];
  const live = [
    msg('assistant', 'D'), msg('user', 'C'), msg('assistant', 'E'),
  ];
  const first = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, m => m.text), ['D', 'C', 'E']);
  const rec2 = rec.concat(first);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2, live, 0), m => m.text), []);
});

test('floating overlap with one conversational turn plus activity is rejected', () => {
  const s = harness();
  const act = { role: 'activity', text: 'T', lead: '', kind: 'text' };
  s.accumulate([
    msg('user', 'C'), msg('assistant', 'E'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), act,
  ]);
  const live = [
    msg('assistant', 'D'), msg('user', 'C'), act, msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['C', 'E', 'A', 'B', 'C', 'T', 'D', 'C', 'T', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['C', 'E', 'A', 'B', 'C', 'T', 'D', 'C', 'T', 'E']);
});

test('clipped observation with trailing activity disappearing converges on replay', () => {
  const s = harness();
  const act = { role: 'activity', text: 'T', lead: '', kind: 'text' };
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), act,
  ]);
  const live = [
    msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'T', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'T', 'E']);
});

test('pending reservation is valid only when the prefix before it is fully suppressed', () => {
  const s = harness();
  const rec1 = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'X'), msg('assistant', 'Y'), msg('user', 'C'),
  ];
  const live1 = [msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E')];
  const out1 = s.MuxThreads.filterRepaintTail(rec1, live1, 0);
  assert.deepEqual(Array.from(out1, m => m.text), ['B', 'C', 'E']);
  const rec1b = rec1.concat(out1);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec1b, live1, 0), m => m.text), []);

  const rec2 = [msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C')];
  const live2 = [msg('user', 'X'), msg('user', 'C'), msg('assistant', 'E')];
  const out2 = s.MuxThreads.filterRepaintTail(rec2, live2, 0);
  assert.deepEqual(Array.from(out2, m => m.text), ['X', 'C', 'E']);
  const rec2b = rec2.concat(out2);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2b, live2, 0), m => m.text), []);
});

test('consumedDup resets when a new conversational turn is emitted', () => {
  const s = harness();
  const rec = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ];
  const live = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'X'), msg('assistant', 'Y'), msg('assistant', 'D'),
  ];
  const out = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(out, m => m.text), ['X', 'Y', 'D']);
});

test('reservation validation matches execution suppression after an activity row', () => {
  const s = harness();
  const act = { role: 'activity', text: 'U', lead: '', kind: 'text' };
  const rec = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), { role: 'activity', text: 'T', lead: '', kind: 'text' },
  ];
  const live = [
    act, msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E'),
  ];
  const first = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, m => m.text), ['U', 'E']);
  const rec2 = rec.slice();
  for (const x of first) {
    const ai = x.__beforeRec ? rec2.indexOf(x.__beforeRec) : -1;
    if (ai >= 0) rec2.splice(ai, 0, x);
    else rec2.push(x);
  }
  assert.deepEqual(Array.from(rec2, m => m.text), ['A', 'U', 'B', 'C', 'T', 'E']);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2, live, 0), m => m.text), []);
});

test('conversational suffix shortcut preserves novel activity rows', () => {
  const s = harness();
  const rec = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), { role: 'activity', text: 'T', lead: '', kind: 'text' },
    msg('assistant', 'E'),
  ];
  const live = [
    msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E'),
    { role: 'activity', text: 'U', lead: '', kind: 'text' },
  ];
  const first = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, m => m.text), ['U']);
  const rec2 = rec.concat(first);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2, live, 0), m => m.text), []);
});

test('conversational suffix shortcut updates a growing reply in place and persists the update', () => {
  const s = harness();
  const rec = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), { role: 'activity', text: 'T', lead: '', kind: 'text' },
    msg('assistant', 'E'),
  ];
  const live = [
    msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E\nmore'),
  ];
  let updates = 0;
  const first = s.MuxThreads.filterRepaintTail(rec, live, 0, false, () => { updates = 1; });
  assert.deepEqual(Array.from(first, m => m.text), []);
  assert.equal(updates, 1, 'onUpdate signaled persistence');
  assert.ok(rec.some(m => m.text === 'E\nmore'), 'recorded E updated in place');
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec, live, 0), m => m.text), []);
});

test('activity sequence reconciliation keeps the longest ordered overlap on extension', () => {
  const s = harness();
  let rec = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), { role: 'activity', text: 'T', lead: '', kind: 'text' },
    msg('assistant', 'E'),
  ];
  const base = [msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E')];
  const live1 = base.concat([{ role: 'activity', text: 'U', lead: '', kind: 'text' }]);
  const out1 = s.MuxThreads.filterRepaintTail(rec, live1, 0);
  assert.deepEqual(Array.from(out1, m => m.text), ['U']);
  rec = rec.concat(out1);
  const live2 = base.concat([
    { role: 'activity', text: 'U', lead: '', kind: 'text' },
    { role: 'activity', text: 'V', lead: '', kind: 'text' },
  ]);
  const out2 = s.MuxThreads.filterRepaintTail(rec, live2, 0);
  assert.deepEqual(Array.from(out2, m => m.text), ['V']);
  rec = rec.concat(out2);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec, live2, 0), m => m.text), []);
});

test('clipped context before a new conversational turn is suppressed after activity disappears', () => {
  const s = harness();
  const rec = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), { role: 'activity', text: 'T', lead: '', kind: 'text' },
    msg('assistant', 'E'),
  ];
  const live = [
    msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E'), msg('user', 'F'),
  ];
  const first = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, m => m.text), ['F']);
  const rec2 = rec.concat(first);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2, live, 0), m => m.text), []);
});

test('recorded non-trailing activity is not re-emitted when a trailing activity disappears', () => {
  const s = harness();
  const act = (t) => ({ role: 'activity', text: t, lead: '', kind: 'text' });
  const rec = [
    msg('user', 'A'), msg('assistant', 'B'), act('T1'),
    msg('user', 'C'), msg('assistant', 'E'), act('T2'),
  ];
  const live = [
    msg('assistant', 'B'), act('T1'), msg('user', 'C'), msg('assistant', 'E'),
  ];
  const first = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(first, m => m.text), []);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec, live, 0), m => m.text), []);
});

test('pending reply before a repeated prompt is not consumed by suffix shortcut', () => {
  const s = harness();
  const act = { role: 'activity', text: 'U', lead: '', kind: 'text' };
  const rec = [msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C')];
  const live = [
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
    msg('assistant', 'B\nmore'), act, msg('user', 'C'), msg('assistant', 'E'),
  ];
  const out = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(out, m => m.text), ['B\nmore', 'U', 'C', 'E']);
  const rec2 = rec.concat(out);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2, live, 0), m => m.text), []);
});

test('existing activity is reconciled through the next conversational boundary', () => {
  const s = harness();
  const act = (t) => ({ role: 'activity', text: t, lead: '', kind: 'text' });
  const rec = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), act('T'), msg('assistant', 'E'), act('U'),
  ];
  const live = [
    msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E'),
    act('U'), msg('user', 'F'),
  ];
  const out = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(out, m => m.text), ['F']);
  const rec2 = rec.concat(out);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2, live, 0), m => m.text), []);
});

test('activity LCS reconciliation keeps a novel row preceding a known row', () => {
  const s = harness();
  const act = (t) => ({ role: 'activity', text: t, lead: '', kind: 'text' });
  const rec = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), act('T'), msg('assistant', 'E'), act('U'),
  ];
  const live = [
    msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E'),
    act('V'), act('U'),
  ];
  const out = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(out, m => m.text), ['V']);
  const rec2 = rec.slice();
  for (const x of out) {
    const ai = x.__beforeRec ? rec2.indexOf(x.__beforeRec) : -1;
    if (ai >= 0) rec2.splice(ai, 0, x);
    else rec2.push(x);
  }
  assert.deepEqual(Array.from(rec2, m => m.text), ['A', 'B', 'C', 'T', 'E', 'V', 'U']);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2, live, 0), m => m.text), []);
});

test('clipped pending reply with activity preserves historical body and repeated prompt', () => {
  const s = harness();
  const act = { role: 'activity', text: 'U', lead: '', kind: 'text' };
  const rec = [msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C')];
  const live = [
    msg('assistant', 'B\nmore'), act, msg('user', 'C'), msg('assistant', 'E'),
  ];
  const out = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(out, m => m.text), ['B\nmore', 'U', 'C', 'E']);
  assert.equal(rec[1].text, 'B', 'historical assistant body is not overwritten');
  const rec2 = rec.concat(out);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2, live, 0), m => m.text), []);
  s.accumulate(rec);
  const merged = s.accumulate(live);
  assert.deepEqual(Array.from(merged, m => m.text), ['A', 'B', 'C', 'B\nmore', 'U', 'C', 'E']);
});

test('suffix shortcut does not mutate historical body on from > 0 repeated turns', () => {
  const s = harness();
  const rec = [msg('user', 'continue'), msg('assistant', 'Done')];
  const live = [
    msg('user', 'continue'), msg('assistant', 'Done'),
    msg('user', 'continue'), msg('assistant', 'Done\n(2nd body)'),
  ];
  const out = s.MuxThreads.filterRepaintTail(rec, live, 2);
  assert.deepEqual(Array.from(out, m => m.text), ['continue', 'Done\n(2nd body)']);
  assert.equal(rec[1].text, 'Done', 'historical assistant body is not overwritten');
  const rec2 = rec.concat(out);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2, live, 2), m => m.text), []);

  const recShort = [msg('user', 'continue'), msg('assistant', 'Done\nfirst')];
  const liveShort = [
    msg('user', 'continue'), msg('assistant', 'Done\nfirst'),
    msg('user', 'continue'), msg('assistant', 'Done'),
  ];
  const outShort = s.MuxThreads.filterRepaintTail(recShort, liveShort, 2);
  assert.deepEqual(Array.from(outShort, m => m.text), ['continue', 'Done']);
  assert.equal(recShort[1].text, 'Done\nfirst');
});

test('recursive suffix reconciliation at from > 0 preserves a new repeated turn', () => {
  const s = harness();
  const act = { role: 'activity', text: 'T', lead: '', kind: 'text' };
  const rec = [msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'), act, msg('assistant', 'E')];
  const live = [
    msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E'),
    msg('user', 'C'), msg('assistant', 'E\nmore'),
  ];
  const out = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(out, m => m.text), ['C', 'E\nmore']);
  assert.equal(rec[4].text, 'E', 'historical assistant body is not overwritten');
});

test('pending repeated prompt with extended body is preserved at from > 0', () => {
  const s = harness();
  const rec = [msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C')];
  const live = [
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
    msg('user', 'C\nmore'), msg('assistant', 'E'),
  ];
  const out = s.MuxThreads.filterRepaintTail(rec, live, 3);
  assert.deepEqual(Array.from(out, m => m.text), ['C\nmore', 'E']);
  assert.equal(rec[2].text, 'C', 'historical pending prompt is not overwritten');
  const rec2 = rec.concat(out);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2, live, 3), m => m.text), []);
});

test('activity reconciliation does not bleed pre-span activity to a new trailing row', () => {
  const s = harness();
  const act = (t) => ({ role: 'activity', text: t, lead: '', kind: 'text' });
  const rec = [
    msg('user', 'A'), act('T'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ];
  const live = [
    msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E'), act('T'),
  ];
  const out = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(out, m => m.text), ['T']);
  const rec2 = rec.concat(out);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2, live, 0), m => m.text), []);
});

test('activity reconciliation does not bleed cross-turn activity to a new trailing row', () => {
  const s = harness();
  const act = (t) => ({ role: 'activity', text: t, lead: '', kind: 'text' });
  const rec = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), act('T'), msg('assistant', 'E'),
  ];
  const live = [
    msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E'), act('T'),
  ];
  const out = s.MuxThreads.filterRepaintTail(rec, live, 0);
  assert.deepEqual(Array.from(out, m => m.text), ['T']);
  const rec2 = rec.concat(out);
  assert.deepEqual(Array.from(s.MuxThreads.filterRepaintTail(rec2, live, 0), m => m.text), []);
});

test('clipped pending reply without activity is protected before overlap mutation', () => {
  const s = harness();
  s.accumulate([msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C')]);
  const live = [
    msg('assistant', 'B\nmore'), msg('user', 'C'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'B\nmore', 'C', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'B\nmore', 'C', 'E']);
});

test('repeated full turn with grown reply is preserved at nonzero offset', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E\nmore'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'E\nmore']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'E\nmore']);
});

test('novel inter-turn activity keeps matched-gap position and replay is stable', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('assistant', 'B'), msg('user', 'C'),
    msg('activity', 'T'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'T', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'T', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'T', 'E']);
});

test('growing repeated turn followed by a novel prompt preserves the whole repeat', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E\nmore'),
    msg('user', 'F'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'E\nmore', 'F']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'E\nmore', 'F']);
});

test('floating overlap preserves a novel activity in the leading span', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('activity', 'T'), msg('user', 'C'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'T', 'C', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'T', 'C', 'E']);
});

test('novel activity anchors before a known activity in the same matched gap', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('activity', 'U'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('assistant', 'B'), msg('user', 'C'),
    msg('activity', 'T'), msg('activity', 'U'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'T', 'U', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'T', 'U', 'E']);
});

test('floating overlap cannot bypass pending-reply protection and mutate historical body', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
    msg('assistant', 'D'), msg('user', 'X'),
  ]);
  const live = [
    msg('assistant', 'B\nmore'), msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B\nmore', 'C', 'D', 'X', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B\nmore', 'C', 'D', 'X', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B\nmore', 'C', 'D', 'X', 'E']);
});

test('gap-0 novel activity is not consumed by a later recorded gap activity', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
    msg('activity', 'T'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('activity', 'T'), msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'T', 'B', 'C', 'T', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'T', 'B', 'C', 'T', 'E']);

  const s2 = harness();
  s2.accumulate([
    msg('user', 'A'), msg('assistant', 'B'), msg('activity', 'T0'),
    msg('user', 'C'), msg('activity', 'T'), msg('activity', 'T1'),
    msg('assistant', 'E'),
  ]);
  let out2 = s2.accumulate([
    msg('activity', 'T'), msg('assistant', 'B'),
    msg('user', 'C'), msg('activity', 'T'), msg('assistant', 'E'),
  ]);
  assert.deepEqual(Array.from(out2, m => m.text),
    ['A', 'T', 'B', 'T0', 'C', 'T', 'T1', 'E']);
  out2 = s2.accumulate([
    msg('activity', 'T'), msg('assistant', 'B'),
    msg('user', 'C'), msg('activity', 'T'), msg('assistant', 'E'),
  ]);
  assert.deepEqual(Array.from(out2, m => m.text),
    ['A', 'T', 'B', 'T0', 'C', 'T', 'T1', 'E']);
});

test('growing repeated turn followed by trailing activity preserves the whole repeat', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E\nmore'),
    msg('activity', 'T'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'E\nmore', 'T']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'E\nmore', 'T']);
});

test('growing repeated turn with intervening activity and trailing prompt preserves the repeat', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('activity', 'T'),
    msg('assistant', 'E\nmore'), msg('user', 'F'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'T', 'E\nmore', 'F']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'T', 'E\nmore', 'F']);
});

test('floating merge keeps novel leading activity and does not duplicate historical assistant', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'), msg('activity', 'T'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('activity', 'T'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'T', 'B', 'T', 'C', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'T', 'B', 'T', 'C', 'E']);
});

test('blockAt keeps exact duplicate suppression beside a grown tail', () => {
  const s = harness();
  const rec = [
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
    msg('assistant', 'D'), msg('user', 'E'), msg('assistant', 'B\nmore'),
  ];
  s.accumulate(rec);
  const live = rec.concat([
    msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'D'), msg('user', 'F'),
  ]);
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'E', 'B\nmore', 'F']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'E', 'B\nmore', 'F']);

  const s2 = harness();
  const rec2 = [
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
    msg('assistant', 'D'), msg('user', 'A\nmore'),
  ];
  s2.accumulate(rec2);
  const live2 = rec2.concat([
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'D'), msg('user', 'F'),
  ]);
  assert.deepEqual(Array.from(s2.accumulate(live2), m => m.text),
    ['A', 'B', 'C', 'D', 'A\nmore', 'F']);
});

test('blockAt suppresses an exact duplicate repaint after a recorded grown repeat', () => {
  const s = harness();
  const rec = [
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E'),
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E\nmore'),
  ];
  s.accumulate(rec);
  const live = rec.concat([
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E'), msg('user', 'F'),
  ]);
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'E\nmore', 'F']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'E', 'A', 'B', 'C', 'E\nmore', 'F']);
});

test('floating trailing trim respects conversational boundary beside activity rows', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('activity', 'T'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'), msg('user', 'G'), msg('assistant', 'H'),
  ]);
  const live = [
    msg('user', 'A'), msg('activity', 'T'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'), msg('user', 'X'),
    msg('activity', 'T'), msg('assistant', 'B'), msg('user', 'C'),
    msg('assistant', 'D'), msg('user', 'G'), msg('assistant', 'H'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'T', 'B', 'C', 'D', 'X', 'T', 'B', 'C', 'D', 'G', 'H']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'T', 'B', 'C', 'D', 'X', 'T', 'B', 'C', 'D', 'G', 'H']);
});

test('floating merge updates a later repeated turn to a matching earlier body', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha'),
    msg('user', 'C'), msg('assistant', 'D'),
  ]);
  const live = [
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'new'), msg('user', 'C'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'new', 'C', 'D']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'new', 'C', 'D']);
});

test('activity matching within a gap is monotonic and preserves novel order', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
    msg('activity', 'U'), msg('activity', 'V'), msg('activity', 'U'),
    msg('assistant', 'E'),
  ]);
  const live = [
    msg('assistant', 'B'), msg('user', 'C'), msg('activity', 'V'),
    msg('activity', 'T'), msg('activity', 'U'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'U', 'V', 'T', 'U', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'U', 'V', 'T', 'U', 'E']);
});

test('suffix shortcut ignores stale text context rows', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
    msg('activity', 'T'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('text', 'stale context'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'T', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'T', 'E']);
});

test('shortened floating overlap matches without duplicating historical conversation', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'), msg('activity', 'U'),
    msg('user', 'C'), msg('assistant', 'E\nmore'),
  ]);
  const live = [msg('user', 'A'), msg('user', 'C'), msg('assistant', 'E')];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'U', 'C', 'E\nmore']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'U', 'C', 'E\nmore']);
});

test('floating reconciliation keeps novel leading activity before matched activity', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('activity', 'U'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('user', 'A'), msg('activity', 'T'), msg('activity', 'U'),
    msg('assistant', 'B'), msg('activity', 'V'), msg('user', 'C'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'T', 'U', 'B', 'V', 'C', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'T', 'U', 'B', 'V', 'C', 'E']);
});

test('blockAt growing guard fires at each assistant step before a following user prompt', () => {
  const s = harness();
  const rec = [
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
    msg('assistant', 'E'), msg('user', 'F'), msg('assistant', 'G'),
  ];
  s.accumulate(rec);
  const live = rec.concat([
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
    msg('assistant', 'E\nmore'), msg('user', 'F'),
  ]);
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'E', 'F', 'G', 'A', 'B', 'C', 'E\nmore', 'F']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'E', 'F', 'G', 'A', 'B', 'C', 'E\nmore', 'F']);
});

test('floating leading activity does not match across unmatched conversational rows', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('activity', 'T'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live1 = [msg('activity', 'T'), msg('user', 'C'), msg('assistant', 'E')];
  let out = s.accumulate(live1);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'T', 'B', 'T', 'C', 'E']);
  out = s.accumulate(live1);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'T', 'B', 'T', 'C', 'E']);

  const s2 = harness();
  s2.accumulate([
    msg('user', 'A'), msg('activity', 'T'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live2 = [
    msg('user', 'X'), msg('activity', 'T'), msg('assistant', 'Y'),
    msg('user', 'C'), msg('assistant', 'E'),
  ];
  let out2 = s2.accumulate(live2);
  assert.deepEqual(Array.from(out2, m => m.text),
    ['A', 'T', 'B', 'X', 'T', 'Y', 'C', 'E']);
  out2 = s2.accumulate(live2);
  assert.deepEqual(Array.from(out2, m => m.text),
    ['A', 'T', 'B', 'X', 'T', 'Y', 'C', 'E']);
});

test('suffix shortcut preserves durable status and thought rows', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('assistant', 'B'), msg('user', 'C'),
    msg('status', 'T'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'T', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'T', 'E']);

  const s2 = harness();
  s2.accumulate([
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live2 = [
    msg('assistant', 'B'), msg('user', 'C'),
    msg('thought', 'T'), msg('assistant', 'E'),
  ];
  assert.deepEqual(Array.from(s2.accumulate(live2), m => m.text), ['A', 'B', 'C', 'T', 'E']);
});

test('floating activity matching is monotonic and preserves order before next match', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('activity', 'U'), msg('activity', 'V'),
    msg('activity', 'U'), msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('user', 'A'), msg('activity', 'V'), msg('activity', 'T'),
    msg('activity', 'U'), msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'U', 'V', 'T', 'U', 'B', 'C', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'U', 'V', 'T', 'U', 'B', 'C', 'E']);
});

test('replayed activity after an unmatched recorded conversational row stays single', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'X'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('user', 'A'), msg('activity', 'T'),
    msg('user', 'C'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'X', 'T', 'C', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'X', 'T', 'C', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'X', 'T', 'C', 'E']);

  const s2 = harness();
  s2.accumulate([
    msg('user', 'A'), msg('assistant', 'X'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live2 = [
    msg('user', 'A'), msg('activity', 'T'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ];
  out = s2.accumulate(live2);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'X', 'T', 'B', 'C', 'E']);
  out = s2.accumulate(live2);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'X', 'T', 'B', 'C', 'E']);
});

test('activity before an overlap-duplicate suffix stays single across replay', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('activity', 'T'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('user', 'A'), msg('activity', 'T'),
    msg('user', 'C'), msg('user', 'C'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'T', 'C', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'T', 'C', 'E']);
});

test('zero-anchor trailing floating activities order novel before matched', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('status', 'U'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('status', 'T'), msg('status', 'U'),
    msg('user', 'C'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'T', 'U', 'C', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'T', 'U', 'C', 'E']);
});

test('repeated-body growth updates an earlier anchored occurrence', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q3'), msg('assistant', 'X'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const live = [
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q3'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'Q3', 'X', 'Q4', 'D']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'Q3', 'X', 'Q4', 'D']);
});

test('repeated-body growth still updates when an unrelated later exact reply is unobserved', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q3'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const live = [
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q3'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'Q3', 'Result\nalpha completed', 'Q4', 'D']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'Q3', 'Result\nalpha completed', 'Q4', 'D']);
});

test('unobserved later exact replies do not block earlier anchored growth', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const live = [
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'Q4', 'D']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'Q4', 'D']);

  const s2 = harness();
  s2.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'X'),
    msg('user', 'Q3'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const live2 = [
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'X'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  out = s2.accumulate(live2);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'X', 'Q3', 'Result\nalpha completed', 'Q4', 'D']);
  out = s2.accumulate(live2);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'X', 'Q3', 'Result\nalpha completed', 'Q4', 'D']);
});

test('floating reply reuse across a prompt boundary is rejected with original ids', () => {
  const s = harness();
  const initial = s.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids = new Map(Array.from(initial, m => [m.text, m.id]));
  const live = [
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(out[1].id, ids.get('Result\nalpha completed'), 'historical reply keeps its original id');
  assert.equal(out[5].id, ids.get('D'), 'last reply keeps its original id');
  assert.notEqual(out[3].id, ids.get('Result\nalpha completed'), 'new reply gets a new id');
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(out[1].id, ids.get('Result\nalpha completed'));
  assert.notEqual(out[3].id, ids.get('Result\nalpha completed'));
});

test('clipped historical reply protects identity and growth across a floating match', () => {
  const s = harness();
  const initial = s.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids = new Map(Array.from(initial, m => [m.text, m.id]));
  const live = [
    msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(out[1].id, ids.get('Result\nalpha completed'));
  assert.notEqual(out[3].id, ids.get('Result\nalpha completed'));
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(out[1].id, ids.get('Result\nalpha completed'));
  assert.notEqual(out[3].id, ids.get('Result\nalpha completed'));

  const s2 = harness();
  const initial2 = s2.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids2 = new Map(Array.from(initial2, m => [m.text, m.id]));
  const live2 = [
    msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  out = s2.accumulate(live2);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(out[1].id, ids2.get('Result\nalpha'), 'grown historical reply keeps its original id');
  assert.notEqual(out[3].id, ids2.get('Result\nalpha'));
  out = s2.accumulate(live2);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(out[1].id, ids2.get('Result\nalpha'));
  assert.notEqual(out[3].id, ids2.get('Result\nalpha'));
});

test('prompt boundary protects historical reply identity on clipped and repeated cases', () => {
  const s = harness();
  const initial = s.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha v1'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids = new Map(Array.from(initial, m => [m.text, m.id]));
  const live = [
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha v1', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(out[1].id, ids.get('Result\nalpha v1'));
  assert.notEqual(out[3].id, ids.get('Result\nalpha v1'));
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha v1', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(out[1].id, ids.get('Result\nalpha v1'));

  const s2 = harness();
  const initial2 = s2.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids2 = new Map(Array.from(initial2, m => [m.text, m.id]));
  const live2 = [
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  out = s2.accumulate(live2);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(out[1].id, ids2.get('Result\nalpha'));
  assert.notEqual(out[3].id, ids2.get('Result\nalpha'));
  out = s2.accumulate(live2);
  assert.equal(out[1].id, ids2.get('Result\nalpha'));
  assert.notEqual(out[3].id, ids2.get('Result\nalpha'));

  const s3 = harness();
  const initial3 = s3.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha v1'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids3 = new Map(Array.from(initial3, m => [m.text, m.id]));
  const live3 = [
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha v1 done'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  out = s3.accumulate(live3);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha v1 done', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(out[1].id, ids3.get('Result\nalpha v1'));
  assert.notEqual(out[3].id, ids3.get('Result\nalpha v1'));
  out = s3.accumulate(live3);
  assert.equal(out[1].id, ids3.get('Result\nalpha v1'));
  assert.notEqual(out[3].id, ids3.get('Result\nalpha v1'));
});

test('clipped grown reply keeps historical identity when its prompt repeats', () => {
  const s = harness();
  const initial = s.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids = new Map(Array.from(initial, m => [m.text, m.id]));
  const live = [
    msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha new'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q1', 'Result\nalpha new', 'Q4', 'D']);
  assert.equal(out[0].id, ids.get('Q1'));
  assert.equal(out[1].id, ids.get('Result\nalpha'), 'grown historical reply keeps original id');
  assert.notEqual(out[2].id, ids.get('Q1'), 'repeated prompt gets a new id');
  assert.notEqual(out[3].id, ids.get('Result\nalpha'), 'new reply gets a new id');
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q1', 'Result\nalpha new', 'Q4', 'D']);
  assert.equal(out[1].id, ids.get('Result\nalpha'));
  assert.notEqual(out[3].id, ids.get('Result\nalpha'));
});

test('answered prompts, multi-bubble replies, clipped overlap, and durable trim guards stay safe', () => {
  const s = harness();
  const init = s.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha v1'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids = new Map(Array.from(init, m => [m.text, m.id]));
  let live = [
    msg('user', 'Q1'), msg('assistant', 'Other'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha v1', 'Other', 'Q2', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(out[0].id, ids.get('Q1'));
  assert.equal(out[1].id, ids.get('Result\nalpha v1'));
  assert.notEqual(out[2].id, ids.get('Result\nalpha v1'));
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha v1', 'Other', 'Q2', 'Result\nalpha', 'Q4', 'D']);

  const s2 = harness();
  const init2 = s2.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha v1'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids2 = new Map(Array.from(init2, m => [m.text, m.id]));
  live = [
    msg('user', 'Q2'), msg('assistant', 'Other'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  out = s2.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha v1', 'Q2', 'Other', 'Result\nalpha', 'Q4', 'D']);
  assert.equal(out[1].id, ids2.get('Result\nalpha v1'));
  out = s2.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha v1', 'Q2', 'Other', 'Result\nalpha', 'Q4', 'D']);

  const s3 = harness();
  s3.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha completed'),
  ]);
  live = [
    msg('assistant', 'Result\nalpha'), msg('user', 'X'), msg('assistant', 'Y'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha completed'),
  ];
  out = s3.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha', 'X', 'Y', 'Q2', 'Result\nalpha completed']);
  out = s3.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha', 'X', 'Y', 'Q2', 'Result\nalpha completed']);

  const s4 = harness();
  s4.accumulate([
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
    msg('assistant', 'D'), msg('user', 'G'), msg('assistant', 'H'),
  ]);
  live = [
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'), msg('activity', 'T'), msg('assistant', 'Y'),
    msg('user', 'C'), msg('assistant', 'D'), msg('user', 'G'), msg('assistant', 'H'),
  ];
  out = s4.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'T', 'Y', 'G', 'H']);
  out = s4.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'T', 'Y', 'G', 'H']);

  const s5 = harness();
  s5.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('activity', 'T'), msg('assistant', 'D'),
    msg('user', 'G'), msg('assistant', 'H'),
  ]);
  live = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('activity', 'T'), msg('assistant', 'D'),
    msg('user', 'X'), msg('assistant', 'Y'),
    msg('user', 'C'), msg('activity', 'T'), msg('assistant', 'D'),
    msg('user', 'G'), msg('assistant', 'H'),
  ];
  out = s5.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'T', 'D', 'X', 'Y', 'G', 'H']);
  out = s5.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'T', 'D', 'X', 'Y', 'G', 'H']);
});

test('exact clipped anchor wins before growth forcing and survives leading activity', () => {
  const s = harness();
  const init = s.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids = new Map(Array.from(init, m => [m.text, m.id]));
  let live = [
    msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Qx'), msg('assistant', 'Y'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'Qx', 'Y', 'Q4', 'D']);
  assert.equal(out[1].id, ids.get('Result\nalpha completed'));
  assert.equal(out[3].id, ids.get('Result\nalpha'));
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'Qx', 'Y', 'Q4', 'D']);

  const s2 = harness();
  const init2 = s2.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids2 = new Map(Array.from(init2, m => [m.text, m.id]));
  live = [
    msg('activity', 'T'),
    msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha new'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  out = s2.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'T', 'Result\nalpha completed', 'Q1', 'Result\nalpha new', 'Q4', 'D']);
  assert.equal(out[0].id, ids2.get('Q1'));
  assert.equal(out[2].id, ids2.get('Result\nalpha'));
  assert.notEqual(out[3].id, ids2.get('Q1'));
  assert.notEqual(out[4].id, ids2.get('Result\nalpha'));
  out = s2.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'T', 'Result\nalpha completed', 'Q1', 'Result\nalpha new', 'Q4', 'D']);
  assert.equal(out[2].id, ids2.get('Result\nalpha'));
});

test('round 44 Gemini anchor scoring, durable trim, and clipped growth regressions', () => {
  const s = harness();
  const init = s.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids = new Map(Array.from(init, m => [m.text, m.id]));
  let live = [
    msg('assistant', 'Result\nalpha'), msg('user', 'Q1'),
    msg('assistant', 'Result\nalpha new'), msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha', 'Q1', 'Result\nalpha new', 'Q4', 'D']);
  assert.equal(out[0].id, ids.get('Q1'));
  assert.equal(out[1].id, ids.get('Result\nalpha'));
  assert.notEqual(out[2].id, ids.get('Q1'));
  assert.notEqual(out[3].id, ids.get('Result\nalpha'));
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha', 'Q1', 'Result\nalpha new', 'Q4', 'D']);

  const s2 = harness();
  const init2 = s2.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids2 = Array.from(init2, m => m.id);
  live = [
    msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha'),
    msg('user', 'X'), msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  out = s2.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'X', 'Q4', 'D']);
  assert.equal(out[1].id, ids2[1]);
  assert.equal(out[2].id, ids2[2]);
  assert.equal(out[3].id, ids2[3]);
  out = s2.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha', 'X', 'Q4', 'D']);

  const s3 = harness();
  s3.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha v1'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  live = [
    msg('assistant', 'Result\nalpha'), msg('user', 'Q1'),
    msg('assistant', 'Result\nalpha v1'), msg('user', 'X'),
    msg('user', 'Q2'), msg('assistant', 'B'), msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  out = s3.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Result\nalpha', 'Q1', 'Result\nalpha v1', 'X', 'Q2', 'B', 'Q4', 'D']);
  out = s3.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Result\nalpha', 'Q1', 'Result\nalpha v1', 'X', 'Q2', 'B', 'Q4', 'D']);

  const s4 = harness();
  s4.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('activity', 'T'), msg('assistant', 'D'),
    msg('user', 'G'), msg('assistant', 'H'),
  ]);
  live = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('activity', 'T'), msg('assistant', 'D'),
    msg('user', 'X'), msg('assistant', 'B'),
    msg('user', 'C'), msg('activity', 'T'), msg('assistant', 'D'),
    msg('user', 'G'), msg('assistant', 'H'),
  ];
  out = s4.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'T', 'D', 'X', 'B', 'G', 'H']);
  out = s4.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'T', 'D', 'X', 'B', 'G', 'H']);

  const s5 = harness();
  const init5 = s5.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha v2 done'),
  ]);
  const ids5 = Array.from(init5, m => m.id);
  live = [
    msg('assistant', 'Result\nalpha v2'),
    msg('user', 'X'), msg('assistant', 'Y'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha v2 done'),
  ];
  out = s5.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha v2', 'X', 'Y', 'Q2', 'Result\nalpha v2 done']);
  assert.equal(out[0].id, ids5[0]);
  assert.equal(out[1].id, ids5[1]);
  assert.equal(out[4].id, ids5[2]);
  assert.equal(out[5].id, ids5[3]);
  out = s5.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha v2', 'X', 'Y', 'Q2', 'Result\nalpha v2 done']);

  const s6 = harness();
  s6.accumulate([msg('user', 'Q2'), msg('assistant', 'Result\nalpha completed')]);
  live = [
    msg('assistant', 'Result\nalpha'),
    msg('user', 'X'), msg('assistant', 'Y'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha completed'),
  ];
  out = s6.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Result\nalpha', 'X', 'Y', 'Q2', 'Result\nalpha completed']);
  out = s6.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Result\nalpha', 'X', 'Y', 'Q2', 'Result\nalpha completed']);

  const s7 = harness();
  s7.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha'),
  ]);
  live = [msg('user', 'Q2'), msg('assistant', 'Result\nalpha completed')];
  out = s7.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed']);
  out = s7.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed']);
});

test('round 45 candidate scoring prefers downstream alignment over exact-only candidates', () => {
  const s = harness();
  const init = s.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids = Array.from(init, m => m.id);
  const live = [
    msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'X'), msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'X', 'Q4', 'D']);
  assert.equal(out[0].id, ids[0]);
  assert.equal(out[1].id, ids[1]);
  assert.equal(out[2].id, ids[2]);
  assert.equal(out[3].id, ids[3]);
  assert.notEqual(out[4].id, ids[0]);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'Result\nalpha completed', 'X', 'Q4', 'D']);
});

test('round 45 Gemini knownEarlier, scroll-reveal, and durable prefix regressions', () => {
  const s = harness();
  const init = s.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q3'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids = Array.from(init, m => m.id);
  let live = [
    msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q3'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'X'), msg('assistant', 'Y'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'B', 'Q3', 'Result\nalpha completed', 'X', 'Y', 'Q4', 'D']);
  assert.equal(out[0].id, ids[0]);
  assert.equal(out[1].id, ids[1]);
  assert.equal(out[2].id, ids[2]);
  assert.equal(out[3].id, ids[3]);
  assert.equal(out[4].id, ids[4]);
  assert.equal(out[5].id, ids[5]);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'B', 'Q3', 'Result\nalpha completed', 'X', 'Y', 'Q4', 'D']);

  const s2 = harness();
  const init2 = s2.accumulate([
    msg('user', 'Q0'), msg('assistant', 'Result\nalpha v1'),
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids2 = Array.from(init2, m => m.id);
  live = [
    msg('assistant', 'Result\nalpha'), msg('user', 'Q1'),
    msg('assistant', 'Result\nalpha new'), msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  out = s2.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q0', 'Result\nalpha v1', 'Q1', 'Result\nalpha', 'Q1', 'Result\nalpha new', 'Q4', 'D']);
  assert.equal(out[0].id, ids2[0]);
  assert.equal(out[1].id, ids2[1]);
  assert.equal(out[2].id, ids2[2]);
  assert.equal(out[3].id, ids2[3]);
  assert.notEqual(out[4].id, ids2[2]);
  assert.notEqual(out[5].id, ids2[3]);
  out = s2.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q0', 'Result\nalpha v1', 'Q1', 'Result\nalpha', 'Q1', 'Result\nalpha new', 'Q4', 'D']);

  const s3 = harness();
  const init3 = s3.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids3 = Array.from(init3, m => m.id);
  live = [
    msg('assistant', 'Result\nalpha v2'), msg('user', 'Q1'),
    msg('assistant', 'Result\nalpha'), msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  out = s3.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Result\nalpha v2', 'Q1', 'Result\nalpha', 'Q2', 'B', 'Q4', 'D']);
  assert.equal(out[1].id, ids3[0]);
  assert.equal(out[2].id, ids3[1]);
  assert.equal(out[3].id, ids3[2]);
  assert.equal(out[4].id, ids3[3]);
  out = s3.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Result\nalpha v2', 'Q1', 'Result\nalpha', 'Q2', 'B', 'Q4', 'D']);

  const s4 = harness();
  s4.accumulate([
    msg('user', 'Q2'), msg('activity', 'T'), msg('assistant', 'Result\nalpha completed'),
  ]);
  live = [
    msg('activity', 'T'), msg('assistant', 'Result\nalpha'),
    msg('user', 'X'), msg('assistant', 'Y'),
    msg('user', 'Q2'), msg('activity', 'T'), msg('assistant', 'Result\nalpha completed'),
  ];
  out = s4.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['T', 'Result\nalpha', 'X', 'Y', 'Q2', 'T', 'Result\nalpha completed']);
  out = s4.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['T', 'Result\nalpha', 'X', 'Y', 'Q2', 'T', 'Result\nalpha completed']);
});

test('round 46 exact forced anchor yields to a stronger unforced historical alignment', () => {
  const s = harness();
  const init = s.accumulate([
    msg('user', 'Q0'), msg('assistant', 'A'),
    msg('user', 'Q1'), msg('assistant', 'R'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids = Array.from(init, m => m.id);
  const live = [
    msg('assistant', 'R'),
    msg('user', 'Q0'), msg('assistant', 'A'),
    msg('user', 'Q1'), msg('assistant', 'R'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'X'), msg('assistant', 'Y'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['R', 'Q0', 'A', 'Q1', 'R', 'Q2', 'B', 'X', 'Y', 'Q4', 'D']);
  assert.notEqual(out[0].id, ids[3]);
  for (let i = 1; i <= 6; i++) assert.equal(out[i].id, ids[i - 1]);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['R', 'Q0', 'A', 'Q1', 'R', 'Q2', 'B', 'X', 'Y', 'Q4', 'D']);
});

test('round 48 grown stronger unforced alignment preserves historical reply identity', () => {
  const s = harness();
  const init = s.accumulate([
    msg('user', 'Q0'), msg('assistant', 'A'),
    msg('user', 'Q1'), msg('assistant', 'R'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids = Array.from(init, m => m.id);
  const live = [
    msg('assistant', 'R'),
    msg('user', 'Q0'), msg('assistant', 'A'),
    msg('user', 'Q1'), msg('assistant', 'R\ncontinued'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'X'), msg('assistant', 'Y'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['R', 'Q0', 'A', 'Q1', 'R\ncontinued', 'Q2', 'B', 'X', 'Y', 'Q4', 'D']);
  assert.notEqual(out[0].id, ids[3]);
  for (let i = 1; i <= 6; i++) assert.equal(out[i].id, ids[i - 1]);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['R', 'Q0', 'A', 'Q1', 'R\ncontinued', 'Q2', 'B', 'X', 'Y', 'Q4', 'D']);
});

test('round 46 Gemini updateRecorded growth and exact-body scroll reveal', () => {
  const s = harness();
  const init = s.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q3'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids = Array.from(init, m => m.id);
  let live = [
    msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha', 'Q2', 'B', 'Q3', 'Result\nalpha completed', 'Q4', 'D']);
  assert.equal(out[1].id, ids[1]);
  assert.equal(out[5].id, ids[5]);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha', 'Q2', 'B', 'Q3', 'Result\nalpha completed', 'Q4', 'D']);

  const s2 = harness();
  const init2 = s2.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids2 = Array.from(init2, m => m.id);
  live = [
    msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('user', 'X'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  out = s2.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha', 'Q2', 'Result\nalpha completed', 'X', 'Q4', 'D']);
  assert.equal(out[1].id, ids2[1]);
  out = s2.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha', 'Q2', 'Result\nalpha completed', 'X', 'Q4', 'D']);

  const s3 = harness();
  const init3 = s3.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids3 = Array.from(init3, m => m.id);
  live = [
    msg('assistant', 'Result\nalpha'), msg('user', 'Q1'),
    msg('assistant', 'Result\nalpha'), msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'X'), msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  out = s3.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Result\nalpha', 'Q1', 'Result\nalpha', 'Q2', 'B', 'X', 'Q4', 'D']);
  assert.notEqual(out[0].id, ids3[1]);
  for (let i = 1; i <= 4; i++) assert.equal(out[i].id, ids3[i - 1]);
  assert.equal(out[6].id, ids3[4]);
  assert.equal(out[7].id, ids3[5]);
  out = s3.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Result\nalpha', 'Q1', 'Result\nalpha', 'Q2', 'B', 'X', 'Q4', 'D']);

  const s4 = harness();
  const init4 = s4.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const ids4 = Array.from(init4, m => m.id);
  live = [
    msg('assistant', 'Result\nalpha'), msg('user', 'Q1'),
    msg('assistant', 'Result\nalpha'), msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  out = s4.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Result\nalpha', 'Q1', 'Result\nalpha', 'Q2', 'B', 'Q4', 'D']);
  assert.notEqual(out[0].id, ids4[1]);
  for (let i = 1; i <= 5; i++) assert.equal(out[i].id, ids4[i - 1]);
  out = s4.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Result\nalpha', 'Q1', 'Result\nalpha', 'Q2', 'B', 'Q4', 'D']);
});

test('round 48 repeated overlap prompt updates growth while a different later prompt suppresses it', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ]);
  const live = [
    msg('assistant', 'B\nmore'), msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'Y'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'B\nmore', 'Y', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'B\nmore', 'Y', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'B\nmore', 'Y', 'E']);

  const s2 = harness();
  const init2 = s2.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'continue'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'continue'), msg('assistant', 'D'),
  ]);
  const ids2 = Array.from(init2, m => m.id);
  const live2 = [
    msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'continue'), msg('assistant', 'D'),
  ];
  out = s2.accumulate(live2);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'B', 'continue', 'Result\nalpha completed', 'continue', 'D']);
  assert.equal(out[1].id, ids2[1]);
  out = s2.accumulate(live2);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'B', 'continue', 'Result\nalpha completed', 'continue', 'D']);
});

test('round 48 overlap prompt resolves through leading durable rows', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'), msg('assistant', 'B\nmore'),
    msg('activity', 'T'), msg('user', 'Y'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('assistant', 'B\nmore'), msg('user', 'C'), msg('assistant', 'D'),
    msg('activity', 'T'), msg('user', 'Y'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'B\nmore', 'T', 'Y', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'B\nmore', 'T', 'Y', 'E']);
});

test('round 48 durable and assistant-led overlap prompt guards', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ]);
  let live = [
    msg('assistant', 'B\nmore'), msg('user', 'C'), msg('assistant', 'D'),
    msg('activity', 'T'), msg('user', 'Y'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'B\nmore', 'T', 'Y', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'B\nmore', 'T', 'Y', 'E']);

  const s2 = harness();
  s2.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q3'), msg('assistant', 'Result\nalpha completed'),
    msg('assistant', 'D1'), msg('assistant', 'D2'),
  ]);
  live = [
    msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('assistant', 'D1'), msg('assistant', 'D2'),
  ];
  out = s2.accumulate(live);
  assert.equal(out[1].text, 'Result\nalpha');
  let firstTexts = Array.from(out, m => m.text);
  out = s2.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), firstTexts);

  const s3 = harness();
  s3.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q3'), msg('assistant', 'Prep'),
    msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  live = [
    msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  out = s3.accumulate(live);
  assert.equal(out[1].text, 'Result\nalpha');
  firstTexts = Array.from(out, m => m.text);
  out = s3.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), firstTexts);
});

test('round 49 anchored exact copy does not mask a later unanchored copy', () => {
  const s = harness();
  const init = s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'P'), msg('assistant', 'B\nmore'),
    msg('user', 'X'), msg('assistant', 'B\nmore'),
    msg('user', 'Y'), msg('assistant', 'E'),
  ]);
  const ids = Array.from(init, m => m.id);
  const live = [
    msg('assistant', 'B\nmore'), msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'P'), msg('assistant', 'B\nmore'),
    msg('user', 'Y'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'D', 'P', 'B\nmore', 'X', 'B\nmore', 'Y', 'E']);
  assert.equal(out[1].id, ids[1]);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'D', 'P', 'B\nmore', 'X', 'B\nmore', 'Y', 'E']);

  const s2 = harness();
  s2.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'B\nmore'),
    msg('user', 'X'),
  ]);
  const live2 = [
    msg('assistant', 'B\nmore'), msg('user', 'C'), msg('assistant', 'B\nmore'),
    msg('user', 'Y'), msg('assistant', 'E'),
  ];
  out = s2.accumulate(live2);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'B\nmore', 'X', 'B\nmore', 'Y', 'E']);
  out = s2.accumulate(live2);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'B\nmore', 'X', 'B\nmore', 'Y', 'E']);
});

test('round 50 pending reply preserves an exact durable-only suffix overlap', () => {
  const s = harness();
  const init = s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('activity', 'T'),
  ]);
  const actId = init.find(m => m.role === 'activity').id;
  const live = [msg('activity', 'T'), msg('assistant', 'D')];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'T', 'D']);
  assert.equal(out.filter(m => m.text === 'T').length, 1);
  assert.equal(out.find(m => m.text === 'T').id, actId);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'T', 'D']);
  assert.equal(out.find(m => m.text === 'T').id, actId);
});

test('round 50 assistant-ending clipped replay converges for novel, grown, and durable endings', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ]);
  let live = [
    msg('assistant', 'N'), msg('user', 'C'), msg('assistant', 'D'),
    msg('assistant', 'G'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'X', 'N', 'G']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'X', 'N', 'G']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'X', 'N', 'G']);
  const ext = [
    msg('assistant', 'N'), msg('user', 'C'), msg('assistant', 'D'),
    msg('assistant', 'G'), msg('user', 'H'), msg('assistant', 'I'),
  ];
  out = s.accumulate(ext);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'N', 'G', 'H', 'I']);

  const s2 = harness();
  s2.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ]);
  live = [
    msg('assistant', 'B\nmore'), msg('user', 'C'), msg('assistant', 'D'),
    msg('activity', 'T'), msg('assistant', 'G'),
  ];
  out = s2.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'B\nmore', 'T', 'G']);
  out = s2.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'B\nmore', 'T', 'G']);
  out = s2.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'B\nmore', 'T', 'G']);
});

test('round 52 durable, streaming, interleaved, and reserved-tail replays converge', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ]);
  let live = [
    msg('assistant', 'N'), msg('user', 'C'), msg('assistant', 'D'),
    msg('activity', 'T'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'X', 'N', 'T']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'X', 'N', 'T']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'X', 'N', 'T']);

  const s2 = harness();
  s2.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ]);
  live = [
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('activity', 'T'),
  ];
  out = s2.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'T']);
  out = s2.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'T']);

  const s3 = harness();
  s3.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ]);
  live = [
    msg('assistant', 'N'), msg('user', 'C'), msg('assistant', 'D'),
    msg('assistant', 'G'),
  ];
  out = s3.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'X', 'N', 'G']);
  live = [
    msg('assistant', 'N'), msg('user', 'C'), msg('assistant', 'D'),
    msg('assistant', 'G\nmore'),
  ];
  out = s3.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'X', 'N', 'G\nmore']);
  out = s3.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'X', 'N', 'G\nmore']);

  const s4 = harness();
  s4.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ]);
  live = [
    msg('assistant', 'N'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('assistant', 'M'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('assistant', 'G'),
  ];
  out = s4.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'X', 'N', 'M', 'G']);
  out = s4.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'X', 'N', 'M', 'G']);
  out = s4.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'X', 'N', 'M', 'G']);

  const s5 = harness();
  s5.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
  ]);
  live = [
    msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'F'), msg('activity', 'T'),
  ];
  out = s5.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'F', 'T']);
  out = s5.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'F', 'T']);
  live = [
    msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'F'), msg('activity', 'T'), msg('assistant', 'G'),
  ];
  out = s5.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'F', 'T', 'G']);
});

test('round 53 pending roles, growth updates, repeated trails, and interleaved prefixes', () => {
  const sRole = harness();
  sRole.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'F'), msg('activity', 'Done'),
  ]);
  let outRole = sRole.accumulate([
    msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'F'), msg('assistant', 'Done'),
  ]);
  assert.deepEqual(Array.from(outRole, m => m.text), ['A', 'B', 'C', 'D', 'F', 'Done', 'Done']);
  assert.equal(outRole[outRole.length - 1].role, 'assistant');
  outRole = sRole.accumulate([
    msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'F'), msg('assistant', 'Done'),
  ]);
  assert.deepEqual(Array.from(outRole, m => m.text), ['A', 'B', 'C', 'D', 'F', 'Done', 'Done']);

  const sPost = harness();
  sPost.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'F'), msg('activity', 'T'),
  ]);
  let outPost = sPost.accumulate([
    msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'F'), msg('assistant', 'G'), msg('activity', 'T'),
  ]);
  assert.deepEqual(Array.from(outPost, m => m.text), ['A', 'B', 'C', 'D', 'F', 'T', 'G', 'T']);
  outPost = sPost.accumulate([
    msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'F'), msg('assistant', 'G'), msg('activity', 'T'),
  ]);
  assert.deepEqual(Array.from(outPost, m => m.text), ['A', 'B', 'C', 'D', 'F', 'T', 'G', 'T']);

  const sGrow = harness();
  sGrow.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'F'), msg('activity', 'T'),
  ]);
  let outGrow = sGrow.accumulate([
    msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'F'), msg('activity', 'T\nmore'),
  ]);
  assert.deepEqual(Array.from(outGrow, m => m.text), ['A', 'B', 'C', 'D', 'F', 'T\nmore']);

  const sOrder = harness();
  sOrder.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'F'), msg('activity', 'T'),
  ]);
  let outOrder = sOrder.accumulate([
    msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'F'), msg('activity', 'U'), msg('activity', 'T'),
  ]);
  assert.deepEqual(Array.from(outOrder, m => m.text), ['A', 'B', 'C', 'D', 'F', 'U', 'T']);

  const sPreGrow = harness();
  sPreGrow.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ]);
  sPreGrow.accumulate([
    msg('assistant', 'N'), msg('user', 'C'), msg('assistant', 'D'),
    msg('assistant', 'G'),
  ]);
  let livePre = [
    msg('assistant', 'N\nmore'), msg('user', 'C'), msg('assistant', 'D'),
    msg('assistant', 'G'),
  ];
  let outPre = sPreGrow.accumulate(livePre);
  assert.deepEqual(Array.from(outPre, m => m.text), ['A', 'B', 'C', 'D', 'X', 'N\nmore', 'G']);
  outPre = sPreGrow.accumulate(livePre);
  assert.deepEqual(Array.from(outPre, m => m.text), ['A', 'B', 'C', 'D', 'X', 'N\nmore', 'G']);

  const sRepeat = harness();
  sRepeat.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ]);
  sRepeat.accumulate([
    msg('assistant', 'N'), msg('user', 'C'), msg('assistant', 'D'),
    msg('assistant', 'G'),
  ]);
  let outRepeat = sRepeat.accumulate([
    msg('assistant', 'N'), msg('user', 'C'), msg('assistant', 'D'),
    msg('assistant', 'G'), msg('assistant', 'G'),
  ]);
  assert.deepEqual(Array.from(outRepeat, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'N', 'G', 'G']);

  const sNovel = harness();
  sNovel.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ]);
  sNovel.accumulate([
    msg('assistant', 'N'), msg('user', 'C'), msg('assistant', 'D'),
    msg('assistant', 'G'),
  ]);
  let outNovel = sNovel.accumulate([
    msg('assistant', 'N'), msg('user', 'C'), msg('assistant', 'D'),
    msg('assistant', 'G'), msg('activity', 'U'), msg('assistant', 'G'),
  ]);
  assert.deepEqual(Array.from(outNovel, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'N', 'G', 'U', 'G']);
  outNovel = sNovel.accumulate([
    msg('assistant', 'N'), msg('user', 'C'), msg('assistant', 'D'),
    msg('assistant', 'G'), msg('activity', 'U'), msg('assistant', 'G'),
  ]);
  assert.deepEqual(Array.from(outNovel, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'N', 'G', 'U', 'G']);

  const sInter = harness();
  sInter.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ]);
  let liveInter = [
    msg('assistant', 'N'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('assistant', 'M'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'F'),
  ];
  let outInter = sInter.accumulate(liveInter);
  assert.deepEqual(Array.from(outInter, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'N', 'M', 'F']);
  outInter = sInter.accumulate(liveInter);
  assert.deepEqual(Array.from(outInter, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'N', 'M', 'F']);
});

test('round 54 pending prefix growth and reserved durable occurrence matching', () => {
  const s1 = harness();
  s1.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ]);
  s1.accumulate([
    msg('assistant', 'N'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('assistant', 'M'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'F'),
  ]);
  let liveGrow = [
    msg('assistant', 'N\nmore'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('assistant', 'M'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'F'),
  ];
  let outGrow = s1.accumulate(liveGrow);
  assert.deepEqual(Array.from(outGrow, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'N\nmore', 'M', 'F']);
  outGrow = s1.accumulate(liveGrow);
  assert.deepEqual(Array.from(outGrow, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'N\nmore', 'M', 'F']);

  const s2 = harness();
  s2.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'F'), msg('activity', 'T\nmore'),
  ]);
  let outShort = s2.accumulate([
    msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'F'), msg('activity', 'T'),
  ]);
  assert.deepEqual(Array.from(outShort, m => m.text),
    ['A', 'B', 'C', 'D', 'F', 'T\nmore']);

  const s3 = harness();
  s3.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'F'), msg('activity', 'T'), msg('activity', 'T\nmore'),
  ]);
  let outExact = s3.accumulate([
    msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'F'), msg('activity', 'T\nmore'),
  ]);
  assert.deepEqual(Array.from(outExact, m => m.text),
    ['A', 'B', 'C', 'D', 'F', 'T', 'T\nmore']);

  const s4 = harness();
  s4.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'F'), msg('activity', 'T'), msg('activity', 'U'),
    msg('activity', 'T\nmore'), msg('activity', 'V'),
  ]);
  let liveSeq = [
    msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'F'), msg('activity', 'T\nmore'), msg('activity', 'U'),
    msg('activity', 'T\nmore'),
  ];
  let outSeq = s4.accumulate(liveSeq);
  assert.deepEqual(Array.from(outSeq, m => m.text),
    ['A', 'B', 'C', 'D', 'F', 'T\nmore', 'U', 'T\nmore', 'V']);
  outSeq = s4.accumulate(liveSeq);
  assert.deepEqual(Array.from(outSeq, m => m.text),
    ['A', 'B', 'C', 'D', 'F', 'T\nmore', 'U', 'T\nmore', 'V']);
});

test('round 55 repeated prompt, trailing durable, reserved durable prefix, and grown pre-pending', () => {
  const s1 = harness();
  s1.accumulate([
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
    msg('activity', 'T'), msg('assistant', 'D'),
  ]);
  let live1 = [
    msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'),
    msg('activity', 'T'), msg('assistant', 'D'),
    msg('user', 'C'), msg('assistant', 'D'),
  ];
  let out1 = s1.accumulate(live1);
  assert.deepEqual(Array.from(out1, m => m.text),
    ['A', 'B', 'C', 'T', 'D', 'C', 'D']);
  out1 = s1.accumulate(live1);
  assert.deepEqual(Array.from(out1, m => m.text),
    ['A', 'B', 'C', 'T', 'D', 'C', 'D']);

  const s2 = harness();
  s2.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'), msg('user', 'X'),
  ]);
  s2.accumulate([
    msg('assistant', 'N'), msg('user', 'C'), msg('assistant', 'D'),
    msg('assistant', 'G'), msg('activity', 'T'),
  ]);
  let live2 = [msg('assistant', 'N'), msg('user', 'C'), msg('assistant', 'D'), msg('assistant', 'G')];
  let out2 = s2.accumulate(live2);
  assert.deepEqual(Array.from(out2, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'N', 'G', 'T']);
  let live2b = [
    msg('assistant', 'N'), msg('user', 'C'), msg('assistant', 'D'),
    msg('assistant', 'G'), msg('user', 'H'), msg('assistant', 'I'),
  ];
  out2 = s2.accumulate(live2b);
  assert.deepEqual(Array.from(out2, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'N', 'G', 'T', 'H', 'I']);

  const s3 = harness();
  s3.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'), msg('user', 'X'),
  ]);
  s3.accumulate([
    msg('assistant', 'N'), msg('user', 'C'), msg('assistant', 'D'),
    msg('assistant', 'G1'), msg('activity', 'T'), msg('assistant', 'G2'),
  ]);
  let live3 = [
    msg('assistant', 'N'), msg('user', 'C'), msg('assistant', 'D'),
    msg('assistant', 'G1'), msg('assistant', 'G2'),
    msg('user', 'H'), msg('assistant', 'I'),
  ];
  let out3 = s3.accumulate(live3);
  assert.deepEqual(Array.from(out3, m => m.text),
    ['A', 'B', 'C', 'D', 'X', 'N', 'G1', 'T', 'G2', 'H', 'I']);

  const s4 = harness();
  s4.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'), msg('user', 'X'),
  ]);
  let live4 = [
    msg('activity', 'U'), msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'X'), msg('assistant', 'E'),
  ];
  let out4 = s4.accumulate(live4);
  assert.deepEqual(Array.from(out4, m => m.text),
    ['A', 'B', 'C', 'D', 'U', 'X', 'E']);
  out4 = s4.accumulate(live4);
  assert.deepEqual(Array.from(out4, m => m.text),
    ['A', 'B', 'C', 'D', 'U', 'X', 'E']);
  out4 = s4.accumulate(live4);
  assert.deepEqual(Array.from(out4, m => m.text),
    ['A', 'B', 'C', 'D', 'U', 'X', 'E']);

  const s4b = harness();
  s4b.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'),
    msg('user', 'X'),
  ]);
  let live4b = [
    msg('activity', 'U'), msg('assistant', 'D'),
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'X'),
  ];
  let out4b = s4b.accumulate(live4b);
  assert.deepEqual(Array.from(out4b, m => m.text),
    ['A', 'B', 'C', 'D', 'U', 'X']);
  out4b = s4b.accumulate(live4b);
  assert.deepEqual(Array.from(out4b, m => m.text),
    ['A', 'B', 'C', 'D', 'U', 'X']);
  out4b = s4b.accumulate(live4b);
  assert.deepEqual(Array.from(out4b, m => m.text),
    ['A', 'B', 'C', 'D', 'U', 'X']);

  const s5 = harness();
  s5.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'D'), msg('user', 'X'),
  ]);
  let live5 = [
    msg('assistant', 'B\nmore'), msg('user', 'C'), msg('assistant', 'D\nmore'),
    msg('user', 'X'), msg('assistant', 'E'),
  ];
  let out5 = s5.accumulate(live5);
  assert.deepEqual(Array.from(out5, m => m.text),
    ['A', 'B\nmore', 'C', 'D\nmore', 'X', 'E']);
  out5 = s5.accumulate(live5);
  assert.deepEqual(Array.from(out5, m => m.text),
    ['A', 'B\nmore', 'C', 'D\nmore', 'X', 'E']);
});

test('round 55 Gemini deferred prefix updates and final pre-pending suppression', () => {
  const s1 = harness();
  s1.accumulate([msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'D'), msg('user', 'X')]);
  const out1 = s1.accumulate([msg('user', 'C'), msg('assistant', 'D'), msg('assistant', 'D\nmore'), msg('user', 'X'), msg('assistant', 'E')]);
  assert.deepEqual(Array.from(out1, m => m.text), ['A', 'B', 'C', 'D\nmore', 'X', 'E']);

  const s2 = harness();
  s2.accumulate([msg('user', 'A'), msg('assistant', 'B'), msg('assistant', 'D'), msg('user', 'X')]);
  const out2 = s2.accumulate([msg('assistant', 'B\nmore'), msg('user', 'A'), msg('assistant', 'B'), msg('assistant', 'D'), msg('user', 'X'), msg('assistant', 'E')]);
  assert.deepEqual(Array.from(out2, m => m.text), ['A', 'B\nmore', 'D', 'X', 'E']);

  const s3 = harness();
  s3.accumulate([msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'D\nmore'), msg('user', 'X')]);
  const out3 = s3.accumulate([msg('user', 'A'), msg('assistant', 'B'), msg('assistant', 'D'), msg('user', 'X'), msg('assistant', 'E')]);
  assert.deepEqual(Array.from(out3, m => m.text), ['A', 'B', 'C', 'D\nmore', 'X', 'E']);
});

test('round 55 Gemini consumedDup and trailing durable before pending prefix', () => {
  const s4 = harness();
  s4.accumulate([msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'D'), msg('user', 'X'), msg('activity', 'T')]);
  const out4 = s4.accumulate([msg('user', 'A'), msg('assistant', 'B'), msg('activity', 'T'), msg('assistant', 'D'), msg('user', 'X'), msg('assistant', 'E')]);
  assert.equal(Array.from(out4, m => m.text).filter(t => t === 'D').length, 1);
  assert.equal(Array.from(out4, m => m.text).filter(t => t === 'X').length, 1);

  const s5 = harness();
  s5.accumulate([msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'D'), msg('activity', 'T'), msg('user', 'X')]);
  const out5 = s5.accumulate([msg('assistant', 'B\nmore'), msg('user', 'C'), msg('assistant', 'D'), msg('user', 'X'), msg('assistant', 'E')]);
  assert.deepEqual(Array.from(out5, m => m.text), ['A', 'B\nmore', 'C', 'D', 'T', 'X', 'E']);
});

test('round 56 completed replay converges and reserved durable row grows in place', () => {
  const s1 = harness();
  s1.accumulate([msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'D'), msg('user', 'X'), msg('activity', 'T')]);
  const live1 = [msg('user', 'A'), msg('assistant', 'B'), msg('activity', 'T'), msg('assistant', 'D'), msg('user', 'X'), msg('assistant', 'E')];
  for (let r = 0; r < 3; r++) {
    const out = s1.accumulate(live1);
    assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'X', 'T', 'E']);
  }

  const s2 = harness();
  s2.accumulate([msg('user', 'A'), msg('assistant', 'B'), msg('user', 'C'), msg('assistant', 'D'), msg('user', 'X')]);
  const out0 = s2.accumulate([msg('activity', 'T'), msg('assistant', 'D'), msg('user', 'A'), msg('assistant', 'B'), msg('user', 'X'), msg('assistant', 'E')]);
  assert.deepEqual(Array.from(out0, m => m.text), ['A', 'B', 'C', 'D', 'T', 'X', 'E']);
  const live2 = [msg('activity', 'T\nmore'), msg('assistant', 'D'), msg('user', 'A'), msg('assistant', 'B'), msg('user', 'X'), msg('assistant', 'E')];
  for (let r = 0; r < 2; r++) {
    const out = s2.accumulate(live2);
    assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C', 'D', 'T\nmore', 'X', 'E']);
  }
});

test('trailing duplicate of a just-grown turn stays suppressed', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const live = [
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'B', 'Q4', 'D']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'B', 'Q4', 'D']);

  const s2 = harness();
  s2.accumulate([
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('activity', 'T'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ]);
  const live2 = [
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q2'), msg('assistant', 'B'),
    msg('activity', 'T'),
    msg('user', 'Q1'), msg('assistant', 'Result\nalpha completed'),
    msg('user', 'Q4'), msg('assistant', 'D'),
  ];
  out = s2.accumulate(live2);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'B', 'T', 'Q4', 'D']);
  out = s2.accumulate(live2);
  assert.deepEqual(Array.from(out, m => m.text),
    ['Q1', 'Result\nalpha completed', 'Q2', 'B', 'T', 'Q4', 'D']);
});

test('activity before a trimmed duplicate trailing block matches across replay', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'X'), msg('assistant', 'B'),
    msg('user', 'A1'), msg('assistant', 'A2'),
    msg('activity', 'T'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('user', 'A1'), msg('assistant', 'A2'), msg('activity', 'T'),
    msg('user', 'X'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['X', 'B', 'A1', 'A2', 'T', 'C', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['X', 'B', 'A1', 'A2', 'T', 'C', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['X', 'B', 'A1', 'A2', 'T', 'C', 'E']);
});

test('trailing floating span orders novel activity before matched activity', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('activity', 'U'), msg('assistant', 'B'),
    msg('user', 'C'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('user', 'A'), msg('activity', 'T'), msg('activity', 'U'),
    msg('user', 'C'), msg('assistant', 'E'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'T', 'U', 'B', 'C', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'T', 'U', 'B', 'C', 'E']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'T', 'U', 'B', 'C', 'E']);
});

test('mixed shortening and growth on distinct keys allows unambiguous floating overlap', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'A'), msg('assistant', 'B'),
    msg('user', 'C\nmore'), msg('assistant', 'E'),
  ]);
  const live = [
    msg('user', 'A'), msg('user', 'C'), msg('assistant', 'E\nmore'),
  ];
  let out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C\nmore', 'E\nmore']);
  out = s.accumulate(live);
  assert.deepEqual(Array.from(out, m => m.text), ['A', 'B', 'C\nmore', 'E\nmore']);
});

test('large-history merge preserves the longer shared run on competing anchors', () => {
  const s = harness();
  const prefix = [];
  for (let i = 0; i < 450; i++) {
    prefix.push(msg('user', 'prefix user ' + i));
    prefix.push(msg('assistant', 'prefix assistant ' + i));
  }
  const earlier = prefix.concat([
    msg('user', 'P'), msg('user', 'X'), msg('user', 'Y'),
    msg('user', 'A'), msg('user', 'B'), msg('user', 'C'),
  ]);
  const later = prefix.concat([
    msg('user', 'A'), msg('user', 'B'), msg('user', 'C'), msg('user', 'P'),
  ]);
  const merged = s.mergeSeq(earlier, later);
  assert.equal(merged.length, prefix.length + 7, 'only P is duplicated; shared A/B/C stay single');
  assert.equal(merged.filter(m => m.text === 'A').length, 1);
  assert.equal(merged.filter(m => m.text === 'B').length, 1);
  assert.equal(merged.filter(m => m.text === 'C').length, 1);
  assert.equal(merged.filter(m => m.text === 'P').length, 2);
});

test('floating leading update targets the nearest preceding compatible turn', () => {
  const s = harness();
  s.accumulate([
    msg('assistant', 'Result\nalpha'),
    msg('user', 'middle'),
    msg('assistant', 'Result\nalpha'),
    msg('user', 'C'),
    msg('assistant', 'D'),
  ]);
  const out = s.accumulate([
    msg('assistant', 'Result\nalpha completed'),
    msg('user', 'new question'),
    msg('user', 'C'),
    msg('assistant', 'D'),
  ]);
  const results = Array.from(out, m => m.text).filter((t, i) => out[i].role === 'assistant');
  assert.deepEqual(results, ['Result\nalpha', 'Result\nalpha completed', 'D'],
    'the older compatible turn stays intact; the nearest preceding one receives the longer body');
  assert.equal(Array.from(out).filter(m => m.text === 'new question').length, 1);
});

test('floating leading turns are emitted after the remaining recorded prefix', () => {
  const s = harness();
  s.accumulate([
    msg('user', 'T0'), msg('user', 'T1'),
    msg('user', 'C'), msg('assistant', 'D'),
  ]);
  const zeroAnchor = s.accumulate([
    msg('user', 'T_new'),
    msg('user', 'C'), msg('assistant', 'D'),
  ]);
  assert.deepEqual(Array.from(zeroAnchor, m => m.text), ['T0', 'T1', 'T_new', 'C', 'D']);

  const s2 = harness();
  s2.accumulate([
    msg('user', 'A'), msg('assistant', 'Q'),
    msg('user', 'B'), msg('assistant', 'C'),
  ]);
  const postAnchor = s2.accumulate([
    msg('user', 'A'), msg('user', 'X'),
    msg('user', 'B'), msg('assistant', 'C'),
  ]);
  assert.deepEqual(Array.from(postAnchor, m => m.text), ['A', 'Q', 'X', 'B', 'C']);
});

test('large-history hydration keeps earlier prefix ahead of unmatched later leading turn', () => {
  const s = harness();
  const early = [msg('user', 'continue')];
  for (let i = 0; i < 449; i++) {
    early.push(msg('user', 'early user ' + i));
    early.push(msg('assistant', 'early assistant ' + i));
  }
  early.push(msg('user', 'continue'));
  const recent = [];
  for (let i = 0; i < 400; i++) {
    recent.push(msg('user', 'recent user ' + i));
    recent.push(msg('assistant', 'recent assistant ' + i));
  }
  const earlier = early.concat(recent);
  const later = [msg('user', 'newlead')].concat(recent);
  const merged = s.mergeSeq(earlier, later);
  const order = Array.from(merged, m => m.text);
  assert.deepEqual(order.slice(0, early.length), Array.from(early, m => m.text),
    'the stored early prefix (with repeated prompts) stays ahead');
  assert.equal(order[early.length], 'newlead', 'unmatched later leading turn lands before the overlap');
  assert.deepEqual(order.slice(early.length + 1), Array.from(recent, m => m.text));
  assert.equal(order.filter(t => t === 'continue').length, 2, 'early repeated prompts keep multiplicity');
  assert.equal(order.filter(t => t === 'newlead').length, 1);
});

test('large-history merge preserves repeated occurrences and interleaved missing turns', () => {
  const s = harness();
  const base = [];
  for (let i = 0; i < 500; i++) {
    base.push(msg('user', 'repeat prompt'));
    base.push(msg('assistant', 'repeat reply'));
  }
  const earlier = base.slice(0, 500).concat([msg('assistant', 'inserted missing turn')], base.slice(500));
  const merged = s.mergeSeq(earlier, base);
  assert.equal(merged.length, base.length + 1, 'all occurrences and the missing turn survive');
  const idx = merged.findIndex(m => m.text === 'inserted missing turn');
  assert.ok(idx > 0 && idx < merged.length - 1, 'the missing turn stays between its anchors');
  assert.equal(merged.filter(m => m.text === 'repeat prompt').length, 500, 'repeated prompts keep multiplicity');
  assert.equal(merged.filter(m => m.text === 'repeat reply').length, 500, 'repeated replies keep multiplicity');
});

test('history SCS merge keeps the longer text of a matched turn', () => {
  const s = harness();
  const earlier = [{ ...msg('assistant', 'Working on it\n\nHalf'), id: 's1' }];
  const later = [{ ...msg('assistant', 'Working on it\n\nHalf done'), id: '1' }];
  const merged = s.mergeSeq(earlier, later);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].text, 'Working on it\n\nHalf done');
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

// ---- frames that carry no news -------------------------------------------------------------------
const FRAME_CASES = [
  ['a still screen the aligner cannot settle does not grow the record', [
    [['user', 'Q3'], ['assistant', 'R3'], ['user', 'Q5']],
    ...Array(6).fill([['user', 'Q3'], ['user', 'Q3'], ['assistant', 'R3'], ['assistant', 'R3']]),
  ], ['Q3', 'R3', 'Q5', 'R3']],
  ['a redraw caught after an old prompt does not ask it again', [
    [['user', 'p1'], ['assistant', 'r2'], ['activity', 'd3']],
    [['activity', 'd3'], ['user', 'p4'], ['assistant', 'r5']],
    [['activity', 'd3'], ['user', 'p4']],
    [['activity', 'd3'], ['user', 'p4'], ['assistant', 'r5']],
    [['activity', 'd3'], ['user', 'p4'], ['assistant', 'r5'], ['user', 'p6']],
  ], ['p1', 'r2', 'd3', 'p4', 'r5', 'p6']],
  ['a redraw cut mid-body keeps the whole reply', [
    [['user', 'p1'], ['assistant', 'r1\none\ntwo'], ['user', 'p2']],
    [['user', 'p1'], ['assistant', 'r1\none']],
    [['user', 'p1'], ['assistant', 'r1\none\ntwo'], ['user', 'p2']],
  ], ['p1', 'r1\none\ntwo', 'p2']],
  ['a redraw after the screen scrolled is measured against the scrolled screen', [
    [['user', 'p1'], ['assistant', 'r2'], ['assistant', 'r3']],
    [['assistant', 'r2'], ['assistant', 'r3']],
    [['assistant', 'r2']],
    [['assistant', 'r2'], ['assistant', 'r3']],
  ], ['p1', 'r2', 'r3']],
  ['a row that blinks does not duplicate its neighbours', [
    ...Array(4).fill([
      [['user', 'Q4'], ['assistant', 'R4'], ['activity', 'T2']],
      [['user', 'Q4'], ['activity', 'T2']],
    ]).flat(),
  ], ['Q4', 'R4', 'T2']],
  ['a repeated prompt that lands under the old one is still news', [
    [['user', 'continue'], ['assistant', 'done']],
    [['user', 'continue'], ['assistant', 'done'], ['user', 'continue']],
    [['assistant', 'done'], ['user', 'continue'], ['assistant', 'done again']],
  ], ['continue', 'done', 'continue', 'done again']],
  ['a command run again after a jump is kept, and its history is not rewritten', [
    [['user', 'p1'], ['activity', 'Bash(npm test)'], ['assistant', 'r2']],
    [['activity', 'Bash(npm test)\nfail'], ['assistant', 'r4']],
  ], ['p1', 'Bash(npm test)', 'r2', 'Bash(npm test)\nfail', 'r4']],
  ['the same command run again after a jump is kept', [
    [['user', 'p1'], ['activity', 'Bash(npm test)'], ['assistant', 'r2']],
    [['activity', 'Bash(npm test)'], ['assistant', 'r4']],
  ], ['p1', 'Bash(npm test)', 'r2', 'Bash(npm test)', 'r4']],
  ['a finished command does not rewrite the earlier one above it', [
    [['user', 'p1'], ['activity', 'cmd'], ['activity', 'cmd\nfail']],
    [['activity', 'cmd\nfail'], ['assistant', 'r2']],
    [['activity', 'cmd'], ['activity', 'cmd\nfail'], ['assistant', 'r2'], ['user', 'p3']],
    [['activity', 'cmd\nfail'], ['assistant', 'r2'], ['user', 'p3'], ['activity', 'cmd']],
  ], ['p1', 'cmd', 'cmd\nfail', 'r2', 'p3', 'cmd']],
  ['an odd replay that a new row lands under does not repeat its activity', [
    [['user', 'A'], ['assistant', 'B'], ['user', 'C'], ['assistant', 'D'], ['user', 'X'], ['activity', 'T']],
    [['user', 'A'], ['assistant', 'B'], ['activity', 'T'], ['assistant', 'D'], ['user', 'X'], ['assistant', 'E']],
    [['user', 'A'], ['assistant', 'B'], ['activity', 'T'], ['assistant', 'D'], ['user', 'X'], ['assistant', 'E'], ['user', 'F']],
  ], ['A', 'B', 'C', 'D', 'X', 'T', 'E', 'F']],
];
for (const [name, frames, want] of FRAME_CASES) {
  test(name, () => {
    const s = harness();
    let out = [];
    for (const f of frames) out = s.accumulate(f.map(r => msg(r[0], r[1])));
    assert.deepEqual(Array.from(out, m => m.text), want);
  });
}

// A screen is a window onto a conversation that only grows at the bottom. Walk random conversations
// through sliding windows, streamed replies, half-drawn frames and blinking rows; what is remembered must
// be exactly what was shown, in order, once.
function frameWalk(seed, step) {
  const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  const truth = [];
  let id = 0;
  for (let t = 0; t < 2 + rnd(4); t++) {
    truth.push(['user', 'p' + (++id)]);
    for (let k = 0; k < 1 + rnd(3); k++) {
      if (rnd(3) === 0) truth.push(['activity', 'd' + (++id)]);
      truth.push(['assistant', 'r' + (++id) + (rnd(2) ? '\nb1\nb2' : '')]);
    }
  }
  let end = 0;
  while (end < truth.length) {
    const from = Math.max(0, end - 1 - rnd(5));
    end = Math.min(truth.length, end + 1 + rnd(3));
    const frame = truth.slice(from, end), want = truth.slice(0, end).map(r => r[1]);
    const last = frame[frame.length - 1];
    if (last[1].includes('\n') && rnd(2)) {
      const half = [last[0], last[1].split('\n').slice(0, 2).join('\n')];
      step(frame.slice(0, -1).concat([half]), want.slice(0, -1).concat([half[1]]));
    }
    step(frame, want);
    if (frame.length > 1) step(frame.slice(0, 1 + rnd(frame.length - 1)), want);
    step(frame, want);
    if (frame.length > 2) {
      const gone = 1 + rnd(frame.length - 2);
      step(frame.filter((_, i) => i !== gone), want);
      step(frame, want);
    }
  }
}

test('every window of a growing conversation is remembered once, in order', () => {
  for (let seed = 1; seed <= 400; seed++) {
    const s = harness.shared || (harness.shared = harness());
    s.threadAccum['tab-test'] = undefined;
    const log = [];
    frameWalk(seed * 7919, (frame, want) => {
      log.push(frame.map(r => r[1]).join(' | '));
      const out = s.accumulate(frame.map(r => msg(r[0], r[1])));
      assert.deepEqual(Array.from(out, m => m.text), want, 'seed ' + seed + '\n' + log.join('\n'));
    });
  }
});

// ---- real screens --------------------------------------------------------------------------------
// The cases above hand the merge ready-made messages. These hand the SEGMENTER the rows the app draws
// (shapes read from the gateway's own components), because that is where tool rows get their real roles.
const RULE = '\u2500'.repeat(40);
const COMPOSER = ['', RULE, '\u276f ', RULE, '\u23f5\u23f5 bypass permissions on (shift+tab to cycle)'];
const RULE80 = '\u2500'.repeat(80);
const PILL = (row, words) => row.padEnd(80).slice(0, Math.floor((78 - words.length - 2) / 2)) + ' ' + words + ' \u2193 ';
const SCREEN_CASES = [
  ['a tool result replaces its Running row', [
    ['\u276f fix it', '', '\u25cf Bash(npm test)', '  \u23bf  Running\u2026'],
    ['\u276f fix it', '', '\u25cf Bash(npm test)', '  \u23bf  12 passed'],
    ['\u276f fix it', '', '\u25cf Bash(npm test)', '  \u23bf  12 passed', '', '\u25cf Done.'],
  ], ['\u276f fix it', '\u23fa Bash(npm test)', '\u23bf  12 passed', '\u23fa Done.']],
  ['a tool row whose bullet blinks off stays its own row', [
    ['\u276f fix it', '', '\u25cf On it.', '', '\u25cf browse - execute (MCP)(code: 1)', '  \u23bf  Running\u2026'],
    ['\u276f fix it', '', '\u25cf On it.', '', '  browse - execute (MCP)(code: 1)', '  \u23bf  Running\u2026'],
    ['\u276f fix it', '', '\u25cf On it.', '', '\u25cf browse - execute (MCP)(code: 1)', '  \u23bf  ok'],
  ], ['\u276f fix it', '\u23fa On it.', '\u23fa browse - execute (MCP)(code: 1)', '\u23bf  ok']],
  ['a read group counts up in place and keeps its row when finished without a bullet', [
    ['\u276f look', '', '\u25cf Sure.', '', '\u25cf Reading 1 file\u2026 (ctrl+o to expand)'],
    ['\u276f look', '', '\u25cf Sure.', '', '  Reading 2 files\u2026 (ctrl+o to expand)'],
    ['\u276f look', '', '\u25cf Sure.', '', '  Read 2 files (ctrl+o to expand)', '', '\u25cf Found it.'],
  ], ['\u276f look', '\u23fa Sure.', '\u23fa Read 2 files (ctrl+o to expand)', '\u23fa Found it.']],
  ['indented prose after a blank row stays in its message', [
    ['\u276f explain', '', '\u25cf First part.', '', '  Second part (see below).', '', '  - a list'],
  ], ['\u276f explain', '\u23fa First part.\n\nSecond part (see below).\n\n- a list']],
  ['scrolling up does not ask the pinned prompt again', [
    ['\u276f one', '', '\u25cf first', '', '\u276f two', '', '\u25cf second'],
    ['\u276f one', '', PILL('\u25cf first', 'Jump to bottom')],
    ['\u276f one', PILL('  tail of something', '2 new messages')],
    ['\u276f two', '', '\u25cf second', '', '\u25cf third'],
  ], ['\u276f one', '\u23fa first', '\u276f two', '\u23fa second', '\u23fa third']],
  ['a reply longer than the screen stays one reply', [
    ['\u276f write', '', '\u25cf l1', '  l2', '  l3', '  l4'],
    ['  l2', '  l3', '  l4', '  l5', '  l6'],
    ['  l5', '  l6', '  l7', '', '\u276f thanks'],
  ], ['\u276f write', '\u23fa l1\nl2\nl3\nl4\nl5\nl6\nl7', '\u276f thanks']],
  ['a prompt asked again after /clear is recorded', [
    ['\u276f hi', '', '\u25cf hello', '', '\u276f bye', '', '\u25cf later'],
    ['\u276f /clear', '  \u23bf  (no content)'],
    ['\u276f /clear', '  \u23bf  (no content)', '', '\u276f hi', '', '\u25cf hello again'],
  ], ['\u276f hi', '\u23fa hello', '\u276f bye', '\u23fa later', '\u276f /clear', '\u23bf  (no content)', '\u276f hi', '\u23fa hello again']],
  ['a later result does not replace an earlier one when its call scrolled off', [
    ['\u276f check files', '', '\u23fa Bash(ls)', '  \u23bf  took (12s)'],
    ['  \u23bf  /workspace', '', '\u23fa Everything is in /workspace.'],
  ], ['\u276f check files', '\u23fa Bash(ls)', '\u23bf  took (12s)', '\u23bf  /workspace', '\u23fa Everything is in /workspace.']],
  ['a running result is finished in place when its call scrolled off', [
    ['\u276f go', '', '\u23fa Bash(ls)', '  \u23bf  part one', '     (3s \u00b7 timeout 2m)'],
    ['  \u23bf  all of it', '', '\u23fa Done.'],
  ], ['\u276f go', '\u23fa Bash(ls)', '\u23bf  all of it', '\u23fa Done.']],
  ['the same command run again keeps both results', [
    ['\u276f go', '', '\u23fa Bash(ls)', '  \u23bf  a.txt'],
    ['\u23fa Bash(ls)', '  \u23bf  b.txt', '', '\u23fa Done.'],
  ], ['\u276f go', '\u23fa Bash(ls)', '\u23bf  a.txt', '\u23fa Bash(ls)', '\u23bf  b.txt', '\u23fa Done.']],
  ['a read group after another call is a new group', [
    ['\u276f go', '', '\u23fa Read 1 file (ctrl+o to expand)', '', '\u23fa Bash(ls)', '  \u23bf  a.txt'],
    ['\u23fa Read 2 files (ctrl+o to expand)', '', '\u23fa All done.'],
  ], ['\u276f go', '\u23fa Read 1 file (ctrl+o to expand)', '\u23fa Bash(ls)', '\u23bf  a.txt', '\u23fa Read 2 files (ctrl+o to expand)', '\u23fa All done.']],
  ['a reply after a tool does not grow the one before it', [
    ['\u276f go', '', '\u23fa Let me check', '', '\u23fa Bash(ls)', '  \u23bf  a.txt'],
    ['\u23fa Let me check the tests too.'],
  ], ['\u276f go', '\u23fa Let me check', '\u23fa Bash(ls)', '\u23bf  a.txt', '\u23fa Let me check the tests too.']],
  ['a thought after a tool does not grow the one before it', [
    ['\u276f go', '', '\u2234 Checking logs', '', '\u23fa Bash(ls)', '  \u23bf  a.txt'],
    ['\u2234 Checking logs for crash', '', '\u23fa Found it.'],
  ], ['\u276f go', '\u2234 Checking logs', '\u23fa Bash(ls)', '\u23bf  a.txt', '\u2234 Checking logs for crash', '\u23fa Found it.']],
  ['a shorter prompt is not the longer one half drawn', [
    ['\u276f check the build', '', '\u23fa Bash(ls)', '  \u23bf  Interrupted'],
    ['\u276f check'],
  ], ['\u276f check the build', '\u23fa Bash(ls)', '\u23bf  Interrupted', '\u276f check']],
  ['a cleared screen between two frames does not hide that the next is old', [
    ['\u276f hi', '', '\u23fa Hello', '  you', '', '\u276f bye', '', '\u23fa Goodbye'],
    [],
    ['\u276f hi'],
    ['\u2722 Boogieing\u2026'],
    ['\u276f hi', '', '\u23fa Hello'],
    ['\u276f hi', '', '\u23fa Hello', '  you', '', '\u276f bye', '', '\u23fa Goodbye'],
  ], ['\u276f hi', '\u23fa Hello\nyou', '\u276f bye', '\u23fa Goodbye']],
  ['a reply that quotes the scroll pill is recorded', [
    ['\u276f hi', '', '\u23fa Hello'],
    ['\u276f hi', '', '\u23fa Hello', '', '\u276f what?', '', '\u23fa It shows Jump to bottom \u2193'],
  ], ['\u276f hi', '\u23fa Hello', '\u276f what?', '\u23fa It shows Jump to bottom \u2193']],
  ['the pill is not part of the row it covers', [
    ['\u276f hi', PILL('\u23fa Hello', '3 new messages')],
  ], ['\u276f hi', '\u23fa Hello']],
  ['tree output is a result, not a reply', [
    ['\u276f go', '', '\u23fa Bash(tree)', '', '  \u23bf  src/', '     \u2514 index.js'],
  ], ['\u276f go', '\u23fa Bash(tree)', '\u23bf  src/', '\u2514 index.js']],
  ['prose that opens with a call stays prose, and keeps its own bullets', [
    ['\u276f go', '', '\u25cf Light: \u25cf on', '', '  Read(path) loads bytes.'],
  ], ['\u276f go', '\u23fa Light: \u25cf on\n\nRead(path) loads bytes.']],
  ['two commands that both say Running are two commands', [
    ['\u276f go', '', '\u23fa Bash(one)', '  \u23bf  Running\u2026'],
    ['\u23fa Bash(one)', '  \u23bf  first', '', '\u23fa Next.', '', '\u23fa Bash(two)', '  \u23bf  Running\u2026'],
  ], ['\u276f go', '\u23fa Bash(one)', '\u23bf  first', '\u23fa Next.', '\u23fa Bash(two)', '\u23bf  Running\u2026']],
  ['the same command under a cut-off row keeps both results', [
    ['\u276f go', '', '\u23fa Bash(ls)', '  \u23bf  a.txt'],
    ['  rest of a reply', '', '\u23fa Bash(ls)', '  \u23bf  b.txt', '', '\u23fa Done.'],
  ], ['\u276f go', '\u23fa Bash(ls)', '\u23bf  a.txt', 'rest of a reply', '\u23fa Bash(ls)', '\u23bf  b.txt', '\u23fa Done.']],
  ['a row that comes into view when output shrinks goes above the rows it sits on', [
    ['\u276f one', '', '\u23fa first'],
    ['\u23fa Sure.', '', '\u23fa Bash(ls)', '  \u23bf  a', '     b', '     (5s)'],
    ['\u276f two', '', '\u23fa Sure.', '', '\u23fa Bash(ls)', '  \u23bf  a.txt'],
  ], ['\u276f one', '\u23fa first', '\u276f two', '\u23fa Sure.', '\u23fa Bash(ls)', '\u23bf  a.txt']],
  ['scrolling up is recognised when the pill covers a rule or typographic prose', [
    ['\u276f one', '', '\u25cf first', '', '\u276f two', '', '\u25cf second'],
    ['\u276f one', RULE80.slice(0, 31) + ' Jump to bottom \u2193 ' + RULE80.slice(49)],
    ['\u276f one', PILL('\u25cf \u201calpha\u201d \u2014 \u201cbeta\u201d \u2014 done', 'Jump to bottom')],
    ['\u276f one', PILL('\u25cf \u6f22\u5b57', 'Jump to bottom').replace(/ {2}(?= Jump)/, ''), '  \u25fb a task', '  \u25fb another task'],
  ], ['\u276f one', '\u23fa first', '\u276f two', '\u23fa second']],
  ['a centred quote of the pill does not stop later turns being recorded', [
    ['\u276f hi', '', '\u23fa Hello'],
    ['\u276f hi', '', '\u23fa Hello', '', PILL('\u276f what does it do, this', 'Jump to bottom'), '', '\u23fa It scrolls.'],
    ['\u276f hi', '', '\u23fa Hello', '', PILL('\u276f what does it do, this', 'Jump to bottom'), '', '\u23fa It scrolls.', '', '\u276f thanks'],
  ], ['\u276f hi', '\u23fa Hello', '\u276f what does it do, this    Jump to bottom \u2193', '\u23fa It scrolls.', '\u276f thanks']],
  ['a result with no call on screen does not finish an earlier parallel one', [
    ['\u276f both', '', '\u23fa Bash(one)', '  \u23bf  Running\u2026', '', '\u23fa Bash(two)', '  \u23bf  done2'],
    ['  \u23bf  done3', '', '\u23fa All finished.'],
  ], ['\u276f both', '\u23fa Bash(one)', '\u23bf  Running\u2026', '\u23fa Bash(two)', '\u23bf  done2', '\u23bf  done3', '\u23fa All finished.']],
];
for (const [name, frames, want] of SCREEN_CASES) {
  test('screen: ' + name, () => {
    const s = harness();
    for (const f of frames) for (let again = 0; again < 2; again++) {
      const sc = s.MuxThreads.inspectScreen(f.concat(COMPOSER).map((text, i) => ({ i, text })), 'normal', 80);
      s.accumulate(sc.messages, undefined, sc.chrome.scrolledBack);
    }
    assert.deepEqual(Array.from(s.threadAccum['tab-test'].msgs, m => m.text), want);
  });
}
