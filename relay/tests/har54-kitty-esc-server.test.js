// HAR-54: the relay's screen model carries the pane's Kitty keyboard stack across a serialized snapshot.
// A serialized screen has cells, not terminal modes, so without this a fresh viewer attaching to an
// already-enabled Gateway pane would start at flags 0 and send a lone 0x1b for Escape.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const screenModel = require('../screen-model');
const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function extractFnSource(name) {
  const start = source.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, 'missing function ' + name);
  let depth = 0, end = -1;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  assert.notEqual(end, -1, 'unbalanced braces for ' + name);
  return source.slice(start, end);
}
function makeGuard() {
  const ctx = {};
  vm.runInNewContext(extractFnSource('createMouseGuard') + '\nthis.g = createMouseGuard();', ctx);
  return ctx.g;
}

test('relay tracker: push/pop/set stack and exact prefix reconstruction', () => {
  const k = screenModel.createKittyTracker();
  assert.equal(k.sequence(), '', 'no kitty sequence ever seen -> no prefix');
  k.ingest('x\x1b[>1u');
  assert.deepEqual(k.state(), { stack: [0], flags: 1, dirty: true });
  assert.equal(k.sequence(), '\x1b[<999u\x1b[=0u\x1b[>1u',
    'reset any old client stack, then SET base flags without an extra push and rebuild depth 1');
  k.ingest('\x1b[<u\x1b[>1u');             // Gateway reassert pair stays depth 1
  assert.deepEqual(k.state().stack, [0]);
  assert.equal(k.state().flags, 1);
  k.ingest('\x1b[<u');
  assert.deepEqual(k.state(), { stack: [], flags: 0, dirty: true });
  assert.equal(k.sequence(), '\x1b[<999u', 'state was popped to zero -> clear a stale client stack');
  // Nonzero base saved flags: =1u then >4u reconstructs as =1u >4u, not two pushes.
  const base = screenModel.createKittyTracker();
  base.ingest('\x1b[=1u\x1b[>4u');
  assert.deepEqual(base.state(), { stack: [1], flags: 4, dirty: true });
  assert.equal(base.sequence(), '\x1b[<999u\x1b[=1u\x1b[>4u');
  base.ingest('\x1b[<u');
  assert.deepEqual(base.state(), { stack: [], flags: 1, dirty: true });
  assert.equal(base.sequence(), '\x1b[<999u\x1b[=1u');
  // Nested pushes.
  const nested = screenModel.createKittyTracker();
  nested.ingest('\x1b[>2u\x1b[>17u');
  assert.deepEqual(nested.state(), { stack: [0, 2], flags: 17, dirty: true });
  assert.equal(nested.sequence(), '\x1b[<999u\x1b[=0u\x1b[>2u\x1b[>17u');
  // Split chunk, and the carried tail is not re-applied.
  const split = screenModel.createKittyTracker();
  split.ingest('abc\x1b[>');
  assert.deepEqual(split.state(), { stack: [], flags: 0, dirty: false });
  split.ingest('1u');
  assert.deepEqual(split.state(), { stack: [0], flags: 1, dirty: true });
  split.ingest('ordinary trailing bytes');
  split.ingest('\x1b[<u');
  assert.equal(split.state().flags, 0, 'carried tail double-pushed the stack');
});

test('relay tracker prefix reconstructs the same client state and pop sequence', () => {
  const tracker = screenModel.createKittyTracker();
  const guard = makeGuard();
  const steps = ['\x1b[>1u', '\x1b[>4u', '\x1b[<u', '\x1b[<u', '\x1b[=1u', '\x1b[>2u'];
  for (const step of steps) {
    tracker.ingest(step);
    guard.ingestOutput(step, 1000);
    assert.equal(guard.kittyKeyboard(), tracker.state().flags, `flags diverged after ${JSON.stringify(step)}`);
  }
  // The tracker's prefix must paint an exactly equivalent stack onto a fresh client: same flags now and
  // after every pop, no extra bottom entry.
  const prefix = tracker.sequence();
  const fresh = makeGuard();
  fresh.ingestOutput(prefix, 0);
  assert.equal(fresh.kittyKeyboard(), tracker.state().flags);
  for (let i = 0; i < 4; i++) {
    tracker.ingest('\x1b[<u');
    fresh.ingestOutput('\x1b[<u', 1000 + i);
    assert.equal(fresh.kittyKeyboard(), tracker.state().flags, `pop ${i + 1} diverged after prefix ${JSON.stringify(prefix)}`);
  }
});

test('relay tracker caps the saved stack so <999u reset always clears the rebuilt state', () => {
  const k = screenModel.createKittyTracker();
  k.ingest('\x1b[>1u'.repeat(1000));
  const st = k.state();
  assert.equal(st.stack.length, 64, 'stack depth must stay bounded at 64');
  assert.equal(st.flags, 1);
  const seq = k.sequence();
  assert.match(seq, /^\x1b\[<999u\x1b\[=1u/);
  const pushes = seq.split('\x1b[>').length - 1;
  assert.ok(pushes <= 64, `prefix grew unbounded: ${pushes} pushes`);
  // Applying it to a guard (after reset) then popping 64+1 times must reach 0, never resurrect an old entry.
  const guard = makeGuard();
  guard.ingestOutput(seq, 2000);
  for (let i = 0; i < 65; i++) guard.ingestOutput('\x1b[<u', 2001 + i);
  assert.equal(guard.kittyKeyboard(), 0);
});

test('screenModel.forget drops KITTY_SEEN so a deleted/reused session name starts clean', () => {
  const name = 'har54-kitty-forget';
  try {
    screenModel.feed(name, 80, 24, Buffer.from('\x1b[>1uHELLO\r\n', 'utf8'));
    assert.equal(screenModel.kittySequence(name), '\x1b[<999u\x1b[=0u\x1b[>1u');
    screenModel.forget(name);
    assert.equal(screenModel.kittySequence(name), '',
      'forget must clear the seen-name reset too; dispose alone keeps it for boundary repairs');
  } finally {
    screenModel.forget(name);
  }
});

test('a repair prefix replaces an existing viewer stack before restoring; pops then match', () => {
  const guard = makeGuard();
  const tracker = screenModel.createKittyTracker();
  let t = 1000;
  // Initial state both saw: saved flag 1 under current flags 4.
  tracker.ingest('\x1b[=1u\x1b[>4u');
  guard.ingestOutput('\x1b[=1u\x1b[>4u', t++);
  assert.deepEqual(tracker.state(), { stack: [1], flags: 4, dirty: true });
  assert.equal(guard.kittyKeyboard(), 4);
  // Meanwhile the pane pops to empty then sets flags 4; the viewer missed those messages (repair case).
  tracker.ingest('\x1b[<u\x1b[<u\x1b[=4u');
  assert.deepEqual(tracker.state(), { stack: [], flags: 4, dirty: true });
  const repair = tracker.sequence();
  assert.equal(repair, '\x1b[<999u\x1b[=4u',
    'a repair to an empty stack with nonzero flags must reset the old saved stack first');
  guard.ingestOutput(repair, t++);
  assert.equal(guard.kittyKeyboard(), 4);
  // Pop through exhaustion on both: the old saved 1 must not reappear, and both end at 0.
  for (let i = 0; i < 3; i++) {
    guard.ingestOutput('\x1b[<u', t++);
    tracker.ingest('\x1b[<u');
    assert.equal(guard.kittyKeyboard(), tracker.state().flags, `pop ${i + 1} after repair diverged`);
  }
  assert.equal(guard.kittyKeyboard(), 0);
});

test('screenModel.kittySequence is updated by feed and seed and cleared on dispose', () => {
  const name = 'har54-kitty-model';
  try {
    screenModel.feed(name, 80, 24, Buffer.from('x\x1b[>1uy', 'utf8'));
    assert.equal(screenModel.kittySequence(name), '\x1b[<999u\x1b[=0u\x1b[>1u');
    screenModel.dispose(name);
    assert.equal(screenModel.kittySequence(name), '\x1b[<999u',
      'a disposed model that had kitty state must clear a stale viewer stack, not send nothing');
    // A name that never touched kitty sends no kitty prefix at all (existing snapshots stay byte-identical).
    assert.equal(screenModel.kittySequence('har54-never-kitty'), '');
    if (screenModel.available()) {
      const status = screenModel.seed(name, 80, 24, Buffer.from('\x1b[>1uHELLO\r\n', 'utf8'), () => {});
      assert.notEqual(status, 'failed');
      assert.equal(screenModel.kittySequence(name), '\x1b[<999u\x1b[=0u\x1b[>1u',
        'the seed bytes (an earlier scrollback reply with the kitty push) must be tracked');
    }
  } finally {
    screenModel.dispose(name);
  }
});
