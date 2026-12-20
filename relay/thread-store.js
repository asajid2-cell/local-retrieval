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
const WRITE_DELAY_MS = 1500;       // persistence is debounced per session; the process copy is authoritative

function safeName(name) {
  return String(name || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'session';
}

// Same key the page uses to recognise a turn it has already recorded: role plus the opening line.
// Transient activity rows (spinner/clock ticks) normalise to one slot so changing text does not break
// alignment and duplicate the whole screen on the next observation.
function msgKey(m) {
  if (MuxThreads.messageKey) return MuxThreads.messageKey(m);
  if (m && m.role === 'status' && MuxThreads.isTransientStatus && MuxThreads.isTransientStatus(m))
    return 'status|\u0000transient';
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
    try {
      const raw = JSON.parse(fs.readFileSync(fileFor(name), 'utf8'));
      if (raw && raw.leaves && typeof raw.leaves === 'object') {
        for (const [key, leaf] of Object.entries(raw.leaves)) {
          if (!leaf || !Array.isArray(leaf.msgs)) continue;
          entry.leaves.set(key, { msgs: leaf.msgs, nextId: Number(leaf.nextId) | 0 });
        }
      }
    } catch {}
    entry.loaded = true;
    sessions.set(name, entry);
    return entry;
  }

  function persist(name) {
    const entry = sessions.get(name);
    if (!entry || !entry.dirty) return;
    entry.dirty = false;
    const leaves = {};
    for (const [key, leaf] of entry.leaves) leaves[key] = { nextId: leaf.nextId, msgs: leaf.msgs };
    const body = JSON.stringify({ v: 1, build: MuxThreads.BUILD, leaves });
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
  // merge is an ALIGNMENT: find the longest run at the end of the record that appears contiguously on
  // screen (possibly after leading context/stale rows, possibly repeated; prefer the LAST occurrence).
  // A suffix-only match keeps two turns that merely open the same way distinct, while tolerating a TUI
  // repaint that shows extra context above the tail instead of failing the overlap and duplicating turns.
  function alignOverlap(rec, live) {
    const maxK = Math.min(rec.length, live.length);
    const recKeys = rec.map(msgKey);
    const liveKeys = live.map(msgKey);
    const transKey = 'status|\u0000transient';
    const compatible = (ri, li) => MuxThreads.messageCompatible
      ? MuxThreads.messageCompatible(rec[ri], live[li], recKeys[ri], liveKeys[li])
      : (recKeys[ri] === liveKeys[li]
        && (recKeys[ri] === transKey
          || String(rec[ri].text || '') === String(live[li].text || '')
          || String(live[li].text || '').startsWith(String(rec[ri].text || ''))
          || String(rec[ri].text || '').startsWith(String(live[li].text || ''))));
    let prefix = null, floating = null;
    for (let k = maxK; k > 0 && !prefix; k--) {
      let ok = true;
      for (let x = 0; x < k; x++) {
        if (!compatible(rec.length - k + x, x)) { ok = false; break; }
      }
      if (ok) prefix = { overlap: k, liveStart: 0, anchored: true };
    }
    // Floating match: >=2 turns with a non-wildcard key always trusted. A single non-wildcard match
    // is allowed at an offset only when every row above it is context (never unseen user/assistant turns).
    for (let k = maxK; k >= 1 && !floating; k--) {
      for (let i = live.length - k; i >= 1; i--) {
        let ok = true;
        let strong = false;
        for (let x = 0; x < k; x++) {
          const kr = recKeys[rec.length - k + x];
          if (!compatible(rec.length - k + x, i + x)) { ok = false; break; }
          if (kr !== transKey) strong = true;
        }
        if (!ok || !strong) continue;
        if (k === 1) {
          let unseenTurn = false;
          for (let j = 0; j < i; j++) {
            if (live[j] && (live[j].role === 'user' || live[j].role === 'assistant')) { unseenTurn = true; break; }
          }
          if (unseenTurn) continue;
        }
        floating = { overlap: k, liveStart: i, anchored: false };
        break;
      }
    }
    if (prefix) {
      const tail = live.slice(prefix.overlap);
      let duplicateTail = false;
      if (tail.length && floating) {
        for (let j = 0; j + tail.length <= rec.length && !duplicateTail; j++) {
          let same = true;
          for (let x = 0; x < tail.length; x++) {
            const r = rec[j + x], m = tail[x];
            if (!r || msgKey(r) !== msgKey(m) || String(r.text || '') !== String(m.text || '')) { same = false; break; }
          }
          if (same) duplicateTail = true;
        }
      }
      if (duplicateTail) return floating;
      return prefix;
    }
    return floating || { overlap: 0, liveStart: 0, anchored: false };
  }

  function merge(leaf, live) {
    const transKey = 'status|\u0000transient';
    const original = leaf.msgs;
    let rec = original.filter(m => msgKey(m) !== transKey);
    const liveMain = live.filter(m => msgKey(m) !== transKey);
    const align = alignOverlap(rec, liveMain);
    const overlap = align.overlap;
    const liveStart = align.liveStart;
    const prefixLen = rec.length - overlap;
    const overlapRec = rec.slice(prefixLen);
    let changed = false;
    for (let i = 0; i < overlap; i++) {
      const r = overlapRec[i];
      const m = liveMain[liveStart + i];
      if (!r || !m) continue;
      if (String(m.text || '').length >= String(r.text || '').length
        && (r.text !== m.text || (m.kind && r.kind !== m.kind))) {
        r.text = m.text; r.kind = m.kind || r.kind; changed = true;
      }
    }
    let merged = rec;
    // Preserve distinct newly-seen turns skipped by a floating match instead of dropping them.
    if (overlap > 0 && !align.anchored) {
      const recEntries = rec.map(r => ({ m: r, k: msgKey(r) }));
      const unmatched = [];
      for (let i = 0; i < liveStart; i++) {
        const m = liveMain[i];
        if (!m || !String(m.text || '').trim()) continue;
        if (m.role !== 'user' && m.role !== 'assistant') continue;
        const k = msgKey(m);
        const recEntriesCompat = recEntries.filter(e => MuxThreads.messageCompatible
          ? MuxThreads.messageCompatible(e.m, m, e.k, k)
          : (e.k === k
            && (e.k === transKey
              || String(e.m.text || '') === String(m.text || '')
              || String(m.text || '').startsWith(String(e.m.text || ''))
              || String(e.m.text || '').startsWith(String(m.text || '')))));
        if (recEntriesCompat.length) {
          const hit = recEntriesCompat[0].m;
          if (String(m.text || '').length > String(hit.text || '').length) {
            hit.text = m.text;
            hit.kind = m.kind || hit.kind;
            changed = true;
          }
          continue;
        }
        const um = unmatched.find(r => MuxThreads.messageCompatible
          ? MuxThreads.messageCompatible(r, m, msgKey(r), k)
          : (msgKey(r) === k
            && (msgKey(r) === transKey
              || String(r.text || '') === String(m.text || '')
              || String(m.text || '').startsWith(String(r.text || ''))
              || String(r.text || '').startsWith(String(m.text || '')))));
        if (um) {
          if (String(m.text || '').length > String(um.text || '').length) {
            um.text = m.text;
            um.kind = m.kind || um.kind;
          }
          continue;
        }
        unmatched.push({ id: ++leaf.nextId, role: m.role, lead: m.lead, text: m.text, kind: m.kind || 'text' });
      }
      if (unmatched.length) {
        merged = rec.slice(0, prefixLen).concat(unmatched, overlapRec);
        changed = true;
      }
    }
    for (let i = liveStart + overlap; i < liveMain.length; i++) {
      const m = liveMain[i];
      if (!m || !String(m.text || '').trim()) continue;
      merged.push({ id: ++leaf.nextId, role: m.role, lead: m.lead, text: m.text, kind: m.kind || 'text' });
      changed = true;
    }
    if (live.length && msgKey(live[live.length - 1]) === transKey) {
      const tm = live[live.length - 1];
      const prior = original.filter(m => msgKey(m) === transKey).slice(-1)[0];
      if (prior) {
        if (prior.text !== tm.text || (tm.kind && prior.kind !== tm.kind)) {
          prior.text = tm.text; prior.kind = tm.kind || prior.kind; changed = true;
        }
        merged.push(prior);
      } else {
        merged.push({ id: ++leaf.nextId, role: tm.role, lead: tm.lead, text: tm.text, kind: tm.kind || 'text' });
        changed = true;
      }
    }
    rec = merged;
    leaf.msgs = rec;
    let total = 0;
    for (const m of rec) total += String(m.text || '').length;
    let cut = 0;
    while (cut < rec.length && (rec.length - cut > KEEP || total > KEEP_CHARS)) {
      total -= String(rec[cut].text || '').length;
      cut++;
    }
    if (cut) { leaf.msgs = rec.slice(cut); changed = true; }
    if (leaf.msgs.length) {
      const collapsed = MuxThreads.collapseTransient(leaf.msgs);
      if (collapsed.length !== leaf.msgs.length || collapsed.some((m, i) => m !== leaf.msgs[i])) {
        leaf.msgs = collapsed;
        changed = true;
      }
    }
    if (!changed && (leaf.msgs.length !== original.length
      || leaf.msgs.some((m, i) => m !== original[i]))) {
      changed = true;
    }
    return changed;
  }

  // Observe the server's current copy of a session's screen. `snap` is screenModel.rows(name).
  function observe(name, snap, cols) {
    if (!snap || !Array.isArray(snap.rows) || !snap.rows.length) return false;
    if (snap.type === 'alternate') return false;   // a full-screen TUI is a canvas, not a conversation
    let screen;
    try {
      screen = MuxThreads.inspectScreen(snap.rows, snap.type, cols);
    } catch { return false; }
    const liveRaw = (screen && screen.messages) || [];
    const live = MuxThreads.collapseTransient ? MuxThreads.collapseTransient(liveRaw) : liveRaw;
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
    return { name, build: MuxThreads.BUILD, leaves };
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
