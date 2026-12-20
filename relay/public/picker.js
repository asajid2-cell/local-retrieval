(function installMuxResumePicker(global) {
  'use strict';

  // Resume-from-archive picker (phone). Reads the first page directly from the PC discovery API,
  // filters that compact set in the browser, and on a tap asks the PC to bring that chat back with
  // the EXISTING intent-fenced `startmux` app-command.
  //
  // AUTHORITY: nothing in this file authorizes anything. `startmux` is authorized only by the signed
  // session.create principal proof the desktop bridge mints and muxd verifies; the relay carries that
  // proof through unchanged. The intentId this file rides on has exactly one meaning — collapsing a
  // double-tap into one resume. It is a dedupe key, never a capability.
  //
  // The picker also never sends a command line, an exe, or a local path: the row it holds is opaque
  // ids plus display text, and the payload is {type, sessionId, tool, muxName} and nothing else.

  var DEFAULTS = { pollIntervalMs: 1200, pollTimeoutMs: 60000, offlineTimeoutMs: 4000 };

  // Mirrors the relay's strictMuxName (server.js:118): [A-Za-z0-9_.-], 48 chars, and the sanitized
  // form must EQUAL the raw — the relay refuses a stray character rather than mangling it.
  var SAFE_MUX = /^[A-Za-z0-9_.-]{1,48}$/;

  function sanitizeMuxName(value) {
    return String(value == null ? '' : value).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48);
  }

  // A pushed muxName that did not survive the relay's normalization arrives as '' — deriving a valid
  // one from the opaque id keeps that chat resumable instead of dead-ending the tap on a name the user
  // never chose and cannot see.
  function muxNameFor(chat) {
    var c = chat || {};
    var pushed = String(c.muxName == null ? '' : c.muxName).trim();
    if (SAFE_MUX.test(pushed)) return pushed;
    // The 48-char ceiling is a length rule, not a verdict on the name: a long-but-clean name is the
    // user's own, so trim it rather than swap in a derived one they never chose and cannot recognize.
    if (/^[A-Za-z0-9_.-]+$/.test(pushed)) return pushed.slice(0, 48);
    var derived = sanitizeMuxName((c.tool || 'chat') + '-' + (c.id || ''));
    // A derived name of bare separators ('-') would resume a tab the user cannot recognize and ask the
    // PC for a session literally named '-'; without a letter or digit there is no name to resume.
    if (!/[A-Za-z0-9]/.test(derived)) return '';
    return SAFE_MUX.test(derived) ? derived : '';
  }

  // The relay only accepts claude|codex; anything else must travel as '' so the row still resumes on
  // its sessionId instead of being refused with a 400 the user cannot act on.
  function toolFor(chat) {
    var tool = String((chat && chat.tool) || '').trim().toLowerCase();
    return tool === 'claude' || tool === 'codex' ? tool : '';
  }

  function haystack(chat) {
    var c = chat || {};
    return [c.title, c.tool, c.cwd, c.workspaceLabel, c.muxName]
      .map(function (v) { return String(v == null ? '' : v); })
      .join(' ')
      .toLowerCase();
  }

  // Every whitespace-separated token must appear in the row: "cortex claude" narrows, it never widens.
  // Filtering is client-side on purpose — the whole index is already in hand, so typing costs no round
  // trip and the search string never leaves the phone.
  function filterChats(chats, query) {
    var rows = Array.isArray(chats) ? chats.slice() : [];
    var tokens = String(query == null ? '' : query).toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return rows;
    return rows.filter(function (chat) {
      var hay = haystack(chat);
      return tokens.every(function (token) { return hay.indexOf(token) >= 0; });
    });
  }

  // "Can a resume start now?" is answered by the LEASER clocks the relay keeps for this PC, and there
  // are two leasers: the heavy desktop app while it is OPEN and the always-on headless bridge while it
  // is CLOSED (the bridge suppresses itself whenever the app is running, so exactly one drains the
  // queue). Each push lights its own clock, so `appLive || bridgeLive` is the honest signal.
  //
  // The desktop app is deliberately NOT the requirement. A resume is a session operation, and no
  // session operation may depend on the Win32 app being open: the discovery catalogue is served by
  // the same always-on server that leases `startmux`, and that server is up whether or not a window
  // is. Naming the app as the requirement told users a running PC bridge was not enough.
  function leaserLive(state) {
    var s = state || {};
    return s.appLive === true || s.bridgeLive === true;
  }

  // Every branch produces a visible line; none of them names the desktop app as a prerequisite.
  function freshness(state) {
    var s = state || {};
    var count = Array.isArray(s.chats) ? s.chats.length : 0;
    if (s.error) return { state: 'error', live: false, label: s.error };
    if (!s.loaded) return { state: 'loading', live: false, label: 'Connecting to your PC archive…' };
    if (!count) return {
      state: 'empty', live: false,
      label: 'No resumable chats are visible in the PC archive.',
    };
    if (leaserLive(s)) return {
      state: 'live', live: true,
      label: '● PC bridge live — a resume starts now',
    };
    return {
      state: 'offline', live: false,
      label: '○ PC archive connected — a resume will queue until the PC bridge answers',
    };
  }

  function createPicker(deps) {
    var d = deps || {};
    var base = d.base || '';
    var fetchFn = d.fetch || (global.fetch ? global.fetch.bind(global) : null);
    var postIntent = d.postIntent || global.postIntent;
    var sleep = d.sleep || function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
    var confirmFn = d.confirm || (global.confirm ? global.confirm.bind(global) : null);
    var now = d.now || function () { return Date.now(); };
    var pollIntervalMs = d.pollIntervalMs || DEFAULTS.pollIntervalMs;
    var pollTimeoutMs = d.pollTimeoutMs || DEFAULTS.pollTimeoutMs;
    var offlineTimeoutMs = d.offlineTimeoutMs || DEFAULTS.offlineTimeoutMs;
    var discoveryUrl = d.discoveryUrl || '/multiplex/pc/api/discovery/chats?offset=0&limit=100&sort=recent';

    var state = {
      chats: [], query: '', host: '', updatedAt: 0, ageMs: null,
      appLive: false, bridgeLive: false, loaded: false, error: '',
    };

    // The catalogue comes from the PC's always-on discovery server; whether a RESUME would be picked
    // up now comes from the relay's projection health, which mirrors each leaser's own heartbeat.
    async function readLeaser() {
      try {
        var res = await fetchFn(base + '/api/projects');
        if (!res || !res.ok) return;
        var body = (await res.json()) || {};
        state.appLive = body.appLive === true;
        state.bridgeLive = body.bridgeLive === true;
      } catch (error) { /* an unreadable health read is not a verdict on the catalogue */ }
    }

    async function load() {
      var res;
      try {
        res = await fetchFn(discoveryUrl);
      } catch (error) {
        state.appLive = false;
        state.error = 'could not reach the PC archive: ' + ((error && error.message) || error);
        return state;
      }
      if (!res || !res.ok) {
        state.appLive = false;
        state.error = 'could not load the PC archive (HTTP ' + ((res && res.status) || 0) + ')';
        return state;
      }
      var body = (await res.json()) || {};
      // `resumable:false` is the PC saying it could not build a trusted resume for that chat; the
      // picker must not offer it, because tapping it would be a promise the PC cannot keep.
      state.chats = (Array.isArray(body.rows) ? body.rows : [])
        .filter(function (c) { return c && c.id && c.resumable !== false; });
      state.host = '';
      state.updatedAt = now();
      state.ageMs = 0;
      state.loaded = true;
      state.error = '';
      await readLeaser();
      return state;
    }

    function visible() { return filterChats(state.chats, state.query); }
    function setQuery(query) { state.query = String(query == null ? '' : query); return visible(); }

    // The relay answers a refused startmux with {error, detail} — the detail is the sentence that
    // actually tells the user what to do ("local copy is already running" + which chat holds it), so
    // it must reach the screen rather than being flattened into a status code.
    async function refusalText(res) {
      var body = null;
      try { body = await res.json(); } catch (error) { body = null; }
      var parts = [];
      if (body && body.error) parts.push(String(body.error));
      if (body && body.detail) parts.push(String(body.detail));
      if (!parts.length) parts.push('HTTP ' + ((res && res.status) || 0));
      return parts.join(' — ');
    }

    // Terminal truth is resolved by the durable intent first: an accepted startmux is journaled, so a
    // by-intent lookup still resolves the SAME command after a reload, when the in-memory id is gone.
    // Falling back to the id keeps the picker usable against a relay that has not learned the route.
    async function poll(id, intentId, deadlineMs) {
      if (intentId && typeof global.pollIntent === 'function') {
        return global.pollIntent(intentId, {
          base: base, fetch: fetchFn, timeoutMs: deadlineMs, intervalMs: pollIntervalMs, now: now, sleep: sleep,
        });
      }
      var until = now() + deadlineMs;
      var last = { status: 'pending', detail: '' };
      while (now() < until) {
        await sleep(pollIntervalMs);
        try {
          var res = await fetchFn(base + '/api/app-commands/' + encodeURIComponent(id));
          if (res && res.ok) {
            var body = (await res.json()) || {};
            last = { status: String(body.status || ''), detail: String(body.detail || '') };
            if (last.status === 'done' || last.status === 'failed') return last;
          }
        } catch (error) { /* a transient poll miss is not an outcome; keep asking until the deadline */ }
      }
      return last;
    }

    // On a reload, intent-journal.js is loaded before picker.js. Resolve every accepted resume before the
    // user taps again, so an in-flight startmux is not silently forgotten across a refresh.
    async function recoverPending() {
      if (typeof global.recoverPendingIntents !== 'function') return [];
      return global.recoverPendingIntents({ base: base, fetch: fetchFn });
    }
    recoverPending();

    // One tap. Deliberately NOT guarded by an in-flight lock: a double-tap must reach the relay twice
    // and be collapsed THERE, because the intent journal — not the button's disabled state — is what
    // makes this idempotent across a reload, a flaky retry, or a second phone.
    async function resume(chat, launchMode) {
      var tookOver = false;
      if (launchMode && launchMode !== 'native' && launchMode !== 'gateway') return { state: 'failed', muxName: '', detail: 'Unsupported resume mode.' };
      if (launchMode === 'gateway' && toolFor(chat) !== 'claude') return { state: 'failed', muxName: '', detail: 'Codex requires a new Gateway handoff chat, not same-chat resume.' };
      var muxName = muxNameFor(chat);
      // A refused resume has to name a cause the user can act on, so "the PC would not answer" must not
      // be reported as "your chat is ambiguous". The distinction matters because the two are not equally
      // fatal: an AMBIGUOUS answer is the PC's own verdict and still refuses the tap, but a listing we
      // could not READ tells us nothing, and treating it as fatal made the whole resume hinge on a second
      // endpoint that this file has no authority over. That endpoint is relay-owned, its route runs the
      // synchronous legacy-tmux probe, and it is polled every 4s by every open tab, so it is the least
      // reliable answer in the sequence — while the relay independently refuses a genuine second writer at
      // startmux time (ensureNoLocalOwnerForMuxName against the PC's own live-agent scan, which is
      // authoritative in a way this listing is not). Refusing here therefore produced the worst of both:
      // a dead-end the user cannot act on, for a condition the relay would have caught anyway.
      try {
        var liveResponse = await fetchFn(base + '/api/sessions');
        var liveRows = liveResponse && liveResponse.ok ? await liveResponse.json() : null;
        if (Array.isArray(liveRows)) {
          var owners = liveRows.filter(function (row) {
            return row.alive && !row.identityPending && row.generationId
              && (row.sessionId === chat.id || (Array.isArray(row.aliases) && row.aliases.includes(chat.id)));
          });
          if (owners.length > 1) return { state: 'failed', muxName: '', detail: 'Multiple live owners; refresh and resolve ownership before resuming.' };
          if (owners.length === 1) muxName = muxNameFor({ muxName: owners[0].name });
        }
      } catch (error) { /* unreadable listing: fall through to the name we already hold and let the relay decide */ }
      if (!muxName) return { state: 'failed', muxName: '', detail: 'this chat has no resumable session name' };
      var payload = {
        type: 'startmux',
        sessionId: String((chat && chat.id) || ''),
        tool: toolFor(chat),
        muxName: muxName,
      };
      if (launchMode) payload.launchMode = launchMode;
      var res;
      try {
        res = await postIntent(base + '/api/app-commands', payload, 'resume');
      } catch (error) {
        return { state: 'failed', muxName: muxName, detail: 'could not queue the resume: ' + ((error && error.message) || error) };
      }
      if (!res.ok && res.status === 409 && confirmFn) {
        // The one refusal the user can actually resolve: the chat is already open in a local PC
        // terminal, so the relay stopped here to avoid a second writer. The PC already knows how to
        // resolve it — stop that exact owner and verify the handover before muxd starts the
        // replacement — and the relay honors that on `takeover`. So ASK, naming what will be stopped,
        // and only then retry. Without this the button is a dead end for any chat that is currently
        // running on the PC, which is how a live chat reads as "it doesn't let us resume".
        var refusal = await refusalText(res);
        var agreed = false;
        try { agreed = confirmFn(refusal + '\n\nStop that local copy and open it in the terminal here instead?'); }
        catch (error) { agreed = false; }
        if (agreed) {
          // `takeover` is part of the intent signature, so this is a NEW intent — never a replay of
          // the refused one, and never deduped against it.
          payload.takeover = true;
          try {
            res = await postIntent(base + '/api/app-commands', payload, 'resume-takeover');
          } catch (error) {
            return { state: 'failed', muxName: muxName, detail: 'could not queue the takeover: ' + ((error && error.message) || error) };
          }
          tookOver = true;
        }
      }
      if (!res.ok) {
        return { state: 'failed', muxName: muxName, status: res.status, detail: await refusalText(res) };
      }
      var queued = (await res.json()) || {};
      // Re-read the leaser clocks NOW rather than at page load: the heartbeat may have lapsed since this
      // picker was opened (the chats page never loads the catalogue at all), and the deadline below has
      // to describe the PC as it is at this moment.
      await readLeaser();
      // A silent PC gets a short deadline so the UI says "queued" quickly instead of spinning for a
      // minute at a bridge that is not listening. The command itself stays queued either way.
      var outcome = await poll(queued.id, queued.intentId, leaserLive(state) ? pollTimeoutMs : offlineTimeoutMs);
      var result = {
        muxName: muxName,
        id: queued.id,
        intentId: queued.intentId || '',
        deduplicated: queued.deduplicated === true,
        status: outcome.status,
        detail: outcome.detail,
        tookOver: tookOver,
      };
      if (outcome.attach && typeof outcome.attach === 'object') result.attach = outcome.attach;
      if (outcome.status === 'done') {
        result.state = 'done';
        result.detail = (outcome.detail || 'mux session started')
          + (tookOver ? ' (the local copy was stopped first)' : '');
        if (typeof d.loadSessions === 'function') {
          // Refresh the tab strip AND select the freshly hosted tab — the resume is only finished when
          // the user is looking at the session, not when the command says done.
          try { await d.loadSessions(muxName); } catch (error) { /* the tab poll retries on its own */ }
        }
        return result;
      }
      if (outcome.status === 'failed') {
        result.state = 'failed';
        result.detail = outcome.detail || 'the PC refused the resume';
        return result;
      }
      result.state = 'queued';
      result.detail = leaserLive(state)
        ? 'still waiting on the PC — the resume stays queued and starts when the bridge answers'
        : 'the PC bridge is not answering right now — this chat resumes as soon as it does';
      return result;
    }

    return {
      state: state,
      load: load,
      visible: visible,
      setQuery: setQuery,
      resume: resume,
      freshness: function () { return freshness(state); },
    };
  }

  // The only DOM-touching part. Everything above is pure or dependency-injected so the logic can be
  // driven headless; this half is asserted structurally.
  function install(host) {
    var h = host || {};
    var doc = h.document || global.document;
    if (!doc) return null;
    var $ = h.$ || function (sel) { return doc.querySelector(sel); };
    var dlg = $('#resumedlg');
    var list = $('#resumelist');
    var box = $('#resumeq');
    if (!dlg || !list || !box) return null;
    var liveEl = $('#resumelive');
    var statusEl = $('#resumestatus');

    var picker = createPicker({
      base: h.base || '',
      fetch: h.fetch || (global.fetch ? global.fetch.bind(global) : null),
      postIntent: h.postIntent || global.postIntent,
      loadSessions: h.loadSessions,
    });

    function setStatus(message, tone) {
      if (!statusEl) return;
      statusEl.textContent = message || '';
      statusEl.className = 'resumestatus' + (tone ? ' ' + tone : '');
    }

    function render() {
      var fresh = picker.freshness();
      if (liveEl) { liveEl.textContent = fresh.label; liveEl.className = 'resumelive ' + fresh.state; }
      var rows = picker.visible();
      list.innerHTML = '';
      if (!rows.length) {
        var empty = doc.createElement('p');
        empty.className = 'hint';
        empty.textContent = picker.state.chats.length
          ? 'No chat matches “' + picker.state.query + '”.'
          : 'Nothing to resume yet.';
        list.appendChild(empty);
        return;
      }
      rows.forEach(function (chat) {
        var row = doc.createElement('button');
        row.type = 'button';
        row.className = 'act wide resumerow';
        row.dataset.chatId = chat.id;
        var title = doc.createElement('span');
        title.className = 'resumetitle';
        title.textContent = chat.title || chat.id;
        var meta = doc.createElement('span');
        meta.className = 'resumemeta';
        meta.textContent = [chat.tool, chat.workspaceLabel || chat.cwd].filter(Boolean).join(' · ');
        row.appendChild(title);
        row.appendChild(meta);
        row.onclick = function () { tap(chat, row); };
        list.appendChild(row);
      });
    }

    async function tap(chat, row) {
      if (row) row.classList.add('busy');
      setStatus('Resuming “' + (chat.title || chat.id) + '”…', 'busy');
      var outcome;
      try { outcome = await picker.resume(chat); }
      catch (error) { outcome = { state: 'failed', detail: (error && error.message) || String(error) }; }
      if (row) row.classList.remove('busy');
      if (outcome.state === 'done') {
        setStatus('Resumed as “' + outcome.muxName + '”', 'ok');
        if (typeof h.flash === 'function') h.flash('Resumed “' + (chat.title || chat.id) + '”');
        if (dlg.open) dlg.close();
        return outcome;
      }
      // Queued and failed both get a sentence. Silence would read as "nothing happened" when in fact
      // a command is sitting on the relay waiting for the PC.
      setStatus(
        (outcome.state === 'queued' ? 'Queued: ' : 'Could not resume: ') + (outcome.detail || 'no detail from the PC'),
        outcome.state === 'queued' ? 'warn' : 'bad'
      );
      return outcome;
    }

    async function open() {
      if (typeof h.openDialog === 'function') h.openDialog('#resumedlg'); else dlg.showModal();
      box.value = picker.state.query;
      setStatus('', '');
      render();
      await picker.load();
      render();
    }

    box.addEventListener('input', function () { picker.setQuery(box.value); render(); });
    var closeBtn = $('#resumeclose');
    if (closeBtn) closeBtn.onclick = function () { dlg.close(); };
    var openBtn = $('#resumebtn');
    if (openBtn) openBtn.onclick = open;
    return { picker: picker, open: open, render: render, tap: tap };
  }

  global.MuxResumePicker = {
    filterChats: filterChats,
    muxNameFor: muxNameFor,
    toolFor: toolFor,
    leaserLive: leaserLive,
    freshness: freshness,
    createPicker: createPicker,
    install: install,
  };
})(globalThis);
