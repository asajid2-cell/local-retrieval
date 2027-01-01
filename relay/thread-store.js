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
const crypto = require('crypto');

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

  function legacyArchiveFiles(name) {
    const prefix = safeName(name) + '.legacy-v1';
    try {
      return fs.readdirSync(dir).filter(f => f.startsWith(prefix) && f.endsWith('.json')).sort();
    } catch { return []; }
  }

  // Archive a store file with a collision-safe identity and verify the durable copy before the active
  // file is replaced. Any failure throws; callers must leave the original file untouched (fail closed).
  function archiveRaw(name, tag, rawText) {
    const file = fileFor(name);
    const base = file.replace(/\.json$/, '.' + tag + '.json');
    let target = base;
    if (fs.existsSync(target)) {
      if (fs.readFileSync(target, 'utf8') === rawText) return target;
      const hash = crypto.createHash('sha256').update(rawText).digest('hex').slice(0, 12);
      target = file.replace(/\.json$/, '.' + tag + '-' + hash + '.json');
      if (fs.existsSync(target)) {
        if (fs.readFileSync(target, 'utf8') === rawText) return target;
        target = file.replace(/\.json$/, '.' + tag + '-' + hash + '-' + Date.now() + '.json');
      }
    }
    const tmp = target + '.tmp-' + process.pid;
    try {
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeFileSync(fd, rawText, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, target);
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      throw error;
    }
    const check = fs.readFileSync(target, 'utf8');
    if (check !== rawText) throw new Error(tag + ' archive verification failed');
    return target;
  }
  function archiveLegacy(name, rawText) { return archiveRaw(name, 'legacy-v1', rawText); }
  function archivePreRepair(name, rawText) { return archiveRaw(name, 'pre-har60', rawText); }

  function load(name) {
    let entry = sessions.get(name);
    if (entry && entry.loaded) return entry;
    entry = entry || { leaves: new Map(), loaded: false, timer: null, dirty: false };
    entry.legacyError = '';
    entry.loadError = '';
    let migrated = false;
    let repairedAny = false;
    let rawText = '';
    const file = fileFor(name);
    try {
      if (!fs.existsSync(file)) {
        entry.loaded = true;
        sessions.set(name, entry);
        return entry;
      }
      rawText = fs.readFileSync(file, 'utf8');
      const raw = JSON.parse(rawText);
      const legacy = !(Number(raw && raw.schemaVersion) >= SCHEMA_VERSION);
      if (legacy) {
        // Old v1 stores were polluted by whole-screen duplicate appends and lack provenance to separate
        // legitimate repeated turns safely. Archive the raw record read-only and verify it before starting
        // a clean v2 active history from fresh observations. If the archive cannot be verified, fail closed:
        // keep the original file untouched and do not write a v2 replacement.
        try {
          entry.legacyFile = archiveLegacy(name, rawText);
          migrated = true;
        } catch (error) {
          entry.legacyError = error && error.message ? error.message : String(error);
          console.error('[threads] legacy archive failed for ' + name + ': ' + entry.legacyError);
        }
      } else if (raw && raw.leaves && typeof raw.leaves === 'object') {
        for (const [key, leaf] of Object.entries(raw.leaves)) {
          if (!leaf || !Array.isArray(leaf.msgs)) continue;
          let msgs = leaf.msgs;
          if (MuxThreads.repairHistory) {
            const repaired = MuxThreads.repairHistory(msgs);
            if (repaired.length !== msgs.length) { msgs = repaired; repairedAny = true; }
          }
          let maxId = Number(leaf.nextId) | 0;
          for (const m of msgs) {
            const n = Number(m && m.id);
            if (Number.isFinite(n) && n > maxId) maxId = n;
          }
          entry.leaves.set(key, { msgs, nextId: maxId });
        }
      }
    } catch (error) {
      // A read/parse failure is not proof the file is absent. Keep it fenced and allow a safe retry on
      // the next load instead of caching an empty loaded entry that could overwrite valid history.
      entry.loadError = error && error.message ? error.message : String(error);
      entry.loaded = false;
      sessions.set(name, entry);
      return entry;
    }
    if (entry.legacyError) {
      entry.loaded = false;   // allow a later load to retry a transient archive failure
      sessions.set(name, entry);
      return entry;
    }
    // A repaired v2 store is rewritten on disk, so retain and verify the ORIGINAL raw file first. If the
    // backup cannot be verified, fail closed: keep the original active file and do not persist repairs.
    if (repairedAny && rawText && !migrated) {
      try {
        entry.repairBackup = archivePreRepair(name, rawText);
      } catch (error) {
        entry.loadError = error && error.message ? error.message : String(error);
        console.error('[threads] pre-repair archive failed for ' + name + ': ' + entry.loadError);
        entry.loaded = false;
        sessions.set(name, entry);
        return entry;
      }
    }
    entry.loaded = true;
    sessions.set(name, entry);
    if (migrated || repairedAny) {
      entry.dirty = true;
      persist(name);
    }
    return entry;
  }

  function serializeEntry(entry) {
    const leaves = {};
    for (const [key, leaf] of entry.leaves) leaves[key] = { nextId: leaf.nextId, msgs: leaf.msgs };
    return JSON.stringify({ v: 1, schemaVersion: SCHEMA_VERSION, build: MuxThreads.BUILD, leaves });
  }

  function persist(name) {
    const entry = sessions.get(name);
    if (!entry || !entry.dirty) return;
    if (entry.legacyError || entry.loadError) return;   // fail closed: never overwrite an unreadable/unarchived file
    entry.dirty = false;
    const body = serializeEntry(entry);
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
    if (entry.legacyError || entry.loadError) return;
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
    if (result && Array.isArray(result.msgs) && result.msgs !== leaf.msgs) leaf.msgs = result.msgs;
    if (!result.changed) return false;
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
    if (entry.legacyError || entry.loadError) return false;   // fail closed: never write over an unreadable/unarchived file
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
    const archived = legacyArchiveFiles(name);
    return {
      name, build: MuxThreads.BUILD,
      schemaVersion: (entry.legacyError || entry.loadError) ? 1 : SCHEMA_VERSION,
      legacyArchived: archived.length > 0,
      legacyError: entry.legacyError || undefined,
      loadError: entry.loadError || undefined,
      leaves,
    };
  }

  function legacy(name) {
    const files = legacyArchiveFiles(name);
    if (!files.length) return null;
    return {
      name,
      archived: true,
      note: 'Read-only v1 archive preserved because the old store contained repeated repaint snapshots. '
        + 'Active Live history starts clean; Transcript is the full authoritative conversation archive.',
      records: files.map(f => {
        let data = null;
        try { data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch {}
        return { file: f, data };
      }),
    };
  }

  function reset(name) {
    const entry = sessions.get(name);
    if (entry && entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    sessions.delete(name);
    try { fs.rmSync(fileFor(name), { force: true }); } catch {}
  }

  // Explicit archive-then-clear of one session's thread store (owner-only reset endpoint). The raw
  // active file is copied to a verified, collision-safe `.pre-reset.json` archive FIRST; if that
  // archive cannot be written and read back byte-identical, this throws and the active store is left
  // untouched (fail closed). Only once the archive is proven is the active file removed and the
  // in-memory leaf map dropped so the next observation starts a clean history. Legacy archives are
  // never touched.
  function resetWithArchive(name) {
    const file = fileFor(name);
    const entry = sessions.get(name);
    // Observations merged since the last debounced write live only in memory (entry.dirty), and a
    // store observed before its first write has no file at all. Persist the latest in-memory history
    // synchronously and verify the round-trip BEFORE archiving; if that fails, throw without
    // cancelling the timer or dropping memory (fail closed, nothing lost).
    if (entry && entry.leaves && entry.leaves.size && !(entry.legacyError || entry.loadError)
        && (entry.dirty || !fs.existsSync(file))) {
      const body = serializeEntry(entry);
      const tmp = file + '.tmp-reset-' + process.pid;
      try {
        fs.writeFileSync(tmp, body);
        fs.renameSync(tmp, file);
        if (fs.readFileSync(file, 'utf8') !== body) throw new Error('active store verification failed');
      } catch (error) {
        try { fs.rmSync(tmp, { force: true }); } catch {}
        throw new Error('cannot persist latest history before reset: ' + (error && error.message ? error.message : error));
      }
      entry.dirty = false;
    }
    let rawText = null;
    try {
      if (fs.existsSync(file)) rawText = fs.readFileSync(file, 'utf8');
    } catch (error) {
      throw new Error('cannot read active store: ' + (error && error.message ? error.message : error));
    }
    if (rawText === null) {
      if (entry && entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
      sessions.delete(name);
      return { removed: false, archived: null };
    }
    const backup = archiveRaw(name, 'pre-reset', rawText);   // verified read-back; throws on failure
    if (entry && entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    fs.rmSync(file, { force: true });
    sessions.delete(name);
    return { removed: true, archived: path.basename(backup) };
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

  return { observe, list, legacy, reset, resetWithArchive, persist, stats };
}

module.exports = { createThreadStore, MuxThreads };
