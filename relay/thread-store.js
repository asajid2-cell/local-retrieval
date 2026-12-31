'use strict';
// A durable per-session conversation, kept on the relay, for the Threads view.
//
// The conversation cannot be recovered from a replay: an agent TUI repaints its screen in place with
// absolute cursor addressing, so the byte stream never contains older turns (measured: zero scrollback
// lines across every viewer and a seeded headless xterm alike). The only way to keep history is to
// OBSERVE the screen as it changes and merge each observation into a list - which is exactly what the
// page already does while someone is watching. This module does the same thing on the server's own
// screen model, so the history exists for a reader who was never attached, and survives a reload, a
// closed tab or a different device.
//
// The segmenter is the SAME file the phone runs (public/threads.js), loaded here with a window shim, so
// the two can never disagree about what counts as a message. The store is a render of what the session
// showed: it invents nothing and drops nothing except against a fixed budget.

const fs = require('fs');
const path = require('path');

if (typeof global.window === 'undefined') global.window = global;
require('./public/threads.js');
const MuxThreads = global.MuxThreads;

const KEEP = 2000;                 // messages retained per leaf
const KEEP_CHARS = 1000000;        // and a character budget, so a wall of output stays bounded
const SCHEMA_VERSION = 2;          // v2: shared mergeHistory + sanitized footer/spinner + legacy repair
const WRITE_DELAY_MS = 1500;       // persistence is debounced per session; the process copy is authoritative

function safeName(name) {
  return String(name || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'session';
}

// Same key the page uses to recognise a turn it has already recorded: role plus the opening line.
function msgKey(m) {
  const t = String((m && m.text) || '');
  const nl = t.indexOf('\n');
  return ((m && m.role) || 'text') + '|' + (nl < 0 ? t : t.slice(0, nl)).trim();
}

function activeLeafKey(chrome) {
  const leaves = (chrome && chrome.leafBar && chrome.leafBar.leaves) || [];
  const active = leaves.find(l => l && l.active);
  return active ? String(active.name || active.label || '') : '';
}

function createThreadStore(stateDir) {
  const dir = path.join(stateDir, 'threads');
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  const sessions = new Map();   // name -> { leaves: Map(key -> { msgs, nextId }), loaded, timer, dirty }

  function fileFor(name) { return path.join(dir, safeName(name) + '.json'); }

  function load(name) {
    let entry = sessions.get(name);
    if (entry && entry.loaded) return entry;
    entry = entry || { leaves: new Map(), loaded: false, timer: null, dirty: false };
    let migrated = false;
    const file = fileFor(name);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const legacy = !(Number(raw && raw.schemaVersion) >= SCHEMA_VERSION);
      if (legacy && fs.existsSync(file)) {
        // Old v1 stores were polluted by whole-screen duplicate appends and lack provenance to separate
        // legitimate repeated turns safely. Archive the raw record read-only, and start a clean v2 active
        // history from fresh observations (Transcript remains the full authoritative archive).
        const legacyFile = file.replace(/\.json$/, '.legacy-v1.json');
        if (!fs.existsSync(legacyFile)) {
          try { fs.copyFileSync(file, legacyFile); } catch {}
        }
        migrated = true;
      } else if (raw && raw.leaves && typeof raw.leaves === 'object') {
        for (const [key, leaf] of Object.entries(raw.leaves)) {
          if (!leaf || !Array.isArray(leaf.msgs)) continue;
          const msgs = leaf.msgs;
          let maxId = Number(leaf.nextId) | 0;
          for (const m of msgs) {
            const n = Number(m && m.id);
            if (Number.isFinite(n) && n > maxId) maxId = n;
          }
          entry.leaves.set(key, { msgs, nextId: maxId });
        }
      }
    } catch {}
    entry.loaded = true;
    sessions.set(name, entry);
    if (migrated) {
      entry.dirty = true;
      persist(name);
    }
    return entry;
  }

  function persist(name) {
    const entry = sessions.get(name);
    if (!entry || !entry.dirty) return;
    entry.dirty = false;
    const leaves = {};
    for (const [key, leaf] of entry.leaves) leaves[key] = { nextId: leaf.nextId, msgs: leaf.msgs };
    const body = JSON.stringify({ v: 1, schemaVersion: SCHEMA_VERSION, build: MuxThreads.BUILD, leaves });
    const file = fileFor(name);
    const tmp = file + '.tmp-' + process.pid;
    try {
      fs.writeFileSync(tmp, body);
      fs.renameSync(tmp, file);
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      console.error('[threads] persist failed for ' + name + ': ' + (error && error.message));
    }
  }

  function scheduleWrite(name) {
    const entry = sessions.get(name);
    if (!entry) return;
    entry.dirty = true;
    if (entry.timer) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      persist(name);
    }, WRITE_DELAY_MS);
    if (entry.timer.unref) entry.timer.unref();
  }

  // Merge one observation into the leaf's record. The screen shows a TAIL of the conversation, so the
  // merge is the shared MuxThreads.mergeHistory rule: tolerant suffix/prefix alignment, transient
  // spinner chrome dropped before merge, streaming updates in place, and only new turns appended.
  function merge(leaf, live) {
    if (!MuxThreads.mergeHistory) return false;
    const result = MuxThreads.mergeHistory(leaf.msgs || [], live, {
      keep: KEEP,
      keepChars: KEEP_CHARS,
      nextId: () => ++leaf.nextId,
    });
    if (!result.changed) return false;
    leaf.msgs = result.msgs || leaf.msgs || [];
    return true;
  }

  // Observe the server's current copy of a session's screen. `snap` is screenModel.rows(name).
  function observe(name, snap, cols) {
    if (!snap || !Array.isArray(snap.rows) || !snap.rows.length) return false;
    if (snap.type === 'alternate') return false;   // a full-screen TUI is a canvas, not a conversation
    let screen;
    try {
      screen = MuxThreads.inspectScreen(snap.rows, snap.type, cols);
    } catch { return false; }
    const live = (screen && screen.messages) || [];
    if (!live.length) return false;
    const key = activeLeafKey(screen.chrome);
    const entry = load(name);
    let leaf = entry.leaves.get(key);
    if (!leaf) { leaf = { msgs: [], nextId: 0 }; entry.leaves.set(key, leaf); }
    if (!merge(leaf, live)) return false;
    scheduleWrite(name);
    return true;
  }

  function list(name) {
    const entry = load(name);
    const leaves = [];
    for (const [key, leaf] of entry.leaves) {
      leaves.push({ key, messages: leaf.msgs.map(m => ({ id: m.id, role: m.role, lead: m.lead || '', text: m.text, kind: m.kind || 'text' })) });
    }
    return { name, build: MuxThreads.BUILD, schemaVersion: SCHEMA_VERSION, leaves };
  }

  function reset(name) {
    const entry = sessions.get(name);
    if (entry && entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    sessions.delete(name);
    try { fs.rmSync(fileFor(name), { force: true }); } catch {}
  }

  function stats() {
    let bytes = 0;
    try {
      for (const f of fs.readdirSync(dir)) {
        try { bytes += fs.statSync(path.join(dir, f)).size; } catch {}
      }
    } catch {}
    return { sessions: sessions.size, bytes };
  }

  return { observe, list, reset, persist, stats };
}

module.exports = { createThreadStore, MuxThreads };
