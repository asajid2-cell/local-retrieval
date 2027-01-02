'use strict';
// HAR-61: Live chat mode for a real Gateway tab renders the structured event stream
// (/api/livechat/:name -> PC transcript JSONL), not a screen scrape:
//   * role-separated bubbles from a real live transcript excerpt
//   * one node per event id, never duplicated across hydration/polls
//   * leaf switch resets with a visible boundary headed by the new active leaf
//   * load-earlier history pages prepend in order
//   * follow-at-bottom vs scroll anchor + jump-to-latest
//   * Transcript mode on a local Gateway tab explains the structured stream instead of "no linked chat"
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { RelayHarness, HOST_CAPS, freePort, launchBrowser, waitFor } = require('./harness');

const SESSION = 'tab-2bf8';
const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'har61-livechat-events.json'), 'utf8'));
const INSTALL = 'npm install --save-dev playwright --package-lock=false\nnpx playwright install chromium';

let browser = null, browserError = null;
test.before(async () => {
  try { browser = await launchBrowser(); } catch (e) { browserError = e; }
});
test.after(async () => { if (browser) await browser.close(); });

function basePayload(over = {}) {
  return {
    ok: true,
    tab: SESSION,
    streamKey: FIXTURE.streamKey,
    speaker: FIXTURE.speaker,
    rootSessionId: 'd02db832-ace0-42b6-948d-d98a6bd80e4d',
    viewedSessionId: '674546f0-5a0e-453b-8612-cfbbaa3275c8',
    processSessionId: 'd02db832-ace0-42b6-948d-d98a6bd80e4d',
    leaf: { sessionId: '674546f0-5a0e-453b-8612-cfbbaa3275c8', number: 13, name: 'babyboy', label: 'Leaf 13: babyboy', isRoot: false },
    fileSize: 200000,
    startOffset: 1000,
    endOffset: 2000,
    fileId: 'gen-1',
    startAnchor: 'sa-1',
    endAnchor: 'ea-1',
    liveStatus: '',
    hasOlder: false,
    hasNewer: false,
    reset: false,
    resetReason: '',
    events: [],
    ...over,
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function safeFreePort() {
  // Chromium refuses its documented unsafe ports (e.g. 6697 IRC); an ephemeral pick can land there.
  const unsafe = p => p < 1024 || p === 2049 || p === 3659 || p === 4045 || p === 5060 || p === 5061
    || p === 6000 || p === 6566 || (p >= 6665 && p <= 6669) || p === 6679 || p === 6697 || p === 10080;
  for (let i = 0; i < 20; i++) {
    const p = await freePort();
    if (!unsafe(p)) return p;
  }
  throw new Error('could not find a browser-safe loopback test port');
}
function paintBottom(lines, rows, cols) {
  const top = Math.max(0, rows - lines.length);
  let out = '\x1b[2J\x1b[H';
  lines.forEach((text, i) => { out += `\x1b[${top + i + 1};1H${String(text).slice(0, cols)}`; });
  return out;
}
async function sendBottom(host, page, name, lines) {
  const geo = await page.evaluate(() => ({ rows: term.rows, cols: term.cols }));
  host.sendOutput(name, paintBottom(lines, geo.rows, geo.cols));
  await page.waitForTimeout(400);
}
function wireFenceHost(host) {
  const seen = { fences: [], inputs: [] };
  host.ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    if (m && m.t === 'fence') {
      seen.fences.push(m);
      try {
        host.ws.send(JSON.stringify({
          t: 'fencer', s: m.s, rid: m.rid, channelId: m.channelId, ok: true,
          code: '', detail: '', key: m.key, leaf: m.leaf,
        }));
      } catch {}
    } else if (m && m.t === 'i') {
      seen.inputs.push({ ...m, text: Buffer.from(String(m.d || ''), 'base64').toString('utf8') });
    }
  });
  return seen;
}

async function withLivePage(t, opts, fn) {
  if (!browser) { t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`); return; }
  const harness = new RelayHarness();
  let context = null, host = null;
  try {
    harness.fixedPort = await safeFreePort();
    harness.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${harness.fixedPort}`;
    await harness.start();
    const sessionNames = Array.isArray(opts.sessionNames) && opts.sessionNames.length ? opts.sessionNames : [SESSION];
    const startSession = opts.startSession || sessionNames[0];
    host = await harness.connectHost(sessionNames.map(name => ({
      name, sessionId: '', alive: true, created: Date.now(), cols: 209, rows: 51,
      owner: 'muxtee', gridOwner: 'local', hasCommand: true, shellOnly: false, ready: true, tool: 'claude',
    })), { caps: [...HOST_CAPS, 'livechat'] });
    const requests = [];
    host.ws.on('message', raw => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (!m || m.t !== 'livechat') return;
      requests.push(m);
      let out;
      try { out = opts.handler(m, requests); } catch (e) { out = { ok: false, code: 'test-handler', detail: String(e && e.message || e) }; }
      Promise.resolve(out).then(resolved => {
        try { host.ws.send(JSON.stringify({ t: 'livechatr', s: m.s, rid: m.rid, ...resolved })); } catch {}
      });
    });
    context = await browser.newContext({ viewport: opts.viewport || { width: 1280, height: 800 }, locale: 'en-US' });
    context.setDefaultTimeout(15000);
    const page = await context.newPage();
    if (opts.initScript) await page.addInitScript(opts.initScript);
    const pageErrors = [];
    page.on('pageerror', e => pageErrors.push(e.message));
    const apiHits = [];
    page.on('request', req => { try { if (req.url().includes('/api/')) apiHits.push(new URL(req.url()).pathname); } catch {} });
    await page.goto(`http://127.0.0.1:${harness.port}/?s=${encodeURIComponent(startSession)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(name => window._sessions && window._sessions.some(s => s.name === name), startSession);
    await page.evaluate(name => connect(name), startSession);
    await page.waitForFunction(() => !!document.querySelector('#term .xterm-helper-textarea'));
    await page.waitForFunction(() => typeof ws !== 'undefined' && ws && ws.readyState === 1, null, { timeout: 5000 });
    await page.waitForTimeout(350);
    if (opts.mobile) await page.evaluate(() => setMobileView('threads'));
    else await page.evaluate(() => { const b = document.querySelector('#chatbtn'); if (b) b.click(); });
    await waitFor(async () => await page.evaluate(() =>
      document.querySelector('#app').classList.contains('chat-view') || (isMobile() && mobileView === 'threads')), 'chat surface open');
    await fn({ page, host, requests, apiHits, pageErrors, harness });
    assert.deepEqual(pageErrors, [], 'no page errors');
  } finally {
    if (context) await context.close();
    if (host) host.close();
    await harness.stop();
  }
}

const waitRendered = page => page.waitForFunction(
  () => !!document.querySelector('#threads .th-msg, #threads .th-compaction'),
  null, { timeout: 10000 },
);

test('real Gateway transcript renders role-separated, deduplicated live events with provenance', async t => {
  await withLivePage(t, {
    handler: m => {
      if (!m.key) {
        // duplicate two real event objects in the same tail page: dedupe must keep one node each
        const dupes = [FIXTURE.events[0], FIXTURE.events[1]];
        return basePayload({ reset: true, resetReason: 'initial', events: [...FIXTURE.events, ...dupes] });
      }
      return basePayload({ reset: false, startOffset: 1000, endOffset: 2000, hasOlder: false, hasNewer: false, events: [] });
    },
  }, async ({ page, apiHits }) => {
    await waitRendered(page);
    const view = await page.evaluate(() => {
      const host = document.querySelector('#threads');
      const nodes = [...host.querySelectorAll('.th-msg[data-id]')];
      const ids = nodes.map(n => n.dataset.id);
      const byRole = role => [...host.querySelectorAll('.th-msg.' + role)];
      return {
        ids,
        idCount: ids.length,
        uniqueIds: new Set(ids).size,
        roles: Object.fromEntries(['user', 'assistant', 'thought', 'toolcall', 'tool', 'peer', 'system'].map(r => [r, byRole(r).length])),
        userTexts: byRole('user').map(n => n.textContent),
        peerWho: byRole('peer').map(n => (n.querySelector('.th-who') || {}).textContent || ''),
        peerSummary: [...host.querySelectorAll('.th-msg.peer .lc-peer-summary')].map(n => n.textContent),
        assistantWho: (byRole('assistant')[0]?.querySelector('.th-who') || {}).textContent || '',
        thoughtsCollapsed: [...host.querySelectorAll('details.th-thought')].every(d => !d.open),
        thoughtsSummary: [...host.querySelectorAll('details.th-thought > summary')].map(n => n.textContent),
        toolNames: [...host.querySelectorAll('.th-msg.toolcall .lc-toolname')].map(n => n.textContent),
        toolResults: byRole('tool').length,
        compactionBoundary: [...host.querySelectorAll('.th-compaction:not(.th-live-boundary) span')].map(n => n.textContent),
        compactionSummaries: host.querySelectorAll('details.th-compaction-summary').length,
        boundaryOpen: [...host.querySelectorAll('details.th-compaction-summary')].some(d => d.open),
        tstat: (document.querySelector('#threadnav .tstat') || {}).textContent || '',
        modes: [...document.querySelectorAll('#threadnav .tchip.mode')].map(b => b.textContent),
        leafChips: document.querySelectorAll('#threadnav .tchip.leaf').length,
        refresh: !!document.querySelector('#threadnav .tchip.refresh'),
        tuiOn: document.querySelector('#tuiControls').classList.contains('on'),
        stateCount: (window.__muxLiveChatDebug.state[window.current || Object.keys(window.__muxLiveChatDebug.state)[0]].events || []).length,
        userNodeTexts: byRole('user').map(n => (n.querySelector('.th-body') || n).textContent),
      };
    });
    assert.equal(view.idCount, view.uniqueIds, 'one DOM node per event id after duplicate tail events');
    assert.equal(view.idCount, 17, 'all non-compaction fixture events render once');
    assert.equal(view.roles.user, 1, 'only the real operator message is a user bubble');
    assert.equal(view.roles.peer, 2, 'cross-session + Gateway peer messages stay peer bubbles');
    assert.match(view.userNodeTexts.join('\n'), /idle/i);
    assert.ok(!view.userNodeTexts.join('\n').includes('another session'), 'peer message never impersonates the operator');
    assert.ok(view.peerWho.every(w => w.startsWith('Peer · ')), `peer labels separate sender: ${JSON.stringify(view.peerWho)}`);
    assert.ok(view.peerWho.some(w => w.includes('session 0206159d')), `cross-session message labelled as peer: ${JSON.stringify(view.peerWho)}`);
    assert.ok(view.peerSummary.some(s => s.includes('Catch-up')), 'peer summary rendered');
    assert.equal(view.assistantWho, 'Leaf 13: babyboy', 'assistant bubbles are headed by the active leaf');
    assert.equal(view.roles.thought, 4);
    assert.equal(view.thoughtsCollapsed, true, 'thinking is collapsed by default');
    assert.ok(view.thoughtsSummary.every(s => s === 'Thinking'));
    assert.equal(view.roles.toolcall, 4);
    assert.ok(view.toolNames.includes('Bash') && view.toolNames.includes('Leaf'));
    assert.equal(view.toolResults, 3);
    assert.equal(view.compactionBoundary.length, 1);
    assert.match(view.compactionBoundary[0], /Conversation compacted/);
    assert.match(view.compactionBoundary[0], /470875 tokens before/);
    assert.equal(view.compactionSummaries, 2);
    assert.equal(view.boundaryOpen, false, 'compaction summaries start collapsed');
    assert.equal(view.roles.system, 1);
    assert.equal(view.tstat, 'Live events · Leaf 13: babyboy · 20');
    assert.deepEqual(view.modes, ['Live', 'Transcript']);
    assert.equal(view.leafChips, 0, 'structured mode does not draw the screen-scrape leaf carousel');
    assert.equal(view.refresh, true);
    assert.equal(view.tuiOn, false, 'no TUI picker derived from prose');
    // The structured Live path must not fetch the legacy screen-derived thread-store.
    assert.ok(!apiHits.some(p => p.startsWith('/api/threads/')), `legacy hydration fetched in livechat mode: ${apiHits.join(',')}`);
    assert.ok(apiHits.includes(`/api/livechat/${SESSION}`));
  });
});

test('live poll appends new events once, follows at bottom, and keeps scroll position with jump-to-latest', async t => {
  const bulk = [];
  for (let i = 0; i < 30; i++) {
    const src = FIXTURE.events.find(e => e.role === 'assistant') || FIXTURE.events[0];
    bulk.push({ ...src, id: `bulk-${i}#0`, text: `Event ${i}\n` + src.text + '\n' + 'detail '.repeat(30) });
  }
  let appended = 0;
  const liveNew = [
    { ...bulk[0], id: 'live-1#0', text: 'fresh live event one' },
    { ...bulk[0], id: 'live-2#0', text: 'fresh live event two' },
  ];
  await withLivePage(t, {
    viewport: { width: 1280, height: 500 },
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', startOffset: 500, endOffset: 5000, hasOlder: false, events: bulk });
      if (m.after === 5000 && appended === 0) {
        appended = 1;
        return basePayload({ startOffset: 500, endOffset: 5100, hasHole: false, events: [liveNew[0], liveNew[0]] });
      }
      if (m.after === 5100 && appended === 1) {
        appended = 2;
        return basePayload({ startOffset: 500, endOffset: 5200, events: [liveNew[1]] });
      }
      return basePayload({ startOffset: 500, endOffset: appended === 2 ? 5200 : (appended === 1 ? 5100 : 5000), events: [] });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.waitForFunction(() => document.querySelectorAll('#threads .th-msg[data-id]').length >= 30);
    const initial = await page.evaluate(() => {
      const h = document.querySelector('#threads');
      return { sh: h.scrollHeight, ch: h.clientHeight, top: h.scrollTop, ids: document.querySelectorAll('#threads .th-msg[data-id]').length };
    });
    assert.ok(initial.sh > initial.ch + 80, `test layout must overflow for scroll assertions: ${JSON.stringify(initial)}`);
    assert.ok(initial.sh - initial.top - initial.ch < 80, 'initial render starts at the live tail');

    await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    await page.waitForFunction(() => !!document.querySelector('#threads .th-msg[data-id="live-1#0"]'));
    await page.waitForTimeout(150);
    const after1 = await page.evaluate(() => {
      const h = document.querySelector('#threads');
      const ids = [...document.querySelectorAll('#threads .th-msg[data-id]')].map(n => n.dataset.id);
      return { ids, top: h.scrollTop, sh: h.scrollHeight, ch: h.clientHeight,
        duplicate: ids.filter(x => x === 'live-1#0').length, jump: !!document.querySelector('.th-updated') };
    });
    assert.equal(after1.duplicate, 1, 'duplicate live event id appended once');
    assert.ok(after1.sh - after1.top - after1.ch < 90, 'stayed at the bottom to follow live');
    assert.equal(after1.jump, false, 'no jump button while following live');

    // Scroll up and pause following: a new event must not yank the reader to the bottom.
    await page.evaluate(() => { document.querySelector('#threads').scrollTop = 0; });
    await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    await page.waitForFunction(() => !!document.querySelector('#threads .th-msg[data-id="live-2#0"]'));
    await page.waitForTimeout(150);
    const paused = await page.evaluate(() => {
      const h = document.querySelector('#threads');
      const b = document.querySelector('#threads .th-updated');
      return { top: h.scrollTop, pill: b ? b.textContent : '', sh: h.scrollHeight, ch: h.clientHeight };
    });
    assert.ok(paused.top < 20, `scrolled-up reader was moved to top=${paused.top}`);
    assert.match(paused.pill, /Jump to latest \(1 new\)/);
    await page.evaluate(() => document.querySelector('#threads .th-updated').click());
    await page.waitForTimeout(150);
    const jumped = await page.evaluate(() => {
      const h = document.querySelector('#threads');
      return { bottomGap: h.scrollHeight - h.scrollTop - h.clientHeight, pill: !!document.querySelector('.th-updated') };
    });
    assert.ok(jumped.bottomGap < 90, `jump-to-latest did not reach bottom: ${jumped.bottomGap}`);
    assert.equal(jumped.pill, false, 'jump button dismissed');
  });
});

test('leaf switch resets the stream with a visible boundary headed by the new active leaf', async t => {
  let phase = 0;
  const otherEvents = [
    { id: 'other-user#0', role: 'user', kind: 'text', text: 'operator prompt on the new leaf', ts: '2027-01-01T23:00:00Z' },
    { id: 'other-assistant#0', role: 'assistant', kind: 'text', text: 'reply from the new leaf', ts: '2027-01-01T23:00:02Z' },
  ];
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', events: FIXTURE.events });
      phase += 1;
      if (phase === 1) {
        return basePayload({
          reset: true, resetReason: 'leaf-changed', streamKey: 'root|leaf14', speaker: 'Leaf 14: brandnew',
          viewedSessionId: 'leaf14', leaf: { sessionId: 'leaf14', number: 14, name: 'brandnew', label: 'Leaf 14: brandnew', isRoot: false },
          startOffset: 10, endOffset: 200, hasOlder: false, events: otherEvents,
        });
      }
      return basePayload({ streamKey: 'root|leaf14', speaker: 'Leaf 14: brandnew', startOffset: 10, endOffset: 200, events: [] });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.waitForFunction(() => document.querySelectorAll('#threads .th-msg[data-id]').length > 10);
    await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    await page.waitForFunction(() => !!document.querySelector('#threads .th-msg[data-id="other-assistant#0"]'));
    const view = await page.evaluate(() => {
      const host = document.querySelector('#threads');
      return {
        ids: [...host.querySelectorAll('.th-msg[data-id]')].map(n => n.dataset.id),
        boundary: (host.querySelector('.th-live-boundary span') || {}).textContent || '',
        tstat: (document.querySelector('#threadnav .tstat') || {}).textContent || '',
        firstText: (host.querySelector('.th-msg .th-body') || {}).textContent || '',
      };
    });
    assert.deepEqual(view.ids, ['other-user#0', 'other-assistant#0'], 'old leaf events are gone after reset');
    assert.match(view.boundary, /Now viewing Leaf 14: brandnew/, 'reset boundary names the active leaf');
    assert.match(view.tstat, /Live events · Leaf 14: brandnew · 2/);
    assert.match(view.firstText, /operator prompt on the new leaf/);
  });
});

test('keyed incremental list keeps existing event nodes and open details across append and prepend', async t => {
  const thought = { id: 'keyed-thought#0', role: 'thought', ts: '2027-01-01T10:00:00.000Z', text: 'thinking about keyed nodes' };
  const user = { id: 'keyed-user#0', role: 'user', ts: '2027-01-01T10:01:00.000Z', text: 'operator anchor' };
  const newly = { id: 'keyed-new#0', role: 'assistant', ts: '2027-01-01T10:02:00.000Z', text: 'new tail assistant' };
  const older = { id: 'keyed-old#0', role: 'peer', ts: '2026-12-26T10:00:00.000Z', text: 'older peer history', peer: { sender: 'session old', kind: 'message' } };
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', hasOlder: true, events: [thought, user] });
      if (m.before) return basePayload({ reset: false, startOffset: 0, endOffset: 100, hasOlder: false, hasNewer: true, events: [older] });
      return basePayload({ reset: false, startOffset: 200, endOffset: 250, events: [newly] });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.waitForFunction(() => !!document.querySelector('#threads [data-id="keyed-thought#0"] details.th-thought'));
    await page.evaluate(() => {
      const d = document.querySelector('#threads [data-id="keyed-thought#0"] details.th-thought');
      d.open = true;
      window.__lcThoughtNode = d;
    });
    await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    await page.waitForFunction(() => !!document.querySelector('#threads [data-id="keyed-new#0"]'));
    const afterAppend = await page.evaluate(() => {
      const node = document.querySelector('#threads [data-id="keyed-thought#0"] details.th-thought');
      return {
        same: node === window.__lcThoughtNode,
        open: node ? node.open : null,
        ids: [...document.querySelectorAll('#threads .th-msg[data-id]')].map(n => n.dataset.id),
      };
    });
    assert.equal(afterAppend.same, true, 'live append reuses the existing event DOM node');
    assert.equal(afterAppend.open, true, 'open thinking details survive the live append');
    assert.equal(new Set(afterAppend.ids).size, afterAppend.ids.length);
    assert.equal(afterAppend.ids.length, 3);

    await page.click('#threads .tchip.older');
    await page.waitForFunction(() => !!document.querySelector('#threads [data-id="keyed-old#0"]'));
    const afterPrepend = await page.evaluate(() => {
      const node = document.querySelector('#threads [data-id="keyed-thought#0"] details.th-thought');
      const ids = [...document.querySelectorAll('#threads .th-msg[data-id]')].map(n => n.dataset.id);
      return { same: node === window.__lcThoughtNode, open: node ? node.open : null, ids };
    });
    assert.equal(afterPrepend.same, true, 'history prepend reuses existing event DOM nodes');
    assert.equal(afterPrepend.open, true, 'open thinking details survive the history prepend');
    assert.equal(new Set(afterPrepend.ids).size, afterPrepend.ids.length);
    assert.equal(afterPrepend.ids.length, 4);
    assert.ok(afterPrepend.ids.indexOf('keyed-old#0') < afterPrepend.ids.indexOf('keyed-thought#0'), 'older event prepended before existing events');
  });
});

test('load-earlier pages prepend in order without duplicates and preserve the reader anchor', async t => {
  const make = (prefix, n, base) => Array.from({ length: n }, (_, i) => ({
    id: `${prefix}-${i}#0`, role: i % 2 ? 'assistant' : 'user', kind: 'text',
    text: `${prefix} message ${i} ` + 'x'.repeat(base),
  }));
  const late = make('late', 12, 40);
  const middle = make('mid', 10, 40);
  const early = make('old', 8, 40);
  await withLivePage(t, {
    viewport: { width: 1280, height: 620 },
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', startOffset: 4000, endOffset: 6000, hasOlder: true, events: late });
      if (m.before === 4000) return basePayload({ startOffset: 2000, endOffset: 4000, hasOlder: true, hasNewer: true, events: middle });
      if (m.before === 2000) return basePayload({ startOffset: 0, endOffset: 2000, hasOlder: false, hasNewer: true, events: early });
      return basePayload({ startOffset: 0, endOffset: 6000, hasOlder: false, hasNewer: false, events: [] });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.waitForFunction(() => document.querySelectorAll('#threads .th-msg[data-id]').length === 12);
    const btn = await page.evaluate(() => (document.querySelector('#threads .tchip.older') || {}).textContent || '');
    assert.match(btn, /Load earlier/);
    // Scroll into the middle so the anchor rule is exercised.
    await page.evaluate(() => {
      const h = document.querySelector('#threads');
      h.scrollTop = Math.floor((h.scrollHeight - h.clientHeight) * 0.4);
    });
    const beforeAnchor = await page.evaluate(() => {
      const h = document.querySelector('#threads');
      const top = h.getBoundingClientRect().top;
      const nodes = [...h.querySelectorAll('.th-msg[data-id]')];
      const firstVisible = nodes.find(n => n.getBoundingClientRect().bottom > top + 2);
      return { id: firstVisible && firstVisible.dataset.id, top: firstVisible ? firstVisible.getBoundingClientRect().top - top : 0 };
    });
    await page.evaluate(() => document.querySelector('#threads .tchip.older').click());
    await page.waitForFunction(() => document.querySelectorAll('#threads .th-msg[data-id]').length === 22);
    const mid = await page.evaluate(() => [...document.querySelectorAll('#threads .th-msg[data-id]')].map(n => n.dataset.id));
    assert.deepEqual(mid.slice(0, 10), middle.map(e => e.id), 'earlier page prepended in order');
    assert.deepEqual(mid.slice(10), late.map(e => e.id));
    assert.equal(new Set(mid).size, 22, 'no duplicates after prepend');
    const anchorAfter = await page.evaluate(anchorId => {
      const h = document.querySelector('#threads');
      const top = h.getBoundingClientRect().top;
      const n = h.querySelector(`.th-msg[data-id="${anchorId}"]`);
      return { top: n ? n.getBoundingClientRect().top - top : null, scrollTop: h.scrollTop };
    }, beforeAnchor.id);
    assert.ok(anchorAfter.top !== null, 'anchor node survived prepend');
    assert.ok(Math.abs(anchorAfter.top - beforeAnchor.top) < 12,
      `scroll anchor moved on prepend: ${JSON.stringify({ beforeAnchor, anchorAfter })}`);

    await page.evaluate(() => document.querySelector('#threads .tchip.older').click());
    await page.waitForFunction(() => document.querySelectorAll('#threads .th-msg[data-id]').length === 30);
    const all = await page.evaluate(() => ({
      ids: [...document.querySelectorAll('#threads .th-msg[data-id]')].map(n => n.dataset.id),
      older: !!document.querySelector('#threads .tchip.older'),
    }));
    assert.deepEqual(all.ids, [...early.map(e => e.id), ...middle.map(e => e.id), ...late.map(e => e.id)]);
    assert.equal(all.older, false, 'no Load earlier button at the start of the transcript');
  });
});

test('Transcript mode on a local Gateway tab explains the structured stream and links to Live', async t => {
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', events: FIXTURE.events });
      return basePayload({ events: [] });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.evaluate(() => document.querySelector('#threadnav .tchip.mode[data-mode="transcript"]').click());
    await page.waitForFunction(() => !!document.querySelector('#threads .th-empty button'));
    const msg = await page.evaluate(() => ({
      text: (document.querySelector('#threads .th-empty') || {}).textContent || '',
      btn: (document.querySelector('#threads .th-empty button') || {}).textContent || '',
      mode: document.querySelector('#threadnav .tchip.mode[data-mode="transcript"]').getAttribute('aria-pressed'),
    }));
    assert.equal(msg.mode, 'true');
    assert.match(msg.text, /structured Gateway event stream/i, 'Transcript no-link message is truthful for a Gateway tab');
    assert.doesNotMatch(msg.text, /is not linked to a chat yet/);
    assert.equal(msg.btn, 'Open Live event stream');
    await page.evaluate(() => document.querySelector('#threads .th-empty button').click());
    await waitRendered(page);
    await page.waitForFunction(() => document.querySelectorAll('#threads .th-msg[data-id]').length > 10);
    const live = await page.evaluate(() => ({
      user: document.querySelectorAll('#threads .th-msg.user').length,
      peer: document.querySelectorAll('#threads .th-msg.peer').length,
      mode: document.querySelector('#threadnav .tchip.mode[data-mode="live"]').getAttribute('aria-pressed'),
    }));
    assert.equal(live.mode, 'true');
    assert.equal(live.user, 1);
    assert.equal(live.peer, 2);
  });
});

test('composer is fenced to the displayed leaf: a switch during send leaves the text unsent', async t => {
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', events: FIXTURE.events });
      return basePayload({
        reset: true, resetReason: 'leaf-changed', streamKey: 'root|leaf14',
        speaker: 'Leaf 14: brandnew', viewedSessionId: 'leaf14',
        leaf: { sessionId: 'leaf14', number: 14, name: 'brandnew', label: 'Leaf 14: brandnew', isRoot: false },
        startOffset: 10, endOffset: 80, hasOlder: false,
        events: [{ id: 'fence-other#0', role: 'user', kind: 'text', text: 'other leaf turn', ts: '2027-01-01T23:10:00Z' }],
      });
    },
  }, async ({ page, host }) => {
    await waitRendered(page);
    await page.waitForFunction(() => document.querySelectorAll('#threads .th-msg[data-id]').length > 10);
    await page.evaluate(() => {
      const ta = document.querySelector('#threadinput');
      ta.value = 'should not send to another leaf';
      document.querySelector('#composer').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    });
    await page.waitForFunction(() => {
      const b = document.querySelector('#threads .th-live-boundary span');
      return !!b && /Leaf 14: brandnew/.test(b.textContent || '');
    }, null, { timeout: 8000 });
    await page.waitForTimeout(250);
    const out = await page.evaluate(() => ({
      text: document.querySelector('#threadinput').value,
      ids: [...document.querySelectorAll('#threads .th-msg[data-id]')].map(n => n.dataset.id),
      boundary: (document.querySelector('#threads .th-live-boundary span') || {}).textContent || '',
    }));
    assert.equal(out.text, 'should not send to another leaf', 'the composer keeps the unsent text');
    assert.deepEqual(out.ids, ['fence-other#0'], 'reset rendered the new leaf stream');
    assert.match(out.boundary, /Now viewing Leaf 14: brandnew/);
    const inputs = host.messages.filter(m => m && (m.t === 'i' || m.t === 'r'));
    assert.equal(inputs.length, 0, 'no terminal input reached the session across the leaf switch');
  });
});

test('composer fails closed on unresolved Gateway stream, serializes double submit, and re-verifies after paste', async t => {
  // 1) unresolved Gateway stream blocks sends and keeps the draft.
  await withLivePage(t, {
    handler: m => ({ ok: false, code: 'unresolved-leaf', detail: 'selected leaf has no readable transcript' }),
  }, async ({ page, host }) => {
    await page.waitForFunction(() => /unresolved-leaf/.test((document.querySelector('#threadnav .tstat') || {}).textContent || ''));
    await page.evaluate(() => {
      const ta = document.querySelector('#threadinput');
      ta.value = 'do not send unresolved';
      document.querySelector('#composer').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    });
    await page.waitForTimeout(250);
    const state = await page.evaluate(() => ({ text: document.querySelector('#threadinput').value, tstat: (document.querySelector('#threadnav .tstat') || {}).textContent || '' }));
    assert.equal(state.text, 'do not send unresolved', 'draft kept when Gateway stream is unresolved');
    assert.match(state.tstat, /unresolved-leaf/);
    const inputs = host.messages.filter(m => m && (m.t === 'i' || m.t === 'r'));
    assert.equal(inputs.length, 0, 'nothing reaches the terminal while the stream is unresolved');
  });

  // 2) double Submit in one tick sends once; second verification after paste catches a leaf switch.
  const events = [{ id: 'serial-1#0', role: 'user', kind: 'text', text: 'serial base', ts: '2027-01-01T10:00:00Z' }];
  let nonKey = 0;
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', events, endOffset: 2000, startOffset: 1000 });
      nonKey += 1;
      if (nonKey === 1) return basePayload({ events: [], startOffset: 1000, endOffset: 2000 });
      return basePayload({
        reset: true, resetReason: 'leaf-changed', streamKey: 'root|leaf15', speaker: 'Leaf 15: other',
        viewedSessionId: 'leaf15', leaf: { sessionId: 'leaf15', number: 15, name: 'other', label: 'Leaf 15: other', isRoot: false },
        startOffset: 10, endOffset: 90, hasOlder: false,
        events: [{ id: 'other-15#0', role: 'user', kind: 'text', text: 'other leaf', ts: '2027-01-01T23:20:00Z' }],
      });
    },
  }, async ({ page, host }) => {
    await waitRendered(page);
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { get: () => true, configurable: true }); });
    await page.evaluate(() => {
      window.__har61Pastes = [];
      window.__har61Inputs = [];
      try { Object.defineProperty(ws, 'readyState', { configurable: true, get: () => 1 }); } catch (e) {}
      try {
        ws.send = data => {
          const raw = String(data);
          window.__har61Inputs.push(raw);
          if (raw[0] === 'f') {
            try {
              const f = JSON.parse(raw.slice(1));
              if (f && f.rid && !f.cancel) {
                onLiveChatFenceAck('F' + JSON.stringify({
                  t: 'fencer', s: f.s, rid: f.rid, ok: true, key: f.key, leaf: f.leaf, code: '', detail: '',
                }));
              }
            } catch (e) {}
          }
        };
      } catch (e) {}
      const ta = document.querySelector('#threadinput');
      ta.value = 'single serialized send';
      const form = document.querySelector('#composer');
      form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    });
    await page.waitForFunction(() => /Leaf 15: other/.test((document.querySelector('#threads .th-live-boundary span') || {}).textContent || ''), null, { timeout: 8000 });
    await page.waitForTimeout(300);
    const out = await page.evaluate(() => ({
      text: document.querySelector('#threadinput').value,
      disabled: document.querySelector('#sendthread').disabled,
      inputs: window.__har61Inputs,
    }));
    assert.equal(out.text, 'single serialized send', 'draft remains when post-paste verification rejects');
    assert.equal(out.inputs.filter(d => d === 'isingle serialized send').length, 1, 'double submit pasted exactly once');
    const fences = out.inputs.filter(d => d.startsWith('f'));
    assert.equal(fences.length, 1, 'one host fence accompanies the paste; none for a rejected Enter');
    assert.equal(JSON.parse(fences[0].slice(1)).key, FIXTURE.streamKey, 'fence carries the verified stream key');
    assert.equal(out.inputs.filter(d => d.includes('\r')).length, 0, 'Enter is never sent after the leaf changed during paste');
    assert.ok(!out.disabled, 'send button is re-enabled after the in-flight lock clears');
  });
});

test('composer keeps draft and sends no Enter on rejected host fence or leaf switch after paste', async t => {
  const events = [{ id: 'origin-1#0', role: 'user', kind: 'text', text: 'origin leaf', ts: '2027-01-01T10:00:00Z' }];
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', events, startOffset: 1000, endOffset: 2000 });
      return basePayload({ events: [], startOffset: 1000, endOffset: 2000 });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { get: () => true, configurable: true }); });
    await page.evaluate(() => {
      window.__har61Inputs = [];
      try { Object.defineProperty(ws, 'readyState', { configurable: true, get: () => 1 }); } catch (e) {}
      ws.send = data => {
        const raw = String(data);
        window.__har61Inputs.push(raw);
        if (raw[0] === 'f') {
          const f = JSON.parse(raw.slice(1));
          if (f && f.rid && !f.cancel) {
            onLiveChatFenceAck('F' + JSON.stringify({
              t: 'fencer', s: f.s, rid: f.rid, ok: false, code: 'livechat-fence',
              detail: 'active leaf changed', key: f.key, leaf: f.leaf,
            }));
          }
        }
      };
      document.querySelector('#threadinput').value = 'host rejects this paste';
      document.querySelector('#composer').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    });
    await page.waitForTimeout(500);
    const out = await page.evaluate(() => ({
      text: document.querySelector('#threadinput').value,
      disabled: document.querySelector('#sendthread').disabled,
      inputs: window.__har61Inputs,
    }));
    assert.equal(out.text, 'host rejects this paste', 'draft remains when the host rejects the paste fence');
    assert.equal(out.inputs.filter(d => d.startsWith('f')).length, 1, 'fence sent with paste');
    assert.equal(out.inputs.filter(d => d.includes('\r')).length, 0, 'no Enter after rejected host acknowledgement');
    assert.ok(!out.disabled, 'button re-enabled after rejection');
  });

  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', events, startOffset: 1000, endOffset: 2000 });
      return basePayload({ events: [], startOffset: 1000, endOffset: 2000 });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { get: () => true, configurable: true }); });
    await page.evaluate(() => {
      window.__har61Inputs = [];
      try { Object.defineProperty(ws, 'readyState', { configurable: true, get: () => 1 }); } catch (e) {}
      ws.send = data => {
        const raw = String(data);
        window.__har61Inputs.push(raw);
        if (raw[0] === 'f') {
          const f = JSON.parse(raw.slice(1));
          if (f && f.rid && !f.cancel) {
            // Simulate a live poll delivering a leaf switch A->B right after paste, before Enter.
            const e = window.__muxLiveChatDebug.state['tab-2bf8'];
            e.streamKey = 'root|leaf15'; e.viewedSessionId = 'leaf15'; e.speaker = 'Leaf 15: other';
            e.resetGen = (e.resetGen || 0) + 1;
            onLiveChatFenceAck('F' + JSON.stringify({
              t: 'fencer', s: f.s, rid: f.rid, ok: true, key: f.key, leaf: f.leaf, code: '', detail: '',
            }));
          }
        }
      };
      document.querySelector('#threadinput').value = 'must not enter leaf B';
      document.querySelector('#composer').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    });
    await page.waitForTimeout(500);
    const out = await page.evaluate(() => ({
      text: document.querySelector('#threadinput').value,
      disabled: document.querySelector('#sendthread').disabled,
      inputs: window.__har61Inputs,
    }));
    assert.equal(out.text, 'must not enter leaf B', 'draft stays when original leaf identity changed after paste');
    assert.equal(out.inputs.filter(d => d.includes('\r')).length, 0, 'no Enter into the new leaf');
    assert.equal(out.inputs.filter(d => d.startsWith('f')).length, 1, 'second verification/fence not sent for a different leaf');
    assert.ok(!out.disabled, 'button re-enabled after origin mismatch');
  });
});

test('structured Gateway composer never enqueues input when the live socket is unavailable', async t => {
  const events = [{ id: 'queue-1#0', role: 'user', kind: 'text', text: 'queue base', ts: '2027-01-01T10:00:00Z' }];
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', events, startOffset: 1000, endOffset: 2000 });
      return basePayload({ events: [], startOffset: 1000, endOffset: 2000 });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.evaluate(() => {
      window.__har61Inputs = [];
      try { Object.defineProperty(ws, 'readyState', { configurable: true, get: () => 3 }); } catch (e) {}
      try { ws.send = data => { window.__har61Inputs.push(String(data)); }; } catch (e) {}
      document.querySelector('#threadinput').value = 'never queue me';
      document.querySelector('#composer').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    });
    await page.waitForTimeout(500);
    const out = await page.evaluate(() => ({
      text: document.querySelector('#threadinput').value,
      disabled: document.querySelector('#sendthread').disabled,
      inputs: window.__har61Inputs,
    }));
    assert.equal(out.text, 'never queue me', 'draft kept when live socket is unavailable');
    assert.deepEqual(out.inputs, [], 'no socket frame (fence or input) sent while offline; paste is never attempted so nothing can be queued');
    assert.ok(!out.disabled, 'button re-enabled after fail-closed');
  });

  // A paste that lands in the reconnect queue (status queued) is rejected after the fence is cancelled:
  // queued plaintext would outlive the one-shot fence and could flush into another leaf on reconnect.
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', events, startOffset: 1000, endOffset: 2000 });
      return basePayload({ events: [], startOffset: 1000, endOffset: 2000 });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { get: () => true, configurable: true }); });
    await page.evaluate(() => {
      window.__har61Inputs = [];
      try { Object.defineProperty(ws, 'readyState', { configurable: true, get: () => 1 }); } catch (e) {}
      ws.send = data => {
        const raw = String(data);
        window.__har61Inputs.push(raw);
        if (raw[0] === 'f') {
          const f = JSON.parse(raw.slice(1));
          if (f && f.rid && !f.cancel) {
            onLiveChatFenceAck('F' + JSON.stringify({
              t: 'fencer', s: f.s, rid: f.rid, ok: true, key: f.key, leaf: f.leaf, code: '', detail: '',
            }));
          }
        }
      };
      term.paste = () => { if (inputSendProbe.sink) inputSendProbe.sink.push('queued'); };
      document.querySelector('#threadinput').value = 'queued paste rejected';
      document.querySelector('#composer').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    });
    await page.waitForTimeout(500);
    const out = await page.evaluate(() => ({
      text: document.querySelector('#threadinput').value,
      disabled: document.querySelector('#sendthread').disabled,
      inputs: window.__har61Inputs,
    }));
    assert.equal(out.text, 'queued paste rejected', 'draft kept when paste status is queued');
    assert.equal(out.inputs.filter(d => d.includes('\r')).length, 0, 'no Enter after queued paste rejection');
    assert.ok(out.inputs.filter(d => d.startsWith('f')).length >= 1, 'fence sent before paste');
    assert.ok(!out.disabled, 'button re-enabled after queued status rejection');
  });
});

test('structured composer race with socket close never enters the real reconnect queue and flushes nothing', async t => {
  const events = [{ id: 'queue-real#0', role: 'user', kind: 'text', text: 'queue real base', ts: '2027-01-01T10:00:00Z' }];
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', events, startOffset: 1000, endOffset: 2000 });
      return basePayload({ events: [], startOffset: 1000, endOffset: 2000 });
    },
    initScript: () => {
      let n = 0;
      window.__har61Signed = [];
      window.muxPrincipalAuth = {
        signInput: async (req) => ({ signature: 'sig-' + (++n), req }),
        transport: {
          sendSigned: async (frame) => { window.__har61Signed.push(frame); },
          openChannel: async () => ({ channelId: 'ch-' + (++n), accept: { ok: true } }),
          requestAttachReplay: async () => ({ ok: true }),
        },
        verifyAccept: async () => true,
        verifyAttachReplay: async () => true,
      };
    },
  }, async ({ page }) => {
    await waitRendered(page);
    const connectedChannel = await page.evaluate(async () => {
      const rec = await inputQueue.reconnect('tab-2bf8');
      return { live: inputQueue.isLive(), flushed: rec.flushed, pending: inputQueue.pendingCount() };
    });
    assert.ok(connectedChannel.live, 'test continuity channel opened through its real reconnect path');
    assert.equal(connectedChannel.flushed, 0);
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { get: () => true, configurable: true }); });
    await page.evaluate(() => {
      window.__har61Inputs = [];
      window.__har61Reads = 0;
      // Open for the structured-live guard, no-queue guard and fence guard; closed at the actual send.
      Object.defineProperty(ws, 'readyState', { configurable: true, get: () => (++window.__har61Reads <= 3 ? 1 : 3) });
      ws.send = data => {
        const raw = String(data);
        window.__har61Inputs.push(raw);
        if (raw[0] === 'f') {
          const f = JSON.parse(raw.slice(1));
          if (f && f.rid && !f.cancel) {
            onLiveChatFenceAck('F' + JSON.stringify({
              t: 'fencer', s: f.s, rid: f.rid, ok: true, key: f.key, leaf: f.leaf, code: '', detail: '',
            }));
          }
        }
      };
      document.querySelector('#threadinput').value = 'race must not queue';
      document.querySelector('#composer').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    });
    await page.waitForTimeout(600);
    const mid = await page.evaluate(() => ({
      text: document.querySelector('#threadinput').value,
      inputs: window.__har61Inputs,
      queued: inputQueue.stats().queued,
      pending: inputQueue.pendingCount(),
      signed: window.__har61Signed.slice(),
    }));
    assert.equal(mid.text, 'race must not queue', 'draft kept when socket closes at paste');
    assert.equal(mid.queued, 0, 'composer never calls the real reconnect queue capture');
    assert.equal(mid.pending, 0, 'no plaintext bytes buffered');
    assert.deepEqual(mid.signed, [], 'no signed input delivered directly on a live fake channel');
    assert.equal(mid.inputs.filter(d => d.includes('\r')).length, 0, 'no Enter on the raced draft');
    // Exercise a real continuity reconnect/flush: with nothing captured it must flush zero bytes.
    const reconnected = await page.evaluate(async () => {
      inputQueue.disconnect('test socket close');
      const res = await inputQueue.reconnect('tab-2bf8');
      return { flushed: res.flushed, remaining: res.remaining, signed: window.__har61Signed.slice(), pending: inputQueue.pendingCount() };
    });
    assert.equal(reconnected.flushed, 0, 'reconnect flushes no composer bytes');
    assert.equal(reconnected.pending, 0);
    assert.deepEqual(reconnected.signed, [], 'no buffered text or CR was signed and replayed');
  });
});

test('structured composer awaits an async send disposition before judging Enter', async t => {
  const events = [{ id: 'async-send#0', role: 'user', kind: 'text', text: 'async base', ts: '2027-01-01T10:00:00Z' }];
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', events, startOffset: 1000, endOffset: 2000 });
      return basePayload({ events: [], startOffset: 1000, endOffset: 2000 });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { get: () => true, configurable: true }); });
    await page.evaluate(() => {
      window.__har61AsyncInputs = [];
      try { Object.defineProperty(ws, 'readyState', { configurable: true, get: () => 1 }); } catch (e) {}
      try {
        ws.send = data => {
          const raw = String(data);
          window.__har61AsyncInputs.push(raw);
          if (raw[0] === 'f') {
            try {
              const f = JSON.parse(raw.slice(1));
              if (f && f.rid && !f.cancel) {
                onLiveChatFenceAck('F' + JSON.stringify({
                  t: 'fencer', s: f.s, rid: f.rid, ok: true, key: f.key, leaf: f.leaf, code: '', detail: '',
                }));
              }
            } catch (e) {}
            return Promise.resolve();
          }
          if (raw[0] === 'i') return Promise.resolve();
          return Promise.resolve();
        };
      } catch (e) {}
      document.querySelector('#threadinput').value = 'async disposition';
      document.querySelector('#composer').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    });
    await page.waitForFunction(() => document.querySelector('#threadinput').value === '' &&
      window.__har61AsyncInputs.some(d => d.includes('\r')), null, { timeout: 6000 });
    const out = await page.evaluate(() => ({
      text: document.querySelector('#threadinput').value,
      inputs: window.__har61AsyncInputs,
    }));
    assert.equal(out.text, '', 'draft clears only after the awaited Enter disposition is sent');
    assert.ok(out.inputs.some(d => d === 'iasync disposition'), 'text was sent');
    assert.ok(out.inputs.some(d => d === 'i\r'), 'awaited Enter was delivered and fenced');
    const fences = out.inputs.filter(d => d.startsWith('f')).map(d => JSON.parse(d.slice(1)));
    assert.equal(fences.filter(f => f.cancel).length, 0, 'no fence was cancelled by a pending Promise comparison');
  });
});

test('composer keeps a newer draft edited during a delayed Enter acknowledgement', async t => {
  const events = [{ id: 'edit-1#0', role: 'user', kind: 'text', text: 'edit base', ts: '2027-01-01T10:00:00Z' }];
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', events, startOffset: 1000, endOffset: 2000 });
      return basePayload({ events: [], startOffset: 1000, endOffset: 2000 });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { get: () => true, configurable: true }); });
    await page.evaluate(() => {
      window.__har61Inputs = [];
      window.__har61FenceSeq = 0;
      try { Object.defineProperty(ws, 'readyState', { configurable: true, get: () => 1 }); } catch (e) {}
      ws.send = data => {
        const raw = String(data);
        window.__har61Inputs.push(raw);
        if (raw[0] === 'f') {
          const f = JSON.parse(raw.slice(1));
          if (f && f.rid && !f.cancel) {
            window.__har61FenceSeq += 1;
            const seq = window.__har61FenceSeq;
            if (seq === 1) {
              onLiveChatFenceAck('F' + JSON.stringify({
                t: 'fencer', s: f.s, rid: f.rid, ok: true, key: f.key, leaf: f.leaf, code: '', detail: '',
              }));
            } else {
              setTimeout(() => {
                const ta = document.querySelector('#threadinput');
                ta.value = 'typed while waiting';
              }, 120);
              setTimeout(() => {
                onLiveChatFenceAck('F' + JSON.stringify({
                  t: 'fencer', s: f.s, rid: f.rid, ok: true, key: f.key, leaf: f.leaf, code: '', detail: '',
                }));
              }, 420);
            }
          }
        }
      };
      document.querySelector('#threadinput').value = 'original submitted draft';
      document.querySelector('#composer').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    });
    await page.waitForTimeout(900);
    const out = await page.evaluate(() => ({
      text: document.querySelector('#threadinput').value,
      disabled: document.querySelector('#sendthread').disabled,
      inputs: window.__har61Inputs,
    }));
    assert.equal(out.inputs.filter(d => d.includes('\r')).length, 1, 'Enter was sent for the submitted revision');
    assert.equal(out.inputs.filter(d => d.startsWith('f')).length, 2, 'fences for paste and Enter');
    assert.equal(out.text, 'typed while waiting', 'newer draft edited during delayed Enter ack is not cleared');
    assert.ok(!out.disabled, 'composer unlocks after Enter ack');
  });
});

test('live poll replaces a streamed event revision under the same id instead of duplicating it', async t => {
  let rev = 0;
  await withLivePage(t, {
    handler: m => {
      if (!m.key) {
        return basePayload({ reset: true, resetReason: 'initial', events: [
          { id: 'msg_rev#text:0', role: 'assistant', kind: 'text', text: 'Hello', ts: '2027-01-01T10:00:00Z' },
        ], startOffset: 1000, endOffset: 1500 });
      }
      rev += 1;
      return basePayload({ events: [
        { id: 'msg_rev#text:0', role: 'assistant', kind: 'text',
          text: rev === 1 ? 'Hello world' : 'Hello world!', ts: '2027-01-01T10:00:00Z' },
      ], startOffset: 1000, endOffset: 1500 + rev });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { get: () => true, configurable: true }); });
    await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    await page.waitForFunction(() => /Hello world/.test(document.querySelector('#threads').innerText), null, { timeout: 8000 });
    await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    await page.waitForFunction(() => /Hello world!/.test(document.querySelector('#threads').innerText), null, { timeout: 8000 });
    const out = await page.evaluate(() => ({
      ids: [...document.querySelectorAll('#threads .th-msg[data-id]')].map(n => n.dataset.id),
      texts: [...document.querySelectorAll('#threads .th-msg .th-body')].map(n => n.textContent.trim()),
    }));
    assert.deepEqual(out.ids, ['msg_rev#text:0'], 'revision updates the one existing bubble, no duplicate id');
    assert.equal(out.texts.length, 1);
    assert.equal(out.texts[0], 'Hello world!');
  });
});

test('concurrent live poll does not cancel load-earlier, and reset clears stale unseen/scroll state', async t => {
  const initial = Array.from({ length: 12 }, (_, i) => ({
    id: `gen-base-${i}#0`, role: i % 2 ? 'assistant' : 'user', kind: 'text', text: `base ${i} ` + 'y'.repeat(80),
  }));
  const earlier = [{ id: 'gen-earlier#0', role: 'user', kind: 'text', text: 'earlier page event' }];
  const added = { id: 'gen-added#0', role: 'assistant', kind: 'text', text: 'added during load earlier' };
  let phase = 'initial';
  await withLivePage(t, {
    viewport: { width: 1280, height: 620 },
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', startOffset: 1000, endOffset: 2000, hasOlder: true, events: initial });
      if (m.before === 1000) {
        return new Promise(resolve => setTimeout(() => resolve(basePayload({
          startOffset: 500, endOffset: 1000, hasOlder: false, hasNewer: true, events: earlier,
        })), 450));
      }
      if (phase === 'append') return basePayload({ startOffset: 2000, endOffset: 2500, hasNewer: false, events: [added] });
      if (phase === 'append2') return basePayload({ startOffset: 2500, endOffset: 2600, hasNewer: false, events: [{ id: 'gen-added2#0', role: 'assistant', kind: 'text', text: 'second tail for unseen pill' }] });
      if (phase === 'reset') return basePayload({
        reset: true, resetReason: 'leaf-changed', streamKey: 'root|leaf14', speaker: 'Leaf 14: brandnew',
        viewedSessionId: 'leaf14', leaf: { sessionId: 'leaf14', number: 14, name: 'brandnew', label: 'Leaf 14: brandnew', isRoot: false },
        startOffset: 10, endOffset: 90, hasOlder: false,
        events: [{ id: 'leaf14-only#0', role: 'user', kind: 'text', text: 'leaf 14 only', ts: '2027-01-01T23:30:00Z' }],
      });
      return basePayload({ startOffset: 2000, endOffset: 2000, events: [] });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.waitForFunction(() => document.querySelectorAll('#threads .th-msg[data-id]').length === 12);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { get: () => true, configurable: true });
      document.querySelector('#threads .tchip.older').click();
    });
    phase = 'append';
    await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    await page.waitForFunction(() => !!document.querySelector('#threads [data-id="gen-earlier#0"]') && !!document.querySelector('#threads [data-id="gen-added#0"]'), null, { timeout: 8000 });
    const merged = await page.evaluate(() => ({
      ids: [...document.querySelectorAll('#threads .th-msg[data-id]')].map(n => n.dataset.id),
      olderBtn: !!document.querySelector('#threads .tchip.older'),
      loading: (window.__muxLiveChatDebug.state['tab-2bf8'] || {}).loadingOlder,
    }));
    assert.equal(merged.ids[0], 'gen-earlier#0', 'earlier page prepended despite concurrent poll');
    assert.equal(merged.ids[merged.ids.length - 1], 'gen-added#0');
    assert.equal(new Set(merged.ids).size, merged.ids.length);
    assert.equal(merged.loading, false, 'loadingOlder clears even across concurrent append');

    // Scroll to the top, get an unseen jump pill, then reset the stream: no stale pill or scroll offset.
    await page.evaluate(() => { document.querySelector('#threads').scrollTop = 0; });
    phase = 'append2';
    await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    await page.waitForFunction(() => !!document.querySelector('#threads .th-updated'), null, { timeout: 5000 });
    phase = 'reset';
    await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    await page.waitForFunction(() => !!document.querySelector('#threads [data-id="leaf14-only#0"]'), null, { timeout: 5000 });
    const reset = await page.evaluate(() => {
      const h = document.querySelector('#threads');
      const e = window.__muxLiveChatDebug.state['tab-2bf8'];
      return {
        ids: [...h.querySelectorAll('.th-msg[data-id]')].map(n => n.dataset.id),
        pill: !!h.querySelector('.th-updated'), unseen: e.unseen || 0,
        atBottom: h.scrollHeight - h.scrollTop - h.clientHeight < 80,
        boundary: (h.querySelector('.th-live-boundary span') || {}).textContent || '',
      };
    });
    assert.deepEqual(reset.ids, ['leaf14-only#0']);
    assert.equal(reset.pill, false, 'stale jump pill removed on reset');
    assert.equal(reset.unseen, 0, 'unseen counter reset with the stream');
    assert.equal(reset.atBottom, true, 'reset snaps to the new leaf live tail');
    assert.match(reset.boundary, /Now viewing Leaf 14: brandnew/);
  });
});

test('live status shows in the header and awaiting-approval offers a terminal banner (no prose picker)', async t => {
  let status = 'awaiting-approval';
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', liveStatus: status, events: FIXTURE.events });
      return basePayload({ liveStatus: status, startOffset: 1000, endOffset: 2000, events: [] });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.waitForFunction(() => !!document.querySelector('#threads .lc-approval'));
    const waiting = await page.evaluate(() => ({
      tstat: (document.querySelector('#threadnav .tstat') || {}).textContent || '',
      banner: (document.querySelector('#threads .lc-approval') || {}).textContent || '',
      btn: ((document.querySelector('#threads .lc-approval button') || {}).textContent || ''),
      tuiOn: document.querySelector('#tuiControls').classList.contains('on'),
    }));
    assert.match(waiting.tstat, /awaiting-approval/);
    assert.match(waiting.banner, /Waiting for approval in terminal/);
    assert.equal(waiting.btn, 'Open terminal');
    assert.equal(waiting.tuiOn, false, 'no interactive picker derived from prose in livechat mode');
    status = 'running';
    await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    await page.waitForFunction(() => /running/.test((document.querySelector('#threadnav .tstat') || {}).textContent || ''));
    const running = await page.evaluate(() => ({
      banner: !!document.querySelector('#threads .lc-approval'),
      tstat: (document.querySelector('#threadnav .tstat') || {}).textContent || '',
    }));
    assert.equal(running.banner, false, 'approval banner clears when status changes');
    assert.match(running.tstat, /Live events · Leaf 13: babyboy · 20 · running/);
  });
});

test('structured Live exposes a real screen picker and fenced picker/interrupt/Escape controls', async t => {
  let status = 'awaiting-approval';
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', liveStatus: status, events: FIXTURE.events });
      return basePayload({ liveStatus: status, events: [], startOffset: 1000, endOffset: 2000 });
    },
  }, async ({ page, host }) => {
    const fenced = wireFenceHost(host);
    await waitRendered(page);
    await sendBottom(host, page, SESSION, [
      '⏺ Approval required: run command?',
      '  1. Yes',
      '❯ 2. No, explain',
      '  Esc to cancel',
    ]);
    await page.waitForFunction(() => document.querySelector('#tuiControls').classList.contains('on'), null, { timeout: 8000 });
    const ctl = await page.evaluate(() => ({
      on: document.querySelector('#tuiControls').classList.contains('on'),
      opts: [...document.querySelectorAll('#tuiControls button.opt')].map(b => b.textContent),
      approval: (document.querySelector('#threads .lc-approval') || {}).textContent || '',
      events: document.querySelectorAll('#threads .th-msg[data-id]').length,
    }));
    assert.equal(ctl.on, true, 'real screen picker raises TUI controls in structured Live');
    assert.ok(ctl.opts.some(o => /No, explain/.test(o)), `picker options missing: ${JSON.stringify(ctl.opts)}`);
    assert.match(ctl.approval, /Approval needed — choose an option below/);
    assert.equal(ctl.events, 17, 'screen prose/render never adds fake bubbles to the structured stream');

    await page.evaluate(() => {
      const b = [...document.querySelectorAll('#tuiControls button.opt')].find(x => /No, explain/.test(x.textContent));
      b.click(); b.click();
    });
    await waitFor(() => fenced.inputs.length >= 1, 'fenced picker choice reached host', 6000);
    await page.waitForTimeout(300);
    assert.equal(fenced.fences.length, 1, 'double tap issues one one-shot leaf fence');
    assert.equal(fenced.inputs.length, 1, 'double tap sends one fenced key sequence');
    assert.equal(fenced.fences[0].kind, 'livechat');
    assert.equal(fenced.fences[0].key, FIXTURE.streamKey);
    assert.equal(fenced.fences[0].leaf, basePayload().viewedSessionId);
    assert.equal(fenced.inputs[0].text, '2\r', 'numbered picker option sends digit plus Enter as one input frame');

    status = 'running';
    await sendBottom(host, page, SESSION, ['⏺ Working.']);
    await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    await page.waitForFunction(() => /running/.test((document.querySelector('#threadnav .tstat') || {}).textContent || ''), null, { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('#tuiControls').classList.contains('on')
      && [...document.querySelectorAll('#tuiControls button')].some(b => b.textContent === '^C'), null, { timeout: 8000 });
    await page.evaluate(() => [...document.querySelectorAll('#tuiControls button')].find(b => b.textContent === '^C').click());
    await waitFor(() => fenced.inputs.length >= 2, 'fenced Ctrl-C reached host', 6000);
    assert.equal(fenced.inputs[1].text, '\x03');
    assert.equal(fenced.fences.length, 2);

    await page.focus('#threadinput');
    await page.keyboard.press('Escape');
    await waitFor(() => fenced.inputs.length >= 3, 'fenced composer Escape reached host', 6000);
    const esc = await page.evaluate(() => escKeySeq());
    assert.equal(fenced.inputs[2].text, esc);
    assert.equal(fenced.fences.length, 3);
    assert.ok(fenced.fences.every(f => f.kind === 'livechat' && f.key === FIXTURE.streamKey && f.leaf === basePayload().viewedSessionId),
      'every control action carried the displayed leaf identity');
  });
});

test('structured Live draws the live leaf bar and polls the structured stream after a leaf tap', async t => {
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', events: FIXTURE.events });
      return basePayload({ events: [], startOffset: 1000, endOffset: 2000 });
    },
  }, async ({ page, host, requests }) => {
    const fenced = wireFenceHost(host);
    await waitRendered(page);
    const geo = await page.evaluate(() => ({ rows: term.rows, cols: term.cols }));
    host.sendOutput(SESSION, '\x1b[?1000h\x1b[?1006h' + paintBottom([
      '⏺ Ready.',
      '─'.repeat(60),
      '❯ ',
      '─'.repeat(60),
      '  < Leaf 13: babyboy | 14 brandnew > All 2',
    ], geo.rows, geo.cols));
    await page.waitForFunction(() => document.querySelectorAll('#threadnav .tchip.leaf').length === 2, null, { timeout: 8000 });
    const nav = await page.evaluate(() => ({
      chips: [...document.querySelectorAll('#threadnav .tchip.leaf')].map(b => ({ text: b.textContent.trim(), active: b.classList.contains('active') })),
      events: document.querySelectorAll('#threads .th-msg[data-id]').length,
    }));
    assert.deepEqual(nav.chips.map(c => c.text), ['Leaf 13: babyboy', '14 brandnew']);
    assert.ok(nav.chips[0].active, 'structured Live keeps the screen leaf bar only when it agrees with the stream leaf');
    assert.equal(nav.events, 17, 'screen leaf bar does not inject terminal prose as messages');

    const beforeReq = requests.length;
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('#threadnav .tchip.leaf')][1];
      b.click(); b.click(); // serialized: the second tap must not race the first
    });
    await waitFor(() => fenced.inputs.length >= 1, 'leaf tap sent a fenced terminal click', 6000);
    await page.waitForTimeout(300);
    assert.equal(fenced.fences.length, 1, 'leaf tap acquires the shared one-shot fence');
    assert.equal(fenced.inputs.length, 1, 'double leaf tap sends one serialized mouse input');
    assert.equal(fenced.fences[0].kind, 'livechat');
    assert.equal(fenced.fences[0].key, FIXTURE.streamKey);
    assert.equal(fenced.fences[0].leaf, basePayload().viewedSessionId);
    assert.match(fenced.inputs[0].text, /\x1b\[<0;\d+;\d+M\x1b\[<0;\d+;\d+m/, 'leaf chip sends an SGR mouse click pair');
    await waitFor(() => requests.length > beforeReq, 'structured livechat poll after leaf tap', 5000);

    // Offline refusal: a later leaf tap with no live socket must fail closed before fence/input.
    await page.evaluate(() => { Object.defineProperty(ws, 'readyState', { value: 3, configurable: true }); });
    await page.evaluate(() => { [...document.querySelectorAll('#threadnav .tchip.leaf')][1].click(); });
    await page.waitForTimeout(500);
    assert.equal(fenced.fences.length, 1, 'offline leaf tap sends no fence');
    assert.equal(fenced.inputs.length, 1, 'offline leaf tap sends no mouse input');
  });
});

test('structured Live leaf tap re-resolves its cell after a preflight repaint', async t => {
  await withLivePage(t, {
    handler: async m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', events: FIXTURE.events });
      await new Promise(resolve => setTimeout(resolve, 700));
      return basePayload({ events: [], startOffset: 1000, endOffset: 2000 });
    },
  }, async ({ page, host }) => {
    const fenced = wireFenceHost(host);
    await waitRendered(page);
    const geo = await page.evaluate(() => ({ rows: term.rows, cols: term.cols }));
    host.sendOutput(SESSION, '\x1b[?1000h\x1b[?1006h' + paintBottom([
      '⏺ Ready.',
      '─'.repeat(60),
      '❯ ',
      '─'.repeat(60),
      '  < Leaf 13: babyboy | 14 brandnew > All 2',
    ], geo.rows, geo.cols));
    await page.waitForFunction(() => document.querySelectorAll('#threadnav .tchip.leaf').length === 2, null, { timeout: 8000 });
    const oldRow = await page.evaluate(() => {
      const bar = currentLeafBar(); const lf = bar.leaves[1];
      return lf.row - term.buffer.active.viewportY + 1;
    });
    await page.evaluate(() => { [...document.querySelectorAll('#threadnav .tchip.leaf')][1].click(); });
    await page.waitForTimeout(150);
    const targetRow = geo.rows - 16;
    const moved = ['  < Leaf 13: babyboy | 14 brandnew > All 2', ...Array(geo.rows - targetRow).fill('')];
    host.sendOutput(SESSION, paintBottom(moved, geo.rows, geo.cols));
    await page.waitForFunction(() => {
      const bar = currentLeafBar();
      return bar && bar.leaves && bar.leaves[1] && bar.leaves[1].row < 40;
    }, null, { timeout: 3000 });
    const expectedRow = await page.evaluate(() => {
      const bar = currentLeafBar(); const lf = bar.leaves[1];
      return lf.row - term.buffer.active.viewportY + 1;
    });
    assert.notEqual(expectedRow, oldRow, 'repaint moved the leaf bar');
    await waitFor(() => fenced.inputs.length >= 1, 'leaf click after repaint reaches host', 6000);
    const m = /\x1b\[<0;(\d+);(\d+)M/.exec(fenced.inputs[0].text);
    assert.ok(m, 'leaf tap is an SGR mouse press');
    assert.equal(Number(m[2]), expectedRow, 'mouse row follows the repainted leaf bar, not the captured stale cell');
    assert.equal(fenced.fences.length, 1);
    assert.equal(fenced.inputs.length, 1);
  });
});

for (const race of ['leaf', 'socket']) {
  test(`structured Live signed leaf tap aborts when the ${race} changes while signing`, async t => {
    await withLivePage(t, {
      initScript: () => {
        window.__har61RaceMode = '';
        window.__har61RaceSignerCalls = 0;
        window.principalAuth = {
          signInputRaw: ({ session, data }) => {
            window.__har61RaceSignerCalls += 1;
            if (window.__har61RaceMode === 'leaf') {
              const e = liveChatState['tab-2bf8'];
              if (e) { e.streamKey = 'root|leaf14'; e.viewedSessionId = 'leaf14'; }
            } else if (window.__har61RaceMode === 'socket') {
              try { ws.close(); } catch (e) {}
            }
            return new Promise(resolve => setTimeout(() => resolve(data), 800));
          },
        };
      },
      handler: m => {
        if (!m.key) return basePayload({ reset: true, resetReason: 'initial', events: FIXTURE.events });
        return basePayload({ events: [], startOffset: 1000, endOffset: 2000 });
      },
    }, async ({ page, host }) => {
      const fenced = wireFenceHost(host);
      await waitRendered(page);
      const geo = await page.evaluate(() => ({ rows: term.rows, cols: term.cols }));
      host.sendOutput(SESSION, '\x1b[?1000h\x1b[?1006h' + paintBottom([
        '⏺ Ready.',
        '─'.repeat(60),
        '❯ ',
        '─'.repeat(60),
        '  < Leaf 13: babyboy | 14 brandnew > All 2',
      ], geo.rows, geo.cols));
      await page.waitForFunction(() => document.querySelectorAll('#threadnav .tchip.leaf').length === 2, null, { timeout: 8000 });
      await page.evaluate(mode => {
        window.__har61RaceMode = mode;
        [...document.querySelectorAll('#threadnav .tchip.leaf')][1].click();
      }, race);
      await waitFor(
        async () => (await page.evaluate(() => window.__har61RaceSignerCalls || 0)) >= 1,
        'leaf tap reaches the async signer', 4000);
      await page.waitForTimeout(1000);
      const out = await page.evaluate(() => ({
        calls: window.__har61RaceSignerCalls,
        key: liveChatState['tab-2bf8'].streamKey,
        leaf: liveChatState['tab-2bf8'].viewedSessionId,
      }));
      assert.equal(out.calls, 1, 'the async signer was awaited');
      if (race === 'leaf') assert.ok(out.key === 'root|leaf14' && out.leaf === 'leaf14', 'leaf identity changed before the signer resolved');
      assert.equal(fenced.inputs.length, 0,
        `no signed mouse frame after the ${race} changed during signing (${JSON.stringify(out)})`);
    });
  });
}

test('unavailable structured fallback refuses raw picker, TUI and leaf controls', async t => {
  let down = false;
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', events: FIXTURE.events });
      if (down) return { ok: false, code: 'unavailable', detail: 'transient stream failure' };
      return basePayload({ events: [], startOffset: 1000, endOffset: 2000 });
    },
  }, async ({ page, host }) => {
    const fenced = wireFenceHost(host);
    await waitRendered(page);
    const geo = await page.evaluate(() => ({ rows: term.rows, cols: term.cols }));
    host.sendOutput(SESSION, '\x1b[?1000h\x1b[?1006h' + paintBottom([
      '⏺ Approval required: run command?',
      '  1. Yes',
      '❯ 2. No, explain',
      '  Esc to cancel',
      '  < Leaf 13: babyboy | 14 brandnew > All 2',
    ], geo.rows, geo.cols));
    await page.waitForFunction(() => document.querySelector('#tuiControls').classList.contains('on')
      && document.querySelectorAll('#threadnav .tchip.leaf').length === 2, null, { timeout: 8000 });
    down = true;
    await page.evaluate(() => { liveChatState['tab-2bf8'].status = 'unavailable'; renderThreads(true); });
    await page.waitForFunction(() => document.querySelector('#tuiControls').classList.contains('on')
      && document.querySelectorAll('#tuiControls button.opt').length > 0
      && document.querySelectorAll('#threadnav .tchip.leaf').length === 2, null, { timeout: 8000 });
    const before = await page.evaluate(() => ({
      opts: document.querySelectorAll('#tuiControls button.opt').length,
      keys: [...document.querySelectorAll('#tuiControls button')].map(b => b.textContent),
      chips: document.querySelectorAll('#threadnav .tchip.leaf').length,
    }));
    assert.ok(before.opts > 0 && before.keys.includes('esc') && before.chips === 2, 'fallback mirror still draws the controls');
    await page.evaluate(() => {
      const opt = [...document.querySelectorAll('#tuiControls button.opt')].find(x => /No, explain/.test(x.textContent));
      if (opt) opt.click();
      const esc = [...document.querySelectorAll('#tuiControls button')].find(x => x.textContent === 'esc');
      if (esc) esc.click();
      const leaf = [...document.querySelectorAll('#threadnav .tchip.leaf')][1];
      if (leaf) leaf.click();
    });
    await page.waitForTimeout(500);
    assert.equal(fenced.fences.length, 0, 'unavailable fallback raw controls never open a fence');
    assert.equal(fenced.inputs.length, 0, 'unavailable fallback picker/TUI/leaf controls never send raw input');
  });
});

test('structured Live keeps Jump to latest visible when scrolled up, preserves keyed prepend anchor, and hops an overlap-only page once', async t => {
  const make = (prefix, n, startIdx) => Array.from({ length: n }, (_, i) => ({
    id: `${prefix}-${startIdx + i}#0`, role: (i % 2) ? 'assistant' : 'user', kind: 'text',
    text: `${prefix} message ${startIdx + i} ` + 'z'.repeat(80),
  }));
  const tail = make('late', 14, 0);
  const old = make('old', 8, 0);
  let beforeCalls = [];
  await withLivePage(t, {
    viewport: { width: 1280, height: 620 },
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', startOffset: 3000, endOffset: 5000, hasOlder: true, events: tail });
      if (m.before === 3000) {
        beforeCalls.push(3000);
        return basePayload({ startOffset: 2000, endOffset: 3000, hasOlder: true, hasNewer: true, events: [tail[0], tail[1]] });
      }
      if (m.before === 2000) {
        beforeCalls.push(2000);
        return basePayload({ startOffset: 0, endOffset: 2000, hasOlder: false, hasNewer: true, events: old });
      }
      return basePayload({ startOffset: 0, endOffset: 5000, hasOlder: false, hasNewer: false, events: [] });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.waitForFunction(() => document.querySelectorAll('#threads .th-msg[data-id]').length === 14);
    const initial = await page.evaluate(() => {
      const h = document.querySelector('#threads');
      return { sh: h.scrollHeight, ch: h.clientHeight };
    });
    assert.ok(initial.sh > initial.ch + 80, 'test layout must overflow for scroll assertions');
    await page.evaluate(() => { document.querySelector('#threads').scrollTop = 0; });
    await waitFor(async () => await page.evaluate(() => {
      const b = document.querySelector('#threads .th-updated');
      return !!b && /^Jump to latest$/.test((b.textContent || '').trim());
    }), 'persistent Jump to latest pill appears with unseen=0');
    const anchorBefore = await page.evaluate(() => {
      const h = document.querySelector('#threads');
      const top = h.getBoundingClientRect().top;
      const n = h.querySelector('[data-id="late-0#0"]');
      return { top: n ? n.getBoundingClientRect().top - top : null };
    });
    assert.notEqual(anchorBefore.top, null, 'first tail event is visible at the top anchor');
    await page.evaluate(() => document.querySelector('#threads .tchip.older').click());
    await waitFor(async () => await page.evaluate(() => document.querySelectorAll('#threads .th-msg[data-id]').length === 22), 'overlap page hopped once to old events', 8000);
    assert.deepEqual(beforeCalls, [3000, 2000], 'one click automatically followed the overlap-only cursor once');
    const after = await page.evaluate(() => {
      const h = document.querySelector('#threads');
      const top = h.getBoundingClientRect().top;
      const n = h.querySelector('[data-id="late-0#0"]');
      return {
        top: n ? n.getBoundingClientRect().top - top : null,
        ids: [...document.querySelectorAll('#threads .th-msg[data-id]')].map(x => x.dataset.id),
        pill: (document.querySelector('#threads .th-updated') || {}).textContent || '',
      };
    });
    assert.ok(after.top !== null && Math.abs(after.top - anchorBefore.top) < 15,
      `keyed prepend anchor moved: ${JSON.stringify({ anchorBefore, after })}`);
    assert.equal(new Set(after.ids).size, 22, 'no duplicate ids after overlap hop');
    assert.equal(after.ids[0], 'old-0#0', 'earlier page prepended ahead of the existing tail');
    assert.equal(after.pill, 'Jump to latest', 'scroll-up jump pill survives history prepend');
    await page.evaluate(() => document.querySelector('#threads .th-updated').click());
    await page.waitForFunction(() => {
      const h = document.querySelector('#threads');
      return h.scrollHeight - h.scrollTop - h.clientHeight < 90 && !h.querySelector('.th-updated');
    }, null, { timeout: 5000 });
  });
});

test('structured Live composer Escape fails closed when the stream ceases ready', async t => {
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', events: FIXTURE.events });
      return basePayload({ events: [], startOffset: 1000, endOffset: 2000 });
    },
  }, async ({ page, host }) => {
    const fenced = wireFenceHost(host);
    await waitRendered(page);
    await page.evaluate(() => { liveChatState['tab-2bf8'].status = 'unavailable'; });
    await page.focus('#threadinput');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    assert.equal(fenced.fences.length, 0, 'unavailable structured stream cannot fence an Escape');
    assert.equal(fenced.inputs.length, 0, 'unavailable structured stream never downgrades Escape to raw input');
  });
});

test('structured Live suppresses a screen picker when the screen leaf contradicts the stream leaf', async t => {
  let status = 'awaiting-approval';
  await withLivePage(t, {
    handler: m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', liveStatus: status, events: FIXTURE.events });
      return basePayload({ liveStatus: status, events: [], startOffset: 1000, endOffset: 2000 });
    },
  }, async ({ page, host }) => {
    await waitRendered(page);
    await sendBottom(host, page, SESSION, [
      '⏺ Approval required: run command?',
      '  1. Yes',
      '❯ 2. No, explain',
      '  Esc to cancel',
      '  < Leaf 12: other | 14 brandnew > All 2',
    ]);
    await page.waitForFunction(() => document.querySelectorAll('#threadnav .tchip.leaf').length === 2, null, { timeout: 8000 });
    const stale = await page.evaluate(() => ({
      on: document.querySelector('#tuiControls').classList.contains('on'),
      opts: document.querySelectorAll('#tuiControls button.opt').length,
      approval: (document.querySelector('#threads .lc-approval') || {}).textContent || '',
      chips: document.querySelectorAll('#threadnav .tchip.leaf').length,
    }));
    assert.equal(stale.on, false, 'mismatched screen picker is suppressed');
    assert.equal(stale.opts, 0);
    assert.match(stale.approval, /Waiting for approval in terminal/);
    assert.equal(stale.chips, 2, 'leaf bar remains visible while the picker is suppressed');

    await sendBottom(host, page, SESSION, [
      '⏺ Approval required: run command?',
      '  1. Yes',
      '❯ 2. No, explain',
      '  Esc to cancel',
      '  < Leaf 13: babyboy | 14 brandnew > All 2',
    ]);
    await page.waitForFunction(() => document.querySelector('#tuiControls').classList.contains('on'), null, { timeout: 8000 });
    const fresh = await page.evaluate(() => ({
      opts: [...document.querySelectorAll('#tuiControls button.opt')].map(b => b.textContent),
      approval: (document.querySelector('#threads .lc-approval') || {}).textContent || '',
    }));
    assert.ok(fresh.opts.some(o => /No, explain/.test(o)), 'matching screen leaf restores the live picker');
    assert.match(fresh.approval, /Approval needed — choose an option below/);

    // Running state with the screen still on another leaf: the synthesized Working spinner and
    // interrupt strip must also be suppressed until the screen and transcript agree again.
    status = 'running';
    await sendBottom(host, page, SESSION, [
      '⏺ Working.',
      '  < Leaf 12: other | 14 brandnew > All 2',
    ]);
    await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    await page.waitForFunction(() => /running/.test((document.querySelector('#threadnav .tstat') || {}).textContent || ''), null, { timeout: 8000 });
    await page.waitForTimeout(250);
    const runMismatch = await page.evaluate(() => ({
      on: document.querySelector('#tuiControls').classList.contains('on'),
      buttons: [...document.querySelectorAll('#tuiControls button')].map(b => b.textContent),
      approval: (document.querySelector('#threads .lc-approval') || {}).textContent || '',
      chips: document.querySelectorAll('#threadnav .tchip.leaf').length,
    }));
    assert.equal(runMismatch.on, false, 'running spinner/interrupt controls suppressed on a leaf mismatch');
    assert.equal(runMismatch.buttons.length, 0, 'no synthesized esc/^C controls while the leaves disagree');
    assert.equal(runMismatch.approval, '', 'no approval banner in the running mismatch state');
    assert.equal(runMismatch.chips, 2, 'leaf bar remains usable during the running mismatch');

    await sendBottom(host, page, SESSION, [
      '⏺ Working.',
      '  < Leaf 13: babyboy | 14 brandnew > All 2',
    ]);
    await page.waitForFunction(() => document.querySelector('#tuiControls').classList.contains('on')
      && [...document.querySelectorAll('#tuiControls button')].some(b => b.textContent === '^C'), null, { timeout: 8000 });
  });
});

test('structured Live picker rejects a same-leaf menu replacement during fence preflight', async t => {
  await withLivePage(t, {
    handler: async m => {
      if (!m.key) return basePayload({ reset: true, resetReason: 'initial', liveStatus: 'awaiting-approval', events: FIXTURE.events });
      // Hold the preflight verification open so the picker menu can be replaced on the same leaf.
      await new Promise(resolve => setTimeout(resolve, 450));
      return basePayload({ liveStatus: 'awaiting-approval', events: [], startOffset: 1000, endOffset: 2000 });
    },
  }, async ({ page, host }) => {
    const fenced = wireFenceHost(host);
    await waitRendered(page);
    await sendBottom(host, page, SESSION, [
      '⏺ Approval required: run command?',
      '  1. Yes',
      '❯ 2. No, explain',
      '  Esc to cancel',
    ]);
    await page.waitForFunction(() => document.querySelector('#tuiControls').classList.contains('on')
      && [...document.querySelectorAll('#tuiControls button.opt')].some(b => /No, explain/.test(b.textContent)), null, { timeout: 8000 });

    await page.evaluate(() => {
      const b = [...document.querySelectorAll('#tuiControls button.opt')].find(x => /No, explain/.test(x.textContent));
      b.click();
    });
    // A DIFFERENT prompt with IDENTICAL Yes/No option labels arrives on the SAME leaf while the
    // initial click is awaiting preflight; the prompt context must invalidate the stale choice.
    await sendBottom(host, page, SESSION, [
      '⏺ Approval required: delete database?',
      '  1. Yes',
      '❯ 2. No, explain',
      '  Esc to cancel',
    ]);
    await page.waitForTimeout(800);
    assert.equal(fenced.fences.length, 0, 'replaced prompt never receives a fence');
    assert.equal(fenced.inputs.length, 0, 'same-option replaced prompt never receives the stale key sequence');
    await page.waitForFunction(() => [...document.querySelectorAll('#tuiControls button.opt')].some(b => /No, explain/.test(b.textContent)), null, { timeout: 5000 });
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('#tuiControls button.opt')].find(x => /No, explain/.test(x.textContent));
      b.click();
    });
    await waitFor(() => fenced.inputs.length >= 1, 'fresh prompt choice reaches the host', 6000);
    assert.equal(fenced.fences.length, 1, 'fresh choice is fenced once');
    assert.equal(fenced.inputs[0].text, '2\r', 'fresh click sends the new prompt option sequence');
  });
});

for (const variant of ['whitespace', 'earlier-command']) {
  test(`structured Live picker rejects a same-options replacement with changed prompt ${variant}`, async t => {
    const initialLines = variant === 'whitespace'
      ? ['⏺ Allow Bash(echo "a b")?', '  1. Yes', '❯ 2. No, explain', '  Esc to cancel']
      : ['⏺ Approval required: run command?',
        ...Array.from({ length: 10 }, (_, i) => '  ⎿ continuation ' + (i + 1)),
        '  Do you approve?', '  1. Yes', '❯ 2. No, explain', '  Esc to cancel'];
    const replacedLines = variant === 'whitespace'
      ? ['⏺ Allow Bash(echo "a  b")?', '  1. Yes', '❯ 2. No, explain', '  Esc to cancel']
      : ['⏺ Approval required: delete database?', ...initialLines.slice(1)];
    await withLivePage(t, {
      handler: async m => {
        if (!m.key) return basePayload({ reset: true, resetReason: 'initial', liveStatus: 'awaiting-approval', events: FIXTURE.events });
        await new Promise(resolve => setTimeout(resolve, 450));
        return basePayload({ liveStatus: 'awaiting-approval', events: [], startOffset: 1000, endOffset: 2000 });
      },
    }, async ({ page, host }) => {
      const fenced = wireFenceHost(host);
      await waitRendered(page);
      await sendBottom(host, page, SESSION, initialLines);
      await page.waitForFunction(() => document.querySelector('#tuiControls').classList.contains('on')
        && [...document.querySelectorAll('#tuiControls button.opt')].some(b => /No, explain/.test(b.textContent)), null, { timeout: 8000 });
      await page.evaluate(() => {
        const b = [...document.querySelectorAll('#tuiControls button.opt')].find(x => /No, explain/.test(x.textContent));
        b.click();
      });
      await sendBottom(host, page, SESSION, replacedLines);
      await page.waitForTimeout(800);
      assert.equal(fenced.fences.length, 0, 'identical-option replacement never receives a fence');
      assert.equal(fenced.inputs.length, 0, 'stale choice is not sent for a changed prompt identity');
      await page.waitForFunction(() => document.querySelector('#tuiControls').classList.contains('on')
        && [...document.querySelectorAll('#tuiControls button.opt')].some(b => /No, explain/.test(b.textContent)), null, { timeout: 5000 });
      await page.evaluate(() => {
        const b = [...document.querySelectorAll('#tuiControls button.opt')].find(x => /No, explain/.test(x.textContent));
        b.click();
      });
      await waitFor(() => fenced.inputs.length >= 1, 'fresh prompt choice reaches the host', 6000);
      assert.equal(fenced.fences.length, 1, 'fresh choice is fenced once');
      assert.equal(fenced.inputs[0].text, '2\r', 'fresh click sends the new prompt option sequence');
    });
  });
}

// HAR-25a / HAR-78: attachment lifecycle, session/leaf replace, stale fences, draft guard, Retry.
const OTHER_SESSION = 'tab-other';

test('HAR-78: session and leaf switches replace the active attachment, show a boundary, cancel fences, close the file dialog and stop old polling', async t => {
  let aKeyed = 0;
  const handlerRequests = [];
  await withLivePage(t, {
    sessionNames: [SESSION, OTHER_SESSION],
    handler: m => {
      handlerRequests.push({ s: m.s, key: m.key, before: m.before });
      if (m.s === SESSION) {
        if (!m.key) {
          return basePayload({ tab: SESSION, events: [
            { id: 'a-leaf1#0', role: 'user', kind: 'text', text: 'leaf one prompt', ts: '2027-01-01T23:00:00Z' },
          ] });
        }
        aKeyed += 1;
        if (aKeyed === 1) {
          return basePayload({
            tab: SESSION, reset: true, resetReason: 'leaf-changed', streamKey: 'root|leaf2',
            speaker: 'Leaf 14: two', viewedSessionId: 'leaf2',
            leaf: { sessionId: 'leaf2', number: 14, name: 'two', label: 'Leaf 14: two', isRoot: false },
            startOffset: 10, endOffset: 200, hasOlder: false, hasNewer: true,
            events: [{ id: 'a-leaf2#0', role: 'user', kind: 'text', text: 'leaf two prompt', ts: '2027-01-01T23:01:00Z' }],
          });
        }
        return basePayload({
          tab: SESSION, streamKey: 'root|leaf2', speaker: 'Leaf 14: two', viewedSessionId: 'leaf2',
          leaf: { sessionId: 'leaf2', number: 14, name: 'two', label: 'Leaf 14: two', isRoot: false },
          startOffset: 10, endOffset: 200, hasOlder: false, hasNewer: false, events: [],
        });
      }
      return basePayload({
        tab: OTHER_SESSION, streamKey: 'other|leafB', speaker: 'Leaf 30: otherleaf', viewedSessionId: 'leafB',
        leaf: { sessionId: 'leafB', number: 30, name: 'otherleaf', label: 'Leaf 30: otherleaf', isRoot: false },
        startOffset: 5, endOffset: 60, events: [
          { id: 'b-leafB#0', role: 'user', kind: 'text', text: 'other session prompt', ts: '2027-01-01T23:02:00Z' },
        ],
      });
    },
  }, async ({ page, requests }) => {
    await waitRendered(page);
    await page.waitForFunction(() => !!document.querySelector('#threads .th-msg[data-id="a-leaf1#0"]'));
    await page.evaluate(() => openDialog('#uploaddlg'));
    assert.equal(await page.evaluate(() => document.querySelector('#uploaddlg').open), true);
    await page.evaluate(() => { window.__har78FenceP = beginLiveChatFence('tab-2bf8', liveChatState['tab-2bf8']).promise; });
    assert.equal(await page.evaluate(() => liveChatFenceWaiters.size), 1);

    await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    await page.waitForFunction(() => {
      const b = document.querySelector('#threads .th-live-boundary span');
      return !!b && /Leaf 14: two/.test(b.textContent || '');
    }, null, { timeout: 8000 });
    const leafView = await page.evaluate(async () => ({
      ids: [...document.querySelectorAll('#threads .th-msg[data-id]')].map(n => n.dataset.id),
      boundary: (document.querySelector('#threads .th-live-boundary span') || {}).textContent || '',
      tstat: (document.querySelector('#threadnav .tstat') || {}).textContent || '',
      uploadOpen: document.querySelector('#uploaddlg').open,
      fence: await window.__har78FenceP,
      waiters: liveChatFenceWaiters.size,
      stateKeys: Object.keys(window.__muxLiveChatDebug.state),
      attachGen: liveChatState['tab-2bf8'].attachGen,
    }));
    assert.deepEqual(leafView.ids, ['a-leaf2#0'], 'old leaf events are replaced');
    assert.match(leafView.boundary, /Now viewing Leaf 14: two/);
    assert.match(leafView.tstat, /Live events · Leaf 14: two/);
    assert.equal(leafView.uploadOpen, false, 'file dialog closes on leaf switch');
    assert.equal(leafView.fence.code, 'cancelled', 'pending fence waiter is cancelled on leaf replace');
    assert.equal(leafView.waiters, 0);
    assert.deepEqual(leafView.stateKeys, [SESSION], 'only the active attachment state is retained');
    assert.ok(leafView.attachGen >= 2);

    // Session switch to B drops A's attachment state, closes the file dialog, and only one session remains.
    await page.evaluate(() => openDialog('#uploaddlg'));
    await page.evaluate(other => connect(other), OTHER_SESSION);
    await page.waitForFunction(() => !!document.querySelector('#threads .th-msg[data-id="b-leafB#0"]'), null, { timeout: 8000 });
    const bAfter = await page.evaluate(() => ({
      ids: [...document.querySelectorAll('#threads .th-msg[data-id]')].map(n => n.dataset.id),
      stateKeys: Object.keys(window.__muxLiveChatDebug.state),
      uploadOpen: document.querySelector('#uploaddlg').open,
      tstat: (document.querySelector('#threadnav .tstat') || {}).textContent || '',
    }));
    assert.deepEqual(bAfter.ids, ['b-leafB#0'], 'leaf2 events are gone after session switch');
    assert.deepEqual(bAfter.stateKeys, [OTHER_SESSION], 'prior session attachment dropped');
    assert.equal(bAfter.uploadOpen, false, 'file dialog closes on session switch');
    assert.match(bAfter.tstat, /Leaf 30: otherleaf/);

    const aCountAfterSwitch = handlerRequests.filter(x => x.s === SESSION).length;
    const ignored = await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    assert.equal(ignored, null, 'polling a dropped session attachment does nothing');
    await page.waitForTimeout(350);
    assert.equal(handlerRequests.filter(x => x.s === SESSION).length, aCountAfterSwitch, 'old attachment timers stopped after session switch');

    // Returning to A starts a fresh attachment: neither leaf2 nor session B state leaks back.
    await page.evaluate(name => connect(name), SESSION);
    await page.waitForFunction(() => !!document.querySelector('#threads .th-msg[data-id="a-leaf1#0"]'), null, { timeout: 8000 });
    const back = await page.evaluate(() => ({
      ids: [...document.querySelectorAll('#threads .th-msg[data-id]')].map(n => n.dataset.id),
      events: window.__muxLiveChatDebug.state['tab-2bf8'].events.map(e => e.id),
      stateKeys: Object.keys(window.__muxLiveChatDebug.state),
      boundary: (document.querySelector('#threads .th-live-boundary span') || {}).textContent || '',
    }));
    assert.deepEqual(back.events, ['a-leaf1#0']);
    assert.deepEqual(back.ids, ['a-leaf1#0']);
    assert.deepEqual(back.stateKeys, [SESSION]);
    assert.equal(back.boundary, '', 'fresh session load does not show a stale boundary');
    assert.ok(requests.some(m => m.s === SESSION && m.key === undefined), 'fresh session load fetched the attachment again');
  });
});

test('HAR-78: late poll and paging responses from a replaced leaf cannot poison the new leaf or clear its locks', async t => {
  let oldPollD = null, newPollD = null, oldOlderD = null, newOlderD = null;
  const leaf2 = basePayload({
    tab: SESSION, streamKey: 'root|leaf2', speaker: 'Leaf 14: two', viewedSessionId: 'leaf2',
    leaf: { sessionId: 'leaf2', number: 14, name: 'two', label: 'Leaf 14: two', isRoot: false },
    fileId: 'gen-1', startOffset: 800, endOffset: 900, startAnchor: 'sa2', endAnchor: 'ea2',
    hasOlder: true, events: [{ id: 'b1', role: 'user', kind: 'text', text: 'leaf two' }],
  });
  const leaf3 = basePayload({
    tab: SESSION, streamKey: 'root|leaf3', speaker: 'Leaf 3: three', viewedSessionId: 'leaf3',
    leaf: { sessionId: 'leaf3', number: 3, name: 'three', label: 'Leaf 3: three', isRoot: false },
    fileId: 'gen-1', startOffset: 300, endOffset: 500, startAnchor: 'sa3', endAnchor: 'ea3',
    hasOlder: true, events: [{ id: 'c1', role: 'user', kind: 'text', text: 'leaf three' }],
  });
  await withLivePage(t, {
    handler: m => {
      if (!m.key && m.before === undefined) {
        return basePayload({
          tab: SESSION, startOffset: 1000, endOffset: 2000, startAnchor: 'sa1', endAnchor: 'ea1',
          hasOlder: true, events: [{ id: 'a1', role: 'user', kind: 'text', text: 'leaf one' }],
        });
      }
      if (m.before !== undefined) {
        if (!oldOlderD) { oldOlderD = deferred(); return oldOlderD.promise; }
        if (!newOlderD) { newOlderD = deferred(); return newOlderD.promise; }
        return basePayload({ tab: SESSION, events: [] });
      }
      if (!oldPollD) { oldPollD = deferred(); return oldPollD.promise; }
      if (!newPollD) { newPollD = deferred(); return newPollD.promise; }
      return basePayload({ tab: SESSION, events: [] });
    },
  }, async ({ page, requests }) => {
    await waitRendered(page);
    await page.waitForFunction(() => !!document.querySelector('#threads .th-msg[data-id="a1"]'));

    await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    await waitFor(() => !!oldPollD, 'old poll pending', 5000);

    // Replace leaf1 with leaf2 while leaf1's poll is still in flight.
    await page.evaluate(payload => window.__muxLiveChatDebug.controller.applyTail('tab-2bf8', payload), leaf2);
    await page.evaluate(() => renderThreads(true));
    await page.waitForFunction(() => !!document.querySelector('#threads .th-msg[data-id="b1"]'));

    await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    await waitFor(() => !!newPollD, 'new poll pending', 5000);
    assert.equal(await page.evaluate(() => liveChatState['tab-2bf8'].inflight), true);

    // Old poll resolves late with an error status; the new poll keeps its lock and the new leaf stays clean.
    oldPollD.resolve({ ok: false, code: 'stale-session', detail: 'old leaf failure' });
    await page.waitForTimeout(150);
    const pollState = await page.evaluate(() => ({
      inflight: liveChatState['tab-2bf8'].inflight,
      lastError: liveChatState['tab-2bf8'].lastError,
      code: liveChatState['tab-2bf8'].code,
      status: liveChatState['tab-2bf8'].status,
      events: liveChatState['tab-2bf8'].events.map(e => e.id),
    }));
    assert.equal(pollState.inflight, true, 'late old poll must not clear the new inflight lock');
    assert.equal(pollState.lastError, '');
    assert.equal(pollState.code, '');
    assert.equal(pollState.status, 'ready');
    assert.deepEqual(pollState.events, ['b1']);

    newPollD.resolve(basePayload({
      tab: SESSION, streamKey: 'root|leaf2', speaker: 'Leaf 14: two', viewedSessionId: 'leaf2',
      leaf: { sessionId: 'leaf2', number: 14, name: 'two', label: 'Leaf 14: two', isRoot: false },
      fileId: 'gen-1', startOffset: 800, endOffset: 950, startAnchor: 'sa2', endAnchor: 'ea2b',
      hasOlder: true, events: [],
    }));
    await page.waitForFunction(() => !liveChatState['tab-2bf8'].inflight);

    // Paging on leaf2 is in flight when leaf3 replaces it.
    await page.evaluate(() => window.__muxLiveChatDebug.earlier('tab-2bf8'));
    await waitFor(() => !!oldOlderD, 'old paging pending', 5000);
    await page.evaluate(payload => window.__muxLiveChatDebug.controller.applyTail('tab-2bf8', payload), leaf3);
    await page.evaluate(() => renderThreads(true));
    await page.waitForFunction(() => !!document.querySelector('#threads .th-msg[data-id="c1"]'));

    await page.evaluate(() => window.__muxLiveChatDebug.earlier('tab-2bf8'));
    await waitFor(() => !!newOlderD, 'new paging pending', 5000);
    assert.equal(await page.evaluate(() => liveChatState['tab-2bf8'].loadingOlder), true);

    // Old paging resolves late with an error; the new leaf's lock/error state is untouched.
    oldOlderD.resolve({ ok: false, code: 'network', detail: 'old older failure' });
    await page.waitForTimeout(150);
    const olderState = await page.evaluate(() => ({
      loadingOlder: liveChatState['tab-2bf8'].loadingOlder,
      olderError: liveChatState['tab-2bf8'].olderError,
      events: liveChatState['tab-2bf8'].events.map(e => e.id),
    }));
    assert.equal(olderState.loadingOlder, true, 'late old paging error must not clear the new lock');
    assert.equal(olderState.olderError, '');
    assert.deepEqual(olderState.events, ['c1']);

    newOlderD.resolve(basePayload({
      tab: SESSION, streamKey: 'root|leaf3', speaker: 'Leaf 3: three', viewedSessionId: 'leaf3',
      leaf: { sessionId: 'leaf3', number: 3, name: 'three', label: 'Leaf 3: three', isRoot: false },
      fileId: 'gen-1', startOffset: 100, endOffset: 500, startAnchor: 'sa-old', endAnchor: 'ea3',
      hasOlder: false, events: [{ id: 'old', role: 'assistant', kind: 'text', text: 'older page event' }],
    }));
    await page.waitForFunction(() => liveChatState['tab-2bf8'].events.some(e => e.id === 'old')
      && !liveChatState['tab-2bf8'].loadingOlder);
    const final = await page.evaluate(() => ({
      ids: [...document.querySelectorAll('#threads .th-msg[data-id]')].map(n => n.dataset.id),
      olderError: liveChatState['tab-2bf8'].olderError,
    }));
    assert.deepEqual(final.ids, ['old', 'c1']);
    assert.equal(final.olderError, '');
    assert.ok(requests.length >= 4);
  });
});

test('HAR-78: draft typed on Leaf A is blocked and flagged after switching to Leaf B; Clear removes it; session switch also flags it', async t => {
  let phase = 0;
  await withLivePage(t, {
    sessionNames: [SESSION, OTHER_SESSION],
    handler: m => {
      if (!m.key) {
        if (m.s === OTHER_SESSION) {
          return basePayload({
            tab: OTHER_SESSION, streamKey: 'other|otherleaf', speaker: 'Leaf 30: otherleaf', viewedSessionId: 'leafOther',
            leaf: { sessionId: 'leafOther', number: 30, name: 'otherleaf', label: 'Leaf 30: otherleaf', isRoot: false },
            startOffset: 5, endOffset: 50, events: [{ id: 'other#0', role: 'user', kind: 'text', text: 'other turn' }],
          });
        }
        return basePayload({ tab: SESSION, events: [{ id: 'leaf-a#0', role: 'user', kind: 'text', text: 'leaf A turn' }] });
      }
      phase += 1;
      if (phase === 1) {
        return basePayload({
          tab: m.s, reset: true, resetReason: 'leaf-changed', streamKey: 'root|leafB',
          speaker: 'Leaf 14: B', viewedSessionId: 'leafB',
          leaf: { sessionId: 'leafB', number: 14, name: 'B', label: 'Leaf 14: B', isRoot: false },
          startOffset: 10, endOffset: 90, hasOlder: false,
          events: [{ id: 'leaf-b#0', role: 'user', kind: 'text', text: 'leaf B turn' }],
        });
      }
      return basePayload({
        tab: m.s, streamKey: 'root|leafB', speaker: 'Leaf 14: B', viewedSessionId: 'leafB',
        leaf: { sessionId: 'leafB', number: 14, name: 'B', label: 'Leaf 14: B', isRoot: false },
        startOffset: 10, endOffset: 90, events: [],
      });
    },
  }, async ({ page, host, requests }) => {
    await waitRendered(page);
    await page.waitForFunction(() => !!document.querySelector('#threads .th-msg[data-id="leaf-a#0"]'));

    await page.focus('#threadinput');
    await page.locator('#threadinput').fill('draft for leaf A');
    const origin = await page.evaluate(() => window.__muxLiveChatDebug.draftOrigin());
    assert.ok(origin && /Leaf 13: babyboy/.test(origin.label), 'draft origin recorded from Leaf A');
    await page.evaluate(() => openDialog('#uploaddlg'));
    assert.equal(await page.evaluate(() => document.querySelector('#uploaddlg').open), true);

    await page.evaluate(() => window.__muxLiveChatDebug.poll('tab-2bf8'));
    await page.waitForFunction(() => {
      const b = document.querySelector('#threads .th-live-boundary span');
      return !!b && /Leaf 14: B/.test(b.textContent || '');
    }, null, { timeout: 8000 });
    const afterSwitch = await page.evaluate(() => ({
      noticeHidden: document.querySelector('#draftnotice').hidden,
      noticeText: document.querySelector('#draftnotice').textContent || '',
      draft: document.querySelector('#threadinput').value,
      uploadOpen: document.querySelector('#uploaddlg').open,
    }));
    assert.equal(afterSwitch.uploadOpen, false, 'file dialog closes on leaf switch');
    assert.equal(afterSwitch.noticeHidden, false, 'cross-leaf draft notice is visible');
    assert.match(afterSwitch.noticeText, /Draft started on Leaf 13: babyboy/);
    assert.match(afterSwitch.noticeText, /now viewing Leaf 14: B/);
    assert.equal(afterSwitch.draft, 'draft for leaf A');

    const reqBefore = requests.length;
    await page.evaluate(() => {
      document.querySelector('#composer').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    });
    await page.waitForTimeout(350);
    const blocked = await page.evaluate(() => ({
      draft: document.querySelector('#threadinput').value,
      noticeHidden: document.querySelector('#draftnotice').hidden,
      noticeText: document.querySelector('#draftnotice').textContent || '',
    }));
    assert.equal(blocked.draft, 'draft for leaf A', 'draft is kept after blocked send');
    assert.equal(blocked.noticeHidden, false);
    assert.match(blocked.noticeText, /Review or clear it before sending/);
    assert.equal(requests.length, reqBefore, 'mismatched draft never reaches the fence preflight');
    const sent = host.messages.filter(m => m && (m.t === 'i' || m.t === 'fence' || (m.__binary && m.kind === 'i')));
    assert.equal(sent.length, 0, 'no input or fence reached the host for the mismatched draft');

    await page.evaluate(() => document.querySelector('#draftnotice button.clear').click());
    const cleared = await page.evaluate(() => ({
      draft: document.querySelector('#threadinput').value,
      noticeHidden: document.querySelector('#draftnotice').hidden,
      origin: window.__muxLiveChatDebug.draftOrigin(),
    }));
    assert.equal(cleared.draft, '');
    assert.equal(cleared.noticeHidden, true);
    assert.equal(cleared.origin, null);

    // A new draft typed on Leaf B is also flagged when the session changes.
    await page.focus('#threadinput');
    await page.locator('#threadinput').fill('draft for leaf B');
    await page.evaluate(other => connect(other), OTHER_SESSION);
    await page.waitForFunction(() => {
      const n = document.querySelector('#draftnotice');
      return n && !n.hidden && /otherleaf/.test(n.textContent || '');
    }, null, { timeout: 8000 });
    const sessionNotice = await page.evaluate(() => ({
      text: document.querySelector('#draftnotice').textContent || '',
      draft: document.querySelector('#threadinput').value,
      uploadOpen: document.querySelector('#uploaddlg').open,
    }));
    assert.match(sessionNotice.text, /Draft started on Leaf 14: B/);
    assert.match(sessionNotice.text, /now viewing Leaf 30: otherleaf/);
    assert.equal(sessionNotice.draft, 'draft for leaf B');
    assert.equal(sessionNotice.uploadOpen, false);

    await page.evaluate(() => document.querySelector('#draftnotice button.confirm').click());
    const confirmed = await page.evaluate(() => ({
      hidden: document.querySelector('#draftnotice').hidden,
      draft: document.querySelector('#threadinput').value,
      origin: window.__muxLiveChatDebug.draftOrigin(),
    }));
    assert.equal(confirmed.hidden, true, 'Confirm hides the mismatch notice');
    assert.equal(confirmed.draft, 'draft for leaf B', 'Confirm keeps the text');
    assert.match(confirmed.origin.label, /Leaf 30: otherleaf/, 'Confirm re-anchors the draft to the current leaf');
  });
});

test('HAR-78: delayed fence preflight reset after a session switch cannot reactivate the abandoned session', async t => {
  let preflightD = null;
  await withLivePage(t, {
    sessionNames: [SESSION, OTHER_SESSION],
    handler: m => {
      if (m.s === OTHER_SESSION && !m.key) {
        return basePayload({
          tab: OTHER_SESSION, streamKey: 'other|leafB', speaker: 'Leaf 30: otherleaf', viewedSessionId: 'leafB',
          leaf: { sessionId: 'leafB', number: 30, name: 'otherleaf', label: 'Leaf 30: otherleaf', isRoot: false },
          startOffset: 5, endOffset: 50, events: [{ id: 'b#0', role: 'user', kind: 'text', text: 'other session' }],
        });
      }
      if (m.s === SESSION && !m.key) {
        return basePayload({ tab: SESSION, events: [{ id: 'a#0', role: 'user', kind: 'text', text: 'current session' }] });
      }
      if (m.s === SESSION && m.key && !preflightD) {
        preflightD = deferred();
        return preflightD.promise;
      }
      return basePayload({ tab: m.s, events: [] });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.waitForFunction(() => !!document.querySelector('#threads .th-msg[data-id="a#0"]'));
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { get: () => true, configurable: true }); });
    await page.evaluate(() => { window.__stalePreflight = fenceLiveChatBeforeSend('tab-2bf8'); });
    await waitFor(() => !!preflightD, 'preflight fetch pending', 5000);

    await page.evaluate(other => connect(other), OTHER_SESSION);
    await page.waitForFunction(() => !!document.querySelector('#threads .th-msg[data-id="b#0"]'), null, { timeout: 8000 });
    const before = await page.evaluate(() => ({
      stateKeys: Object.keys(window.__muxLiveChatDebug.state),
      gen: liveChatState['tab-other'].attachGen,
      events: liveChatState['tab-other'].events.map(e => e.id),
    }));
    preflightD.resolve(basePayload({
      tab: SESSION, reset: true, resetReason: 'leaf-changed', streamKey: 'root|staleA2',
      speaker: 'Leaf 2: stale', viewedSessionId: 'leafA2',
      leaf: { sessionId: 'leafA2', number: 2, name: 'stale', label: 'Leaf 2: stale', isRoot: false },
      startOffset: 700, endOffset: 800, events: [{ id: 'stale#0', role: 'user', kind: 'text', text: 'stale reset' }],
    }));
    const result = await page.evaluate(() => window.__stalePreflight);
    await page.waitForTimeout(250);
    const after = await page.evaluate(() => ({
      stateKeys: Object.keys(window.__muxLiveChatDebug.state),
      gen: liveChatState['tab-other'].attachGen,
      events: liveChatState['tab-other'].events.map(e => e.id),
      dom: [...document.querySelectorAll('#threads .th-msg[data-id]')].map(n => n.dataset.id),
    }));
    assert.equal(result, false, 'stale preflight is refused');
    assert.deepEqual(after.stateKeys, [OTHER_SESSION], 'abandoned session is not reactivated');
    assert.equal(after.gen, before.gen, 'current session generation is unaffected');
    assert.deepEqual(after.events, ['b#0']);
    assert.deepEqual(after.dom, ['b#0']);
  });
});

test('HAR-78: confirming a draft requires the resolved current leaf, not an empty loading destination', async t => {
  let otherD = null;
  await withLivePage(t, {
    sessionNames: [SESSION, OTHER_SESSION],
    handler: m => {
      if (m.s === OTHER_SESSION && !m.key) {
        if (!otherD) { otherD = deferred(); return otherD.promise; }
        return basePayload({ tab: OTHER_SESSION, events: [] });
      }
      if (m.s === SESSION && !m.key) {
        return basePayload({ tab: SESSION, events: [{ id: 'draft#0', role: 'user', kind: 'text', text: 'base' }] });
      }
      return basePayload({ tab: m.s, events: [] });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.focus('#threadinput');
    await page.locator('#threadinput').fill('draft waiting on destination');
    await page.evaluate(other => connect(other), OTHER_SESSION);
    await page.waitForFunction(() => {
      const n = document.querySelector('#draftnotice');
      return n && !n.hidden && /tab-other/.test(n.textContent || '');
    }, null, { timeout: 5000 });
    const pending = await page.evaluate(() => ({
      disabled: document.querySelector('#draftnotice button.confirm').disabled,
      origin: window.__muxLiveChatDebug.draftOrigin(),
      status: liveChatState['tab-other'].status,
    }));
    assert.ok(pending.status === 'loading' || pending.status === 'idle', 'destination has not resolved yet');
    assert.equal(pending.disabled, true, 'Confirm is disabled until the destination leaf resolves');
    await page.evaluate(() => confirmDraftForCurrentLeaf());
    const stillPending = await page.evaluate(() => ({
      origin: window.__muxLiveChatDebug.draftOrigin(),
      hidden: document.querySelector('#draftnotice').hidden,
    }));
    assert.equal(stillPending.origin.session, SESSION, 'unresolved confirmation must not create an empty-leaf origin');
    assert.equal(stillPending.hidden, false);
    await waitFor(() => !!otherD, 'other session live load requested', 5000);

    otherD.resolve(basePayload({
      tab: OTHER_SESSION, streamKey: 'other|leafO', speaker: 'Leaf 30: otherleaf', viewedSessionId: 'leafO',
      leaf: { sessionId: 'leafO', number: 30, name: 'otherleaf', label: 'Leaf 30: otherleaf', isRoot: false },
      startOffset: 5, endOffset: 50, events: [{ id: 'o#0', role: 'user', kind: 'text', text: 'other' }],
    }));
    await page.waitForFunction(() => {
      const n = document.querySelector('#draftnotice');
      const c = n && n.querySelector('button.confirm');
      return n && !n.hidden && /otherleaf/.test(n.textContent || '') && c && !c.disabled;
    }, null, { timeout: 8000 });
    await page.evaluate(() => document.querySelector('#draftnotice button.confirm').click());
    const confirmed = await page.evaluate(() => ({
      hidden: document.querySelector('#draftnotice').hidden,
      origin: window.__muxLiveChatDebug.draftOrigin(),
      draft: document.querySelector('#threadinput').value,
    }));
    assert.equal(confirmed.hidden, true);
    assert.match(confirmed.origin.label, /Leaf 30: otherleaf/);
    assert.equal(confirmed.draft, 'draft waiting on destination');
  });
});

test('HAR-78: a draft can be confirmed on an unsupported legacy session', async t => {
  await withLivePage(t, {
    sessionNames: [SESSION, OTHER_SESSION],
    handler: m => {
      if (m.s === OTHER_SESSION && !m.key) return { ok: false, code: 'unsupported', detail: 'legacy host' };
      if (m.s === SESSION && !m.key) {
        return basePayload({ tab: SESSION, events: [{ id: 'legacy#0', role: 'user', kind: 'text', text: 'base' }] });
      }
      return basePayload({ tab: m.s, events: [] });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.focus('#threadinput');
    await page.locator('#threadinput').fill('draft for legacy destination');
    await page.evaluate(other => connect(other), OTHER_SESSION);
    await page.waitForFunction(() => {
      const n = document.querySelector('#draftnotice');
      const c = n && n.querySelector('button.confirm');
      const s = liveChatState['tab-other'];
      return n && !n.hidden && /tab-other/.test(n.textContent || '') && c && s && s.status === 'unsupported';
    }, null, { timeout: 5000 });
    const pending = await page.evaluate(() => ({
      status: liveChatState['tab-other'].status,
      legacy: liveChatLegacySendAllowed(liveChatState['tab-other']),
      disabled: document.querySelector('#draftnotice button.confirm').disabled,
    }));
    assert.equal(pending.status, 'unsupported');
    assert.equal(pending.legacy, true);
    assert.equal(pending.disabled, false, 'Confirm is enabled for an unsupported legacy destination');
    await page.evaluate(() => document.querySelector('#draftnotice button.confirm').click());
    const after = await page.evaluate(() => ({
      hidden: document.querySelector('#draftnotice').hidden,
      origin: window.__muxLiveChatDebug.draftOrigin(),
      draft: document.querySelector('#threadinput').value,
    }));
    assert.equal(after.hidden, true);
    assert.equal(after.origin.session, OTHER_SESSION);
    assert.equal(after.draft, 'draft for legacy destination');
  });
});

test('HAR-78: a stale preflight after a poll becomes legacy-allowed still refuses an abandoned session', async t => {
  await withLivePage(t, {
    sessionNames: [SESSION, OTHER_SESSION],
    handler: m => {
      if (m.s === OTHER_SESSION && !m.key) {
        return basePayload({
          tab: OTHER_SESSION, streamKey: 'other|leafB', speaker: 'Leaf 30: otherleaf', viewedSessionId: 'leafB',
          leaf: { sessionId: 'leafB', number: 30, name: 'otherleaf', label: 'Leaf 30: otherleaf', isRoot: false },
          startOffset: 5, endOffset: 50, events: [{ id: 'b#0', role: 'user', kind: 'text', text: 'other session' }],
        });
      }
      if (m.s === SESSION && !m.key) {
        return basePayload({ tab: SESSION, events: [{ id: 'a#0', role: 'user', kind: 'text', text: 'current session' }] });
      }
      return basePayload({ tab: m.s, events: [] });
    },
  }, async ({ page }) => {
    await waitRendered(page);
    await page.evaluate(() => {
      const e = liveChatState['tab-2bf8'];
      let resolveHold;
      const hold = new Promise(r => { resolveHold = r; });
      e.inflight = true;
      e.inflightPromise = hold;
      window.__releaseHold = resolveHold;
      window.__legacyStale = fenceLiveChatBeforeSend('tab-2bf8');
    });
    const result = await page.evaluate(other => {
      // The abandoned attachment's poll settles to a legacy-allowed unsupported state, then the user
      // switches away before the preflight continuation runs.
      liveChatState['tab-2bf8'].status = 'unsupported';
      liveChatState['tab-2bf8'].code = 'unsupported';
      window.__releaseHold();
      connect(other);
      return window.__legacyStale;
    }, OTHER_SESSION);
    await page.waitForFunction(() => !!document.querySelector('#threads .th-msg[data-id="b#0"]'), null, { timeout: 8000 });
    const after = await page.evaluate(() => ({
      stateKeys: Object.keys(window.__muxLiveChatDebug.state),
      otherEvents: liveChatState['tab-other'].events.map(e => e.id),
    }));
    assert.equal(result, false, 'stale preflight must be refused even if the abandoned entry became legacy-allowed');
    assert.deepEqual(after.stateKeys, [OTHER_SESSION], 'abandoned session is not reactivated');
    assert.deepEqual(after.otherEvents, ['b#0']);
  });
});

test('HAR-78: a draft edited while awaiting the receipt keeps its original origin across a session switch', async t => {
  await withLivePage(t, {
    sessionNames: [SESSION, OTHER_SESSION],
    handler: m => {
      if (m.s === SESSION && !m.key) {
        return basePayload({ tab: SESSION, events: [{ id: 'origin#0', role: 'user', kind: 'text', text: 'leaf A base' }] });
      }
      if (m.s === OTHER_SESSION && !m.key) {
        return basePayload({
          tab: OTHER_SESSION, streamKey: 'other|leafO', speaker: 'Leaf 30: otherleaf', viewedSessionId: 'leafO',
          leaf: { sessionId: 'leafO', number: 30, name: 'otherleaf', label: 'Leaf 30: otherleaf', isRoot: false },
          startOffset: 5, endOffset: 50, events: [{ id: 'o#0', role: 'user', kind: 'text', text: 'other base' }],
        });
      }
      return basePayload({ tab: m.s, events: [], startOffset: 1000, endOffset: 2000, startAnchor: 'sa-1', endAnchor: 'ea-1' });
    },
  }, async ({ page, host }) => {
    await waitRendered(page);
    await page.waitForFunction(() => !!document.querySelector('#threads .th-msg[data-id="origin#0"]'));
    await page.focus('#threadinput');
    await page.locator('#threadinput').fill('original A draft');

    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { get: () => true, configurable: true });
      window.__har78Inputs = [];
      window.__har78FenceSeq = 0;
      window.__har78EnterFence = null;
      try { Object.defineProperty(ws, 'readyState', { configurable: true, get: () => 1 }); } catch (e) {}
      ws.send = data => {
        const raw = String(data);
        window.__har78Inputs.push(raw);
        if (raw[0] === 'f') {
          const f = JSON.parse(raw.slice(1));
          if (f && f.rid && !f.cancel) {
            window.__har78FenceSeq += 1;
            if (window.__har78FenceSeq === 1) {
              onLiveChatFenceAck('F' + JSON.stringify({
                t: 'fencer', s: f.s, rid: f.rid, ok: true, key: f.key, leaf: f.leaf, code: '', detail: '',
              }));
            } else if (window.__har78FenceSeq === 2) {
              window.__har78EnterFence = f;
            }
          }
          return;
        }
        if (raw === 'i\r' && window.__har78EnterFence) {
          const f = window.__har78EnterFence;
          window.__har78EnterFence = null;
          const ta = document.querySelector('#threadinput');
          ta.value = 'edited while awaiting Enter receipt';
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          onLiveChatFenceAck('F' + JSON.stringify({
            t: 'fencer', s: f.s, rid: f.rid, ok: true, key: f.key, leaf: f.leaf, code: '', detail: '',
          }));
          connect('tab-other');
        }
      };
      document.querySelector('#composer').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    });
    await page.waitForFunction(() => {
      const n = document.querySelector('#draftnotice');
      const ta = document.querySelector('#threadinput');
      return ta && ta.value === 'edited while awaiting Enter receipt'
        && n && !n.hidden && /otherleaf/.test(n.textContent || '')
        && !!document.querySelector('#threads .th-msg[data-id="o#0"]');
    }, null, { timeout: 10000 });
    const out = await page.evaluate(() => ({
      draft: document.querySelector('#threadinput').value,
      origin: window.__muxLiveChatDebug.draftOrigin(),
      noticeText: document.querySelector('#draftnotice').textContent || '',
      noticeHidden: document.querySelector('#draftnotice').hidden,
      stateKeys: Object.keys(window.__muxLiveChatDebug.state),
      inputs: window.__har78Inputs,
    }));
    assert.equal(out.draft, 'edited while awaiting Enter receipt');
    assert.equal(out.noticeHidden, false, 'the mismatch notice stays visible instead of being silently cleared');
    assert.equal(out.origin.session, SESSION, 'unsent text keeps the original draft origin');
    assert.match(out.origin.label, /Leaf 13: babyboy/);
    assert.doesNotMatch(out.origin.label, /otherleaf/);
    assert.match(out.noticeText, /Draft started on Leaf 13: babyboy/);
    assert.match(out.noticeText, /now viewing Leaf 30: otherleaf/);
    assert.deepEqual(out.stateKeys, [OTHER_SESSION]);
    assert.equal(out.inputs.filter(x => x.includes('\r')).length, 1, 'exactly one Enter was dispatched');
    assert.equal(host.messages.filter(m => m && m.t === 'i' && m.s === OTHER_SESSION).length, 0, 'no input reached the new session');
  });
});

test('HAR-78: unavailable state exposes a Retry chip and recovers without waiting for the backoff', async t => {
  let loads = 0;
  await withLivePage(t, {
    handler: m => {
      if (!m.key) {
        loads += 1;
        if (loads === 1) return { ok: false, code: 'unavailable', detail: 'transient stream failure' };
        return basePayload({
          tab: SESSION, events: [{ id: 'recovered#0', role: 'user', kind: 'text', text: 'retry recovered' }],
        });
      }
      return basePayload({ tab: SESSION, events: [] });
    },
  }, async ({ page, requests }) => {
    await page.waitForFunction(() => !!document.querySelector('#threadnav .tchip.retry')
      && /unavailable/.test((document.querySelector('#threadnav .tstat') || {}).textContent || ''), null, { timeout: 8000 });
    const before = requests.length;
    assert.equal(before, 1);
    await page.evaluate(() => document.querySelector('#threadnav .tchip.retry').click());
    await page.waitForFunction(() => !!document.querySelector('#threads .th-msg[data-id="recovered#0"]'), null, { timeout: 8000 });
    const after = await page.evaluate(() => ({
      retry: !!document.querySelector('#threadnav .tchip.retry'),
      refresh: !!document.querySelector('#threadnav .tchip.refresh'),
      status: liveChatState['tab-2bf8'].status,
    }));
    assert.equal(requests.length, 2, 'Retry issues a fresh load immediately');
    assert.equal(after.status, 'ready');
    assert.equal(after.retry, false, 'Retry chip is gone after recovery');
    assert.equal(after.refresh, true, 'Refresh chip replaces Retry when the stream is ready');
  });
});

test('HAR-78: same-session reconnect clears the unavailable backoff and reconciles immediately on ws.onopen', async t => {
  let loads = 0;
  await withLivePage(t, {
    handler: m => {
      if (!m.key) {
        loads += 1;
        return basePayload({
          tab: SESSION, streamKey: 'root|reconnect', speaker: 'Leaf 13: reconnect', viewedSessionId: 'leaf1',
          leaf: { sessionId: 'leaf1', number: 13, name: 'reconnect', label: 'Leaf 13: reconnect', isRoot: false },
          events: [{ id: `reconnect-${loads}#0`, role: 'user', kind: 'text', text: 'reconnect payload' }],
        });
      }
      return basePayload({ tab: SESSION, events: [] });
    },
  }, async ({ page, requests }) => {
    await waitRendered(page);
    await page.waitForFunction(() => !!document.querySelector('#threads .th-msg[data-id="reconnect-1#0"]'));
    await page.evaluate(() => {
      const e = liveChatState['tab-2bf8'];
      e.status = 'unavailable';
      e.code = 'unavailable';
      e.detail = 'transient';
      e.attemptedAt = Date.now();
      renderThreads(true);
    });
    await page.waitForFunction(() => !!document.querySelector('#threadnav .tchip.retry'), null, { timeout: 5000 });
    const before = requests.length;
    const t0 = Date.now();
    await page.evaluate(() => connect('tab-2bf8', true));
    await waitFor(() => requests.length > before, 'reconnect livechat request issued immediately', 3500);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 4500, `reconnect bypassed the 5s load backoff (${elapsed}ms)`);
    const last = requests[requests.length - 1];
    assert.equal(last.s, SESSION);
    assert.equal(last.key, undefined, 'unavailable reconnect forces a fresh load');
    await page.waitForFunction(() => liveChatState['tab-2bf8'] && liveChatState['tab-2bf8'].status === 'ready', null, { timeout: 8000 });
    assert.ok(loads >= 2);
  });
});
