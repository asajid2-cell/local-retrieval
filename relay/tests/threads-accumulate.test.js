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

test('HAR-56 no silent overwrite: interior same-role edits and long shared prefixes preserve both turns', () => {
  const s = harness();
  const A = msg('assistant', '● A message'); const C = msg('assistant', '● C message');
  const r1 = s.MuxThreads.mergeHistory([A, msg('user', '❯ old question'), C], [A, msg('user', '❯ new question'), C], { keep: 2000, keepChars: 1000000, nextId: () => 'i' + Math.random() });
  const texts = Array.from(r1.msgs, m => m.text);
  assert.ok(texts.includes('❯ old question'), 'the old question is never overwritten by a fuzzy interior match');
  assert.ok(texts.includes('❯ new question'), 'the new question is appended');
  const prefix = 'y'.repeat(140);
  const l1 = msg('assistant', '● ' + prefix + ' ONE'); const l2 = msg('assistant', '● ' + prefix + ' TWO');
  const r2 = s.MuxThreads.mergeHistory([l1, C], [l2, C], { keep: 2000, keepChars: 1000000, nextId: () => 'j' + Math.random() });
  const texts2 = Array.from(r2.msgs, m => m.text);
  assert.ok(texts2.some(t => /ONE/.test(t)) && texts2.some(t => /TWO/.test(t)), 'long shared-prefix messages both survive');
});

test('HAR-56 clipped-fragment skip requires explicit clipping metadata', () => {
  const s = harness();
  const A = msg('assistant', '● A'); const C = msg('assistant', '● C');
  const genuine = { role: 'text', lead: '', text: 'A genuine unled paragraph that must never be dropped by clipping logic.' };
  const r = s.MuxThreads.mergeHistory([A, C], [genuine, A, C], { keep: 2000, keepChars: 1000000, nextId: () => 'k' + Math.random() });
  assert.ok(Array.from(r.msgs, m => m.text).some(t => /genuine unled paragraph/.test(t)), 'unled genuine text is preserved');
  const clipped = { role: 'text', lead: '', text: 'old tail … 9 earlier lines hidden', clipped: true };
  const base = s.accumulate(liveScreen(0));
  const raw = liveScreen(0);
  assert.equal(raw[0].clipped, true, 'real captured fragment has explicit clipped metadata');
  const r2 = s.MuxThreads.mergeHistory(base, raw.slice(1), { keep: 2000, keepChars: 1000000, nextId: () => 'l' + Math.random() });
  assert.equal(r2.msgs.length, base.length, 'a proven clipped fragment scrolled off does not append duplicates');
});

test('HAR-56 reconcileHistory handles server-ahead/local-older and server-older/local-newer without duplicates', () => {
  const s = harness();
  const mk = (role, text) => msg(role, text);
  const B = mk('assistant', '● B'), C = mk('assistant', '● C'), D = mk('assistant', '● D'), A = mk('assistant', '● A');
  const older = s.MuxThreads.reconcileHistory([B, C, D], [A, B, C], { nextId: () => 'r' + Math.random() });
  assert.deepEqual(Array.from(older.msgs, m => m.text), ['● A', '● B', '● C', '● D'], 'local older prefix is prepended to server history');
  const newer = s.MuxThreads.reconcileHistory([A, B, C], [B, C, D], { nextId: () => 'r' + Math.random() });
  assert.deepEqual(Array.from(newer.msgs, m => m.text), ['● A', '● B', '● C', '● D'], 'local newer continuation is appended to server history');
  const contains = s.MuxThreads.reconcileHistory([A, B, C, D], [B, C], { nextId: () => 'r' + Math.random() });
  assert.deepEqual(Array.from(contains.msgs, m => m.text), ['● A', '● B', '● C', '● D'], 'local slice never duplicates server history');
});

test('HAR-56 repeated genuine turns are retained (no global dedupe)', () => {
  const s = harness();
  const live = [msg('assistant', '● same'), msg('user', '❯ same'), msg('assistant', '● same')];
  const out = s.accumulate(live);
  assert.equal(out.length, 3, 'three genuinely repeated turns stay three');
});

test('HAR-56 header-only thinking transitions to its body in place at the tail', () => {
  const s = harness();
  const A = msg('assistant', '● A');
  const header = { role: 'thought', lead: '∴', text: '∴ Thinking… 1s · ~12 tokens' };
  const body = { role: 'thought', lead: '∴', text: '∴ Thinking… 2s · ~45 tokens\n\nLet me check the fixture.' };
  const first = s.accumulate([A, header]);
  const out = s.accumulate([A, body]);
  assert.equal(out.length, first.length, 'the header-only thought becomes its body without duplicating the screen');
  assert.equal(out.filter(m => /Let me check the fixture/.test(m.text)).length, 1);
});

test('HAR-56 top-clipped containment never overwrites a fuller recorded message', () => {
  const s = harness();
  const full = { role: 'text', lead: '', text: 'First recorded line of the message. This is the clipped tail fragment.' };
  const clippedTail = { role: 'text', lead: '', text: 'This is the clipped tail fragment.' };
  const r = s.MuxThreads.mergeHistory([full], [clippedTail], { keep: 2000, keepChars: 1000000, nextId: () => 'm' + Math.random() });
  assert.equal(r.msgs.length, 1);
  assert.equal(r.msgs[0].text, full.text, 'the fuller recorded text survives a clipped tail update');
});

test('HAR-56 Pass 2 skips a proven clipped leading fragment and appends only the new turn', () => {
  const s = harness();
  const A = msg('assistant', '● A message'); const C = msg('assistant', '● C message');
  const fuller = msg('assistant', '● Earlier full message containing the CLIPPED-TAIL-SUBSTANTIVE text in the record');
  const live = [{ role: 'text', lead: '', text: 'CLIPPED-TAIL-SUBSTANTIVE text … 4 earlier lines hidden', clipped: true }, A, C, msg('assistant', '● New D')];
  const r = s.MuxThreads.mergeHistory([fuller, A, C], live, { keep: 2000, keepChars: 1000000, nextId: () => 'p' + Math.random() });
  const texts = Array.from(r.msgs, m => m.text);
  assert.ok(texts.includes('● A message') && texts.includes('● C message') && texts.includes('● New D'));
  assert.equal(texts.filter(t => /CLIPPED-TAIL-SUBSTANTIVE/.test(t)).length, 1, 'the recorded fuller message is not duplicated');
  assert.equal(r.liveStart, 1, 'the proven clipped head was skipped by Pass 2');
  // A clipped fragment NOT contained in the record is new partial content and must stay visible.
  const unseen = s.MuxThreads.mergeHistory([A, C], [{ role: 'text', lead: '', text: 'Unseen substantive clipped fragment … 2 earlier lines hidden', clipped: true }, A, C],
    { keep: 2000, keepChars: 1000000, nextId: () => 'p' + Math.random() });
  assert.ok(Array.from(unseen.msgs, m => m.text).some(t => /Unseen substantive clipped fragment/.test(t)),
    'an unrecorded clipped fragment is preserved visibly');
});

test('HAR-56 progress counters normalize and short user turns do not prefix-collapse', () => {
  const s = harness();
  assert.equal(s.MuxThreads.canonicalKey(msg('assistant', '● Running 1 bash command…')),
    s.MuxThreads.canonicalKey(msg('assistant', '● Ran 3 bash commands…')));
  assert.equal(s.MuxThreads.canonicalKey(msg('assistant', '● Reading 2 files…')),
    s.MuxThreads.canonicalKey(msg('assistant', '● Read 2 files…')));
  const A = msg('assistant', '● A message');
  const r = s.MuxThreads.mergeHistory([A, msg('user', '❯ Fix 2')], [A, msg('user', '❯ Fix 20')],
    { keep: 2000, keepChars: 1000000, nextId: () => 'u' + Math.random() });
  const texts = Array.from(r.msgs, m => m.text);
  assert.ok(texts.includes('❯ Fix 2') && texts.includes('❯ Fix 20'), 'short user turns stay distinct');
});

test('HAR-56 quoted telemetry in a message body survives mergeHistory', () => {
  const s = harness();
  const body = '● Please explain 12 in · 13 out · context 1k/2k (50%)';
  const m = msg('assistant', body);
  const r = s.MuxThreads.mergeHistory([m], [m], { keep: 2000, keepChars: 1000000, nextId: () => 'q' + Math.random() });
  assert.equal(r.msgs.length, 1);
  assert.equal(r.msgs[0].text, body, 'mergeHistory does not strip quoted telemetry from a real message');
});

test('HAR-56 revisionMatch rejects same-heading different bodies and preserves both turns', () => {
  const s = harness();
  const oldMsg = msg('assistant', '● Summary\nOld result');
  const newMsg = msg('assistant', '● Summary\nNew result');
  const r = s.MuxThreads.mergeHistory([oldMsg], [newMsg], { keep: 2000, keepChars: 1000000, nextId: () => 'r' + Math.random() });
  const texts = Array.from(r.msgs, m => m.text);
  assert.ok(texts.includes('● Summary\nOld result'), 'the old substantive body survives');
  assert.ok(texts.includes('● Summary\nNew result'), 'the new substantive body is preserved');
  const allow = msg('assistant', '● Summary\nAllow Alice');
  const deny = msg('assistant', '● Summary\nDo not allow Alice');
  const rd = s.MuxThreads.mergeHistory([allow], [deny], { keep: 2000, keepChars: 1000000, nextId: () => 'r' + Math.random() });
  const dt = Array.from(rd.msgs, m => m.text);
  assert.ok(dt.includes('● Summary\nAllow Alice') && dt.includes('● Summary\nDo not allow Alice'),
    'an inserted negation is a rewrite, not a streaming revision');
  const insertedLine = msg('assistant', '● Summary\nDo not:\nAllow Alice');
  const ri = s.MuxThreads.mergeHistory([allow], [insertedLine], { keep: 2000, keepChars: 1000000, nextId: () => 'r' + Math.random() });
  const rt = Array.from(ri.msgs, m => m.text);
  assert.ok(rt.includes('● Summary\nAllow Alice') && rt.includes('● Summary\nDo not:\nAllow Alice'),
    'a non-prefix line insertion is preserved as two turns');
  const A = msg('assistant', '● A'); const C = msg('assistant', '● C');
  const interior = s.MuxThreads.mergeHistory([A, oldMsg, C], [A, newMsg, C], { keep: 2000, keepChars: 1000000, nextId: () => 'r' + Math.random() });
  const it = Array.from(interior.msgs, m => m.text);
  assert.ok(it.includes('● Summary\nOld result') && it.includes('● Summary\nNew result'),
    'an interior reply with a changed body is not silently overwritten');
});

test('HAR-56 reconcileHistory keeps the fuller body and local id for streaming overlaps', () => {
  const s = harness();
  const A = msg('assistant', '● A'); A.id = 's1';
  const short = msg('assistant', '● Long reply'); short.id = 's2';
  const longer = msg('assistant', '● Long reply with new content'); longer.id = 77;
  const r = s.MuxThreads.reconcileHistory([A, short], [A, longer], { nextId: () => 'n' + Math.random() });
  assert.deepEqual(Array.from(r.msgs, m => m.text), ['● A', '● Long reply with new content']);
  assert.equal(r.msgs[1].id, 77, 'the fuller local body and rendered local id are retained');
  const reverse = s.MuxThreads.reconcileHistory([A, longer], [A, short], { nextId: () => 'n' + Math.random() });
  assert.deepEqual(Array.from(reverse.msgs, m => m.text), ['● A', '● Long reply with new content'],
    'server fuller body is retained when local is shorter');
  const incompatible = s.MuxThreads.reconcileHistory([A, msg('assistant', '● Old reply')], [A, msg('assistant', '● Different reply')], { nextId: () => 'n' + Math.random() });
  assert.ok(incompatible.orphans.length > 0, 'incompatible local history is preserved as orphans rather than lost');
  const user20 = msg('user', '❯ Fix 20'); const user2 = msg('user', '❯ Fix 2');
  const ru = s.MuxThreads.reconcileHistory([A, user20], [A, user2], { nextId: () => 'n' + Math.random() });
  assert.ok(ru.msgs.some(m => /Fix 20/.test(m.text)), 'server user turn is preserved');
  assert.ok(ru.orphans.some(m => /Fix 2/.test(m.text)), 'short local user turn is not prefix-collapsed into the server user turn');
});

test('HAR-56 animated ASCII-star TUI spinners and leaf/fleet footer rows do not flood live history', () => {
  const s = harness();
  const head = [msg('assistant', '● Earlier answer'), msg('peer', '→ Peer reply from Leaf 21: real content')];
  let cur = head.slice();
  for (let tick = 0; tick < 20; tick++) {
    const spin = { role: 'status', text: '* Pontificating…     ' + (28 + tick) + '      ' + (74 + tick) + ' ' + tick };
    const rows = [
      { i: 0, text: '⏺ Earlier answer', wrapped: false },
      { i: 1, text: '→ Peer reply from Leaf 21: real content', wrapped: false },
      { i: 2, text: '', wrapped: false }, { i: 3, text: '', wrapped: false }, { i: 4, text: '', wrapped: false },
      { i: 5, text: spin.text, wrapped: false },
      { i: 6, text: '', wrapped: false }, { i: 7, text: '', wrapped: false }, { i: 8, text: '', wrapped: false },
      { i: 9, text: '    headarch    7 archive-server · … 13 babyboy · working    ' + (9 + tick), wrapped: false },
    ];
    const sc = s.MuxThreads.inspectScreen(rows, 'normal', 209);
    assert.ok(!sc.messages.some(m => /archive-server|babyboy/.test(m.text)),
      `tick ${tick}: live leaf/fleet footer row is chrome, not a message`);
    const live = sc.messages;
    const r = s.MuxThreads.mergeHistory(cur, live, { keep: 2000, keepChars: 1000000, nextId: () => 'z' + tick + Math.random() });
    cur = Array.from(r.msgs);
    assert.equal(cur.length, head.length, `tick ${tick} stays one tight turn list`);
  }
});

test('HAR-56 unmarked top clipping keeps the recorded thought and genuine unled paragraphs', () => {
  const s = harness();
  const thought = msg('thought', '∴ Thinking… 2s · ~10 tokens\n\nZip sha256 matches 8c6f3f5b and the rest of the reasoning body');
  const A = msg('assistant', '● A'); const C = msg('assistant', '● C');
  const clippedTail = { role: 'text', lead: '', text: 'Zip sha256 matches 8c6f3f5b and the rest of the reasoning body' };
  const rec = [A, thought, C].map((m, i) => Object.assign({ id: 'x' + i }, m));
  const r = s.MuxThreads.mergeHistory(rec, [clippedTail, C], { keep: 2000, keepChars: 1000000, nextId: () => 'u' + Math.random() });
  assert.equal(r.msgs.length, 3, 'the clipped unled head aligns to the recorded thought without duplicating the screen');
  assert.ok(r.msgs.some(m => m.role === 'thought' && m.text.includes('Zip sha256 matches 8c6f3f5b')),
    'the fuller recorded thought text survives (not overwritten by the clipped fragment)');
  const rec2 = [{ id: 's0', role: 'text', lead: '', text: 'a genuinely new top paragraph not present in the record' }, A, C];
  const r2 = s.MuxThreads.mergeHistory(rec2, [A, C], { keep: 2000, keepChars: 1000000, nextId: () => 'u' + Math.random() });
  assert.ok(r2.msgs.some(m => /genuinely new top paragraph/.test(m.text)), 'the recorded genuine unled paragraph is preserved');
  const shortThought = Object.assign({ id: 1 }, msg('thought', '∴ Thinking… 2s · ~12 tokens\n\nZip sha256 matches 8c6f3f5b and the rest'));
  const grownTail = { role: 'text', lead: '', text: 'Zip sha256 matches 8c6f3f5b and the rest of the streamed reasoning continues here' };
  const rg = s.MuxThreads.mergeHistory([shortThought, C], [grownTail, C], { keep: 2000, keepChars: 1000000, nextId: () => 'u' + Math.random() });
  assert.equal(rg.msgs.length, 2, 'grown unled head aligns to the thought whose header scrolled off');
  assert.ok(rg.msgs[0].role === 'thought' && /^∴ Thinking…/.test(rg.msgs[0].text) && /continues here/.test(rg.msgs[0].text),
    'recorded thought header/role is preserved while the streamed body grows');
  assert.equal(s.MuxThreads.mergeHistory([], [msg('text', '✶    1')], { keep: 2000, keepChars: 1000000, nextId: () => 'd' }).msgs.length, 0,
    'Unicode spinner-glyph/counter debris never becomes a message');
  assert.equal(s.MuxThreads.mergeHistory([], [msg('text', '·    6'), msg('text', '*    3    4')], { keep: 2000, keepChars: 1000000, nextId: () => 'd' }).msgs.length, 2,
    'ASCII markdown bullet-like lines are preserved rather than destructively dropped');
});

test('HAR-56 distinct tool outputs and distinct progress families do not overwrite each other', () => {
  const s = harness();
  const fail = msg('tool', '⎿  $ npm test\nFAIL'); const pass = msg('tool', '⎿  $ npm test\nPASS');
  const r = s.MuxThreads.mergeHistory([Object.assign({ id: 1 }, fail)], [pass], { keep: 2000, keepChars: 1000000, nextId: () => 't' + Math.random() });
  const texts = Array.from(r.msgs, m => m.text);
  assert.ok(texts.some(t => /FAIL/.test(t)) && texts.some(t => /PASS/.test(t)), 'same command with different bodies preserves both');
  const read = msg('assistant', '● Read 2 files'); const run = msg('assistant', '● Running 1 bash command…');
  const r2 = s.MuxThreads.mergeHistory([Object.assign({ id: 1 }, read)], [run], { keep: 2000, keepChars: 1000000, nextId: () => 't' + Math.random() });
  assert.ok(r2.msgs.some(m => /Read 2 files/.test(m.text)) && r2.msgs.some(m => /Running 1 bash/.test(m.text)),
    'Read and Running progress families remain distinct turns');
  const ran = msg('assistant', '● Ran 3 bash commands');
  const r3 = s.MuxThreads.mergeHistory([Object.assign({ id: 1 }, run)], [ran], { keep: 2000, keepChars: 1000000, nextId: () => 't' + Math.random() });
  assert.equal(r3.msgs.length, 1, 'Running -> Ran in the same family updates in place');
  assert.match(r3.msgs[0].text, /Ran 3 bash commands/);
  const userPolicy = msg('user', '❯ Please review the policy');
  const unledLonger = { role: 'text', lead: '', text: 'Please review the policy and delete the draft' };
  const ru = s.MuxThreads.mergeHistory([Object.assign({ id: 1 }, userPolicy)], [unledLonger], { keep: 2000, keepChars: 1000000, nextId: () => 'u' + Math.random() });
  assert.ok(ru.msgs.some(m => /Please review the policy$/.test(m.text)) && ru.msgs.some(m => /delete the draft/.test(m.text)),
    'unled longer content is preserved instead of being discarded by a user-message containment match');
  const arithmetic = s.MuxThreads.mergeHistory([], [msg('text', '2 * 3')], { keep: 2000, keepChars: 1000000, nextId: () => 'a' });
  assert.equal(arithmetic.msgs.length, 1, 'an arithmetic expression is not spinner debris');
  const mdList = s.MuxThreads.mergeHistory([], [msg('text', '* 1\n* 2\n* 3'), msg('assistant', '● * Note… the total cost is $500'), msg('text', '* 42')], { keep: 2000, keepChars: 1000000, nextId: () => 'm' });
  assert.equal(mdList.msgs.length, 3, 'markdown numeric list, single * 42 bullet, and markdown total sentence survive intact');
});

test('HAR-56 reconcileHistory aligns a clipped local head with a newer local turn and keeps longer local tail', () => {
  const s = harness();
  const M0 = Object.assign(msg('thought', '∴ Thinking…\n\nThe full server M0 body with authoritative details'), { id: 's0' });
  const M1 = Object.assign(msg('assistant', '● M1'), { id: 's1' });
  const M2 = Object.assign(msg('assistant', '● M2'), { id: 's2' });
  const clipped = { id: 10, role: 'text', lead: '', text: 'authoritative details … 2 earlier lines hidden', clipped: true };
  const M3 = Object.assign(msg('assistant', '● M3 new turn'), { id: 13 });
  const r = s.MuxThreads.reconcileHistory([M0, M1, M2], [clipped, Object.assign({ id: 11 }, msg('assistant', '● M1')), Object.assign({ id: 12 }, msg('assistant', '● M2')), M3], { nextId: () => 'n' + Math.random() });
  assert.deepEqual(Array.from(r.msgs, m => m.text), [M0.text, '● M1', '● M2', '● M3 new turn']);
  assert.equal(r.orphans.length, 0, 'clipped local head is aligned, not orphaned');
  assert.equal(r.msgs[0].id, 10, 'local rendered id preserved on the aligned head');
  assert.equal(r.msgs[3].id, 13, 'newer local turn keeps its id');
  const short = Object.assign(msg('assistant', '● Tail'), { id: 's1' });
  const longer = Object.assign(msg('assistant', '● Tail streaming onward with new words'), { id: 77 });
  const r2 = s.MuxThreads.reconcileHistory([Object.assign({ id: 's0' }, msg('assistant', '● A')), short], [Object.assign({ id: 5 }, msg('assistant', '● A')), longer], { nextId: () => 'n' + Math.random() });
  assert.match(r2.msgs[1].text, /streaming onward/, 'longer local streaming tail is not truncated by an older server tail');
  assert.equal(r2.msgs[1].id, 77);
  const complete = Object.assign(msg('assistant', '● The alphabet is long enough'), { id: 's0' });
  const clippedLocal = { id: 99, role: 'text', lead: '', text: 'The alphabet is long enough … 999 earlier lines hidden', clipped: true };
  const rc = s.MuxThreads.reconcileHistory([complete], [clippedLocal], { nextId: () => 'n' + Math.random() });
  assert.equal(rc.msgs[0].text, '● The alphabet is long enough', 'clipped-head hydration keeps the complete server message, not the clipped marker text');
  assert.equal(rc.msgs[0].role, 'assistant');
  assert.equal(rc.msgs[0].id, 99, 'local rendered id is retained separately');
  const completeIntro = Object.assign(msg('assistant', '● Intro: The alphabet is long enough'), { id: 's0' });
  const unmarked = { id: 98, role: 'text', lead: '', text: 'The alphabet is long enough' };
  const ru2 = s.MuxThreads.reconcileHistory([completeIntro], [unmarked], { nextId: () => 'n' + Math.random() });
  assert.equal(ru2.msgs[0].text, '● Intro: The alphabet is long enough', 'unmarked clipped head keeps the complete server message (including Intro and role)');
  assert.equal(ru2.msgs[0].role, 'assistant');
  assert.equal(ru2.msgs[0].id, 98);
  // Mid-session phone opening: server S0..S49, local visible tail [clipped S42, S43..S49, S50].
  const server50 = [];
  for (let i = 0; i < 50; i++) server50.push(Object.assign(msg(i % 3 === 0 ? 'thought' : 'assistant', '● S' + i + ' body text long enough for matching'), { id: 's' + i }));
  server50[42] = Object.assign(msg('assistant', '● S42 complete authoritative message body'), { id: 's42' });
  const localTail = [{ id: 942, role: 'text', lead: '', text: 'authoritative message body … 4 earlier lines hidden', clipped: true }];
  for (let i = 43; i < 50; i++) localTail.push(Object.assign({ id: 900 + i }, msg(i % 3 === 0 ? 'thought' : 'assistant', '● S' + i + ' body text long enough for matching')));
  localTail.push(Object.assign(msg('assistant', '● S50 newer streaming turn'), { id: 950 }));
  const rm = s.MuxThreads.reconcileHistory(server50, localTail, { nextId: () => 'n' + Math.random() });
  assert.equal(rm.msgs.length, 51, 'mid-session clipped head aligns to S42 and appends the newer local S50');
  assert.equal(rm.msgs[42].text, '● S42 complete authoritative message body', 'complete S42 text is retained over the clipped marker');
  assert.equal(rm.msgs[42].id, 942, 'local rendered id preserved at S42');
  assert.equal(rm.msgs[50].text, '● S50 newer streaming turn');
  assert.equal(rm.msgs[50].id, 950);
  assert.equal(rm.orphans.length, 0);
  const unmarkedTail = [Object.assign({ id: 942 }, { role: 'text', lead: '', text: 'complete authoritative message body' })].concat(localTail.slice(1));
  const rum = s.MuxThreads.reconcileHistory(server50, unmarkedTail, { nextId: () => 'n' + Math.random() });
  assert.equal(rum.msgs.length, 51, 'unmarked clipped head also aligns mid-session');
  assert.equal(rum.msgs[42].text, '● S42 complete authoritative message body');
  // Reverse direction: server carries the clipped marker, local carries the complete assistant text.
  const clippedServer = Object.assign({ id: 's0', clipped: true }, msg('text', 'The alphabet is long enough … 4 earlier lines hidden'));
  const completeLocal = Object.assign({ id: 77 }, msg('assistant', '● The alphabet is long enough'));
  const rr = s.MuxThreads.reconcileHistory([clippedServer], [completeLocal], { nextId: () => 'n' + Math.random() });
  assert.equal(rr.msgs[0].text, '● The alphabet is long enough', 'complete local source wins over clipped server text');
  assert.equal(rr.msgs[0].role, 'assistant');
  assert.equal(rr.msgs[0].id, 77);
  assert.equal(rr.orphans.length, 0);
  // Multi-message reverse clipped head: server[0] clipped, server[1] matches local[1].
  const sharedS = Object.assign(msg('assistant', '● Shared later turn'), { id: 's1' });
  const sharedL = Object.assign(msg('assistant', '● Shared later turn'), { id: 78 });
  const rrm = s.MuxThreads.reconcileHistory([clippedServer, sharedS], [completeLocal, sharedL], { nextId: () => 'n' + Math.random() });
  assert.deepEqual(Array.from(rrm.msgs, m => m.text), ['● The alphabet is long enough', '● Shared later turn'], 'multi-message reverse clipped head reconciles without duplicating');
  assert.equal(rrm.msgs[0].id, 77, 'complete local head id preserved');
  assert.equal(rrm.msgs[1].id, 78, 'matching later local turn keeps its id');
  assert.equal(rrm.orphans.length, 0);
  // Local clipped head with an actively streaming tail while server holds an older tail body.
  const s49old = Object.assign(msg('assistant', '● S49 older tail body'), { id: 's49' });
  const s50 = server50.slice(0, 49).concat([s49old]);
  const locStream = [localTail[0]];
  for (let i = 43; i < 49; i++) locStream.push(Object.assign({ id: 900 + i }, msg(i % 3 === 0 ? 'thought' : 'assistant', '● S' + i + ' body text long enough for matching')));
  locStream.push(Object.assign(msg('assistant', '● S49 older tail body streaming onward'), { id: 949 }));
  const rs = s.MuxThreads.reconcileHistory(s50, locStream, { nextId: () => 'n' + Math.random() });
  assert.equal(rs.msgs.length, 50, 'clipped local head with streaming tail keeps server length');
  assert.match(rs.msgs[49].text, /streaming onward/, 'local streaming tail wins over server older tail');
  assert.equal(rs.msgs[49].id, 949);
  assert.equal(rs.orphans.length, 0);
  // Equal normalized text prefers the typed/led message over an unled text fragment.
  const unledSrv = Object.assign(msg('text', 'The alphabet is long enough'), { id: 'u0' });
  const ledLoc = Object.assign(msg('assistant', '● The alphabet is long enough'), { id: 80 });
  const rt = s.MuxThreads.reconcileHistory([unledSrv], [ledLoc], { nextId: () => 'n' + Math.random() });
  assert.equal(rt.msgs[0].role, 'assistant');
  assert.equal(rt.msgs[0].text, '● The alphabet is long enough');
  assert.equal(rt.msgs[0].id, 80);
  const rt2 = s.MuxThreads.reconcileHistory([Object.assign(msg('assistant', '● Equal typed body'), { id: 't0' })], [Object.assign(msg('text', 'Equal typed body'), { id: 81 })], { nextId: () => 'n' + Math.random() });
  assert.equal(rt2.msgs[0].role, 'assistant', 'typed server survives an equal unled local duplicate');
  assert.equal(rt2.msgs[0].id, 81);
});

// HAR-60: the persisted live store for tab-2bf8 showed the SAME screen window appended over and over
// ("● Leaf 21's" ×121, one reply ×131 ...): one torn frame broke the suffix-prefix overlap, after which
// every later frame was appended whole. These cases replay the exact shapes.
const STORE_FRAME = [
  msg('assistant', "● Leaf 21's"),
  msg('thought', '∴ Thinking · ~1 tokens\n\n.'),
  msg('assistant', '● fixed-build simulator run got approved with a real mint (rg-c52e...) and is being verified now. On your side, the plan is still: click Check now on the open waiting page (not reload) and let me know'),
  msg('tool', '⎿ Build76 live simulator join PASSED end-to-end with Leaf137 staged invite (req-ffb617bb43f44ceaef051188, grant rg-c52ee4ecf38f4d794f727ab3f5ea299b): inspect->join->poll approved->verify 5-key wrapper'),
  msg('thought', '∴ Thinking · ~273 tokens\n\nPhone Build76 simulation join PASS! Need report operator; ask 21 finish commit/push and then what? Next: Build 76 TestFlight'),
  msg('thought', '∴ Thinking · ~31 tokens\n\nSimulator fixed-build approved; wait result. Brief operator: phone simulator approved grant; still need your screen. Short'),
];
const clone = (ms) => ms.map(m => ({ ...m }));

test('HAR-60: a repainted window (re-wrapped thought, grown reply) is not appended again', () => {
  const s = harness();
  let out = s.accumulate(clone(STORE_FRAME));
  assert.equal(out.length, 5, 'the 1-token dot thought is dropped; the rest of the frame is recorded once');
  // Frame 2: same window; the thought header wrapped its body inline ("~273 tokens    \nPhone ...").
  // Before HAR-60 the thought canonical keys differed and the whole frame re-appended.
  const frame2 = clone(STORE_FRAME);
  frame2[4] = msg('thought', '∴ Thinking · ~273 tokens    \nPhone Build76 simulation join PASS! Need report operator; ask 21 finish commit/push and then what? Next: Build 76 TestFlight');
  out = s.accumulate(frame2);
  assert.equal(out.length, 5, 'the same window with a re-wrapped thought is not appended again');
  // Frame 3: one reply grows (streaming) - updated in place, nothing repeated.
  const frame3 = clone(frame2);
  frame3[2] = msg('assistant', STORE_FRAME[2].text + ' when you see it.');
  out = s.accumulate(frame3);
  assert.equal(out.length, 5, 'a grown reply updates its slot in place');
  const grown = out.find(m => /fixed-build/.test(m.text));
  assert.match(grown.text, /when you see it./);
});

test('HAR-60: a torn frame does not poison the tail - held pending, discarded when the clean window returns', () => {
  const s = harness();
  s.accumulate(clone(STORE_FRAME));                       // clean window (5 messages after the dot thought)
  const torn = [
    msg('assistant', "●iLeafe21'sour screen. Shorteted. It reaches the"),
    msg('peer', '→ePeer replydfromiLeaf 137: ingest-2ic (of session a78bc2c9-6ade-4d6c-9d80-b1d18c1f6680) (session 7bfdev-69546e3e059c41c99b1034dcb7609014; factr94 R'),
  ];
  let out = s.accumulate(torn);
  assert.equal(out.length, 5, 'a no-overlap torn frame is held pending, not written into the record');
  assert.ok(!out.some(m => /iLeafe21/.test(m.text)), 'the torn frame is not in the recorded history');
  // The next CLEAN frame is the window recorded before: it does not corroborate the pending torn frame,
  // so the pending frame is discarded and the clean window is recorded once (each message once).
  out = s.accumulate(clone(STORE_FRAME));
  assert.equal(out.length, 5, `pending torn frame discarded, clean window recorded once; got ${JSON.stringify(out.map(m => m.text.slice(0, 24)))}`);
  assert.ok(!out.some(m => /iLeafe21/.test(m.text)), 'the torn frame is gone');
  assert.equal(out.filter(m => /Leaf 21/.test(m.text)).length, 1, 'one Leaf bubble, not two');
});

test('HAR-60: a torn pending frame promotes only the independently corroborated slots (R3 Dot)', () => {
  const s = harness();
  const baseline = msg('user', '❯ baseline question');
  let out = s.accumulate([baseline]);
  assert.equal(out.length, 1);
  const intact = msg('assistant', '● Intact message that is long enough to corroborate later by key');
  const garbled = msg('assistant', "●iLeafe21'sour screen. Shorteted.");
  out = s.accumulate([intact, garbled]);   // torn frame with no overlap -> held pending
  assert.equal(out.length, 1, 'a torn frame is pending, nothing recorded');
  out = s.accumulate([intact]);            // next clean frame corroborates ONLY the intact message
  assert.equal(out.length, 2, 'only the corroborated intact message is promoted');
  assert.ok(out.some(m => m.text === intact.text), 'the intact message is recorded');
  assert.ok(!out.some(m => /iLeafe21/.test(m.text)), 'the garbled slot beside it is never promoted');
});

test('HAR-60: a torn frame with a valid overlap never appends its garbled remainder (R3 Dot)', () => {
  const s = harness();
  const base = msg('assistant', '● Valid recorded reply');
  let out = s.accumulate([base]);
  const garbled = msg('assistant', '→ePeer replydfromiLeaf 137: ingest-2ic');
  out = s.accumulate([base, garbled]);     // valid overlap k=1, torn remainder
  assert.equal(out.length, 1, 'the garbled remainder is held pending, not appended');
  assert.ok(!out.some(m => /replydfrom/i.test(m.text)), 'no torn text enters the record');
  out = s.accumulate([base]);              // clean frame returns -> pending discarded
  assert.equal(out.length, 1, 'clean frame discards the pending torn remainder');
  assert.ok(!out.some(m => /replydfrom/i.test(m.text)));
  // The corroborated overlap is still recorded normally when the tail is well formed.
  const next = msg('assistant', '● Next clean reply appended after the recorded one');
  out = s.accumulate([base, next]);
  assert.equal(out.length, 2, 'a clean extension of the overlap appends normally');
});

test('HAR-60: corroboration after a gap never pre-appends pending slots or duplicates the clean window (R4 Dot)', () => {
  const s = harness();
  const A = msg('user', '❯ A question');
  const B = msg('assistant', '● B reply that is substantive enough for a later frame');
  const C = msg('assistant', '● C later reply that the clean window also shows');
  const torn = msg('assistant', "●iLeafe21'sour screen. Shorteted.");
  let out = s.accumulate([A]);
  out = s.accumulate([C, torn]);           // torn frame, no overlap -> pending only
  assert.deepEqual(Array.from(out, m => m.text), [A.text], 'nothing pre-appended while pending');
  out = s.accumulate([A, B, C]);           // clean window overlaps the ORIGINAL record at A
  assert.deepEqual(Array.from(out, m => m.text), [A.text, B.text, C.text],
    'the clean window aligns at A and appends B,C once (no duplicate C, no destroyed overlap)');
  assert.ok(!out.some(m => /iLeafe21/.test(m.text)), 'the torn slot never enters the record');
});

test('HAR-60: a well-formed emoji-led thought (💭 surrogate pair) is not mistaken for torn text (R4 Dot)', () => {
  const s = harness();
  const out = s.accumulate([msg('thought', '💭 Thinking · ~5 tokens\n\nA real reasoning body that must be recorded')]);
  assert.equal(out.length, 1, 'an emoji-led thought is recorded normally');
  assert.match(out[0].text, /A real reasoning body/);
  const out2 = s.accumulate([msg('thought', '💭 Thinking · ~6 tokens\n\nA real reasoning body that must be recorded and continues further')]);
  assert.equal(out2.length, 1, 'a grown emoji-led thought updates in place');
  assert.match(out2[0].text, /continues further/);
});

test('HAR-60: stopping at the first torn slot keeps out gap-free so the next clean frame overlaps (R4 Gemini)', () => {
  const s = harness();
  const base = msg('assistant', '● Base recorded reply line');
  const garbled = msg('assistant', "●iLeafe21'sour screen. Shorteted.");
  const after = msg('assistant', '● Later clean message after the garbled slot');
  const fixed = msg('assistant', '● Corrected middle message in the clean frame');
  let out = s.accumulate([base]);
  out = s.accumulate([base, garbled, after]);   // overlap on base, torn in the remainder
  assert.deepEqual(Array.from(out, m => m.text), [base.text],
    'appending stops at the torn slot (no gap: "after" is not committed past it)');
  out = s.accumulate([base, fixed, after]);     // next clean frame overlaps base and appends in order
  assert.deepEqual(Array.from(out, m => m.text), [base.text, fixed.text, after.text],
    'the clean frame aligns on base and appends the middle and tail exactly once');
  // Same on the R === 0 baseline: a torn slot mid-baseline stops the baseline there.
  const s2 = harness();
  const c1 = msg('assistant', '● First clean baseline message');
  const c3 = msg('assistant', '● Third clean baseline message');
  let o2 = s2.accumulate([c1, garbled, c3]);
  assert.deepEqual(Array.from(o2, m => m.text), [c1.text], 'baseline stops before the torn slot');
  const c2 = msg('assistant', '● Second clean baseline message');
  o2 = s2.accumulate([c1, c2, c3]);
  assert.deepEqual(Array.from(o2, m => m.text), [c1.text, c2.text, c3.text],
    'the next clean baseline frame aligns on c1 and appends c2, c3 once');
});

test('HAR-60: header-only thought captured at the tail does not poison alignment (AGY P1a)', () => {
  const s = harness();
  const A = msg('assistant', '● First reply recorded before the thinking header');
  // (a) tiny-token header-only thought at the tail, then the dot-tick frame (tick dropped)
  let out = s.accumulate([A, msg('thought', '∴ Thinking · ~1 tokens')]);
  assert.equal(out.length, 2, 'header-only thought is recorded from the live frame');
  out = s.accumulate([A, msg('thought', '∴ Thinking · ~1 tokens\n\n.')]);
  assert.deepEqual(Array.from(out, m => m.text), [A.text],
    'the dot-tick frame drops the transient header and leaves ONE clean reply (no whole-screen re-append)');
  out = s.accumulate([A, msg('thought', '∴ Thinking · ~1 tokens\n\n.')]);
  assert.deepEqual(Array.from(out, m => m.text), [A.text], 'repeat of the tick frame still yields one clean reply');
  // (b) "∴ Thinking…" header-only at the tail, then its body paints
  const s2 = harness();
  out = s2.accumulate([A, msg('thought', '∴ Thinking…')]);
  assert.equal(out.length, 2);
  out = s2.accumulate([A, msg('thought', '∴ Thinking…\n\nReport body here')]);
  assert.deepEqual(Array.from(out, m => m.text), [A.text, '∴ Thinking…\n\nReport body here'],
    'the body replaces the transient header and the reply appears once');
  // (c) header-only at the tail, then a clean next screen that no longer carries it
  const s3 = harness();
  const B = msg('assistant', '● Second reply after the header disappeared');
  out = s3.accumulate([A, msg('thought', '∴ Thinking · ~1 tokens')]);
  out = s3.accumulate([A, B]);
  assert.deepEqual(Array.from(out, m => m.text), [A.text, B.text],
    'the clean next screen aligns at A and appends only B (no duplicate whole-screen append)');
  // (d) unchanged repaint of the same header-only tail stays stable (no duplicate)
  const s4 = harness();
  out = s4.accumulate([A, msg('thought', '∴ Thinking · ~1 tokens')]);
  out = s4.accumulate([A, msg('thought', '∴ Thinking · ~1 tokens')]);
  assert.equal(out.length, 2, 'an unchanged header-only repaint adds nothing');
});

test('HAR-60: bullet-led thought headers strip like ∴/💭 forms (AGY P1b)', () => {
  const s = harness();
  const T = s.MuxThreads;
  const k = (role, text) => T.canonicalKey({ role, text });
  assert.equal(k('thought', '● Thinking…'), k('thought', '∴ Thinking…'),
    '● Thinking… keys like ∴ Thinking…');
  assert.equal(k('thought', '● Thinking · ~5 tokens'), k('thought', '∴ Thinking…'),
    '● Thinking · ~N tokens keeps one header key');
  assert.equal(k('thought', '● Thought for 3s'), k('thought', '∴ Thought for 5s'),
    '● Thought for 3s keys like the ∴ form');
  assert.equal(k('thought', '⏺ Reasoning: the same body'), k('thought', '∴ Reasoning: the same body'),
    '⏺ Reasoning: strips its header like the ∴ form');
  assert.equal(k('thought', '○ Thought for 1m 23s'), k('thought', '∴ Thought for 5s'));
  assert.equal(k('thought', '● Thinking · ~2 tokens\n\nThe real body'), k('thought', '∴ Thinking · ~2 tokens\n\nThe real body'),
    'bullet-led thought body keys identically across ticks');
  // Inline body after a bullet-led header keeps its content (not mistaken for a header-only tick).
  assert.equal(T.canonicalKey({ role: 'thought', text: '● Thinking · ~2 tokens 1. Check the value' }),
    T.canonicalKey({ role: 'thought', text: '● Thinking · ~2 tokens\n\n1. Check the value' }));
  // Segmenter classifies the bullet-led header as a thought and merge updates it in place across ticks.
  const first = T.segment([row('● Thinking · ~1 tokens', false, 0), row('⏺ Reasoning:', false, 1)]);
  assert.equal(first.filter(m => m.role === 'thought').length, 2, 'bullet-led thought headers classify as thoughts');
  let out = s.accumulate([msg('thought', '● Thinking · ~1 tokens')]);
  out = s.accumulate([msg('thought', '● Thinking · ~1 tokens\n\nReal reasoning body')]);
  assert.equal(out.length, 1, 'a bullet-led thought grows in place from header-only to body');
  assert.match(out[0].text, /Real reasoning body/);
});

test('HAR-60: joinAssistantFragments never joins a torn continuation (AGY P2)', () => {
  const s = harness();
  const T = s.MuxThreads;
  const msgs = T.segment([
    row('● Clean fragment reply', false, 0),
    row('∴ Thinking · ~1 tokens', false, 1),
    row('  .', false, 2),
    row("●iLeafe21'sour screen. Shorteted. It reaches the", false, 3),
  ]);
  assert.equal(msgs.filter(m => m.role === 'assistant').length, 2,
    'the torn continuation is not joined into the clean fragment');
  assert.ok(msgs.some(m => /iLeafe21/.test(m.text) && m.role === 'assistant'), 'the torn row stays a separate (torn) assistant message');
  // Accumulation must not commit the torn continuation into the record.
  const out = s.accumulate(msgs);
  assert.ok(!out.some(m => /iLeafe21/.test(m.text)), 'torn continuation never enters the record');
  assert.ok(out.some(m => /Clean fragment reply/.test(m.text)), 'the clean fragment is recorded');
  // A clean continuation after a tick still joins normally.
  const joined = T.segment([
    row('● Clean fragment reply', false, 0),
    row('∴ Thinking · ~1 tokens', false, 1),
    row('  .', false, 2),
    row('● clean continuation is joined', false, 3),
  ]);
  assert.equal(joined.filter(m => m.role === 'assistant').length, 1, 'clean continuation still joins');
});

test('HAR-60: trailing collapsed thoughts are preserved on unrelated/older frames (R6 Dot P1)', () => {
  const s = harness();
  const A = msg('user', '❯ A question');
  const B = msg('assistant', '● B reply');
  // Recorded, then an OLDER scroll-back frame arrives: the substantive collapsed thought must survive.
  for (const hdr of ['∴ Thinking · ~273 tokens', '∴ Thinking…', '● Thought for 3s']) {
    const s2 = harness();
    let out = s2.accumulate([A, B, msg('thought', hdr)]);
    assert.equal(out.length, 3, `recorded with ${hdr}`);
    assert.ok(out.some(m => m.role === 'thought'), 'the collapsed thought is recorded');
    out = s2.accumulate([A]);   // scroll-back to an older window
    assert.deepEqual(Array.from(out, m => m.text), [A.text, B.text, hdr],
      `an older scroll-back frame never deletes the trailing collapsed thought (${hdr})`);
  }
  // An unrelated frame also leaves the collapsed thought alone.
  const s3 = harness();
  s3.accumulate([A, B, msg('thought', '∴ Thinking · ~273 tokens')]);
  const unrelated = s3.accumulate([msg('user', '❯ Unrelated newer question'), msg('assistant', '● Unrelated reply')]);
  assert.ok(unrelated.some(m => /Thinking · ~273 tokens/.test(m.text)), 'an unrelated frame keeps the collapsed thought');
  // A PROVIDED-LATER body still replaces the transient header in place.
  const s4 = harness();
  s4.accumulate([A, B, msg('thought', '∴ Thinking…')]);
  const grown = s4.accumulate([A, B, msg('thought', '∴ Thinking…\n\nThe real body paints now')]);
  assert.equal(grown.length, 3, 'the body replaces the header in place');
  assert.match(grown[2].text, /The real body paints now/);
});

test('HAR-60: tail header-only thoughts survive torn frames, scroll-backs and screen advances (R6 Gemini)', () => {
  const A = msg('user', '❯ A question');
  const B = msg('assistant', '● B reply');
  const tornRow = msg('assistant', "●iLeafe21'sour screen. Shorteted.");
  for (const hdr of ['∴ Thought for 12s', '∴ Thinking · ~273 tokens', '∴ Thinking · 273 tokens', '∴ Reasoning:']) {
    const s1 = harness();
    let out = s1.accumulate([A, msg('thought', hdr)]);
    out = s1.accumulate([tornRow]);
    assert.deepEqual(Array.from(out, m => m.text), [A.text, hdr], `a torn frame never deletes the tail thought (${hdr})`);
    const X = msg('user', '❯ X question');
    const Y = msg('assistant', '● Y reply');
    const s2 = harness();
    out = s2.accumulate([X, Y, A, msg('thought', hdr)]);
    out = s2.accumulate([X, Y]);
    assert.deepEqual(Array.from(out, m => m.text), [X.text, Y.text, A.text, hdr],
      `a scroll-back to an older window never deletes the tail thought (${hdr})`);
    const s3 = harness();
    out = s3.accumulate([A, msg('thought', hdr)]);
    out = s3.accumulate([msg('user', '❯ Entirely new screen question'), msg('assistant', '● Entirely new screen reply')]);
    assert.ok(out.some(m => m.text === hdr), `an unrelated screen advance keeps the settled thought (${hdr})`);
  }
  // An active transient header is also never stripped by a torn frame (fallback requires a clean frame).
  const s4 = harness();
  let o4 = s4.accumulate([A, msg('thought', '∴ Thinking…')]);
  o4 = s4.accumulate([tornRow]);
  assert.deepEqual(Array.from(o4, m => m.text), [A.text, '∴ Thinking…'], 'a torn frame never strips the transient tail header');
  assert.ok(!o4.some(m => /iLeafe21/.test(m.text)), 'the torn frame is not recorded');
  // A clean unrelated older frame preserves it too (no alignment -> no trim).
  o4 = s4.accumulate([A]);
  assert.deepEqual(Array.from(o4, m => m.text), [A.text], 'a clean frame aligned at A drops the transient header and yields one clean reply');
});

test('HAR-60: transient-header fallback delegates to the full matcher (Pass 2 + Pass 1b evidence) (R8 Gemini)', () => {
  // (a) Pass 2: the top of A scrolls off (clipped leading fragment) on the same frame the tick T
  // disappears and a new reply D paints. The fallback must align cand via Pass 2, not Pass 1 only.
  const s = harness();
  const A = msg('assistant', '● First answer line about the release\nSecond answer line about the release build');
  const B = msg('user', '❯ B follow-up question');
  const C = msg('assistant', '● C answer that is comfortably longer than twenty four chars');
  const T = msg('thought', '∴ Thinking · ~1 tokens');
  let out = s.accumulate([A, B, C, T]);
  assert.equal(out.length, 4);
  const clippedA = { role: 'text', lead: '', kind: 'text', clipped: true, text: '2 earlier lines hidden Second answer line about the release build' };
  const D = msg('assistant', '● D new reply painted at the bottom after the tick vanished');
  out = s.accumulate([clippedA, B, C, D]);
  assert.deepEqual(Array.from(out, m => m.text), [A.text, B.text, C.text, D.text],
    'clipped leading fragment aligns via Pass 2: tick dropped, B/C not duplicated, D appended once');
  // (b) Pass 1b: an interior >=24-char message grows on the same frame the transient tick disappears
  // and a new tail message follows.
  const s2 = harness();
  const Q = msg('user', '❯ question before the grown answer');
  const Cg = msg('assistant', '● C answer that is comfortably longer');
  let o2 = s2.accumulate([Q, Cg, T]);
  assert.equal(o2.length, 3);
  const Cg2 = msg('assistant', '● C answer that is comfortably longer than twenty four chars');
  const E = msg('assistant', '● E new tail reply after the grown answer');
  o2 = s2.accumulate([Q, Cg2, E]);
  assert.deepEqual(Array.from(o2, m => m.text), [Q.text, Cg2.text, E.text],
    'interior growth + new tail aligns via Pass 1b: tick dropped, grown answer updated in place, E appended');
  // The settle-preservation invariants still hold: a scroll-back does not align cand and keeps the tick.
  const s3 = harness();
  let o3 = s3.accumulate([A, B, C, T]);
  o3 = s3.accumulate([A]);   // older window; Pass 2/1b do not apply, cand does not align
  assert.deepEqual(Array.from(o3, m => m.text), [A.text, B.text, C.text, T.text],
    'a scroll-back keeps the recorded transient tick and the rest of history');
});

test('HAR-60: genuinely different short assistant messages stay separate turns', () => {
  const s = harness();
  s.accumulate([msg('assistant', '● Approval')]);
  let out = s.accumulate([msg('assistant', '● Approval'), msg('assistant', '● Phone')]);
  assert.deepEqual(Array.from(out, m => m.text), ['● Approval', '● Phone'],
    'two distinct short turns are both kept');
  // "● Leaf" and "● Leaf 21's" share an opening shorter than the 24-char proof floor: never fused.
  s.accumulate([msg('user', 'x')]);
  out = s.accumulate([msg('user', 'x'), msg('assistant', "● Leaf 21's")]);
  const before = out.slice();
  out = s.accumulate([msg('user', 'x'), msg('assistant', '● Leaf 21\'s'), msg('assistant', '● Leaf')]);
  assert.equal(out.filter(m => /Leaf/.test(m.text)).length, 2, 'a short fragment is not merged into a longer message');
  assert.ok(out.length >= before.length);
});

test('HAR-60: repairHistory joins fragments and drops ticks but never deletes recorded turns', () => {
  const s = harness();
  const polluted = [];
  for (let i = 0; i < 20; i++) polluted.push(...clone(STORE_FRAME));
  // NO content-based dedupe: 20 frames of 5 entries become 20 × 4 = 80 messages (each frame's dot tick
  // dropped and its split Leaf reply joined once). Repetition alone is ambiguous, never deleted.
  const out = s.MuxThreads.repairHistory(polluted);
  assert.equal(out.length, 80, `each frame cleaned, none deleted; got ${out.length}`);
  assert.equal(out.filter(m => /Leaf 21/.test(m.text)).length, 20, 'every recorded Leaf reply is kept');
  assert.match(out[0].text, /^● Leaf 21's fixed-build simulator run got approved/,
    'the fragment and its continuation are one reply again after repair');
  const twoShort = s.MuxThreads.repairHistory([msg('assistant', '● Approval'), msg('assistant', '● Phone')]);
  assert.equal(twoShort.length, 2, 'genuinely distinct short assistant messages stay separate');
});

test('HAR-60: repairHistory preserves legitimate repeated single turns (no key-membership deletion)', () => {
  const s = harness();
  const out = s.MuxThreads.repairHistory([
    msg('user', '❯ Continue'), msg('assistant', '● A message one'),
    msg('user', '❯ Continue'), msg('assistant', '● B message two'),
  ]);
  assert.equal(out.length, 4, 'User Continue -> A -> User Continue -> B keeps both Continue turns');
  const yes = s.MuxThreads.repairHistory([
    msg('user', '❯ yes'), msg('assistant', '● ok'), msg('user', '❯ yes'), msg('assistant', '● done later'),
  ]);
  assert.equal(yes.length, 4, 'repeated short user confirmations are preserved');
  const tools = s.MuxThreads.repairHistory([
    msg('tool', '⎿  $ npm test\nPASS'), msg('tool', '⎿  $ git status\nclean'),
    msg('tool', '⎿  $ npm test\nPASS'), msg('tool', '⎿  $ git status\nmodified'),
  ]);
  assert.equal(tools.length, 4, 'a repeated tool command with different surrounding output is not frame pollution');
  const pairs = s.MuxThreads.repairHistory([msg('assistant', '● Approval'), msg('assistant', '● Phone')]);
  assert.equal(pairs.length, 2);
  // ANY repeated turn/exchange is ambiguous by content alone and is preserved, however many times
  // (Dot R3: four genuine Continue -> OK exchanges must not collapse, and chronology is never reordered).
  const exchange = [msg('user', '❯ Continue'), msg('assistant', '● OK')];
  for (const n of [2, 3, 4, 6]) {
    const rep = [];
    for (let i = 0; i < n; i++) rep.push(msg('user', '❯ Continue'), msg('assistant', '● OK'));
    const outRep = s.MuxThreads.repairHistory(rep);
    assert.equal(outRep.length, n * 2, `Continue -> OK repeated ${n}x keeps every turn in order`);
    assert.deepEqual(Array.from(outRep, m => m.text), rep.map(m => m.text));
  }
  const window4 = [];
  for (let i = 0; i < 4; i++) window4.push(msg('user', '❯ A'), msg('assistant', '● B'), msg('tool', '⎿  C'));
  assert.equal(s.MuxThreads.repairHistory(window4).length, 12, 'a repeated 3-message window keeps every turn');
});

// HAR-60: live rows captured from tab-2bf8 (209x51) while the agent streamed. The TUI splits ONE
// assistant reply into separate "● ..." text blocks around its presentation-only thinking tick:
//   row 35 "● v1.4" / row 37 "∴ Thinking · ~1 tokens" / row 40 "  ." / row 41 "● consolidated spec ..."
// which rendered as a bare "v1.4"/"Leaf" bubble plus a Thinking group. These are the exact row shapes.
const row = (text, wrapped = false, i = 0) => ({ i, text, wrapped });
test('HAR-60: segmenter joins an assistant reply split around a tiny thinking tick (live rows)', () => {
  const s = harness();
  const T = s.MuxThreads;
  const rows = [
    row('● The fresh', false, 2),
    row('', false, 3),
    row('∴ Thinking · ~1 tokens', true, 4),
    row('', false, 5),
    row('  .', false, 6),
    row('', false, 7),
    row('● Orange review (morihitorii /u/1, Neon High) returned BLOCKER. The review found real issues in the spec:', true, 8),
    row('  - 4 blockers: personal USK derivation/Freenet base64 not normative.', true, 10),
  ];
  const msgs = T.segment(rows);
  assert.equal(msgs.length, 1, `one joined assistant message, got ${JSON.stringify(Array.from(msgs, m => m.role + ':' + m.text.slice(0, 30)))}`);
  assert.equal(msgs[0].role, 'assistant');
  assert.match(msgs[0].text, /^● The fresh Orange review \(morihitorii \/u\/1, Neon High\) returned BLOCKER/);
  assert.match(msgs[0].text, /4 blockers: personal USK derivation/, 'the continuation body survives the join');

  const second = T.segment([
    row('● v1.4', false, 35),
    row('', false, 36),
    row('∴ Thinking · ~1 tokens', false, 37),
    row('', false, 38),
    row('  .', false, 39),
    row('', false, 40),
    row('● consolidated spec is in place (version-history header + precedence header lines 3-4).', false, 41),
    row('  Vectors are regenerating.', false, 42),
  ]);
  assert.equal(second.length, 1);
  assert.match(second[0].text, /^● v1\.4 consolidated spec is in place/);
  assert.match(second[0].text, /Vectors are regenerating\./);

  // Exact store-row shape: the "Leaf 21's" fragment + the 1-token tick + the continuation reply.
  const third = T.segment([
    row("● Leaf 21's", false, 0),
    row('', false, 1),
    row('∴ Thinking · ~1 tokens', false, 2),
    row('', false, 3),
    row('  .', false, 4),
    row('', false, 5),
    row('● fixed-build simulator run got approved with a real mint and is being verified now.', false, 6),
  ]);
  assert.equal(third.length, 1);
  assert.match(third[0].text, /^● Leaf 21's fixed-build simulator run got approved/);

  // The joined frame then accumulates cleanly on every repaint (nothing torn or repeated).
  let out = s.accumulate(T.segment(rows));
  out = s.accumulate(T.segment(rows));
  assert.equal(out.length, 1, 'a repaint of the joined frame does not append it again');
});

test('HAR-60: genuinely distinct short assistant messages and non-dot thoughts are not joined', () => {
  const s = harness();
  const T = s.MuxThreads;
  // Plain neighbours with NO thinking tick between them are two real turns, never one split reply.
  const two = T.segment([row('● Approval', false, 0), row('● Phone', false, 1)]);
  assert.deepEqual(Array.from(two, m => m.text), ['● Approval', '● Phone']);
  const two1 = T.segment([row('● Phone', false, 0), row('● Build 76 just passed its live simulator join.', false, 1)]);
  assert.equal(two1.length, 2, 'a truthful "Phone" then "Build 76 ..." pair stays two messages');
  // Any real words in the thought are reasoning, however short: never bridge them or drop them.
  const words = T.segment([
    row('● Leaf', false, 0),
    row('∴ Thinking · ~4 tokens', false, 1),
    row('  Do not deploy', false, 2),
    row('● is confirmed server-side.', false, 3),
  ]);
  assert.equal(words.filter(m => m.role === 'thought').length, 1, 'the short real thought is preserved');
  assert.match(words.find(m => m.role === 'thought').text, /Do not deploy/);
  assert.equal(words.filter(m => m.role === 'assistant').length, 2, 'a non-dot thought does not join two replies');
  // A substantively large thought between two assistant messages is real reasoning: never bridge it.
  const substantial = T.segment([
    row('● Leaf', false, 0),
    row('∴ Thinking · ~273 tokens', false, 1),
    row('', false, 2),
    row('  Phone Build76 simulation join PASS! Need report operator; ask 21 finish commit/push and then what? Next: Build 76 TestFlight', false, 3),
    row('● Something else entirely', false, 4),
  ]);
  assert.equal(substantial.filter(m => m.role === 'thought').length, 1, 'the real thought stays');
  assert.equal(substantial.filter(m => m.role === 'assistant').length, 2, 'a substantive thought does not join two replies');
  // A tool message blocks the join even around a tiny tick.
  const withTool = T.segment([
    row('● Approval', false, 0),
    row('∴ Thinking · ~1 tokens', false, 1),
    row('  .', false, 2),
    row('⎿  $ npm test', false, 3),
    row('● is confirmed server-side.', false, 4),
  ]);
  assert.equal(withTool.filter(m => m.role === 'assistant').length, 2, 'a tool between fragments blocks the join');
  assert.equal(withTool.filter(m => m.role === 'tool').length, 1);
});

test('HAR-60: thoughtBody unifies header forms and never turns a header-only thought into a body', () => {
  const s = harness();
  const T = s.MuxThreads;
  const k = (role, text) => T.canonicalKey({ role, text });
  assert.equal(k('thought', '∴ Thinking…'), k('thought', '∴ Thinking · ~5 tokens'),
    'header-only forms (no metrics yet vs metrics) share one header key');
  assert.equal(k('thought', '∴ Thinking…\n\nBody text here'), k('thought', '∴ Thinking · ~5 tokens\n\nBody text here'),
    'the same thought body keys identically before and after metrics appear');
  assert.equal(k('thought', '∴ Thought for 3s'), k('thought', '∴ Thought for 5s'));
  assert.equal(k('thought', '∴ Thought for 1m 23s'), k('thought', '∴ Thought for 5s'), 'multi-unit durations strip whole');
  assert.equal(k('thought', '∴ Thinking · ~2 tokens  1. Check the value'),
    k('thought', '∴ Thinking · ~2 tokens\n\n1. Check the value'), 'an inline numeric body keeps its "1."');
  // "∴ Thinking…\n\n." is the tick and must be dropped, not recorded as a body.
  const r = s.MuxThreads.mergeHistory([], [{ role: 'thought', text: '∴ Thinking…\n\n.' }], { keep: 2000, keepChars: 1000000, nextId: () => 't' });
  assert.equal(r.msgs.length, 0, 'a dot tick under the no-metrics header is still dropped');
  // Header-only thoughts: ONLY tiny-token ticks may bridge a fragment join. "Thought for 3s", "Thinking…"
  // and high-token collapsed headers are real thoughts: preserved and blocking.
  const hf = T.segment([
    row('● Reply 1', false, 0),
    row('∴ Thought for 12s', false, 1),
    row('● Reply 2', false, 2),
  ]);
  assert.equal(hf.filter(m => m.role === 'thought').length, 1, 'a collapsed "Thought for 12s" is preserved');
  assert.equal(hf.filter(m => m.role === 'assistant').length, 2, 'a collapsed thought blocks the fragment join');
  const hiTok = T.segment([
    row('● Reply 1', false, 0),
    row('∴ Thinking · ~273 tokens', false, 1),
    row('● Reply 2', false, 2),
  ]);
  assert.equal(hiTok.filter(m => m.role === 'thought').length, 1, 'a collapsed high-token Thinking header stays');
  assert.equal(hiTok.filter(m => m.role === 'assistant').length, 2, 'a high-token collapsed header blocks the join');
  const plainHdr = T.segment([row('● Reply 1', false, 0), row('∴ Thinking…', false, 1), row('● Reply 2', false, 2)]);
  assert.equal(plainHdr.filter(m => m.role === 'thought').length, 1, 'header-only "Thinking…" is preserved');
  assert.equal(plainHdr.filter(m => m.role === 'assistant').length, 2, 'header-only "Thinking…" blocks the join');
  const tinyHdr = T.segment([
    row('● Reply 1', false, 0),
    row('∴ Thinking · ~1 tokens', false, 1),
    row('● Reply 2', false, 2),
  ]);
  assert.equal(tinyHdr.filter(m => m.role === 'assistant').length, 1, 'a header-only tiny-token tick is ephemeral and joins');
});

test('HAR-60: a clean-history older window and a scroll-back never truncate real history', () => {
  const s = harness();
  const A = msg('user', '❯ A question'); const B = msg('assistant', '● B answer');
  const C = msg('user', '❯ C question'); const D = msg('assistant', '● D answer');
  let out = s.accumulate([A, B, C, D]);
  assert.equal(out.length, 4);
  // The viewport scrolls up to the older [A, B] window: it is already recorded in order, so it is a no-op.
  out = s.accumulate([A, B]);
  assert.deepEqual(Array.from(out, m => m.text), [A.text, B.text, C.text, D.text],
    'a clean scrolled-back older window must not delete the newer recorded turns');
  // A well-formed new screen with no overlap is appended as recorded history, and a later scroll-back to
  // the older [A,B] window must NOT delete it (Dot counterexample [A,B] -> [C,D] -> [A,B]).
  const U1 = msg('assistant', '● Unmatched frame text one');
  const U2 = msg('assistant', '● Unmatched frame text two');
  out = s.accumulate([U1, U2]);
  assert.equal(out.length, 6, 'a well-formed unmatched new screen is recorded whole');
  out = s.accumulate([A, B]);
  assert.deepEqual(Array.from(out, m => m.text), [A.text, B.text, C.text, D.text, U1.text, U2.text],
    'a scroll-back to an older window never deletes recorded history');
  assert.ok(out.some(m => /Unmatched frame text two/.test(m.text)), 'the recorded new screen is retained');
});

test('HAR-60: two short unrelated prefix pairs do not trigger a rewind', () => {
  const s = harness();
  const A = msg('assistant', '● Leaf'); const B = msg('assistant', '● Phone');
  let out = s.accumulate([A, B]);            // verified baseline
  out = s.accumulate([msg('assistant', '● Interleaved unmatched frame')]);
  assert.equal(out.length, 3);
  // Live carries short prefixes of A and B (a 4-char prefix match is only valid for the true live tail):
  // the interior slot must not match "● Leaf" -> "● Leaf 21's ..." and rewrite the recorded pair.
  const longA = msg('assistant', "● Leaf 21's report is long enough to be a different message");
  const longB = msg('assistant', '● Phone Build 76 is a different second message');
  out = s.accumulate([longA, longB]);
  assert.equal(out.length, 5, 'the recorded pair and unmatched turn are kept; the new frame appends');
  assert.ok(out.some(m => m.text === '● Leaf'), 'the recorded "● Leaf" turn is not rewritten');
  assert.ok(out.some(m => /Interleaved unmatched frame/.test(m.text)), 'the earlier turn is kept');
  assert.equal(out.filter(m => m.text === longA.text).length, 1, 'the new frame appended exactly once');
});

test('HAR-60: reconcileHistory joins pre-HAR-60 local fragments before aligning with the repaired server', () => {
  const s = harness();
  const serverMsg = Object.assign(msg('assistant', "● Leaf 21's fixed-build simulator run got approved with a real mint and is being verified now."), { id: 's0' });
  const localRaw = [
    Object.assign(msg('assistant', "● Leaf 21's"), { id: 10 }),
    Object.assign(msg('thought', '∴ Thinking · ~1 tokens\n\n.'), { id: 11 }),
    Object.assign(msg('assistant', '● fixed-build simulator run got approved with a real mint and is being verified now.'), { id: 12 }),
    Object.assign(msg('user', '❯ next'), { id: 13 }),
  ];
  const r = s.MuxThreads.reconcileHistory([serverMsg], localRaw, { nextId: () => 'n' + Math.random() });
  assert.equal(r.msgs.length, 2, 'local fragment pair is joined before alignment, so it matches the server reply');
  assert.equal(r.msgs[0].role, 'assistant');
  assert.match(r.msgs[0].text, /^● Leaf 21's fixed-build simulator run got approved/);
  assert.equal(r.orphans.length, 0, 'no spurious orphans from an unjoined local fragment');
  assert.equal(r.msgs[1].text, '❯ next');
});
