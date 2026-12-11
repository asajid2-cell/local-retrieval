'use strict';
// HAR-39: the Threads feed turned the terminal's own furniture into messages. A gateway session measured
// 348 segments, 74 of them the `cd: ... session: ...` status footer, 74 the `⏵⏵ bypass permissions`
// footer, plus the bordered welcome panel and bare `>` prompt rows. Idle does not grow the feed (a footer
// frame is emitted once per distinct frame), so every distinct footer repaint became one more "message".
// The segmenter is shared with the relay store (thread-store.js loads this same file), so one parser fix
// covers the page and the stored feed; both are asserted here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8');
function load() {
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'threads.js' });
  return sandbox.window.MuxThreads;
}
const plain = (v) => JSON.parse(JSON.stringify(v));   // vm-context arrays fail strict deepEqual on prototype
const toRows = (lines) => lines.map((text, i) => ({ i, text, wrapped: false }));
const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'threads', 'furniture-screen.json'), 'utf8'));

test('a screen of chrome plus one real message yields exactly that message', () => {
  const T = load();
  const msgs = T.segment(toRows(FIXTURE.rows));
  assert.equal(msgs.length, 1, 'only the real message survives: ' + JSON.stringify(msgs.map(m => m.text)));
  assert.equal(msgs[0].role, 'assistant');
  assert.match(msgs[0].text, /The build is green and the branch is pushed\./);
  assert.match(msgs[0].text, /Three files changed/);
  assert.doesNotMatch(msgs[0].text, /cd:|session:|bypass|Weekly usage|Welcome/, 'furniture must not be absorbed into the message either');
});

test('a distinct footer repaint does not add a message', () => {
  const T = load();
  const frame = (pct, sess) => toRows([
    '⏺ Done.',
    '',
    '>',
    'cd: C:/proj · session: ' + sess + ' ◌ Led ✎ Rename',
    '⏵⏵ bypass permissions on (shift+tab to cycle)   Weekly usage ' + pct + '%',
  ]);
  for (const [pct, sess] of [[10, 'aaa'], [11, 'bbb'], [12, 'ccc']]) {
    const msgs = T.segment(frame(pct, sess));
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].text, '⏺ Done.');
  }
});

test('each furniture kind is dropped on its own', () => {
  const T = load();
  const only = (line) => plain(T.segment(toRows([line])));
  assert.deepEqual(only('cd: C:/x · session: abc ◌ Led ✎ Rename'), []);
  assert.deepEqual(only('⏵⏵ bypass permissions on (shift+tab to cycle)'), []);
  assert.deepEqual(only('⏵⏵ accept edits on (shift+tab to cycle)   Weekly usage 3%'), []);
  assert.deepEqual(only('>'), []);
  assert.deepEqual(only('> '), []);
  assert.deepEqual(only('❯'), []);
  assert.deepEqual(only('›  '), []);
});

test('a wrapped footer row is dropped whole, not left as a body fragment', () => {
  const T = load();
  const rows = [
    { i: 0, text: '⏺ Real.', wrapped: false },
    { i: 1, text: '', wrapped: false },
    { i: 2, text: '⏵⏵ bypass permissions on (shift+tab to cycle)     ', wrapped: false },
    { i: 3, text: 'Weekly usage 41%', wrapped: true },
  ];
  const msgs = T.segment(rows);
  assert.deepEqual(plain(msgs.map(m => m.text)), ['⏺ Real.']);
});

test('real content that merely resembles furniture is kept', () => {
  const T = load();
  // a markdown quote, a user prompt with text, a single-glyph user turn, and prose that mentions cd:
  const msgs = T.segment(toRows([
    '❯ run the tests',
    '⏺ Ran them.',
    '  > a quoted line',
    '  I ran cd: foo then looked at the session: it was fine.',
    '  ┌───┬───┐',
    '  │ a │ b │',
  ]));
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].text, '❯ run the tests');
  assert.match(msgs[1].text, /a quoted line/);
  assert.match(msgs[1].text, /I ran cd: foo then looked at the session: it was fine\./);
  assert.match(msgs[1].text, /│ a │ b │/, 'square-corner tables inside a message are content, not the welcome panel');
});

test('a rounded-corner panel is furniture, however it is filled', () => {
  const T = load();
  const msgs = T.segment(toRows([
    '╭────────────────────╮',
    '│ anything at all    │',
    '│ ⏺ even a glyph     │',
    '╰────────────────────╯',
    '⏺ Real.',
  ]));
  assert.deepEqual(plain(msgs.map(m => m.text)), ['⏺ Real.']);
});

test('the relay store shares the parser: footer repaints leave the stored feed at one message', () => {
  const { createThreadStore } = require('../thread-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har39-'));
  try {
    const store = createThreadStore(dir);
    const snap = (pct) => ({
      type: 'normal',
      rows: toRows([
        ...FIXTURE.rows.slice(0, FIXTURE.rows.length - 1),
        '⏵⏵ bypass permissions on (shift+tab to cycle)   Weekly usage ' + pct + '%',
      ]),
    });
    for (let pct = 1; pct <= 6; pct++) store.observe('tab-har39', snap(pct), 100);
    const feed = store.list('tab-har39');
    const all = feed.leaves.flatMap(l => l.messages);
    assert.equal(all.length, 1, JSON.stringify(all.map(m => m.text)));
    assert.match(all[0].text, /The build is green/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
