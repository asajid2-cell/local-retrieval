'use strict';
// A real screen model for hosted sessions, kept on the relay.
//
// Reattach used to send CLEAR_SCREEN plus a byte replay of muxd's ring — up to 800KB — and the viewer's
// xterm re-parsed every byte to rebuild a screen that is only a few kilobytes of cells. The relay already
// receives that same byte stream on the host link, so it can keep the SCREEN instead of the LOG: one
// headless xterm per session, fed the identical bytes, serialized on attach into a compact VT snapshot.
//
// The candidate is not guessed at. muxd/spike/vt-fidelity measured it against xterm-headless itself as
// oracle: pyte was NO-GO (99.35% cell fidelity, 0.37MB/s), xterm-headless was GO (100% fidelity at 71MB/s
// with native reflow). So the model IS xterm-headless plus its SerializeAddon — the same code the browser
// runs, which is what makes its screen agree with the viewer's by construction.
//
// It is a CACHE, never a source of truth: it must be fed every byte in order at the exact geometry the
// viewer will render at, or its screen drifts from the stream. When it is not trustworthy — the geometry
// it was sized at no longer matches, it was rebuilt and has not been seeded from the session's start, or
// the parser could not keep up — `snapshot()` returns null and the caller serves an explicitly defined
// banner state instead. The raw byte log is never a viewer's initial paint: a suffix that can begin
// mid-escape-sequence is not a screen.

let Terminal = null;
let SerializeAddon = null;
let loadError = null;
try {
  // Runtime dependencies: the model runs on the relay's reattach path in production, so these two are
  // declared under `dependencies` (a `--omit=dev` install must still provide them - they used to be
  // devDependencies and a production install left the model silently inert). The guard stays anyway: an
  // install that is missing them keeps the byte-replay path, and `available()` / /api/health's `screenModel`
  // report which path a deployment is on. The model is an accelerator, not a gate.
  ({ Terminal } = require('@xterm/headless'));
  ({ SerializeAddon } = require('@xterm/addon-serialize'));
} catch (error) {
  loadError = error;
}

function available() { return !!(Terminal && SerializeAddon); }

// How much scrollback the snapshot carries, and how much the model is allowed to HOLD.
//
// These are the bound on what a viewer can read back at all: the phone's conversation view renders the
// whole buffer, so a viewer painted from a 500-line snapshot simply has no more history to show. That was
// the "it stops pretty early - it doesn't let us view more than a couple of events back" report, and it
// was also an inconsistency: a COLD attach replays up to HOST_SB_BYTES (800 KB) of muxd's ring, which at
// 209 columns is ~3800 lines, so the same session showed several times more history depending on which
// path happened to paint it.
//
// The bound that actually matters is the PAYLOAD, not the line count: a snapshot must cost about what the
// replay it replaces costs, or a warm attach becomes the slow one. So the line budget is generous and a
// byte budget trims it - at a narrow phone grid the full slice fits easily, and at 209 columns it stops
// at roughly the same byte total the replay would have spent.
const SNAPSHOT_SCROLLBACK = Math.max(50, Number(process.env.MUX_SNAPSHOT_SCROLLBACK) || 2000);
const MODEL_SCROLLBACK = Math.max(SNAPSHOT_SCROLLBACK, Number(process.env.MUX_MODEL_SCROLLBACK) || 10000);
// A small fraction of the 800 KB replay it replaces, which is what keeps a warm attach the cheap path.
// Measured: a serialized line costs ~16 bytes at 80 columns and ~190 at 209, so this is ~8000 lines on a
// narrow grid (under the line cap) and ~650 on a wide one. The line cap alone is NOT enough - at 80 columns
// 2000 lines of plain text serialize to about the same bytes as the log that produced them, and then a
// warm attach costs MORE than the replay it exists to beat.
const SNAPSHOT_MAX_BYTES = Math.max(16 * 1024, Number(process.env.MUX_SNAPSHOT_MAX_BYTES) || 128 * 1024);

const MODELS = new Map();     // name -> { term, ser, cols, rows, bytes, idleAt, cold, gen, kitty }
const KITTY_SEEN = new Set(); // names that ever saw a kitty state sequence (reset stale viewers across a boundary)
let _modelGen = 0;

// KITTY KEYBOARD STATE (HAR-54). A serialized screen carries cells, not terminal modes; a browser that
// attaches to a pane whose Kitty keyboard protocol is already active (the Gateway pushes it at startup)
// would otherwise start with flags 0 and send a lone 0x1b for Escape. The model sees every byte the
// relay receives (seed + live feed), so it tracks the same push/pop/set stack the client/muxd do and
// exposes a prefix that paints the authoritative state onto the viewer alongside the snapshot.
// Push/pop is not idempotent: only sequences completed in the NEW bytes are applied (carried tail never
// double-pushes).
const KITTY_TAIL_MAX = 64;
const KITTY_STACK_MAX = 64; // bound depth so the viewer's <999 reset always clears the rebuilt stack
function kittyText(data) {
  if (typeof data === 'string') return data;
  if (!data || !data.length) return '';
  try {
    return Buffer.isBuffer(data) ? data.toString('latin1') : Buffer.from(data).toString('latin1');
  } catch { return ''; }
}
function createKittyTracker() {
  let tail = '';
  const stack = [];       // saved flag sets, bottom -> top
  let flags = 0;
  let dirty = false;      // saw any kitty state sequence (so a cleared state still needs a client reset)
  function ingest(data) {
    const text = kittyText(data);
    if (!text) return;
    const kfrom = tail.length;
    const scan = tail + text;
    const n = scan.length;
    for (let i = 0; i + 2 < n; i++) {
      if ((scan.charCodeAt(i) & 0xff) !== 0x1b) continue;
      if ((scan.charCodeAt(i + 1) & 0xff) !== 0x5b) continue;
      const kind = scan.charCodeAt(i + 2) & 0xff;
      if (kind !== 0x3e && kind !== 0x3c && kind !== 0x3d) continue;   // > < =
      let j = i + 3, p1 = -1, p2 = -1, cur = 0, hasDigit = false, sep = false, ok = false;
      for (; j < n; j++) {
        const c = scan.charCodeAt(j) & 0xff;
        if (c >= 0x30 && c <= 0x39) { cur = cur * 10 + (c - 0x30); hasDigit = true; continue; }
        if (c === 0x3b && !sep) { p1 = hasDigit ? cur : -1; sep = true; cur = 0; hasDigit = false; continue; }
        if (c === 0x75) {                                     // 'u'
          ok = true;
          if (!sep) p1 = hasDigit ? cur : -1;
          else p2 = hasDigit ? cur : -1;
        }
        break;
      }
      if (!ok) continue;                                      // truncated: tail completes it next chunk
      if (j < kfrom) { i = j; continue; }                     // already consumed on a previous chunk
      dirty = true;
      if (kind === 0x3e) {                                    // CSI > flags u — push
        stack.push(flags);
        if (stack.length > KITTY_STACK_MAX) stack.shift();
        flags = p1 < 0 ? 0 : p1;
      } else if (kind === 0x3c) {                             // CSI < n u — pop n; past bottom = 0
        let pops = p1 < 0 ? 1 : p1;
        while (pops-- > 0) {
          if (stack.length) flags = stack.pop();
          else { flags = 0; break; }
        }
      } else {                                                // CSI = flags ; mode u — 1 set / 2 OR / 3 clear
        const f = p1 < 0 ? 0 : p1;
        const m = p2 < 0 ? 1 : p2;
        if (m === 2) flags |= f;
        else if (m === 3) flags &= ~f;
        else flags = f;
      }
      i = j;
    }
    tail = scan.slice(Math.max(0, n - KITTY_TAIL_MAX));
  }
  // The prefix a client must consume to hold exactly this stack/flags. A repair/repaint can target a
  // viewer that already holds a stack, so ALWAYS reset past its bottom first (pop beyond depth clears it
  // per the protocol); otherwise an old saved entry could survive below the rebuilt state and a later pop
  // would restore the wrong flags. Then set the base saved flags without pushing (=), and push each later
  // saved entry plus the current flags. Never-seen kitty returns '' so kitty-less snapshots stay untouched.
  function sequence() {
    if (!dirty) return '';
    let out = '\x1b[<999u';
    if (stack.length) {
      out += '\x1b[=' + stack[0] + 'u';
      for (let i = 1; i < stack.length; i++) out += '\x1b[>' + stack[i] + 'u';
      out += '\x1b[>' + flags + 'u';
    } else if (flags) {
      out += '\x1b[=' + flags + 'u';
    }
    return out;
  }
  return { ingest, sequence, state: () => ({ stack: stack.slice(), flags, dirty }) };
}

function dispose(name) {
  const model = MODELS.get(name);
  if (!model) return;
  try { model.ser.dispose(); } catch {}
  try { model.term.dispose(); } catch {}
  MODELS.delete(name);
}

// A session that no longer exists: drop its model AND its KITTY_SEEN memory so a later session reusing
// the name starts clean (the set is bounded to live/had-kitty session names).
function forget(name) {
  dispose(name);
  KITTY_SEEN.delete(name);
}

function modelFor(name, cols, rows) {
  if (!available()) return null;
  if (!(cols > 1 && rows > 1)) return null;
  let model = MODELS.get(name);
  if (model && (model.cols !== cols || model.rows !== rows)) {
    // Geometry changed: the cells xterm holds are laid out for the old grid and a serialize would emit a
    // screen nobody is rendering. Rebuild rather than resize, so the first snapshot after a resize is the
    // stream re-read at the new size, not a lossy reflow of the old one.
    dispose(name);
    model = null;
  }
  if (!model) {
    let term;
    try {
      term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: MODEL_SCROLLBACK });
    } catch (error) {
      if (!loadError) loadError = error;
      return null;
    }
    const ser = new SerializeAddon();
    term.loadAddon(ser);
    // COLD: the model holds only the bytes seen since it was created (or rebuilt), which begin in the
    // middle of the session's stream. Its screen is therefore a suffix, not a state, and it must not be
    // served until seed() has fed it muxd's ring from the beginning. Only seed() clears this.
    model = { term, ser, cols, rows, bytes: 0, idleAt: 0, cold: true, settled: false, gen: ++_modelGen, kitty: createKittyTracker() };
    MODELS.set(name, model);
  }
  return model;
}

// Feed the model the exact bytes a viewer will receive. The caller must have already filtered to the
// per-viewer stream; here we take the session's shared stream, which is what every viewer is sent.
// `done` is optional: the hot fan-out path passes none, so it costs nothing there. When given, it fires
// once the parser has consumed `buf` - the point at which a snapshot of it is safe to take.
function feed(name, cols, rows, buf, done) {
  const model = modelFor(name, cols, rows);
  if (!model) return false;
  try {
    model.kitty.ingest(buf);
    if (model.kitty.state().dirty) KITTY_SEEN.add(name);
    if (typeof done === 'function') model.term.write(buf, done);
    else model.term.write(buf);
    model.bytes += buf.length;
    model.idleAt = Date.now();
    return true;
  } catch (error) {
    dispose(name);            // a wedged parser must not be trusted again; fall back to byte replay
    return false;
  }
}

// Seed a COLD model from muxd's ring - the only bytes that begin at the session's start. Returns:
//   'warm'    - the model already holds a complete stream; the ring is ignored (see below)
//   'seeding' - the ring is being parsed; done(ok) fires once every byte queued before it has parsed
//   'failed'  - no model (deps missing, bad geometry, parser error)
// Only a COLD model is seeded. A warm one has been fed every byte since its seed, so replaying the ring
// into it would duplicate the history it already holds. A cold-but-non-empty model is the dangerous
// case: it was rebuilt at a new geometry or recreated after its state was deleted, so its bytes start
// mid-stream. Appending the ring to that suffix is exactly the undefined screen this change removes, so
// the model is dropped and rebuilt before the ring is fed.
//
// While the ring parses, the caller holds live bytes OUT of the model (server.js's seed hold): a byte fed
// during the seed would be inside the snapshot, and a snapshot reproduces screen CELLS, not the control
// sequences that produced them - a client-addressed query (XTVERSION, DA1) would be absorbed here and
// never reach a viewer. So the snapshot taken at done() is exactly the ring, and the caller delivers the
// held bytes itself, verbatim, after it.
function seed(name, cols, rows, bytes, done) {
  let model = modelFor(name, cols, rows);
  if (!model) return 'failed';
  if (!model.cold) return 'warm';
  if (model.bytes > 0) {
    dispose(name);
    model = modelFor(name, cols, rows);
    if (!model) return 'failed';
  }
  const gen = model.gen;
  try {
    model.kitty.ingest(bytes);
    if (model.kitty.state().dirty) KITTY_SEEN.add(name);
    model.term.write(bytes, () => {
      // While a seed is held the ring is the only write queued behind this callback, but writes from
      // before the reply may still be parsing, so the drain marker still proves the parser has caught
      // up - the same rule the warm path relies on. The model may have been disposed (boundary reset,
      // last viewer removed) or rebuilt at another geometry while the parser worked. This seed then
      // belongs to a screen nobody will render.
      const now = MODELS.get(name);
      const live = !!now && now === model && now.gen === gen && now.cold;
      drain(name, alive => {
        const ok = live && alive;
        const cur = MODELS.get(name);
        // `settled` records that this model has parsed a stream from its start and is not mid-parse, so a
        // snapshot that comes out EMPTY is the app's real screen rather than a race with the parser.
        if (ok && cur) { cur.cold = false; cur.settled = true; }
        if (typeof done === 'function') done(ok);
      });
    });
    model.bytes += bytes.length;
    model.idleAt = Date.now();
    return 'seeding';
  } catch (error) {
    dispose(name);
    return 'failed';
  }
}

// Call `cb(alive)` once every byte handed to the model before this call has been parsed. The marker is
// an empty write: xterm fires a write callback before the next queued write is parsed, so only a chunk
// enqueued behind the pending ones proves the parser has caught up. Any byte fed after this call is
// parsed after the marker and is therefore NOT covered - the caller must deliver that one itself.
function drain(name, cb) {
  const model = MODELS.get(name);
  if (!model) { if (typeof cb === 'function') cb(false); return; }
  try {
    model.term.write('', () => {
      if (typeof cb === 'function') cb(MODELS.get(name) === model);
    });
  } catch (error) {
    if (typeof cb === 'function') cb(false);
  }
}

// The serialized screen, or null when the model cannot be trusted for a fresh viewer. `cols`/`rows` are
// the geometry the viewer will render at; a model at any other size is refused (the caller rebuilds by
// replaying bytes at that size instead). A COLD model is refused outright: its screen is a suffix of
// the stream, and a suffix is not a state.
function snapshotWithReason(name, cols, rows) {
  const model = MODELS.get(name);
  if (!model || model.cols !== cols || model.rows !== rows) return { snap: null, reason: 'unknown' };
  if (model.cold) return { snap: null, reason: 'cold' };
  if (model.bytes === 0) return { snap: null, reason: 'empty-stream' };
  let out;
  try {
    // Serialize a bounded slice of scrollback, not the whole thing. The screen itself is 24 rows; the
    // history behind it is what a person scrolls up to, and the slice is chosen to carry about as much
    // history as the byte replay it replaces (see SNAPSHOT_MAX_BYTES). If the line budget overruns the
    // byte budget the slice is halved until it fits, so a very wide grid does not pay more than the
    // replay would have; the final screen rows are always kept, so the result is still a real screen.
    let lines = SNAPSHOT_SCROLLBACK;
    for (;;) {
      out = model.ser.serialize({ scrollback: lines });
      if (!out || out.length <= SNAPSHOT_MAX_BYTES || lines <= model.rows) break;
      lines = Math.max(model.rows, Math.floor(lines / 2));
    }
  } catch (error) {
    dispose(name);
    return { snap: null, reason: 'failed' };
  }
  if (out && out.length) return { snap: out, reason: 'screen' };
  // A WARM model that serializes to nothing is not a parse race - it has been fed every byte of a live
  // stream and its screen really is blank. That is a real app state, not a failure: a tab that emits only
  // window-title escapes (measured: tab-7a38's whole 151 KB ring, 0 newlines, 0 cursor addresses) has an
  // empty screen, and calling that "scrollback unavailable" blames a transport that is working. The
  // distinction matters because the two need different words in front of the user.
  return { snap: null, reason: model.settled ? 'blank' : 'parsing' };
}
function snapshot(name, cols, rows) {
  return snapshotWithReason(name, cols, rows).snap;
}

// The model's own rows, in the shape the browser's segmenter consumes: text, wrap flag, and the cell
// style that classifies a thought (dim/italic). This is what lets the same segmenter run HERE, on the
// server's copy of the screen, so the conversation can be kept for a reader who was never attached.
// Null when there is no model for the name; a COLD model is still readable for accumulation - its rows
// begin mid-stream, which only means the stored history begins at that point.
function rows(name) {
  const model = MODELS.get(name);
  if (!model) return null;
  let buffer;
  try { buffer = model.term.buffer.active; } catch { return null; }
  if (!buffer) return null;
  const out = [];
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    const row = { i, text, wrapped: !!line.isWrapped };
    let probe = -1;
    for (let c = 0; c < text.length; c++) {
      if (text[c] !== ' ' && text[c] !== '\t') { probe = c; break; }
    }
    if (probe >= 0) {
      try {
        const cell = line.getCell(probe);
        if (cell) { row.dim = !!cell.isDim(); row.italic = !!cell.isItalic(); }
      } catch {}
    }
    out.push(row);
  }
  return { type: buffer.type, rows: out, cols: model.cols, cold: model.cold, settled: model.settled };
}

function stats() {
  return { sessions: MODELS.size, available: available(), error: loadError ? String(loadError.message || loadError) : '' };
}

// The Kitty keyboard prefix a viewer painted from this model's snapshot must consume ('' when the
// pane never touched Kitty, or when no model exists for the name).
function kittySequence(name) {
  const model = MODELS.get(name);
  const seq = model ? model.kitty.sequence() : '';
  if (seq) return seq;
  return KITTY_SEEN.has(name) ? '\x1b[<999u' : '';
}

module.exports = { available, feed, seed, drain, snapshot, snapshotWithReason, rows, dispose, forget, stats, kittySequence, createKittyTracker };
