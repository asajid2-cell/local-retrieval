'use strict';
// The phone thread render is a VIEW of the same teemux bytes - no new data plane, no in-band metadata.
// It reads the buffer rows the grid-ownership work already gives us and groups them into messages using
// only the glyphs an agent itself prints. These tests pin the grouping rules against a REAL screen captured
// from a live agent tab (probe_thread_markers.cjs, tab-5bec, 2026-11-11), so a later "improvement" that
// merges two messages or splits a paragraph turns this red.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'threads.js'), 'utf8');

function load() {
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'threads.js' });
  return sandbox.window.MuxThreads;
}

// A row as the page's buffer hands it over: text plus the wrap flag that marks a pty continuation.
const row = (text, wrapped = false, i = 0) => ({ i, text, wrapped });

// Captured from tab-5bec. In the live buffer the agent's own glyphs sit at COLUMN 0 and their body is
// indented (indent 2 for prose, 5 for tool detail) - the fixture mirrors that exactly, because the rule
// being tested is "a glyph at column 0 opens a message; an indented line is body".
const LIVE_SCREEN = [
  row('     [10/Nov/2026:22:38:53 "GET /auth/login 200', false, 1),
  row("⏺ Paired and drove the set. It's enrolled as tizen-tv-3zto4xpcmw5q1bpy, and I found the real watch failure.", false, 9),
  row('', false, 10),
  row('  What the set did at 22:37–22:39 (measured, nginx + events.log):', false, 11),
  row('', false, 12),
  row('  Then playback died, in this order:', false, 15),
  row('  1. Cold start: encoder silent 44.6 s, first segment at 50 s.', false, 16),
  row('  2. The manifest long-poll hit its 28 s stall deadline.', false, 17),
  row('  3. videoFailed() reported failed, so one report exhausts ', false, 19),
  row('the source: failover, generation++, and the capability answers 404.', true, 20),
  row('', false, 21),
  row('  Two fixes, gated and deployed:', false, 23),
  row('  - Player: reload the same manifest up to 10 times.', false, 24),
  row('', false, 26),
  row('  I need one thing from you: open the HTV app on the TV.', false, 27),
  row('✻ Cooked for 46m 39s · 3 shells still running', false, 32),
  row('⏺ Background command "Arm pairing listener" failed with exit code 1', false, 34),
  row(' ──────────────────────────────────────────────────────────────', false, 45),
  row('❯ ', false, 46),
  row(' ──────────────────────────────────────────────────────────────', false, 47),
];

test('a live agent screen segments into messages, not rows', () => {
  const T = load();
  const msgs = T.segment(LIVE_SCREEN);
  assert.ok(msgs.length > 1, 'a screen with several glyph rows is several messages');
  // The screen begins above the first glyph (a leftover tool block), which becomes an unattributed text
  // message; the FIRST GLYPH row after it opens the assistant message, and it absorbs every body line
  // until the next glyph row.
  const first = msgs.find(m => m.role === 'assistant');
  assert.ok(first, 'the ⏺ row opens an assistant message');
  assert.match(first.text, /Paired and drove the set/, 'the opening line is the message');
  assert.match(first.text, /What the set did/, 'its body belongs to it');
  assert.match(first.text, /Two fixes/, 'a later paragraph with no glyph is still the same message');
  // The separator and the empty prompt row are structure, not messages.
  assert.ok(!msgs.some(m => /^─+$/.test(m.text.trim())), 'a rule row is never a message');
});

test('a pty-wrapped continuation is glued, not treated as a new body line', () => {
  const T = load();
  const msgs = T.segment(LIVE_SCREEN);
  const joined = msgs.map(m => m.text).join('\n');
  assert.match(joined, /exhausts the source: failover/, 'the wrapped tail rejoins the line it continues');
  assert.ok(!/^\s*the source: failover/m.test(joined.split('\n').map(l => l).find(l => l.includes('the source')) || ''),
    'the continuation must not start its own paragraph');
});

test('tool results, summaries and user prompts are distinct roles', () => {
  const T = load();
  const msgs = T.segment(LIVE_SCREEN);
  assert.ok(msgs.some(m => m.lead === '✻'), 'the run summary is its own message');
  assert.equal(T.classify('❯ ').kind, 'user', 'the prompt glyph opens a user message');
  assert.equal(T.classify('⏺ text').kind, 'assistant', '⏺ opens an assistant message');
  assert.equal(T.classify('  ⎿ LAT-1').kind, 'tool', '⎿ opens a tool result');
  assert.equal(T.classify('  plain prose').kind, 'body', 'indented prose is body, never a message start');
});

test('the alternate screen is refused, because rows there are a canvas, not messages', () => {
  const T = load();
  assert.equal(T.bufferKind({ type: 'normal' }), 'normal');
  assert.equal(T.bufferKind({ type: 'alternate' }), 'alternate');
  assert.equal(T.bufferKind(null), 'normal');
});

test('a screen that starts mid-message keeps its text instead of dropping it', () => {
  const T = load();
  const msgs = T.segment([row('  orphaned body with no glyph above it', false, 0), row('  more of it', false, 1)]);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].role, 'text');
  assert.match(msgs[0].text, /orphaned body/);
  assert.match(msgs[0].text, /more of it/);
});

// ---- the terminal's own composer/status chrome is NOT conversation (live, tab-5bec, 2026-11-12) --------
//
// The screenshot showed a quarter of the phone given over to one giant bubble reading
//   "cd: C:\Users\Ahmed · session: cd ... ⏵⏵ bypass permissions on · 3 shells · usage: 37% left ..."
// That is the agent app's STATUS BAR, painted under its prompt box. The agent draws it as three indented
// rows after a separator/prompt/separator sandwich, so a segmenter that only knows "indented = body" makes
// it the tail of the last message and the phone shows a status bar as if the agent had said it.
//
// The live tail, verbatim:
//   45  ──────────────      separator
//   46  ❯                   the prompt line (this is where the user types)
//   47  ──────────────      separator
//   48    cd: C:\Users\...  status bar row 1
//   49    ⏵⏵ bypass permissions on · 3 shells ...
//   50    ‹ Leaf 3: tv ... › All 3
const LIVE_CHROME = [
  row('⏺ Those were the stale pairing listeners from earlier cleaning up.', false, 40),
  row('', false, 41),
  row('  Still waiting on the HTV app being opened on the set.', false, 42),
  row(' ──────────────────────────────────────────────────────────────', false, 45),
  row('❯ ', false, 46),
  row(' ──────────────────────────────────────────────────────────────', false, 47),
  row("  cd: C:\Users\Ahmed · session: cd 'C:\Users\Ahmed'; & cc --resume fd94f334", false, 48),
  row('  ⏵⏵ bypass permissions on · 3 shells Mistral Vibe HigVibe usage: 37% left usage 34.6k in', false, 49),
  row('  ‹ Leaf 3: tv           23 htv-lanes         24 speed-policy      › All 3', false, 50),
];

test('the terminal composer and status bar are never rendered as a message', () => {
  const T = load();
  const msgs = T.segment(LIVE_CHROME);
  const joined = msgs.map(m => m.text).join('\n');
  assert.ok(!/bypass permissions/.test(joined), 'the status bar is chrome, not something the agent said');
  assert.ok(!/cd: C:\\Users/.test(joined), 'the session line is chrome too');
  assert.ok(!/speed-policy/.test(joined), 'the keymap hint is chrome');
  // The real conversation above the composer survives.
  assert.ok(msgs.some(m => /stale pairing listeners/.test(m.text)), 'the last real message is kept');
  assert.ok(msgs.some(m => /Still waiting on the HTV app/.test(m.text)), 'its body is kept');
});

test('consecutive messages from one speaker carry one label, not one each', () => {
  // The phone showed "TAB-5BEC" above five bubbles in a row. A messaging view labels a RUN of turns from
  // the same speaker once; repeating it is noise that costs vertical space on the smallest screen.
  const T = load();
  const rows = [
    row('⏺ first thing the agent said', false, 1),
    row('⏺ second thing the agent said', false, 3),
    row('⏺ third thing the agent said', false, 5),
  ];
  const msgs = T.segment(rows);
  assert.equal(msgs.length, 3, 'they remain three messages');
  const marks = T.grouped(msgs);
  // Compare a plain string: the segmenter runs inside a vm sandbox, so its arrays carry that realm's
  // Array prototype and a strict deepEqual would fail on the prototype rather than on the values.
  assert.equal(marks.map(m => m.showWho).join(','), 'true,false,false',
    'only the first of a run is labelled');
});

// ---- the app's footer widgets are chrome too (live, tab-5bec, 2026-11-12) -----------------------------
//
// The second screenshot kept a result bubble ending in:
//     Packets: Sent = 3, Received = 3, Lost = 0 (0% loss),   Jump to
//     bottom
//     > 171 tasks (146 done, 11 in progress, 14 open)
//     (ctrl+t)
// "Jump to bottom", the task counter and its key hint are the agent app's own FOOTER, painted over the
// bottom rows. They are not output of the command, and a phone reading a ping result should not be told
// about 171 tasks. Detected structurally: each is the app's fixed widget, not a command's text.
const LIVE_FOOTER = [
  row('  Ping statistics for 192.168.1.246:', false, 90),
  row('  Packets: Sent = 3, Received = 3, Lost = 0 (0% loss),', false, 91),
  row('  Jump to bottom \u2193', false, 92),
  row('  \u25b8 171 tasks (146 done, 11 in progress, 14 open)', false, 93),
  row('  (ctrl+t)', false, 94),
];

test('the agent app footer widgets never appear as command output', () => {
  const T = load();
  const msgs = T.segment(LIVE_FOOTER);
  const joined = msgs.map(m => m.text).join('\n');
  assert.ok(!/Jump to bottom/.test(joined), 'the scroll hint is chrome');
  assert.ok(!/171 tasks/.test(joined), 'the task counter is chrome');
  assert.ok(!/\(ctrl\+t\)/.test(joined), 'the key hint is chrome');
  // The actual command output above them is kept.
  assert.ok(/Ping statistics/.test(joined), 'real output survives');
  assert.ok(/Packets: Sent/.test(joined), 'and so does the second real line');
});

test('a tool result belongs to the agent turn, so it does not re-label the speaker', () => {
  // A turn is assistant -> tool -> assistant -> tool. Labelling each bubble would print the session name
  // three times down a phone screen. The agent's whole turn is one speaker: the tool bubbles are already
  // visibly subordinate (monospace, muted), so the run is labelled once.
  const T = load();
  const rows = [
    row('\u25cf Bash(ping -n 3 host)', false, 1),
    row('  \u23bf Ping statistics', false, 2),
    row('\u25cf Bash(cat /tmp/x)', false, 3),
    row('  \u23bf contents', false, 4),
  ];
  const msgs = T.grouped(T.segment(rows));
  assert.equal(msgs.map(m => m.showWho).join(','), 'true,false,false,false',
    'one label covers the agent turn, tool results included');
});

test('text above the first recognised message is marked as context, not shown as a message', () => {
  // Live, tab-5bec: the phone rendered the agent's private REASONING as its first bubble, because the
  // reasoning's header had scrolled off and what remained was plain indented prose. At the row level that
  // is indistinguishable from a message body whose glyph scrolled away, so it must still be SHOWN (the
  // phone never shows less than the terminal) - but it must not read as something the agent said to you.
  const T = load();
  const rows = [
    row('  Now address the user message. It is gibberish.', false, 0),
    row('  I will ask plainly whether it was accidental.', false, 1),
    row('⏺ That message came through as keyboard noise - did you mean to send something?', false, 3),
  ];
  const msgs = T.grouped(T.segment(rows));
  assert.equal(msgs[0].role, 'text', 'leading unattributed rows stay unattributed');
  assert.equal(msgs[0].showWho, false, 'and are never given a speaker label');
  assert.equal(msgs[0].context, true, 'they are marked as context above the conversation');
  assert.equal(msgs[1].context, false, 'the first real message is a message');
  assert.ok(/keyboard noise/.test(msgs[1].text), 'the real message is intact');
});

// ---- a phone must be able to READ a 209-column code line (live, tab-26f4, 2026-11-12) ------------------
//
// The screen is a 209-column terminal. An app that prints code aligns it at those columns, so a row arrives
// as "135                   if (symbol == 'S') {" - the leading run is column alignment, not meaning. On a
// 390px phone that run consumes most of the line and the code wraps around it, half a screen per token.
test('long source-column indentation is collapsed so wrapped code uses the phone width', () => {
  const T = load();
  const msgs = T.grouped(T.segment([
    row('⏺ Update(main.cpp)', false, 1),
    row('  ⎿ Added 1 line, removed 1 line', false, 2),
    row('    136                     ECSENGINE::SpawnComponent spawner{};', false, 3),
  ]));
  const code = msgs.find(m => m.role === 'tool');
  assert.ok(code, 'the tool block exists');
  const line = code.text.split('\n').find(l => /SpawnComponent/.test(l)) || '';
  // The run between the leading indent and the code must be a small fixed gap, not the source columns.
  assert.ok(!/ {8,}/.test(line), `no long internal run survives: ${JSON.stringify(line)}`);
  assert.ok(/SpawnComponent/.test(line), 'the code itself is intact');
});

test('a row longer than the screen is wrapped, never truncated', () => {
  const T = load();
  const long = '  ' + 'x'.repeat(400);
  const msgs = T.segment([row('⏺ note', false, 1), row(long, false, 2)]);
  const text = msgs.map(m => m.text).join('\n');
  assert.equal((text.match(/x/g) || []).length, 400, 'every character survives - the phone must not lose text');
});

// ---- two defects the DRIVEN phone run found (phone_drive.cjs, tab-26f4, 2026-11-12) -------------------
//
// A4 typed into the terminal and A6 read the conversation back. Both showed a defect that no amount of
// reading the source had exposed.

// 1. The spinner line joined the user's own turn. `echo phone-keypath-ok` came back as
//    "echo phone-keypath-ok\n\n✢ Boogieing…" - the app's activity row was absorbed as body because ✢ was
//    not in the glyph list and it is not at indent 0 with any known leader.
test('the agent activity line is its own status message, never the tail of the last one', () => {
  const T = load();
  const msgs = T.grouped(T.segment([
    row('❯ echo phone-keypath-ok', false, 1),
    row('', false, 2),
    row('✢ Boogieing…', false, 3),
  ]));
  const you = msgs.find(m => m.role === 'user');
  assert.ok(you, 'the user turn exists');
  assert.ok(!/Boogieing/.test(you.text), `the spinner must not be the user's text: ${JSON.stringify(you.text)}`);
  const spin = msgs.find(m => /Boogieing/.test(m.text));
  assert.ok(spin, 'the spinner is kept - the phone never shows less than the terminal');
  assert.equal(spin.role, 'status', 'but it is a status message');
  // The same row when the app draws it under a RESULT, which is where it usually lands.
  const under = T.segment([row('⏺ Running the suite', false, 1), row('✽ Noodling…', false, 2)]);
  assert.equal(under[under.length - 1].role, 'status', 'a spinner after a turn opens its own message');
});

// 2. A box table was word-wrapped into soup. A6 showed a git-log table rendered as orphaned ─ runs:
//    the cells were there, the frame was destroyed. A table must keep its bytes and be PANNED.
test('a box table keeps its exact bytes and is marked for panning, not wrapping', () => {
  const T = load();
  const screen = [
    row('⏺ git log', false, 1),
    row('  ┌─────────┬───────┬────────────────────┐', false, 2),
    row('  │ Commit  │ Time  │ What               │', false, 3),
    row('  ├─────────┼───────┼────────────────────┤', false, 4),
    row('  │ a1b2c3d │ 09:12 │ fix the thing      │', false, 5),
    row('  └─────────┴───────┴────────────────────┘', false, 6),
  ];
  const msgs = T.segment(screen);
  const table = msgs.find(m => /┌/.test(m.text));
  assert.ok(table, 'the table survives as one message');
  assert.equal(table.kind, 'table', 'and is identified as a table');
  // Every column gap is still there: the collapse rule must not touch a table.
  assert.ok(/│ Commit  │ Time  │ What/.test(table.text),
    `the cells keep their alignment: ${JSON.stringify(table.text.split('\n')[1])}`);
  assert.ok(/a1b2c3d/.test(table.text), 'and the data is intact');
  // Prose is unaffected: still 'text', still collapsed.
  const prose = T.segment([row('⏺ a     long      run', false, 1)]);
  assert.equal(prose[0].kind, 'text');
  assert.ok(!/ {6,}/.test(prose[0].text), 'prose still collapses its runs');
});

test('inspectScreen keeps segment parity, parses non-empty slash prompt, completions, status, and exact leafBar columns', () => {
  const T = load();
  const leafText = '  \u2039 Leaf 3: tv           23 htv-lanes         24 speed-policy      \u203a All 3';
  const rows = [
    row('⏺ Ready to help.', false, 10),
    row(' \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500', false, 40),
    row('❯ /mod', false, 41),
    row(' \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500', false, 42),
    row('  /model    Switch the AI model', false, 43),
    row('  /models   List available models', false, 44),
    row('  cd: C:\\work · usage: 37% left', false, 45),
    row(leafText, false, 46),
  ];
  const res = T.inspectScreen(rows, 'normal');
  assert.equal(res.kind, 'normal');
  assert.equal(JSON.stringify(res.messages), JSON.stringify(T.segment(rows)));
  assert.equal(res.messages.length, 1);
  assert.match(res.messages[0].text, /Ready to help/);
  assert.equal(res.chrome.prompt.row, 41);
  assert.equal(res.chrome.prompt.text, '/mod');
  assert.equal(res.chrome.completions.length, 2);
  assert.equal(res.chrome.completions[0].text, '/model    Switch the AI model');
  assert.equal(res.chrome.completions[0].row, 43);
  assert.equal(res.chrome.statusLines.length, 1);
  assert.match(res.chrome.statusLines[0], /usage: 37% left/);
  assert.ok(res.chrome.leafBar, 'leafBar parsed');
  assert.equal(res.chrome.leafBar.row, 46);
  assert.equal(res.chrome.leafBar.leaves.length, 3);
  assert.equal(res.chrome.leafBar.leaves[0].active, true);
  assert.equal(res.chrome.leafBar.leaves[1].active, false);
  for (const lf of res.chrome.leafBar.leaves) {
    assert.equal(leafText.slice(lf.col, lf.col + lf.label.length), lf.label,
      `col ${lf.col} must point directly to "${lf.label}" in raw row text`);
  }
});

test('pipe-delimited leaf bar parses exact columns too, and mid-history rules never trigger chromeStart', () => {
  const T = load();
  const pipeLeaf = '  < Leaf 1: alpha  |  Leaf 2: beta  |  Leaf 3: gamma >   All 3';
  const rows = [
    row('────────────────────────────────────────', false, 1),
    row('❯ earlier prompt', false, 2),
    row('────────────────────────────────────────', false, 3),
    row('⏺ Reply after earlier prompt', false, 4),
    row(pipeLeaf, false, 29),
  ];
  const res = T.inspectScreen(rows, 'normal');
  assert.ok(res.messages.some(m => /Reply after earlier prompt/.test(m.text)),
    'an earlier sandwich followed by an assistant turn must not truncate messages');
  assert.ok(res.chrome.leafBar);
  assert.equal(res.chrome.leafBar.leaves.length, 3);
  // When every leaf shares "Leaf N:" with no distinguishing marker, none is falsely marked active.
  assert.equal(res.chrome.leafBar.leaves.filter(l => l.active).length, 0);
  for (const lf of res.chrome.leafBar.leaves) {
    assert.equal(pipeLeaf.slice(lf.col, lf.col + lf.label.length), lf.label);
  }
  // An explicit bullet/bracket still marks only that leaf active even when all say "Leaf N:".
  const markedLeaf = T.inspectScreen([row('  < Leaf 1: alpha  |  [Leaf 2: beta]  |  Leaf 3: gamma >', false, 1)], 'normal');
  assert.deepEqual(Array.from(markedLeaf.chrome.leafBar.leaves, l => l.active), [false, true, false]);
});

test('thought traces and tool calls get distinct roles while keeping one speaker label per turn', () => {
  const T = load();
  const rows = [
    row('∴ Thinking…', false, 1),
    row('  First inspect threads.js', false, 2),
    { i: 3, text: '  dim italic trace line 1', wrapped: false, dim: true, italic: true },
    { i: 4, text: '  dim italic trace line 2', wrapped: false, dim: true, italic: true },
    row('⏺ Bash(ping -n 3 host)', false, 5),
    row('  ⎿ Ping statistics', false, 6),
    row('⏺ All packets arrived.', false, 7),
  ];
  const msgs = T.grouped(T.segment(rows));
  assert.equal(msgs[0].role, 'thought');
  assert.match(msgs[0].text, /First inspect threads\.js/);
  assert.match(msgs[0].text, /dim italic trace line 2/);
  assert.equal(msgs[1].role, 'toolcall');
  assert.equal(msgs[2].role, 'tool');
  assert.equal(msgs[3].role, 'assistant');
  assert.equal(msgs.map(m => m.showWho).join(','), 'true,false,false,false',
    'thought, toolcall, tool, and assistant in one turn share one speaker label');
});

test('multi-word and Braille spinners are status, and collapseTransient drops stale spinner frames', () => {
  const T = load();
  const s1 = T.segment([row('⠋ Running unit tests…', false, 1)])[0];
  const s2 = T.segment([row('✽ Waiting for subagents… (esc to interrupt)', false, 1)])[0];
  assert.equal(s1.role, 'status');
  assert.equal(s2.role, 'status');

  const collapsedLive = T.collapseTransient([
    { role: 'user', text: 'run tests' },
    s1,
    s2,
  ]);
  assert.equal(collapsedLive.length, 2);
  assert.equal(collapsedLive[1].text, s2.text, 'only the latest active spinner stays at the tail');

  const completed = T.collapseTransient([
    { role: 'user', text: 'run tests' },
    s1,
    s2,
    { role: 'status', text: '✻ Cooked for 12s' },
  ]);
  assert.equal(completed.length, 2);
  assert.equal(completed[1].text, '✻ Cooked for 12s', 'completed run summary is kept and prior spinners drop');
});

test('picker extraction works for non-first selection and alternate-screen menus without false-matching LIVE_SCREEN prose', () => {
  const T = load();
  // LIVE_SCREEN has a numbered list inside assistant prose — must NOT become a picker.
  assert.equal(T.inspectScreen(LIVE_SCREEN, 'normal').chrome.picker, null);

  const altRows = [
    row('  Select model:', false, 1),
    row('  Sonnet 4.5', false, 2),
    row('❯ Opus 4.1', false, 3),
    row('  Haiku 3.5', false, 4),
    row('  Esc to cancel', false, 5),
  ];
  const alt = T.inspectScreen(altRows, 'alternate');
  assert.equal(alt.kind, 'alternate');
  assert.ok(alt.chrome.picker, 'alternate-screen menu produces a picker');
  assert.equal(alt.chrome.picker.selected, 1);
  assert.deepEqual(Array.from(alt.chrome.picker.options, o => o.text), ['Sonnet 4.5', 'Opus 4.1', 'Haiku 3.5']);

  // An inline permission prompt on normal screen surfaces as chrome.picker without creating a fake user turn.
  const permRows = [
    row('⏺ Allow Bash(ls -la)?', false, 1),
    row('❯ 1. Yes', false, 2),
    row('  2. No', false, 3),
    row('  Esc to cancel', false, 4),
  ];
  const perm = T.inspectScreen(permRows, 'normal');
  assert.ok(perm.chrome.picker);
  assert.deepEqual(Array.from(perm.chrome.picker.options, o => o.text), ['1. Yes', '2. No']);
  assert.ok(perm.chrome.picker.context.some(s => /Allow Bash\(ls -la\)\?/.test(s)),
    'picker carries its prompt/context identity so identical Yes/No prompts stay distinguishable');
  assert.ok(!perm.messages.some(m => m.role === 'user'), 'unanswered picker options must not render as a sent user bubble');

  const altComp = T.inspectScreen([
    row('❯ /co', false, 1),
    row('  /compact   Compact conversation', false, 2),
    row('  /cost      Show cost', false, 3),
  ], 'alternate');
  assert.equal(altComp.chrome.completions.length, 2);
  assert.equal(altComp.chrome.completions[0].text, '/compact   Compact conversation');

  const footer = T.inspectScreen(LIVE_FOOTER, 'normal');
  assert.match(footer.chrome.footerTasks, /171 tasks/);
});

test('transcriptMessages orders pages oldest-first, carries wire kinds/ordinals, and flags compactions', () => {
  const T = load();
  // Page 1 is newest; page 2 holds older messages. Ordinals are file line indexes and must key the ids.
  const pages = [
    { page: 1, pages: 2, fetchId: 'f1', messages: [
      { role: 'assistant', text: 'after compaction', ts: 2000, ordinal: 12 },
      { role: 'system', text: 'Conversation compacted', ts: 500, ordinal: 10, kind: 'compaction_boundary' },
    ] },
    { page: 2, pages: 2, fetchId: 'f1', messages: [
      { role: 'user', text: 'before compaction', ts: 1000, ordinal: 1 },
      { role: 'user', text: 'This session is being continued from a previous conversation that ran out of context.',
        ts: 1500, ordinal: 11, kind: 'compaction_summary' },
      { role: 'tool', text: 'tool output', ts: 1600, ordinal: 13 },
    ] },
    // A page from a different fetch generation must never be mixed into this view.
    { page: 2, pages: 2, fetchId: 'f2', messages: [{ role: 'user', text: 'stale generation', ordinal: 99 }] },
  ];
  const out = T.transcriptMessages(pages);
  assert.deepEqual(Array.from(out, m => m.kind), [
    'user', 'compaction_summary', 'tool', 'compaction_boundary', 'assistant',
  ]);
  assert.deepEqual(Array.from(out, m => m.id), ['o1', 'o11', 'o13', 'o10', 'o12']);
  assert.equal(out[1].text, 'This session is being continued from a previous conversation that ran out of context.');
  assert.ok(!out.some(m => m.text === 'stale generation'), 'other fetch generation must be dropped');
});

test('transcriptMessages recognises legacy compaction text without wire kind/ordinal and keeps id ordering stable', () => {
  const T = load();
  const pages = [
    { page: 1, pages: 1, messages: [
      { role: 'system', text: 'context compacted' },
      { role: 'user', text: 'This session is being continued from a previous conversation.' },
      { role: 'human', text: 'hello' },
      { role: 'weird', text: 'note' },
      { role: 'assistant', text: '   ' },
    ] },
  ];
  const out = T.transcriptMessages(pages);
  assert.deepEqual(Array.from(out, m => m.kind), ['compaction_boundary', 'compaction_summary', 'user', 'other']);
  assert.equal(out[0].text, 'context compacted');
  assert.equal(out[2].role, 'user', 'human normalizes to user');
  assert.ok(out.every(m => m.id), 'every message carries a stable id');
  assert.equal(T.transcriptMessages([]).length, 0);
});

test('transcriptMessages prefers ordinals, ignores zero/empty timestamps, and drops pages missing the fetch generation', () => {
  const T = load();
  const pages = [
    { page: 1, pages: 1, fetchId: 'f1', messages: [
      { role: 'assistant', text: 'second by ordinal', ts: 0, ordinal: 2 },
      { role: 'user', text: 'first by ordinal', ts: '', ordinal: 1 },
      { role: 'assistant', text: 'third with bad ordinal string', ts: 500, ordinal: '' },
    ] },
    { page: 1, pages: 1, fetchId: '', messages: [{ role: 'user', text: 'missing generation page' }] },
  ];
  const out = T.transcriptMessages(pages);
  assert.deepEqual(Array.from(out, m => m.text), [
    'first by ordinal', 'second by ordinal', 'third with bad ordinal string',
  ]);
  assert.deepEqual(Array.from(out, m => m.id), ['o1', 'o2', 'p1i2']);
  assert.equal(out[0].ts, null, 'empty ts is null, not coerced to 0');
  assert.equal(out[1].ts, null, 'zero ts from the bridge is a missing timestamp');
  assert.equal(out[2].ordinal, null, 'empty ordinal string is not ordinal 0');
});

test('HAR-56 live capture: footer chrome, peer boundary, wrap padding, and transient status', () => {
  const T = load();
  const cap = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'har56-live-screen.json'), 'utf8'));
  const screen = T.inspectScreen(cap.rows, 'normal', cap.cols);
  const msgs = screen.messages;
  assert.ok(!msgs.some(m => /\bin\s*·\s*\d+(?:\.\d+)?k?\s+out\s*·\s*context\s+\d/.test(m.text)),
    'gateway telemetry footer is chrome, not a message body');
  assert.ok(msgs.some(m => m.role === 'peer' && /^→ Peer request from Leaf 34/.test(m.text)),
    'the peer request header starts its own peer message instead of being glued to the thought above');
  assert.ok(msgs.every(m => !m.text.startsWith(' '.repeat(100))), 'wrapped rows never inherit whitespace-only row padding');
  const active = msgs.filter(m => /✽ Nebulizing…/.test(m.text));
  assert.equal(active.length, 1, 'the active spinner is one live status frame');
  assert.equal(T.isTransientSpinner(active[0]), true, 'and is dropped from accumulated history');
  assert.match(screen.chrome.spinner || '', /Nebulizing/);
  assert.equal(T.isTransientSpinner({ role: 'status', text: '✽ Nebulizing… (49s · ↓ 2.2k tokens · thinking with high effort)' }), true);
  assert.equal(T.classify('* Pontificating…     28      74 0').kind, 'status',
    'ASCII-star animated TUI spinner is a status row, not a markdown bullet');
  assert.equal(T.classify('· Pontificating…     28      74 0').kind, 'status',
    'middle-dot animated TUI spinner is a status row');
  assert.equal(T.classify('* Note: plain markdown bullet').kind, 'body',
    'ordinary markdown bullet without an immediate activity ellipsis stays body');
  assert.equal(T.classify('* Note… this is a substantive warning').kind, 'body',
    'markdown warning with ellipsis is not spinner chrome');
  assert.equal(T.classify('* Estimate… the total is $42').kind, 'body',
    'markdown sentence containing the word total is not spinner chrome');
  assert.equal(T.classify('* Note… the total cost is $500').kind, 'body',
    'markdown sentence with a dollar total is not spinner chrome');
  assert.equal(T.classify('* Wait... let me check').kind, 'body',
    'markdown ellipsis bullet is preserved as content');
  assert.equal(T.isTransientSpinner({ role: 'status', text: '* Estimate… the total is $42' }), false,
    'substantive markdown sentence is never transient spinner content');
  assert.equal(T.isTransientSpinner({ role: 'status', text: '✽ Working…\n\n42' }), false,
    'numeric-only continuation content immediately under a spinner is preserved');
  assert.equal(T.isTransientSpinner({ role: 'status', text: '* Pontificating…     28      74 0' }), true,
    'animated TUI spinner with redraw counter remnants is transient');
  assert.equal(T.isTransientSpinner({ role: 'status', text: '✶ Pontificating…    41    6 1\n\n\n\n\n\n0' }), true,
    'animated TUI spinner with ornament-only continuation fragments is transient');
  assert.equal(T.isTransientSpinner({ role: 'status', text: '* Waddling…\n\n\n\n\n\n1.2k in · 398 out · context 369k/450k (82%) · 81k left · 222.7 tok/s 84.2m total' }), true,
    'trimmed telemetry remainder under a spinner does not make it substantive');
  assert.equal(T.isGatewayFooterRow('    headarch    7 archive-server · … 13 babyboy · working    9'), true,
    'live leaf/fleet footer row with a leading matriarch name is chrome');
  assert.equal(T.isGatewayFooterRow('    7 archive-server · … 13 babyboy · working 16 choralus-neon · … 22 webboy · asleep 10'), true,
    'live leaf/fleet footer row with numbered leaves is chrome');
  assert.equal(T.isTransientSpinner({ role: 'status', text: '✻ Brewed for 2m 37s' }), false);
  assert.equal(T.isTransientSpinner({ role: 'status', text: '✽ Nebulizing… (49s)\n\n→ Peer reply from Leaf 19: real content' }), false,
    'a spinner carrying absorbed real body text is not transient');
  const activeThought = { role: 'thought', text: '∴ Thinking… 4s · ~422 tokens\n\nVerified: zip matches.' };
  const tickThought = { role: 'thought', text: '∴ Thinking… 6s · ~510 tokens\n\nVerified: zip matches.' };
  assert.equal(T.canonicalKey(activeThought), T.canonicalKey(tickThought), 'thought timer/token counters do not change identity');
  assert.equal(screen.messages[0].clipped, true, 'the captured top fragment carries explicit clipped metadata');
  const unled = T.inspectScreen([row('  A genuine unled paragraph with no clipping marker.', false, 0)], 'normal');
  assert.ok(!unled.messages[0].clipped, 'role text without a clipping marker is not marked clipped');
});

test('HAR-56 quoted telemetry is preserved mid-screen and at the bottom inside a real message', () => {
  const T = load();
  const rows = [
    row('⏺ Here is the telemetry you asked about:', false, 0),
    row('  Please explain 12 in · 13 out · context 1k/2k (50%)', false, 1),
    row('', false, 2),
    row('⏺ Second answer:', false, 3),
    row('  Please explain 12 in · 13 out · context 1k/2k (50%)', false, 4),
  ];
  const screen = T.inspectScreen(rows, 'normal');
  const text = screen.messages.map(m => m.text).join('\n');
  assert.equal((text.match(/Please explain 12 in · 13 out · context 1k\/2k \(50%\)/g) || []).length, 2,
    'quoted telemetry in message bodies survives the bottom chrome gate');
  assert.equal(T.isGatewayFooterRow('  Please explain 12 in · 13 out · context 1k/2k (50%)'), false,
    'the telemetry regex is anchored to the chrome-row shape, not an unanchored substring');
  const footer = '                                                              gh    3    1.3k in · 453 out · context 242.9k/450k (54%) · 207.1k left · 122.7 tok/s 38.3m total';
  assert.equal(T.isGatewayFooterRow(footer), true, 'the real right-aligned full footer shape is chrome');
  const exactQuoted = [
    row('⏺ Answer:', false, 0),
    row('', false, 1),
    row(footer, false, 2),
  ];
  const quotedScreen = T.inspectScreen(exactQuoted, 'normal');
  assert.ok(quotedScreen.messages.some(m => /context 242\.9k\/450k/.test(m.text)),
    'exact-shaped quoted telemetry separated by one blank paragraph in a real message is preserved');
  const realWidget = [
    row('⏺ Answer:', false, 0),
    row('', false, 1), row('', false, 2), row('', false, 3),
    row(footer, false, 4),
  ];
  const widgetScreen = T.inspectScreen(realWidget, 'normal');
  assert.ok(!widgetScreen.messages.some(m => /context 242\.9k\/450k/.test(m.text)),
    'the real footer in the multi-blank bottom widget band is chrome');
  const twoLineWidget = [
    row('⏺ Answer:', false, 0),
    row('', false, 1), row('', false, 2), row('', false, 3),
    row(footer, false, 4),
    row('    · working    16 choralus-neon · … 22 webboy', false, 5),
  ];
  const twoScreen = T.inspectScreen(twoLineWidget, 'normal');
  assert.ok(!twoScreen.messages.some(m => /context 242\.9k\/450k|choralus-neon/.test(m.text)),
    'a contiguous multi-row footer/fleet block is dropped as one chrome run');
  const colZeroStats = [
    row('⏺ Answer:', false, 0),
    row('', false, 1), row('', false, 2), row('', false, 3),
    row('1.2k in · 398 out · context 369k/450k (82%) · 81k left · 222.7 tok/s 84.2m total', false, 4),
    row('· working', false, 5),
  ];
  const colZeroScreen = T.inspectScreen(colZeroStats, 'normal');
  assert.ok(!colZeroScreen.messages.some(m => /context 369k\/450k|working/.test(m.text)),
    'trimmed/column-0 telemetry and fleet tail in the bottom widget band are chrome');
  assert.equal(T.isGatewayFooterRow('1.2k in · 398 out · context 369k/450k (82%) · 81k left · 222.7 tok/s 42s total'), true);
  assert.equal(T.isGatewayFooterRow('1.2k in · 398 out · context 369k/450k (82%) · 81k left · 222.7 tok/s 1h 05m total'), true);
  const fullRows = [row('⏺ Answer:', false, 0)];
  for (let i = 1; i < 29; i++) fullRows.push(row('  substantive answer line ' + i, false, i));
  fullRows.push(row('1.2k in · 398 out · context 369k/450k (82%) · 81k left · 222.7 tok/s 42s total', false, 29));
  const fullScreen = T.inspectScreen(fullRows, 'normal', 80);
  assert.ok(fullScreen.messages.some(m => /context 369k\/450k/.test(m.text)),
    'a single adjacent telemetry-shaped line in a tall answer is preserved as quoted content');
  const fullRows2 = [row('⏺ Answer:', false, 0)];
  for (let i = 1; i < 28; i++) fullRows2.push(row('  substantive answer line ' + i, false, i));
  fullRows2.push(row('1.2k in · 398 out · context 369k/450k (82%) · 81k left · 222.7 tok/s 1h 05m total', false, 28));
  fullRows2.push(row('· working', false, 29));
  const fullScreen2 = T.inspectScreen(fullRows2, 'normal', 80);
  assert.ok(!fullScreen2.messages.some(m => /context 369k\/450k|working/.test(m.text)),
    'full-screen 2-line footer block adjacent to content is still chrome (multi-row evidence)');
});

test('HAR-56 canonical keys use full substantive content, not a 120-char prefix', () => {
  const T = load();
  const prefix = 'x'.repeat(130);
  const a = { role: 'assistant', text: '● ' + prefix + ' ALPHA ending' };
  const b = { role: 'assistant', text: '● ' + prefix + ' BETA ending' };
  assert.notEqual(T.canonicalKey(a), T.canonicalKey(b), 'messages sharing a long prefix remain distinct');
});

test('HAR-30 legacy screen segmenter keeps compaction boundary and summary as distinct turns', () => {
  const T = load();
  const rows = [
    row('⏺ Before compaction.', false, 0),
    row('Conversation compacted (470875 tokens before)', false, 1),
    row('This session is being continued from a previous conversation.', false, 2),
    row('  Summary of the earlier work.', false, 3),
    row('⏺ After compaction.', false, 4),
  ];
  const screen = T.inspectScreen(rows, 'normal');
  const msgs = screen.messages;
  assert.equal(Array.prototype.join.call(msgs.map(m => m.kind), ','), 'text,compaction_boundary,compaction_summary,text');
  assert.equal(Array.prototype.join.call(msgs.map(m => m.role), ','), 'assistant,compaction,compaction,assistant');
  assert.match(msgs[1].text, /Conversation compacted/);
  assert.match(msgs[2].text, /This session is being continued/);
  assert.match(msgs[2].text, /Summary of the earlier work/);
  assert.equal(T.classify('Conversation compacted').kind, 'compaction_boundary');
  assert.equal(T.classify('This session is being continued from a previous conversation.').kind, 'compaction_summary');
});

test('HAR-30 picker identity preserves exact prompt whitespace and rows above long continuation blocks', () => {
  const T = load();
  const makePrompt = (command) => [
    row('⏺ ' + command, false, 1),
    ...Array.from({ length: 10 }, (_, i) => row('  ⎿ continuation ' + (i + 1), false, i + 2)),
    row('  Do you approve?', false, 12),
    row('❯ 1. Yes', false, 13),
    row('  2. No', false, 14),
  ];
  const spaced = T.inspectScreen(makePrompt('Allow Bash(echo "a b")?'), 'normal');
  const wider = T.inspectScreen(makePrompt('Allow Bash(echo "a  b")?'), 'normal');
  const changedCommand = T.inspectScreen(makePrompt('Allow Bash(echo "different")?'), 'normal');
  assert.ok(spaced.chrome.picker && wider.chrome.picker && changedCommand.chrome.picker);
  assert.deepEqual(spaced.chrome.picker.options, wider.chrome.picker.options, 'identical Yes/No options');
  assert.notDeepEqual(spaced.chrome.picker.context, wider.chrome.picker.context,
    'meaningful internal whitespace in the prompt must change the identity');
  assert.notDeepEqual(spaced.chrome.picker.context, changedCommand.chrome.picker.context,
    'a changed command above many unchanged continuation rows must change the identity');
  assert.ok(spaced.chrome.picker.context.includes('⏺ Allow Bash(echo "a b")?'), 'raw prompt row preserved verbatim');
  assert.ok(spaced.chrome.picker.context.length >= 12, 'complete prompt block retained beyond eight rows');
});
