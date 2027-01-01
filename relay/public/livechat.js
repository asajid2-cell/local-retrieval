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
        var label = clean(event.text) || 'Conversation compacted';
        if (event.preTokens) label += ' · ' + event.preTokens + ' tokens before';
        sep.appendChild(el(doc, 'span', '', label));
        return sep;
      }
      var det = el(doc, 'details', 'th-compaction-summary');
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

  global.MuxLiveChat = {
    nodeFor: nodeFor,
    buildList: buildList,
    assignShowWho: assignShowWho,
    speakerKey: speakerKey,
  };
})(typeof window === 'undefined' ? globalThis : window);
