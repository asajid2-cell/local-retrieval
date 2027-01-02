// Lever 6: the relay's screen model, driven end to end.
//
// Reattach used to ship CLEAR_SCREEN + up to 800KB of muxd's byte ring for the viewer's xterm to
// re-parse into a screen that is only a few KB of cells. The relay now keeps that screen instead: one
// headless xterm per session, fed the same bytes, serialized on attach. The claim to prove is not
// "fewer bytes" on its own — it is that the few bytes RENDER THE SAME SCREEN. So this suite does the
// honest round trip: feed a stream to the model, take its snapshot, replay the snapshot into a fresh
// headless terminal, and require the resulting screen to equal the one a full byte replay produces.
//
// The candidate was already chosen by measurement, not taste: muxd/spike/vt-fidelity scored pyte NO-GO
// (99.35% cells, 0.37MB/s) and xterm-headless GO (100% cells, 71MB/s). This suite holds xterm-headless
// to the part that matters here — a snapshot that reconstitutes the screen.
const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { once } = require('node:events');

const screenModel = require('../screen-model');
const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');
const { RelayHarness, waitFor, waitForWsText } = require('./harness');

const COLS = 80;
const ROWS = 24;

// Render a byte stream through a fresh headless terminal and return its visible rows as text. This is
// the viewer's own rendering path, so comparing two of these compares what a person would see.
async function render(bytes) {
  const term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true, scrollback: 1000 });
  await new Promise(resolve => term.write(bytes, resolve));
  const rows = [];
  const buf = term.buffer.active;
  for (let y = 0; y < ROWS; y++) {
    const line = buf.getLine(buf.baseY + y);
    rows.push(line ? line.translateToString(true) : '');
  }
  const cursor = { x: term.buffer.active.cursorX, y: term.buffer.active.cursorY };
  term.dispose();
  return { rows, cursor };
}

const ESC = '\x1b';

// xterm-headless parses asynchronously (its write loop schedules on a timer); the relay's feeds and
// snapshots land many turns apart, but a synchronous test must yield for the model to finish before it
// will serialize. A macrotask hop past the parser's own timer is what settles it.
const flushTurn = () => new Promise(resolve => setTimeout(resolve, 20));

// Seed from "the session's start" the way the relay does with muxd's ring, and resolve when the parser
// has consumed it. A model is COLD - and refuses to serialize - until this has happened.
const seedAsync = (name, cols, rows, bytes) => new Promise(resolve => {
  const status = screenModel.seed(name, cols, rows, bytes, ok => resolve(ok));
  if (status !== 'seeding') resolve(status === 'warm');
});

test('a snapshot of a fed stream re-renders the same screen as the full byte replay', async () => {
  assert.equal(screenModel.available(), true, 'xterm-headless must be installed for this lever to run');
  // A stream with the things a real screen has: plain lines, colour, a cursor move, a partial line.
  const stream =
    `${ESC}[32mgreen line${ESC}[0m\r\n` +
    `plain line two\r\n` +
    `${ESC}[1;31mBOLD RED${ESC}[0m\r\n` +
    `cursor will sit here: ` +
    `no-newline-tail`;
  const bytes = Buffer.from(stream, 'utf8');

  const full = await render(bytes);                         // what a viewer fed the stream shows
  assert.equal(await seedAsync('sm-render', COLS, ROWS, bytes), true, 'the ring seeds the model');
  const snap = screenModel.snapshot('sm-render', COLS, ROWS);
  assert.ok(snap, 'a fed, correctly-sized model must produce a snapshot');
  const fromSnap = await render(Buffer.from(snap, 'utf8')); // what the NEW path shows

  assert.deepEqual(fromSnap.rows, full.rows, 'the serialized screen must render identically to the replay');
  assert.deepEqual(fromSnap.cursor, full.cursor, 'the cursor must land in the same cell');
  screenModel.dispose('sm-render');
});

test('the snapshot is a bounded screen plus real history, not a copy of the byte log', async () => {
  // 4000 lines of scrollback: the byte log is large, the screen it leaves is 24 rows.
  let stream = '';
  for (let i = 0; i < 4000; i++) stream += `${ESC}[36mline ${String(i).padStart(5, '0')}${ESC}[0m\r\n`;
  stream += `the only line that stays on screen`;
  const bytes = Buffer.from(stream, 'utf8');

  await seedAsync('sm-size', COLS, ROWS, bytes);
  const snap = screenModel.snapshot('sm-size', COLS, ROWS);
  assert.ok(snap);
  // The payload is bounded in BYTES, and that bound is what decides whether a warm attach is faster than
  // the replay it replaces: ~1/5 of the 800 KB replay budget, not an arbitrary line count.
  assert.ok(Buffer.byteLength(snap) <= 128 * 1024,
    `the snapshot must stay inside its byte budget, got ${Buffer.byteLength(snap)} bytes`);
  assert.ok(Buffer.byteLength(snap) < bytes.length,
    `the snapshot (${Buffer.byteLength(snap)}) must be smaller than the byte log (${bytes.length})`);
  // And it carries real history, which is the point of the depth: the phone's conversation view renders
  // the buffer, so a snapshot holding only the visible screen is "a couple of events back".
  assert.match(Buffer.from(snap, 'utf8').toString('latin1'), /line 0*\d{3}/,
    'the snapshot must reach back thousands of lines, not only the visible screen');

  // And it still shows the right final line.
  const model = await render(Buffer.from(snap, 'utf8'));
  assert.ok(model.rows.some(r => r.includes('the only line that stays on screen')),
    'the snapshot must contain the current screen content');
  screenModel.dispose('sm-size');
});

test('a model at the wrong geometry refuses to serialize instead of lying', async () => {
  assert.equal(await seedAsync('sm-geom', 100, 30, Buffer.from('hello', 'utf8')), true);
  assert.ok(screenModel.snapshot('sm-geom', 100, 30), 'the matching geometry serializes');
  assert.equal(screenModel.snapshot('sm-geom', 80, 24), null,
    'a request at a different geometry is refused - the caller serves a defined banner instead');
  screenModel.dispose('sm-geom');
});

test('an unseeded model is cold: bytes alone are a suffix, not a screen', async () => {
  assert.equal(screenModel.snapshot('sm-never', COLS, ROWS), null, 'a session with no bytes has no screen to serve');
  assert.equal(screenModel.feed('sm-cold', COLS, ROWS, Buffer.from('mid-stream bytes', 'utf8')), true,
    'live bytes are accepted by a cold model');
  await flushTurn();
  assert.equal(screenModel.snapshot('sm-cold', COLS, ROWS), null,
    'but they begin mid-stream, so the model must not serve them as a screen');
  screenModel.dispose('sm-cold');
  assert.equal(screenModel.snapshot('sm-empty', COLS, ROWS), null, 'a disposed model has nothing to serve');
});

test('seeding a cold-but-non-empty model replaces the suffix instead of appending to it', async () => {
  screenModel.feed('sm-suffix', COLS, ROWS, Buffer.from('MIDSTREAM_GARBAGE\r\n', 'utf8'));
  await flushTurn();
  assert.equal(await seedAsync('sm-suffix', COLS, ROWS, Buffer.from('WHOLE_STREAM_START\r\n', 'utf8')), true);
  const snap = screenModel.snapshot('sm-suffix', COLS, ROWS);
  assert.ok(snap, 'the seeded model serves');
  const shown = await render(Buffer.from(snap, 'utf8'));
  assert.ok(shown.rows.some(r => r.includes('WHOLE_STREAM_START')), 'the ring is on the screen');
  assert.ok(!shown.rows.some(r => r.includes('MIDSTREAM_GARBAGE')),
    'the mid-stream suffix the model had accumulated is gone, not appended');
  screenModel.dispose('sm-suffix');
});

test('seeding a warm model is a no-op: history must not be duplicated', async () => {
  const ring = Buffer.from('ONLY_ONCE\r\n', 'utf8');
  assert.equal(await seedAsync('sm-warm', COLS, ROWS, ring), true);
  const first = screenModel.snapshot('sm-warm', COLS, ROWS);
  assert.equal(screenModel.seed('sm-warm', COLS, ROWS, ring), 'warm', 'a warm model ignores the ring');
  assert.equal(screenModel.snapshot('sm-warm', COLS, ROWS), first,
    'a second seed leaves the serialized screen byte-identical');
  screenModel.dispose('sm-warm');
});

test('a resize makes the model cold; the next seed rebuilds at the new geometry', async () => {
  assert.equal(await seedAsync('sm-resize', 80, 24, Buffer.from('old grid\r\n', 'utf8')), true);
  assert.ok(screenModel.snapshot('sm-resize', 80, 24));
  // A feed at a new size rebuilds the cells for the wrong-grid model, so it may not serve them.
  screenModel.feed('sm-resize', 40, 10, Buffer.from('new grid', 'utf8'));
  await flushTurn();
  assert.equal(screenModel.snapshot('sm-resize', 80, 24), null, 'the old-geometry screen must not be served');
  assert.equal(screenModel.snapshot('sm-resize', 40, 10), null,
    'the rebuilt model is cold: one post-resize chunk is a suffix, not a screen');
  assert.equal(await seedAsync('sm-resize', 40, 10, Buffer.from('new grid seeded\r\n', 'utf8')), true);
  const model = await render(Buffer.from(screenModel.snapshot('sm-resize', 40, 10), 'utf8'));
  assert.ok(model.rows.some(r => r.includes('new grid seeded')), 'the reseeded screen is the ring at the new size');
  screenModel.dispose('sm-resize');
});

// The unit tests above prove the MODEL is honest. This last one is the end-to-end claim: on the real
// reattach path, the relay sends the compact snapshot instead of muxd's whole byte log. One viewer pays
// the cold log (muxd's replay); a second viewer attaching to the now-warm relay must still see the same
// screen, but the bytes the relay puts on the wire for it must be the snapshot, not the log again.
test('reattach paints a compact snapshot, not the byte log, over the real host link', async t => {
  const h = new RelayHarness();
  await h.start();
  t.after(async () => h.stop());
  const session = { name: 'sm-live', alive: true, created: 1000, lastOut: 1000, cols: COLS, rows: ROWS, hasCommand: false, shellOnly: true, ready: true, kind: 'shell', sessionId: '', aliases: [] };
  const host = await h.connectHost([session]);
  t.after(() => host.close());

  // A big log whose SCREEN is one line. 3000 colour lines fill the byte ring; the last line is what stays.
  let log = '';
  for (let i = 0; i < 3000; i++) log += `\x1b[33mlog line ${String(i).padStart(5, '0')}\x1b[0m\r\n`;
  log += 'THE_VISIBLE_SCREEN_LINE\r\n';
  const logBytes = Buffer.byteLength(log, 'utf8');
  assert.ok(logBytes > 64 * 1024, `the byte log must be large to make the point, got ${logBytes}`);

  // First attach: the log is what the FIRST viewer gets (the model is cold), and feeding it warms the model.
  const first = new WebSocket(`ws://127.0.0.1:${h.port}/ws?session=sm-live&cols=${COLS}&rows=${ROWS}`);
  await once(first, 'open');
  const sbOne = await host.waitFor(m => m.t === 'sb' && m.s === 'sm-live', 'first scrollback request');
  const firstPainted = waitForWsText(first, /THE_VISIBLE_SCREEN_LINE/, 'first viewer painted');
  host.sendScrollback('sm-live', log, sbOne);
  assert.match(await firstPainted, /THE_VISIBLE_SCREEN_LINE/);
  await new Promise(r => setTimeout(r, 80)); // let xterm-headless finish parsing before the second attach

  // Second attach while the first is still open, so the session state (and its warm model) survives.
  // State S: the warm model answers outright, so NO second scrollback request is sent at all.
  const sbBefore = host.messages.filter(m => m.t === 'sb' && m.s === 'sm-live').length;
  const second = new WebSocket(`ws://127.0.0.1:${h.port}/ws?session=sm-live&cols=${COLS}&rows=${ROWS}`);
  let wire = 0;
  const onSecond = raw => { wire += Buffer.byteLength(raw.toString(), 'utf8'); };
  second.on('message', onSecond);
  const secondPainted = waitForWsText(second, /THE_VISIBLE_SCREEN_LINE/, 'second viewer painted from the snapshot');
  await once(second, 'open');
  assert.match(await secondPainted, /THE_VISIBLE_SCREEN_LINE/);
  second.off('message', onSecond);
  assert.equal(host.messages.filter(m => m.t === 'sb' && m.s === 'sm-live').length, sbBefore,
    'a warm model must not ask muxd for the ring again');

  // The screen came through, and it cost a fraction of the log. Generous bound: the snapshot carries a
  // bounded slice of history, so require well under half the log rather than a single screen's worth.
  assert.ok(wire > 0, 'the second viewer must have received bytes');
  assert.ok(wire < logBytes / 2,
    `reattach must serve the compact snapshot, not the byte log: wire=${wire}, log=${logBytes}`);
  first.close();
  second.close();
});

// HAR-54: a serialized screen carries cells, not terminal modes. A pane that enabled the Kitty keyboard
// protocol (the Gateway pushes CSI >1u) while its screen was seeded must reach each later viewer with
// that state painted alongside the snapshot, even though no kitty sequence is in the live output window.
test('a snapshot attach carries Kitty keyboard state that lived only in the seeded history', async t => {
  const h = new RelayHarness();
  await h.start();
  t.after(async () => h.stop());
  const session = { name: 'sm-kitty', alive: true, created: 1000, lastOut: 1000, cols: COLS, rows: ROWS, hasCommand: false, shellOnly: true, ready: true, kind: 'shell', sessionId: '', aliases: [] };
  const host = await h.connectHost([session]);
  t.after(() => host.close());

  // The enabling sequence is at the START of history; the live window that follows contains none.
  let log = '\x1b[>1u\x1b[?1004h\r\n';
  for (let i = 0; i < 400; i++) log += `history line ${String(i).padStart(4, '0')}\r\n`;
  log += 'KITTY_SCREEN_LINE\r\n';

  const first = new WebSocket(`ws://127.0.0.1:${h.port}/ws?session=sm-kitty&cols=${COLS}&rows=${ROWS}`);
  const firstWire = [];
  const firstText = [];
  first.on('message', (raw, isBinary) => {
    if (isBinary) firstWire.push(Buffer.from(raw));
    else firstText.push(raw.toString());
  });
  await once(first, 'open');
  const sbOne = await host.waitFor(m => m.t === 'sb' && m.s === 'sm-kitty', 'scrollback request');
  const firstPainted = waitForWsText(first, /KITTY_SCREEN_LINE/, 'first viewer painted');
  host.sendScrollback('sm-kitty', log, sbOne);
  assert.match(await firstPainted, /KITTY_SCREEN_LINE/);
  await new Promise(r => setTimeout(r, 80));

  // Like the browser, terminal output must come in BINARY frames; a text frame (e.g. the kitty prefix sent
  // as a JS string) is routed to the control handler and dropped, never reaching the terminal parser.
  assert.doesNotMatch(firstText.join(''), /\[999u|\[=0u|\[>1u/,
    'kitty state was sent as a TEXT frame; the browser would drop it as control');
  const firstAll = Buffer.concat(firstWire).toString('latin1');
  assert.match(firstAll, /\x1b\[<999u\x1b\[=0u\x1b\[>1u/, 'first snapshot must paint BINARY reset + kitty stack');
  assert.ok(firstAll.indexOf('\x1b[<999u\x1b[=0u\x1b[>1u') < firstAll.indexOf('KITTY_SCREEN_LINE'),
    'kitty prefix precedes the serialized screen');

  // Live output after the seed carries no kitty bytes; a warm second attach must still learn the state.
  host.sendOutput('sm-kitty', 'LIVE_LINE_NO_KITTY\r\n');
  const second = new WebSocket(`ws://127.0.0.1:${h.port}/ws?session=sm-kitty&cols=${COLS}&rows=${ROWS}`);
  const secondWire = [];
  const secondText = [];
  second.on('message', (raw, isBinary) => {
    if (isBinary) secondWire.push(Buffer.from(raw));
    else secondText.push(raw.toString());
  });
  await once(second, 'open');
  const secondPainted = waitForWsText(second, /KITTY_SCREEN_LINE/, 'second viewer painted from warm snapshot');
  assert.match(await secondPainted, /KITTY_SCREEN_LINE/);
  assert.doesNotMatch(secondText.join(''), /\[999u|\[=0u|\[>1u/,
    'warm kitty state was sent as a TEXT frame; the browser would drop it as control');
  const secondAll = Buffer.concat(secondWire).toString('latin1');
  assert.match(secondAll, /\x1b\[<999u\x1b\[=0u\x1b\[>1u/,
    'warm snapshot must still carry the reset + kitty state from the model, not from live output');
  first.close();
  second.close();
  screenModel.dispose('sm-kitty');
});
