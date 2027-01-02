(function installMuxLiveChat(global) {
  'use strict';

  // Structured Gateway event stream -> chat bubbles.
  //
  // Live chat mode no longer segments the terminal screen (a repaint canvas with no identity or
  // history). It reads the session's own transcript events, normalized by muxd: each event has a
  // stable id, a role, a timestamp and optional tool/peer/compaction metadata. This module renders
  // ONE event into the DOM with role separation, and never merges events across speakers.
  //
  // Roles: user (operator), assistant (agent prose), thought (collapsible thinking), toolcall
  // (work invocation), tool (result, linked to its call), peer (Gateway peer message, never shown
  // as the operator), system (muted notice), compaction (boundary / summary).

  var WHO = {
    user: 'You',
    assistant: '',
    thought: 'thinking',
    toolcall: 'work',
    tool: 'result',
    peer: 'Peer',
    system: 'system',
  };

  function el(doc, tag, cls, text) {
    var node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clean(text) {
    return String(text === undefined || text === null ? '' : text).replace(/\u200b/g, '');
  }

  function speakerKey(ev) {
    var role = (ev && ev.role) || 'text';
    if (role === 'peer') {
      var from = ev && ev.peer && ev.peer.sender ? ev.peer.sender : '';
      return 'peer:' + from;
    }
    return role;
  }

  // Does this event begin a speaker run that should print a label? Thought/system/compaction are
  // subordinate and never start a new labelled run; toolcall/tool print a short tag when their run
  // changes. The label is a single card per run, never per bubble.
  function assignShowWho(events) {
    var list = Array.isArray(events) ? events : [];
    var out = [];
    var last = '';
    for (var i = 0; i < list.length; i++) {
      var ev = list[i] || {};
      var role = ev.role || 'text';
      var showWho = false;
      if (role === 'user') {
        showWho = last !== 'user';
        last = 'user';
      } else if (role === 'assistant') {
        showWho = last !== 'assistant';
        last = 'assistant';
      } else if (role === 'peer') {
        showWho = true;
        last = 'peer:' + ((ev.peer && ev.peer.sender) || '');
      } else if (role === 'toolcall') {
        showWho = last !== 'toolcall' && last !== 'tool';
        last = 'toolcall';
      } else if (role === 'tool') {
        showWho = last !== 'tool' && last !== 'toolcall';
        last = 'tool';
      } else if (role === 'thought') {
        // part of the agent's work; does not break an assistant/tool run
      } else if (role === 'system' || role === 'compaction') {
        last = role;
      } else {
        showWho = last !== role;
        last = role;
      }
      out.push({ event: ev, showWho: showWho });
    }
    return out;
  }

  function peerKindLabel(kind) {
    if (kind === 'request') return 'request';
    if (kind === 'reply') return 'reply';
    if (kind === 'message') return 'message';
    return kind || 'message';
  }

  function toolPreview(ev) {
    var text = clean(ev.text);
    if (text.length > 900) text = text.slice(0, 900) + '… [' + (clean(ev.text).length - 900) + ' more]';
    return text;
  }

  function appendTime(doc, wrap, event, showWho) {
    if (!showWho) return;
    var ts = String((event && event.ts) || '');
    var m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(ts);
    if (!m) return;
    var t = doc.createElement('time');
    t.className = 'th-time';
    t.dateTime = ts;
    t.title = ts;
    t.textContent = m[2];
    wrap.appendChild(t);
  }

  function nodeFor(ev, ctx) {
    var doc = (ctx && ctx.doc) || global.document;
    var event = ev || {};
    var role = event.role || 'text';
    var showWho = !ctx || ctx.showWho !== false;

    if (role === 'compaction') {
      if (event.kind === 'compaction_boundary') {
        var sep = el(doc, 'div', 'th-compaction');
        sep.setAttribute('role', 'separator');
        if (event.id) sep.dataset.id = String(event.id);
        var label = clean(event.text) || 'Conversation compacted';
        if (event.preTokens) label += ' · ' + event.preTokens + ' tokens before';
        sep.appendChild(el(doc, 'span', '', label));
        return sep;
      }
      var det = el(doc, 'details', 'th-compaction-summary');
      if (event.id) det.dataset.id = String(event.id);
      det.dataset.openKey = 'compaction:' + String(event.id || '');
      var sum = el(doc, 'summary', '', 'Compacted earlier history');
      det.appendChild(sum);
      var cbody = el(doc, 'div', 'th-body', clean(event.text));
      det.appendChild(cbody);
      return det;
    }

    var wrap = el(doc, 'div', 'th-msg ' + role + (showWho ? '' : ' th-cont'));
    wrap.dataset.id = String(event.id || '');
    wrap.dataset.role = role;

    if (role === 'thought') {
      var thought = el(doc, 'details', 'th-thought');
      thought.dataset.openKey = 'thought:' + String(event.id || '');
      thought.appendChild(el(doc, 'summary', '', 'Thinking'));
      var tbody = el(doc, 'div', 'th-body', clean(event.text));
      thought.appendChild(tbody);
      wrap.appendChild(thought);
      return wrap;
    }

    var whoText = '';
    if (role === 'user') whoText = WHO.user;
    else if (role === 'assistant') whoText = (ctx && ctx.agentLabel) || 'agent';
    else if (role === 'peer') {
      var peer = event.peer || {};
      var sender = peer.sender || 'peer';
      whoText = 'Peer · ' + peerKindLabel(peer.kind || event.kind) + ' · ' + sender;
    } else if (role === 'toolcall') whoText = WHO.toolcall;
    else if (role === 'tool') whoText = WHO.tool;
    else if (role === 'system') whoText = WHO.system;
    if (whoText && showWho) wrap.appendChild(el(doc, 'div', 'th-who', whoText));

    if (role === 'peer') {
      var peerMeta = event.peer || {};
      if (peerMeta.summary) {
        wrap.appendChild(el(doc, 'div', 'lc-peer-summary', peerMeta.summary));
      }
      var peerBody = clean(event.text || '');
      if (peerBody.length > 1200) {
        var pdet = el(doc, 'details', 'lc-peer-details');
        pdet.dataset.openKey = 'peer:' + String(event.id || '');
        pdet.appendChild(el(doc, 'summary', '', 'Show peer message (' + peerBody.length + ' chars)'));
        pdet.appendChild(el(doc, 'div', 'th-body', peerBody));
        wrap.appendChild(pdet);
      } else {
        wrap.appendChild(el(doc, 'div', 'th-body', peerBody || '(no message body)'));
      }
      appendTime(doc, wrap, event, showWho);
      return wrap;
    }

    if (role === 'toolcall') {
      var call = el(doc, 'div', 'th-body lc-toolcall');
      var nameEl = el(doc, 'span', 'lc-toolname', event.toolName || 'tool');
      call.appendChild(nameEl);
      var preview = toolPreview(event);
      if (preview) call.appendChild(el(doc, 'code', 'lc-toolinput', preview));
      if (event.input && event.input.length > preview.length + 20) {
        call.title = event.input;
      }
      wrap.appendChild(call);
      appendTime(doc, wrap, event, showWho);
      return wrap;
    }

    if (role === 'tool') {
      var resultBody = el(doc, 'div', 'th-body lc-toolresult');
      if (event.error) resultBody.classList.add('lc-error');
      var labelText = event.toolName || '';
      if (labelText) resultBody.appendChild(el(doc, 'span', 'lc-toolname', labelText));
      var resultText = clean(event.text);
      if (resultText.length > 1400) {
        var rdet = el(doc, 'details', 'lc-tool-details');
        rdet.dataset.openKey = 'result:' + String(event.id || '');
        rdet.appendChild(el(doc, 'summary', '', 'Output (' + resultText.length + ' chars)'));
        var pre = el(doc, 'pre', 'lc-tooltext', resultText);
        rdet.appendChild(pre);
        resultBody.appendChild(rdet);
      } else {
        resultBody.appendChild(el(doc, 'pre', 'lc-tooltext', resultText || '(empty result)'));
      }
      wrap.appendChild(resultBody);
      appendTime(doc, wrap, event, showWho);
      return wrap;
    }

    if (role === 'system' || role === 'text') {
      wrap.classList.add('status');
      wrap.appendChild(el(doc, 'div', 'th-body', clean(event.text)));
      return wrap;
    }

    // user / assistant / unknown prose role
    var body = el(doc, 'div', 'th-body' + ((event.kind === 'table') ? ' th-table' : ''), clean(event.text));
    wrap.appendChild(body);
    appendTime(doc, wrap, event, showWho);
    return wrap;
  }

  function buildList(doc, events, ctx) {
    var frag = doc.createDocumentFragment();
    var grouped = assignShowWho(events);
    var base = ctx || {};
    var lastDay = '';
    for (var i = 0; i < grouped.length; i++) {
      var item = grouped[i];
      var ts = String((item.event && item.event.ts) || '');
      var day = ts.slice(0, 10);
      if (day && day !== lastDay && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
        lastDay = day;
        frag.appendChild(el(doc, 'div', 'th-date', day));
      }
      var node = nodeFor(item.event, {
        doc: doc,
        showWho: item.showWho,
        agentLabel: base.agentLabel,
      });
      if (node) frag.appendChild(node);
    }
    return frag;
  }

  // Keyed, incremental reconciliation for the live event list.
  // Reuses each event's DOM node across polls/prepends so open <details>, text selection and scroll
  // position survive a live tail update. Nodes are created only for new keys, replaced only when
  // their derived presentation (speaker run label / assistant leaf label / role) changes, moved when
  // history is prepended, and removed when a reset/rewrite drops them. Duplicate event ids collapse.
  function syncList(container, events, ctx) {
    var doc = (container && container.ownerDocument) || global.document;
    var grouped = assignShowWho(events);
    var base = ctx || {};
    var prev = container.__lcNodes instanceof Map ? container.__lcNodes : new Map();
    var next = new Map();
    var desired = [];
    var seen = Object.create(null);
    var lastDay = '';

    function pushItem(item) {
      if (seen[item.key]) return;
      seen[item.key] = true;
      var p = prev.get(item.key);
      var reuse = false;
      if (p && p.kind === item.kind) {
        if (item.kind === 'date') reuse = p.day === item.day;
        else {
          reuse = p.event === item.event && p.showWho === item.showWho
            && (item.role !== 'assistant' || p.agentLabel === item.agentLabel)
            && p.role === item.role;
        }
      }
      var node;
      var openDetails = null;
      if (reuse) node = p.node;
      else {
        if (p && p.kind === 'event' && p.node && p.node.querySelectorAll) {
          openDetails = [];
          var oldDetails = p.node.querySelectorAll('details[data-open-key]');
          for (var di = 0; di < oldDetails.length; di++) {
            openDetails.push([oldDetails[di].dataset.openKey, oldDetails[di].open]);
          }
        }
        if (item.kind === 'date') node = el(doc, 'div', 'th-date', item.day);
        else node = nodeFor(item.event, {
          doc: doc,
          showWho: item.showWho,
          agentLabel: item.agentLabel,
        });
        if (openDetails && openDetails.length && node && node.querySelectorAll) {
          var newDetails = node.querySelectorAll('details[data-open-key]');
          for (var ni = 0; ni < newDetails.length; ni++) {
            for (var oi = 0; oi < openDetails.length; oi++) {
              if (newDetails[ni].dataset.openKey === openDetails[oi][0]) newDetails[ni].open = openDetails[oi][1];
            }
          }
        }
      }
      if (!node) return;
      next.set(item.key, {
        node: node, kind: item.kind, day: item.day,
        event: item.event, showWho: item.showWho, agentLabel: item.agentLabel, role: item.role,
      });
      desired.push(node);
    }

    for (var i = 0; i < grouped.length; i++) {
      var entry = grouped[i];
      var ev = entry.event || {};
      var ts = String(ev.ts || '');
      var day = ts.slice(0, 10);
      if (day && day !== lastDay && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
        lastDay = day;
        pushItem({ key: 'date:' + day, kind: 'date', day: day });
      }
      pushItem({
        key: 'event:' + String(ev.id || ('idx:' + i)),
        kind: 'event', event: ev, showWho: !!entry.showWho,
        agentLabel: base.agentLabel, role: ev.role || 'text',
      });
    }

    // Reconcile children in order: reuse/move existing nodes, insert new ones, remove leftovers.
    var cursor = container.firstElementChild;
    for (var j = 0; j < desired.length; j++) {
      var want = desired[j];
      if (cursor === want) {
        cursor = cursor.nextElementSibling;
        continue;
      }
      container.insertBefore(want, cursor);
    }
    while (cursor) {
      var after = cursor.nextElementSibling;
      container.removeChild(cursor);
      cursor = after;
    }
    container.__lcNodes = next;
  }

  // ---- HAR-25a / HAR-78 attachment lifecycle controller ------------------------------------
  // The live event stream is one active attachment at a time: session name + viewed leaf + streamKey +
  // fileId + monotonic attachGen. Switching session or leaf replaces it with fresh state (no per-leaf
  // cache); a same-session reattach/reconnect keeps the identity and resumes from the saved cursor.
  // The state machine lives here (not inline in index.html) so Node can unit-test generation fences,
  // aborts and bounded retention.
  var ATTACH_MAX_EVENTS = 1000;
  var ATTACH_MAX_CHARS = 1000000;

  function eventChars(ev) {
    if (!ev) return 0;
    var n = String(ev.text === undefined || ev.text === null ? '' : ev.text).length;
    if (ev.peer && ev.peer.summary) n += String(ev.peer.summary).length;
    return n;
  }

  function countEventChars(events) {
    var total = 0;
    for (var i = 0; i < (events ? events.length : 0); i++) total += eventChars(events[i]);
    return total;
  }

  function newAttachmentState(name, overrides) {
    var state = {
      session: String(name === undefined || name === null ? '' : name),
      status: 'idle', events: [], ids: new Set(), byId: Object.create(null), chars: 0,
      streamKey: '', startOffset: 0, endOffset: 0, hasOlder: false, hasNewer: false,
      leaf: null, speaker: '', viewedSessionId: '', processSessionId: '', rootSessionId: '',
      fileSize: 0, fileId: '', startAnchor: '', endAnchor: '', liveStatus: '', detail: '', code: '',
      attemptedAt: 0, inflight: false, loadingOlder: false, olderError: '', unseen: 0,
      boundaryLabel: '', lastError: '', gen: 0, resetGen: 0, loadGen: 0,
      attachGen: 0, loaded: false, trimPending: false, frontTrimmed: false,
      inflightPromise: null, loadPromise: null, olderPromise: null,
      inflightToken: null, olderToken: null, loadToken: null,
      _pollTimer: 0, _pollAbort: null, _loadAbort: null, _olderAbort: null,
    };
    if (overrides) {
      for (var k in overrides) if (Object.prototype.hasOwnProperty.call(overrides, k)) state[k] = overrides[k];
    }
    return state;
  }

  function attachmentIdentity(entry, session) {
    entry = entry || {};
    return {
      session: String(session !== undefined ? session : (entry.session || '')),
      viewedSessionId: String(entry.viewedSessionId || ''),
      streamKey: String(entry.streamKey || ''),
      fileId: String(entry.fileId || ''),
    };
  }

  function sameAttachment(a, b) {
    if (!a || !b) return false;
    return String(a.session || '') === String(b.session || '')
      && String(a.viewedSessionId || '') === String(b.viewedSessionId || '')
      && String(a.streamKey || '') === String(b.streamKey || '')
      && String(a.fileId || '') === String(b.fileId || '');
  }

  function trimEvents(entry, opts) {
    opts = opts || {};
    var maxEvents = opts.maxEvents || ATTACH_MAX_EVENTS;
    var maxChars = opts.maxChars || ATTACH_MAX_CHARS;
    var total = countEventChars(entry.events);
    var dropped = 0;
    if (!entry.ids) entry.ids = new Set();
    if (!entry.byId) entry.byId = Object.create(null);
    while (entry.events.length && (entry.events.length > maxEvents || total > maxChars)) {
      var old = entry.events.shift();
      total -= eventChars(old);
      dropped++;
      if (old && old.id) {
        entry.ids.delete(old.id);
        delete entry.byId[old.id];
      }
    }
    entry.chars = Math.max(0, total);
    if (dropped) {
      entry.frontTrimmed = true;
      if (opts.hasOlder) entry.hasOlder = true;
      if (typeof opts.onDrop === 'function') opts.onDrop(dropped);
    }
    return dropped;
  }

  function appendEvents(entry, incoming, opts) {
    opts = opts || {};
    if (!entry.byId) entry.byId = Object.create(null);
    if (!entry.ids) entry.ids = new Set();
    if (!Array.isArray(entry.events)) entry.events = [];
    var added = 0;
    var list = Array.isArray(incoming) ? incoming : [];
    for (var i = 0; i < list.length; i++) {
      var ev = list[i];
      if (!ev || !ev.id) continue;
      if (entry.ids.has(ev.id)) {
        var prev = entry.byId[ev.id];
        // Cross-poll revision of the same stable event id (e.g. streamed assistant text): replace the
        // stored event object so the keyed renderer refreshes its text instead of discarding the update.
        if (prev && JSON.stringify(prev) !== JSON.stringify(ev)) {
          var idx = entry.events.indexOf(prev);
          if (idx >= 0) { entry.events[idx] = ev; entry.byId[ev.id] = ev; added++; }
        }
        continue;
      }
      entry.ids.add(ev.id); entry.byId[ev.id] = ev; entry.events.push(ev); added++;
    }
    var maxEvents = opts.maxEvents || ATTACH_MAX_EVENTS;
    var maxChars = opts.maxChars || ATTACH_MAX_CHARS;
    var over = entry.events.length > maxEvents || countEventChars(entry.events) > maxChars;
    var dropped = 0;
    if (opts.atBottom === false) {
      entry.chars = countEventChars(entry.events);
      entry.trimPending = over;
    } else {
      dropped = trimEvents(entry, { maxEvents: maxEvents, maxChars: maxChars, hasOlder: true });
      entry.trimPending = false;
    }
    return { added: added, dropped: dropped };
  }

  function prependEvents(entry, incoming, opts) {
    opts = opts || {};
    if (!entry.byId) entry.byId = Object.create(null);
    if (!entry.ids) entry.ids = new Set();
    if (!Array.isArray(entry.events)) entry.events = [];
    var additions = [];
    var list = Array.isArray(incoming) ? incoming : [];
    for (var i = 0; i < list.length; i++) {
      var ev = list[i];
      if (!ev || !ev.id || entry.ids.has(ev.id)) continue;
      entry.ids.add(ev.id); entry.byId[ev.id] = ev; additions.push(ev);
    }
    if (additions.length) entry.events = additions.concat(entry.events);
    entry.chars = countEventChars(entry.events);
    var maxEvents = opts.maxEvents || ATTACH_MAX_EVENTS;
    var maxChars = opts.maxChars || ATTACH_MAX_CHARS;
    var over = entry.events.length > maxEvents || entry.chars > maxChars;
    // Never front-trim an older page just fetched: the events are at the front (oldest), so trimming
    // here would silently discard the page while loadEarlier advances its cursor past them. Defer the
    // trim until the reader is back at the bottom, matching the scrolled-up append rule.
    entry.trimPending = over;
    return { added: additions.length, dropped: 0 };
  }

  // Apply a fresh tail snapshot (initial load, reset or leaf replacement). Callers fenced by the
  // controller should cancel old requests first; this also clears per-attachment transient errors and
  // advances both attachGen (attachment identity) and resetGen (stream state).
  function applyTailToEntry(entry, d, opts) {
    opts = opts || {};
    d = d || {};
    var prevKey = String(entry.streamKey || '');
    var prevViewed = String(entry.viewedSessionId || '');
    var nextKey = String(d.streamKey || '');
    var nextViewed = String(d.viewedSessionId || '');
    var identityChanged = !!((prevKey && nextKey && prevKey !== nextKey)
      || (prevViewed && nextViewed && prevViewed !== nextViewed));
    var events = [];
    var ids = new Set();
    var byId = Object.create(null);
    var incoming = Array.isArray(d.events) ? d.events : [];
    for (var i = 0; i < incoming.length; i++) {
      var ev = incoming[i];
      if (!ev || !ev.id || ids.has(ev.id)) continue;
      ids.add(ev.id); byId[ev.id] = ev; events.push(ev);
    }
    entry.status = 'ready';
    entry.events = events; entry.ids = ids; entry.byId = byId;
    entry.chars = countEventChars(events);
    entry.streamKey = nextKey; entry.startOffset = Number(d.startOffset) || 0; entry.endOffset = Number(d.endOffset) || 0;
    entry.fileId = String(d.fileId || ''); entry.startAnchor = String(d.startAnchor || ''); entry.endAnchor = String(d.endAnchor || '');
    entry.hasOlder = !!d.hasOlder; entry.hasNewer = !!d.hasNewer;
    entry.leaf = d.leaf || null; entry.speaker = String(d.speaker || ''); entry.viewedSessionId = nextViewed;
    entry.processSessionId = String(d.processSessionId || ''); entry.rootSessionId = String(d.rootSessionId || '');
    entry.fileSize = Number(d.fileSize) || 0; entry.liveStatus = String(d.liveStatus || '');
    entry.detail = ''; entry.code = ''; entry.lastError = ''; entry.olderError = ''; entry.loadingOlder = false;
    entry.loadToken = null; entry.inflight = false; entry.inflightToken = null; entry.olderToken = null;
    entry.unseen = 0; entry.trimPending = false; entry.frontTrimmed = false;
    var initialDropped = 0;
    if (opts.deferTrim && !identityChanged) {
      entry.trimPending = entry.events.length > ATTACH_MAX_EVENTS || entry.chars > ATTACH_MAX_CHARS;
    } else {
      initialDropped = trimEvents(entry, { hasOlder: false });
      if (initialDropped > 0) entry.hasOlder = true;
    }
    entry.attemptedAt = typeof opts.now === 'function' ? opts.now() : Date.now();
    entry.attachGen = (entry.attachGen || 0) + 1;
    entry.resetGen = (entry.resetGen || 0) + 1;
    entry.loaded = true;
    if (identityChanged) {
      entry.boundaryLabel = 'Now viewing ' + (entry.speaker || (entry.leaf && entry.leaf.label) || entry.viewedSessionId || '');
    }
    return { identityChanged: identityChanged, prevKey: prevKey, prevViewed: prevViewed, nextKey: nextKey, nextViewed: nextViewed, dropped: initialDropped };
  }

  function createAttachmentController(options) {
    options = options || {};
    var entries = options.entries || Object.create(null);
    var fetchImpl = options.fetch;
    if (typeof fetchImpl !== 'function') throw new TypeError('MuxLiveChat.createAttachmentController requires a fetch function');
    var notify = options.notify || function () {};
    var isActive = options.isActive || function () { return true; };
    var atBottom = options.atBottom || function () { return true; };
    var now = options.now || function () { return Date.now(); };
    var schedule = options.setTimeout || function (fn, ms) { return setTimeout(fn, ms); };
    var unschedule = options.clearTimeout || function (id) { return clearTimeout(id); };
    var AbortCtor = options.AbortController !== undefined
      ? options.AbortController
      : (typeof AbortController !== 'undefined' ? AbortController : null);
    var onReplace = options.onReplace || function () {};
    var activeSession = String(options.session || '');
    var api = {};

    function makeAbort() {
      if (!AbortCtor) return null;
      try {
        var c = new AbortCtor();
        return { signal: c.signal, abort: function () { try { c.abort(); } catch (e) {} } };
      } catch (e) { return null; }
    }
    function abortField(e, key) {
      var ctl = e && e[key];
      if (ctl) {
        try { ctl.abort(); } catch (e2) {}
        e[key] = null;
      }
    }
    function clearTimer(e) {
      if (e && e._pollTimer) {
        try { unschedule(e._pollTimer); } catch (e2) {}
        e._pollTimer = 0;
      }
    }
    function cancelEntryWork(e) {
      if (!e) return;
      clearTimer(e);
      abortField(e, '_loadAbort');
      abortField(e, '_pollAbort');
      abortField(e, '_olderAbort');
      e.loadToken = null; e.inflightToken = null; e.olderToken = null;
      e.inflight = false; e.loadingOlder = false;
      if (e.status === 'loading') e.status = 'idle';
    }
    function schedulePoll(name, e, delay) {
      clearTimer(e);
      e._pollTimer = schedule(function () {
        e._pollTimer = 0;
        if (entries[name] !== e) return;
        api.poll(name);
      }, delay);
    }
    function startFetch(name, params, ctl) {
      try {
        return Promise.resolve(fetchImpl(name, params, { signal: ctl ? ctl.signal : undefined }));
      } catch (e) {
        return Promise.reject(e);
      }
    }
    function activate(name) {
      name = String(name === undefined || name === null ? '' : name);
      if (activeSession === name) {
        if (!entries[name]) entries[name] = newAttachmentState(name);
        return entries[name];
      }
      var oldKeys = Object.keys(entries);
      for (var i = 0; i < oldKeys.length; i++) {
        cancelEntryWork(entries[oldKeys[i]]);
        delete entries[oldKeys[i]];
      }
      var prevSession = activeSession;
      activeSession = name;
      entries[name] = newAttachmentState(name);
      onReplace(name, { sessionSwitch: true, prevSession: prevSession, identityChanged: true });
      return entries[name];
    }

    function load(name, opts) {
      opts = opts || {};
      var e = activate(name);
      if (e.status === 'loading' || e.status === 'ready') return e;
      if (e.status === 'unsupported') return e;
      if (!opts.force && e.attemptedAt && now() - e.attemptedAt < 5000) return e;
      clearTimer(e);
      abortField(e, '_loadAbort');
      abortField(e, '_olderAbort');
      e.status = 'loading'; e.attemptedAt = now(); e.lastError = ''; e.code = ''; e.detail = '';
      var gen = e.attachGen || 0;
      var token = {};
      var ctl = makeAbort();
      e.loadToken = token; e._loadAbort = ctl;
      var p = startFetch(name, {}, ctl).then(function (d) {
        if (entries[name] !== e || e.attachGen !== gen || e.loadToken !== token) return;
        e.loadToken = null; e._loadAbort = null;
        if (d && d.ok) {
          cancelEntryWork(e);
          var loadInfo = applyTailToEntry(e, d, { now: now });
          if (loadInfo.identityChanged) onReplace(name, loadInfo);
          else e.boundaryLabel = '';
          e.sig = '';
          notify(name, 'load');
        } else {
          if (d && d.code === 'aborted') {
            e.status = 'unavailable'; e.code = 'aborted'; e.detail = 'aborted'; e.attemptedAt = 0;
            notify(name, 'status'); return;
          }
          e.status = (d && d.code === 'unsupported') ? 'unsupported' : 'unavailable';
          e.code = (d && d.code) || 'error'; e.detail = (d && d.detail) || ''; e.attemptedAt = now();
          notify(name, 'status');
        }
      }, function (err) {
        if (entries[name] !== e || e.attachGen !== gen || e.loadToken !== token) return;
        e.loadToken = null; e._loadAbort = null;
        if (err && (err.name === 'AbortError' || err.code === 'aborted')) {
          e.status = 'unavailable'; e.code = 'aborted'; e.detail = 'aborted'; e.attemptedAt = 0;
          notify(name, 'status'); return;
        }
        e.status = 'unavailable'; e.code = 'network'; e.detail = String(err && err.message || err); e.attemptedAt = now();
        notify(name, 'status');
      });
      e.loadPromise = p;
      return e;
    }

    function poll(name, opts) {
      opts = opts || {};
      var e = entries[name];
      if (!e || e.status !== 'ready' || e.inflight) return e || null;
      if (!isActive(name)) return e;
      var gen = e.attachGen || 0;
      var resetGen = e.resetGen || 0;
      var keyAt = String(e.streamKey || '');
      clearTimer(e);
      abortField(e, '_pollAbort');
      var token = {};
      var ctl = makeAbort();
      e.inflight = true; e.inflightToken = token; e._pollAbort = ctl;
      var params = { key: e.streamKey, gen: e.fileId, sig: e.endAnchor, after: e.endOffset };
      var p = startFetch(name, params, ctl).then(function (d) {
        if (entries[name] !== e || e.attachGen !== gen || (e.resetGen || 0) !== resetGen
          || String(e.streamKey || '') !== keyAt || e.inflightToken !== token) return;
        e.inflight = false; e.inflightToken = null; e._pollAbort = null;
        if (!isActive(name)) return;
        if (!d || !d.ok) {
          if (d && d.code === 'aborted') return;
          if (d && ['unknown-session', 'no-gateway-session', 'unresolved-transcript', 'unresolved-leaf', 'ambiguous-gateway', 'stale-session', 'unsupported'].includes(d.code)) {
            e.status = d.code === 'unsupported' ? 'unsupported' : 'unavailable';
            e.code = d.code; e.detail = d.detail || ''; e.attemptedAt = now();
            notify(name, 'status');
          } else {
            e.lastError = (d && (d.detail || d.code)) || 'poll failed';
            notify(name, 'poll');
          }
          return;
        }
        if (d.reset) {
          cancelEntryWork(e);
          var info = applyTailToEntry(e, d, { now: now });
          if (info.identityChanged) onReplace(name, info);
          if (!info.identityChanged && (d.resetReason === 'file-changed' || d.resetReason === 'rewritten')) {
            e.boundaryLabel = 'Archive changed — live stream restarted';
          } else if (!info.identityChanged && d.resetReason === 'truncated') {
            e.boundaryLabel = 'Live stream restarted';
          }
          notify(name, 'poll');
          if (d.hasNewer) schedulePoll(name, e, 50);
          return;
        }
        var wasAtBottom = atBottom(name);
        var res = appendEvents(e, Array.isArray(d.events) ? d.events : [], { atBottom: wasAtBottom });
        var added = res.added;
        var prevStatus = e.liveStatus;
        e.endOffset = Number(d.endOffset) || e.endOffset;
        if (d.endAnchor !== undefined) e.endAnchor = String(d.endAnchor || '');
        e.hasNewer = !!d.hasNewer;
        if (d.speaker) e.speaker = d.speaker;
        if (d.leaf) e.leaf = d.leaf;
        if (d.liveStatus !== undefined) e.liveStatus = String(d.liveStatus || '');
        e.lastError = '';
        if (added > 0 && !wasAtBottom) e.unseen = (e.unseen || 0) + added;
        if (added > 0 || res.dropped > 0 || d.hasNewer || e.liveStatus !== prevStatus) {
          if (e.liveStatus !== prevStatus) notify(name, 'status');
          else notify(name, 'poll');
        }
        if (d.hasNewer) schedulePoll(name, e, 30);
      }, function (err) {
        if (entries[name] !== e || e.attachGen !== gen || (e.resetGen || 0) !== resetGen
          || String(e.streamKey || '') !== keyAt || e.inflightToken !== token) return;
        e.inflight = false; e.inflightToken = null; e._pollAbort = null;
        if (err && (err.name === 'AbortError' || err.code === 'aborted')) return;
        e.lastError = String(err && err.message || err);
        notify(name, 'poll');
      });
      e.inflightPromise = p;
      return e;
    }

    function loadEarlier(name, opts) {
      opts = opts || {};
      var hop = opts.hop || 0;
      var e = entries[name];
      if (!e || e.status !== 'ready' || e.loadingOlder) return e || null;
      // Front trimming discards oldest events, so the saved cursor no longer points at the retained
      // front. Before paging again, rebase from a fresh tail and page earlier from its known cursor.
      var needsRebase = !!e.frontTrimmed && !opts.rebased;
      if (!needsRebase && !(e.hasOlder && e.startOffset > 0)) return e;
      var prevStart = Number(e.startOffset) || 0;
      var gen = e.attachGen || 0;
      var resetGen = e.resetGen || 0;
      var keyAt = String(e.streamKey || '');
      clearTimer(e);
      abortField(e, '_olderAbort');
      var token = {};
      var ctl = makeAbort();
      e.loadingOlder = true; e.olderError = ''; e.olderToken = token; e._olderAbort = ctl;
      var params = needsRebase ? {} : { key: e.streamKey, gen: e.fileId, sig: e.startAnchor, before: e.startOffset };
      var p = startFetch(name, params, ctl).then(function (d) {
        if (entries[name] !== e || e.attachGen !== gen || (e.resetGen || 0) !== resetGen
          || String(e.streamKey || '') !== keyAt || e.olderToken !== token) return;
        if (needsRebase) {
          if (!isActive(name)) {
            e.loadingOlder = false; e.olderToken = null; e._olderAbort = null;
            return;
          }
          if (!d || !d.ok) {
            e.loadingOlder = false; e.olderToken = null; e._olderAbort = null;
            if (d && d.code === 'aborted') return;
            e.olderError = (d && (d.detail || d.code)) || 'load failed';
            notify(name, 'older');
            return;
          }
          cancelEntryWork(e);
          var baseInfo = applyTailToEntry(e, d, { now: now, deferTrim: true });
          if (baseInfo.identityChanged) {
            // The fresh tail moved to another leaf: stay on that leaf's new tail instead of paging
            // the old leaf's cursor into it; applyTailToEntry already enforced normal retention.
            onReplace(name, baseInfo);
            e.sig = '';
            notify(name, 'poll');
            notify(name, 'older');
            return;
          }
          e.boundaryLabel = ''; e.sig = '';
          notify(name, 'poll');
          if (entries[name] === e && e.status === 'ready' && e.hasOlder && e.startOffset > 0) {
            api.loadEarlier(name, { rebased: true, hop: 0 });
          } else {
            notify(name, 'older');
          }
          return;
        }
        e.loadingOlder = false; e.olderToken = null; e._olderAbort = null;
        if (!isActive(name)) return;
        if (!d || !d.ok) {
          if (d && d.code === 'aborted') return;
          e.olderError = (d && (d.detail || d.code)) || 'load failed';
          notify(name, 'older');
          return;
        }
        if (d.reset) {
          cancelEntryWork(e);
          var info = applyTailToEntry(e, d, { now: now });
          if (info.identityChanged) onReplace(name, info);
          if (!info.identityChanged && (d.resetReason === 'file-changed' || d.resetReason === 'rewritten')) {
            e.boundaryLabel = 'Archive changed — live stream restarted';
          } else if (!info.identityChanged && d.resetReason === 'truncated') {
            e.boundaryLabel = 'Live stream restarted';
          }
          notify(name, 'poll');
          return;
        }
        var res = prependEvents(e, Array.isArray(d.events) ? d.events : [], { hasOlder: false });
        var added = res.added;
        var nextStart = Number(d.startOffset);
        var startNum = Number.isFinite(nextStart) ? nextStart : 0;
        // The cursor must move strictly backwards. A server that reports the same start offset would
        // otherwise make "Load earlier" fetch forever; an overlap-only page gets one automatic hop.
        var stalled = startNum >= prevStart;
        e.startOffset = startNum;
        e.hasOlder = !!d.hasOlder && !stalled;
        if (d.startAnchor !== undefined) e.startAnchor = String(d.startAnchor || '');
        if (e.events.length && e.startOffset === 0) e.hasOlder = false;
        if (!stalled && added === 0 && e.hasOlder && startNum < prevStart && hop < 1) {
          api.loadEarlier(name, { hop: hop + 1, rebased: !!opts.rebased });
          return;
        }
        notify(name, 'older');
      }, function (err) {
        if (entries[name] !== e || e.attachGen !== gen || (e.resetGen || 0) !== resetGen
          || String(e.streamKey || '') !== keyAt || e.olderToken !== token) return;
        e.loadingOlder = false; e.olderToken = null; e._olderAbort = null;
        if (err && (err.name === 'AbortError' || err.code === 'aborted')) return;
        e.olderError = String(err && err.message || err);
        notify(name, 'older');
      });
      e.olderPromise = p;
      return e;
    }

    function refresh(name) {
      var e = entries[name] || activate(name);
      if (e.status === 'ready') { api.poll(name); return e; }
      clearTimer(e);
      abortField(e, '_loadAbort'); abortField(e, '_pollAbort'); abortField(e, '_olderAbort');
      e.loadToken = null; e.inflightToken = null; e.olderToken = null;
      e.status = 'idle'; e.attemptedAt = 0; e.code = ''; e.detail = ''; e.lastError = ''; e.olderError = '';
      return load(name, { force: true });
    }

    // Same-session reconnect/re-attach: keep the attachment identity and saved cursor/anchors, clear any
    // backoff, and reconcile immediately instead of waiting for the 2s/5s timer.
    function reconcile(name) {
      var e = entries[name];
      if (!e) return null;
      clearTimer(e);
      if (e.status === 'ready') {
        abortField(e, '_pollAbort');
        e.inflight = false; e.inflightToken = null;
        e.lastError = '';
        return poll(name);
      }
      if (e.status === 'loading') {
        // A load already in flight will reconcile itself; do not start a duplicate request.
        e.attemptedAt = 0;
        return e;
      }
      if (e.status === 'unsupported') return e;
      e.attemptedAt = 0; e.lastError = ''; e.detail = ''; e.code = '';
      return load(name, { force: true });
    }

    function trimAtBottom(name) {
      var e = entries[name];
      if (!e || !e.trimPending) return 0;
      if (!atBottom(name)) return 0;
      var dropped = trimEvents(e, { hasOlder: true });
      e.trimPending = false;
      return dropped;
    }

    api = {
      entries: entries,
      activeSession: function () { return activeSession; },
      activate: activate,
      entry: activate,
      stateFor: function (name) { return entries[name] || null; },
      load: load,
      poll: poll,
      loadEarlier: loadEarlier,
      refresh: refresh,
      reconcile: reconcile,
      trimAtBottom: trimAtBottom,
      applyTail: function (name, d, opts) {
        var e = entries[name];
        if (!e || activeSession !== name) {
          return { identityChanged: false, missing: true, prevKey: '', prevViewed: '', nextKey: '', nextViewed: '', dropped: 0 };
        }
        cancelEntryWork(e);
        var info = applyTailToEntry(e, d, { now: now });
        if (info.identityChanged) onReplace(name, info);
        return info;
      },
      appendEvents: appendEvents,
      prependEvents: prependEvents,
      abort: function (name) {
        var e = entries[name];
        if (!e) return;
        var wasLoading = e.status === 'loading';
        cancelEntryWork(e);
        if (wasLoading) {
          e.status = 'unavailable'; e.code = 'aborted'; e.detail = 'aborted'; e.attemptedAt = 0;
          notify(name, 'status');
        }
      },
      maxEvents: ATTACH_MAX_EVENTS,
      maxChars: ATTACH_MAX_CHARS,
    };
    return api;
  }

  global.MuxLiveChat = {
    nodeFor: nodeFor,
    buildList: buildList,
    syncList: syncList,
    assignShowWho: assignShowWho,
    speakerKey: speakerKey,
    ATTACH_MAX_EVENTS: ATTACH_MAX_EVENTS,
    ATTACH_MAX_CHARS: ATTACH_MAX_CHARS,
    newAttachmentState: newAttachmentState,
    attachmentIdentity: attachmentIdentity,
    sameAttachment: sameAttachment,
    appendEvents: appendEvents,
    prependEvents: prependEvents,
    trimEvents: trimEvents,
    countEventChars: countEventChars,
    applyTailToEntry: applyTailToEntry,
    createAttachmentController: createAttachmentController,
    BUILD: '2027-01-02-har78-livechat-hygiene',
  };
})(typeof window === 'undefined' ? globalThis : window);
