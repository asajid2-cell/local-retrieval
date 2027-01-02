'use strict';
// HAR-56: the chat surface on desktop, and the Transcript streaming mode on the phone. Live mode is
// covered by threads-surface.test.js; this file proves the second data plane (parked transcript pages,
// never the live xterm buffer) and the desktop Chat grid/toggle.
const test = require('node:test');
const assert = require('node:assert/strict');
const { RelayHarness, freePort, launchBrowser } = require('./harness');

const INSTALL = 'npm install --save-dev playwright --package-lock=false\nnpx playwright install chromium';
const A = 'alpha';
const CHAT_A = 'chat-alpha-1';

let browser = null, browserError = null;
test.before(async () => {
  try { browser = await launchBrowser(); } catch (e) { browserError = e; }
});
test.after(async () => { if (browser) await browser.close(); });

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
function inputSince(host, mark) {
  return host.messages.slice(mark)
    .filter(m => m && m.t === 'i')
    .map(m => { try { return Buffer.from(String(m.d || ''), 'base64').toString('utf8'); } catch (e) { return ''; } })
    .join('');
}

async function withPage(t, viewport, fn, sessions) {
  if (!browser) { t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`); return; }
  const harness = new RelayHarness();
  let host = null, context = null;
  try {
    harness.fixedPort = await freePort();
    harness.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${harness.fixedPort}`;
    await harness.start();
    host = await harness.connectHost(sessions || [
      { name: A, sessionId: CHAT_A, alive: true, created: Date.now(), cols: 100, rows: 30,
        owner: 'muxtee', gridOwner: 'local', hasCommand: true, shellOnly: false, ready: true, tool: 'claude' },
    ]);
    context = await browser.newContext({ viewport, locale: 'en-US' });
    context.setDefaultTimeout(15000);
    const page = await context.newPage();
    page.on('pageerror', e => console.log('PAGE ERROR:', e.message));
    await page.goto(`http://127.0.0.1:${harness.port}/?s=${A}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window._sessions && window._sessions.some(s => s.name === 'alpha'));
    await page.evaluate(() => connect('alpha'));
    await page.waitForFunction(() => !!document.querySelector('#term .xterm-helper-textarea'));
    await page.waitForTimeout(400);
    await fn({ harness, host, page });
  } finally {
    if (context) await context.close();
    if (host) host.close();
    await harness.stop();
  }
}

const LEAF_BAR = '  < Leaf 1: alpha  |  Leaf 2: beta  |  Leaf 3: gamma >   All 3';

test('desktop Chat toggle swaps the grid for a scrollable conversation and keeps the Tabs menu visible', async t => {
  await withPage(t, { width: 1280, height: 800 }, async ({ host, page }) => {
    await sendBottom(host, page, A, [
      '❯ explain the scroll bug',
      '⏺ The grid was hiding the conversation on desktop.',
      '',
      '─'.repeat(60),
      '❯ ',
      '─'.repeat(60),
      LEAF_BAR,
    ]);
    const before = await page.evaluate(() => ({
      cls: document.querySelector('#app').className,
      chatBtn: !!document.querySelector('#chatbtn'),
      threadsDisplay: getComputedStyle(document.querySelector('#threads')).display,
    }));
    assert.equal(before.chatBtn, true, 'desktop carries a Chat toggle');
    assert.ok(!/\bchat-view\b/.test(before.cls), 'chat is closed before the first click');
    assert.equal(before.threadsDisplay, 'none', 'conversation surface is hidden in grid mode');

    await page.evaluate(() => document.querySelector('#chatbtn').click());
    await page.waitForTimeout(500);
    const open = await page.evaluate(() => {
      const app = document.querySelector('#app');
      const tabs = document.querySelector('#tabs');
      const threads = document.querySelector('#threads');
      return {
        view: app.className,
        chatPressed: document.querySelector('#chatbtn').getAttribute('aria-pressed'),
        tabsVisible: getComputedStyle(document.querySelector('#tabs').closest('#tabwrap') || tabs).display !== 'none',
        termDisplay: getComputedStyle(document.querySelector('#term')).display,
        threadsDisplay: getComputedStyle(threads).display,
        threadsWidth: threads.getBoundingClientRect().width,
        threadOverflow: getComputedStyle(threads).overflowY,
        bubbles: [...threads.querySelectorAll('.th-msg .th-body')].map(n => n.textContent),
        modes: [...document.querySelectorAll('#threadnav .tchip.mode')].map(b => b.textContent.trim()),
        leaves: [...document.querySelectorAll('#threadnav .tchip.leaf')].map(b => b.textContent.trim()),
        composerVisible: getComputedStyle(document.querySelector('#composer')).display !== 'none',
      };
    });
    assert.ok(/\bchat-view\b/.test(open.view), `chat-view class missing: ${open.view}`);
    assert.equal(open.chatPressed, 'true');
    assert.equal(open.tabsVisible, true, 'the Tabs menu stays visible in desktop chat view');
    assert.equal(open.termDisplay, 'none', 'terminal grid is hidden behind the chat surface');
    assert.equal(open.threadsDisplay, 'flex');
    assert.ok(open.threadsWidth >= 800, `the chat grid must span the desktop width (58rem cap), got ${open.threadsWidth}px`);
    assert.match(open.threadOverflow, /auto|scroll/, 'the conversation surface is the scroller');
    assert.ok(open.bubbles.some(x => /scroll bug/.test(x)), `live history rendered: ${JSON.stringify(open.bubbles)}`);
    assert.ok(open.bubbles.some(x => /hiding the conversation/.test(x)));
    assert.deepEqual(open.modes, ['Live', 'Transcript']);
    assert.deepEqual(open.leaves, ['Leaf 1: alpha', 'Leaf 2: beta', 'Leaf 3: gamma']);
    assert.equal(open.composerVisible, true, 'composer stays available in desktop chat view');

    // Toggling Chat off returns to the grid and heals the terminal surface.
    await page.evaluate(() => document.querySelector('#chatbtn').click());
    await page.waitForTimeout(300);
    const closed = await page.evaluate(() => ({
      cls: document.querySelector('#app').className,
      termDisplay: getComputedStyle(document.querySelector('#term')).display,
    }));
    assert.ok(!/\bchat-view\b/.test(closed.cls));
    assert.notEqual(closed.termDisplay, 'none');
  });
});

test('phone Transcript mode streams parked pages, shows compactions, stays fetch-once, and offers Refresh on new output', async t => {
  await withPage(t, { width: 390, height: 844 }, async ({ host, page }) => {
    // The transcript data plane is parked pages, not the live terminal: serve them from the MuxReader seam.
    await page.evaluate(() => {
      window.__loadCalls = 0;
      window.__refreshCalls = 0;
      const basePages = () => ([
        { schemaVersion: 1, sessionId: 'chat-alpha-1', fetchId: 'fetch-1', page: 1, pages: 2, truncated: false,
          totalMessages: 4, messages: [
            { role: 'user', kind: 'compaction_summary', ordinal: 5, ts: 2000,
              text: 'This session is being continued from a previous conversation.' },
            { role: 'system', kind: 'compaction_boundary', ordinal: 6, ts: 3000, text: 'Conversation compacted' },
            { role: 'assistant', ordinal: 7, ts: 4000, text: 'after compaction' },
          ] },
        { schemaVersion: 1, sessionId: 'chat-alpha-1', fetchId: 'fetch-1', page: 2, pages: 2, truncated: false,
          totalMessages: 4, messages: [
            { role: 'user', ordinal: 1, ts: 1000, text: 'old question' },
          ] },
      ]);
      const refreshedPages = () => {
        const pages = basePages();
        pages.unshift({ schemaVersion: 1, sessionId: 'chat-alpha-1', fetchId: 'fetch-2', page: 1, pages: 3,
          truncated: false, totalMessages: 5, messages: [
            { role: 'assistant', ordinal: 9, ts: 6000, text: 'newer after refresh' },
          ] });
        pages[1].fetchId = 'fetch-2'; pages[1].page = 2; pages[1].pages = 3;
        pages[2].fetchId = 'fetch-2'; pages[2].page = 3; pages[2].pages = 3;
        return pages;
      };
      MuxReader.loadPages = async (sid, onPage) => {
        window.__loadCalls++;
        const pages = basePages();
        if (typeof onPage === 'function') pages.forEach((p, i) => onPage(p, i + 1));
        return { pages, sessionId: sid, totalPages: 2, fetchId: 'fetch-1', truncated: false, totalMessages: 4 };
      };
      MuxReader.refresh = async (sid) => {
        window.__refreshCalls++;
        const pages = refreshedPages();
        return { ok: true, verified: true, pages, sessionId: sid, totalPages: 3, fetchId: 'fetch-2',
          truncated: false, totalMessages: 5 };
      };
    });
    await page.evaluate(() => setMobileView('threads'));
    await page.waitForTimeout(300);

    await page.evaluate(() => {
      [...document.querySelectorAll('#threadnav .tchip.mode')].find(b => b.textContent.trim() === 'Transcript').click();
    });
    await page.waitForTimeout(500);
    const view = await page.evaluate(() => ({
      mode: [...document.querySelectorAll('#threadnav .tchip.mode')].find(b => b.getAttribute('aria-pressed') === 'true').textContent.trim(),
      leaves: document.querySelectorAll('#threadnav .tchip.leaf').length,
      bodies: [...document.querySelectorAll('#threads .th-body')].map(n => n.textContent),
      compaction: !!document.querySelector('#threads .th-compaction'),
      summary: !!document.querySelector('#threads details.th-compaction-summary'),
      summaryOpen: document.querySelector('#threads details.th-compaction-summary')?.open,
      placeholder: document.querySelector('#threadinput').placeholder,
      loadCalls: window.__loadCalls,
      refreshCalls: window.__refreshCalls,
      refreshButton: !!document.querySelector('#threadnav .tchip.refresh'),
    }));
    assert.equal(view.mode, 'Transcript');
    assert.equal(view.leaves, 0, 'leaf chips are hidden in Transcript mode');
    assert.deepEqual(view.bodies.filter(x => /old question|after compaction/.test(x)).length, 2);
    assert.equal(view.compaction, true, 'the compaction boundary renders as a divider');
    assert.equal(view.summary, true, 'the compaction summary renders as a collapsible card');
    assert.equal(view.summaryOpen, false);
    assert.equal(view.placeholder, 'Switch to Live to send');
    assert.equal(view.loadCalls, 1, 'auto-fetch happens once on entry');
    assert.equal(view.refreshCalls, 0, 'parked pages are read without asking the PC again');
    assert.equal(view.refreshButton, true);

    // Transcript archives do not expose a send target: the composer is disabled and direct submission
    // is refused until the reader explicitly switches to Live.
    assert.equal(await page.evaluate(() => document.querySelector('#threadinput').disabled), true);
    const mark = host.messages.length;
    await page.evaluate(async () => {
      const ta = document.querySelector('#threadinput');
      ta.value = 'hello from transcript';
      ta.dispatchEvent(new Event('input'));
      await sendThreadMessage();
    });
    await page.waitForTimeout(300);
    assert.equal(inputSince(host, mark), '', 'Transcript mode must not send into the live leaf');
    await page.evaluate(() => {
      [...document.querySelectorAll('#threadnav .tchip.mode')].find(b => b.textContent.trim() === 'Live').click();
    });
    await page.waitForTimeout(200);
    await page.evaluate(async () => {
      const ta = document.querySelector('#threadinput');
      ta.value = 'hello from live';
      ta.dispatchEvent(new Event('input'));
      await sendThreadMessage();
    });
    await page.waitForTimeout(300);
    assert.equal(inputSince(host, mark), 'hello from live\r', 'Live mode sends to the visible live leaf');
    // Bouncing Live -> Transcript must not trigger another fetch.
    await page.evaluate(() => {
      [...document.querySelectorAll('#threadnav .tchip.mode')].find(b => b.textContent.trim() === 'Transcript').click();
    });
    await page.waitForTimeout(400);
    assert.equal(await page.evaluate(() => window.__loadCalls), 1, 'mode bounce reuses the loaded transcript');

    // New live output must NOT auto-refetch; it raises the Refresh pill. An open compaction summary
    // survives that render.
    await page.evaluate(() => { const d = document.querySelector('#threads details.th-compaction-summary'); d.open = true; });
    await sendBottom(host, page, A, ['⏺ something new happened on the live screen']);
    await page.waitForTimeout(500);
    const pillState = await page.evaluate(() => {
      const b = document.querySelector('#threads .th-updated');
      return { pill: b ? b.textContent : '', open: document.querySelector('#threads details.th-compaction-summary')?.open };
    });
    assert.equal(pillState.pill, 'Session updated — Refresh');
    assert.equal(pillState.open, true, 'an open compaction summary must survive a re-render');
    assert.equal(await page.evaluate(() => window.__refreshCalls), 0, 'no background polling/refresh on output');

    await page.evaluate(() => document.querySelector('#threads .th-updated').click());
    await page.waitForTimeout(500);
    const after = await page.evaluate(() => ({
      bodies: [...document.querySelectorAll('#threads .th-body')].map(n => n.textContent),
      pill: !!document.querySelector('#threads .th-updated'),
      refreshCalls: window.__refreshCalls,
    }));
    assert.equal(after.refreshCalls, 1, 'explicit Refresh asks the PC through MuxReader.refresh');
    assert.ok(after.bodies.some(x => /newer after refresh/.test(x)), 'refreshed pages replace the capture');
    assert.equal(after.pill, false, 'pill clears after the refreshed capture is adopted');
  });
});

test('Transcript mode windows long history and Load earlier keeps the reader at the same message', async t => {
  await withPage(t, { width: 390, height: 844 }, async ({ page }) => {
    await page.evaluate(() => {
      MuxReader.loadPages = async (sid, onPage) => {
        const messages = [];
        for (let i = 0; i < 250; i++) messages.push({ role: i % 2 ? 'assistant' : 'user', text: `message ${String(i).padStart(3, '0')} with some body text to make it tall enough to scroll comfortably`, ordinal: i, ts: 1000 + i });
        const pages = [{ schemaVersion: 1, sessionId: sid, fetchId: 'fetch-long', page: 1, pages: 1, truncated: true, totalMessages: 250, messages }];
        if (typeof onPage === 'function') onPage(pages[0], 1);
        return { pages, sessionId: sid, totalPages: 1, fetchId: 'fetch-long', truncated: true, totalMessages: 250 };
      };
      MuxReader.refresh = async () => ({ ok: true, pages: [] });
    });
    await page.evaluate(() => setMobileView('threads'));
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      [...document.querySelectorAll('#threadnav .tchip.mode')].find(b => b.textContent.trim() === 'Transcript').click();
    });
    await page.waitForTimeout(500);
    const first = await page.evaluate(() => {
      const host = document.querySelector('#threads');
      const kids = [...host.children].slice(0, 2).map(el => el.className);
      return {
        rendered: host.querySelectorAll('.th-msg').length,
        earlier: (host.querySelector('.th-earlier') || {}).textContent || '',
        firstId: host.querySelector('.th-msg').dataset.id,
        kids,
      };
    });
    assert.equal(first.rendered, 200, 'only the latest window is in the DOM');
    assert.equal(first.earlier, 'Load earlier (50 more)');
    assert.equal(first.firstId, 'o50');
    assert.ok(/th-statusnote/.test(first.kids[0]) && /th-earlier/.test(first.kids[1]),
      `the status/truncation banner stays above Load earlier: ${JSON.stringify(first.kids)}`);

    const before = await page.evaluate(() => {
      const host = document.querySelector('#threads');
      host.scrollTop = 1200;
      const top = host.getBoundingClientRect().top;
      const nodes = [...host.querySelectorAll('.th-msg')];
      const anchor = nodes.find(n => n.getBoundingClientRect().bottom > top + 1);
      return { id: anchor.dataset.id, offset: anchor.getBoundingClientRect().top - top, scrollTop: host.scrollTop };
    });
    await page.evaluate(() => document.querySelector('#threads .th-earlier').click());
    await page.waitForTimeout(400);
    const after = await page.evaluate(anchorId => {
      const host = document.querySelector('#threads');
      const top = host.getBoundingClientRect().top;
      const node = [...host.querySelectorAll('.th-msg')].find(n => n.dataset.id === anchorId);
      return {
        rendered: host.querySelectorAll('.th-msg').length,
        firstId: host.querySelector('.th-msg').dataset.id,
        offset: node ? node.getBoundingClientRect().top - top : null,
        scrollTop: host.scrollTop,
      };
    }, before.id);
    assert.equal(after.firstId, 'o0', 'older messages are prepended');
    assert.equal(after.rendered, 200, 'the window stays bounded after loading earlier history');
    assert.ok(after.scrollTop > before.scrollTop, 'scrollTop moves down with the prepended history');
    assert.ok(after.offset !== null && Math.abs(after.offset - before.offset) <= 2,
      `anchor stayed at the same viewport offset: before=${before.offset} after=${after.offset}`);
    const later=await page.evaluate(()=>({
      later:(document.querySelector('#threads .th-later')||{}).textContent||'',
      latest:(document.querySelector('#threads .th-latest')||{}).textContent||'',
    }));
    assert.equal(later.later, 'Load newer (50 more)');
    assert.equal(later.latest, 'Jump to latest (50 newer)');
    await page.evaluate(() => document.querySelector('#threads .th-later').click());
    await page.waitForTimeout(400);
    const back=await page.evaluate(()=>({
      rendered:document.querySelectorAll('#threads .th-msg').length,
      firstId:document.querySelector('#threads .th-msg').dataset.id,
      later:!!document.querySelector('#threads .th-later'),
      earlier:(document.querySelector('#threads .th-earlier')||{}).textContent||'',
    }));
    assert.equal(back.rendered, 200, 'later paging also stays bounded');
    assert.equal(back.firstId, 'o50', 'later paging moves the overlapping window toward the tail');
    assert.equal(back.later, false);
    assert.equal(back.earlier, 'Load earlier (50 more)');
  });
});

test('older-history pagination loads the next batch and merges it into one clean transcript', async t => {
  await withPage(t, { width: 390, height: 844 }, async ({ host, page }) => {
    await page.evaluate(() => {
      window.__olderCalls = [];
      const newest = Array.from({ length: 5 }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user', text: `newest turn ${i + 5}`, ordinal: i + 5, ts: 1000 + i,
      }));
      const older = Array.from({ length: 5 }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user', text: `oldest turn ${i}`, ordinal: i, ts: 100 + i,
      }));
      MuxReader.loadPages = async sid => ({
        pages: [{ schemaVersion: 1, sessionId: sid, fetchId: 'fetch-newest', page: 1, pages: 1,
          truncated: true, before: 5, prefixFingerprint: 'fp-cursor-5', sourcePrefixFingerprint: 'fp-source-10', totalMessages: 10, messages: newest }],
        sessionId: sid, fetchId: 'fetch-newest', totalPages: 1, truncated: true, before: 5, prefixFingerprint: 'fp-cursor-5', sourcePrefixFingerprint: 'fp-source-10', totalMessages: 10,
      });
      MuxReader.refresh = async (sid, opts) => {
        window.__olderCalls.push(opts);
        return {
          ok: true, verified: true,
          pages: [{ schemaVersion: 1, sessionId: sid, fetchId: 'fetch-older', requestedBefore: 5, page: 1, pages: 1,
            truncated: false, before: 0, prefixFingerprint: 'fp-cursor-0', sourcePrefixFingerprint: 'fp-cursor-5', totalMessages: 10, messages: older }],
          sessionId: sid, fetchId: 'fetch-older', requestedBefore: 5, totalPages: 1, truncated: false, before: 0, prefixFingerprint: 'fp-cursor-0', sourcePrefixFingerprint: 'fp-cursor-5', totalMessages: 10,
        };
      };
    });
    await page.evaluate(() => setMobileView('threads'));
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      [...document.querySelectorAll('#threadnav .tchip.mode')].find(b => b.textContent.trim() === 'Transcript').click();
    });
    await page.waitForTimeout(500);
    const first = await page.evaluate(() => ({
      older: (document.querySelector('#threads .tchip.older') || {}).textContent || '',
      bodies: [...document.querySelectorAll('#threads .th-body')].map(n => n.textContent),
    }));
    assert.equal(first.older, 'Load older history');
    assert.equal(first.bodies.length, 5);
    await sendBottom(host, page, A, ['❯ live update', '⏺ something new after transcript load', '', '─'.repeat(60), '❯ ', '─'.repeat(60)]);
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() => !!document.querySelector('#threads .th-updated')), true,
      'new live output raises the Refresh pill');
    await page.evaluate(() => document.querySelector('#threads .tchip.older').click());
    await page.waitForTimeout(700);
    const after = await page.evaluate(() => ({
      calls: window.__olderCalls,
      bodies: [...document.querySelectorAll('#threads .th-body')].map(n => n.textContent),
      olderBtn: !!document.querySelector('#threads .tchip.older'),
      pill: !!document.querySelector('#threads .th-updated'),
    }));
    assert.equal(after.calls.length, 1);
    assert.equal(after.calls[0].before, 5, 'the older fetch passes the cursor from the capture');
    assert.equal(after.bodies.length, 10, 'older pages merge with the newest pages');
    assert.match(after.bodies[0], /oldest turn 0/);
    assert.match(after.bodies[after.bodies.length - 1], /newest turn 9/);
    assert.equal(after.olderBtn, false, 'the control disappears once the oldest history is loaded');
    assert.equal(after.pill, true, 'loading older history must not dismiss the pending live-update Refresh pill');
  });
});

test('an incomplete older-history batch is rejected without advancing the cursor or merging pages', async t => {
  await withPage(t, { width: 390, height: 844 }, async ({ page }) => {
    await page.evaluate(() => {
      window.__olderCalls = 0;
      const newest = Array.from({ length: 5 }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user', text: `newest turn ${i + 5}`, ordinal: i + 5, ts: 1000 + i,
      }));
      const older = Array.from({ length: 2 }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user', text: `partial older turn ${i}`, ordinal: i, ts: 100 + i,
      }));
      MuxReader.loadPages = async sid => ({
        pages: [{ schemaVersion: 1, sessionId: sid, fetchId: 'fetch-newest', page: 1, pages: 1,
          truncated: true, before: 5, prefixFingerprint: 'fp-cursor-5', sourcePrefixFingerprint: 'fp-source-10', totalMessages: 10, messages: newest }],
        sessionId: sid, fetchId: 'fetch-newest', totalPages: 1, truncated: true, before: 5, prefixFingerprint: 'fp-cursor-5', sourcePrefixFingerprint: 'fp-source-10', totalMessages: 10,
      });
      MuxReader.refresh = async (sid) => {
        window.__olderCalls++;
        return {
          ok: true, verified: true,
          pages: [{ schemaVersion: 1, sessionId: sid, fetchId: 'fetch-older', requestedBefore: 5, page: 1, pages: 3,
            truncated: false, before: 0, prefixFingerprint: 'fp-cursor-3', sourcePrefixFingerprint: 'fp-cursor-5', totalMessages: 10, messages: older }],
          sessionId: sid, fetchId: 'fetch-older', requestedBefore: 5, totalPages: 3, truncated: false, before: 0, prefixFingerprint: 'fp-cursor-3', sourcePrefixFingerprint: 'fp-cursor-5', totalMessages: 10,
        };
      };
    });
    await page.evaluate(() => setMobileView('threads'));
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      [...document.querySelectorAll('#threadnav .tchip.mode')].find(b => b.textContent.trim() === 'Transcript').click();
    });
    await page.waitForTimeout(500);
    await page.evaluate(() => document.querySelector('#threads .tchip.older').click());
    await page.waitForTimeout(700);
    const state = await page.evaluate(() => ({
      calls: window.__olderCalls,
      bodies: [...document.querySelectorAll('#threads .th-body')].map(n => n.textContent),
      note: (document.querySelector('#threads .th-statusnote') || {}).textContent || '',
      btn: document.querySelector('#threads .tchip.older') ? {
        text: document.querySelector('#threads .tchip.older').textContent,
        disabled: document.querySelector('#threads .tchip.older').disabled,
      } : null,
      cursor: (typeof transcriptState !== 'undefined' && transcriptState['chat-alpha-1']) ? transcriptState['chat-alpha-1'].olderBefore : null,
    }));
    assert.equal(state.calls, 1);
    assert.equal(state.bodies.length, 5, 'incomplete older batch is not merged');
    assert.match(state.note, /incomplete/);
    assert.ok(state.btn && state.btn.text === 'Load older history' && state.btn.disabled === false);
    assert.equal(state.cursor, 5, 'cursor stays at the unmerged boundary');
  });
});

test('Live mode keeps a bounded window while streaming and pages forward with overlap', async t => {
  await withPage(t, { width: 390, height: 844 }, async ({ page }) => {
    await page.evaluate(() => setMobileView('threads'));
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      const msgs = Array.from({ length: 260 }, (_, i) => ({
        id: 'm' + i, role: i % 2 ? 'assistant' : 'user',
        text: 'live message ' + i + ' with enough body text to make a scrollable bubble',
      }));
      threadAccum['alpha#'] = { msgs };
      renderThreads(true);
    });
    await page.waitForTimeout(300);
    const initial = await page.evaluate(() => ({
      rendered: document.querySelectorAll('#threads .th-msg').length,
      firstId: document.querySelector('#threads .th-msg').dataset.id,
      earlier: (document.querySelector('#threads .th-earlier') || {}).textContent || '',
    }));
    assert.equal(initial.rendered, 200, 'Live DOM window is bounded at 200 messages');
    assert.equal(initial.firstId, 'm60');
    assert.equal(initial.earlier, 'Load earlier (60 more)');

    await page.evaluate(() => {
      const host = document.querySelector('#threads');
      host.scrollTop = 0;
      renderThreads(true);
      const st = threadAccum['alpha#'];
      for (let i = 260; i < 270; i++) {
        st.msgs.push({ id: 'm' + i, role: 'assistant', text: 'live message ' + i + ' after append' });
      }
      renderThreads(true);
    });
    await page.waitForTimeout(300);
    const pinned = await page.evaluate(() => ({
      rendered: document.querySelectorAll('#threads .th-msg').length,
      firstId: document.querySelector('#threads .th-msg').dataset.id,
      pin: threadWindowFirst['alpha#'] || '',
      later: (document.querySelector('#threads .th-later') || {}).textContent || '',
      latest: (document.querySelector('#threads .th-latest') || {}).textContent || '',
    }));
    assert.equal(pinned.pin, 'm60', 'scrolled-up window stays pinned to its head');
    assert.equal(pinned.rendered, 200, 'appends stay outside the bounded window');
    assert.equal(pinned.firstId, 'm60');
    assert.equal(pinned.later, 'Load newer (10 more)');
    assert.equal(pinned.latest, 'Jump to latest (10 newer)');

    await page.evaluate(() => document.querySelector('#threads .th-later').click());
    await page.waitForTimeout(300);
    const advanced = await page.evaluate(() => ({
      rendered: document.querySelectorAll('#threads .th-msg').length,
      firstId: document.querySelector('#threads .th-msg').dataset.id,
      later: !!document.querySelector('#threads .th-later'),
    }));
    assert.equal(advanced.rendered, 200);
    assert.equal(advanced.firstId, 'm70', 'overlapping Load newer advances to the tail window');
    assert.equal(advanced.later, false);
  });
});

test('switching sessions in Live mode never folds the previous session screen into the new one', async t => {
  const rows = [
    { name: A, sessionId: CHAT_A, alive: true, created: Date.now(), cols: 100, rows: 30,
      owner: 'muxtee', gridOwner: 'local', hasCommand: true, shellOnly: false, ready: true, tool: 'claude' },
    { name: 'beta', sessionId: 'chat-beta-2', alive: true, created: Date.now(), cols: 100, rows: 30,
      owner: 'muxtee', gridOwner: 'local', hasCommand: true, shellOnly: false, ready: true, tool: 'claude' },
  ];
  await withPage(t, { width: 390, height: 844 }, async ({ host, page }) => {
    await page.evaluate(() => setMobileView('threads'));
    await page.waitForTimeout(300);
    await sendBottom(host, page, A, [
      '❯ ALPHA QUESTION', '⏺ ALPHA UNIQUE ANSWER', '', '─'.repeat(60), '❯ ', '─'.repeat(60),
    ]);
    let text = await page.evaluate(() => document.querySelector('#threads').innerText);
    assert.match(text, /ALPHA UNIQUE ANSWER/);

    await page.evaluate(() => connect('beta'));
    await page.waitForTimeout(500);
    const navState = await page.evaluate(() => ({
      text: document.querySelector('#threads').innerText,
      modes: [...document.querySelectorAll('#threadnav .tchip.mode')].map(b => b.textContent.trim()),
    }));
    text = navState.text;
    assert.doesNotMatch(text, /ALPHA UNIQUE ANSWER/, 'old session screen must be cleared before new output arrives');
    assert.deepEqual(navState.modes, ['Live', 'Transcript'], 'Live | Transcript switch stays available while connecting');
    await sendBottom(host, page, 'beta', [
      '❯ BETA QUESTION', '⏺ BETA UNIQUE ANSWER', '', '─'.repeat(60), '❯ ', '─'.repeat(60),
    ]);
    text = await page.evaluate(() => document.querySelector('#threads').innerText);
    assert.match(text, /BETA UNIQUE ANSWER/);
    assert.doesNotMatch(text, /ALPHA UNIQUE ANSWER/, 'previous session history must not leak into beta');
  }, rows);
});

test('an explicit Refresh supersedes an in-flight passive transcript load', async t => {
  await withPage(t, { width: 390, height: 844 }, async ({ page }) => {
    await page.evaluate(() => {
      window.__resolveLoad = null;
      MuxReader.loadPages = () => new Promise(resolve => {
        window.__resolveLoad = () => resolve({ pages: [{
          schemaVersion: 1, sessionId: 'chat-alpha-1', fetchId: 'stale-fetch', page: 1, pages: 1,
          messages: [{ role: 'assistant', text: 'stale cached transcript', ordinal: 1, ts: 1000 }],
        }], sessionId: 'chat-alpha-1', fetchId: 'stale-fetch' });
      });
      MuxReader.refresh = async () => ({
        ok: true, verified: true, pages: [{
          schemaVersion: 1, sessionId: 'chat-alpha-1', fetchId: 'fresh-fetch', page: 1, pages: 1,
          messages: [{ role: 'assistant', text: 'fresh after explicit refresh', ordinal: 2, ts: 2000 }],
        }], sessionId: 'chat-alpha-1', fetchId: 'fresh-fetch',
      });
    });
    await page.evaluate(() => setMobileView('threads'));
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      [...document.querySelectorAll('#threadnav .tchip.mode')].find(b => b.textContent.trim() === 'Transcript').click();
    });
    await page.waitForTimeout(300);
    await page.evaluate(() => document.querySelector('#threadnav .tchip.refresh').click());
    await page.waitForTimeout(500);
    let text = await page.evaluate(() => document.querySelector('#threads').innerText);
    assert.match(text, /fresh after explicit refresh/, 'forced Refresh must not be swallowed by the passive load');
    await page.evaluate(() => { if (window.__resolveLoad) window.__resolveLoad(); });
    await page.waitForTimeout(400);
    text = await page.evaluate(() => document.querySelector('#threads').innerText);
    assert.match(text, /fresh after explicit refresh/);
    assert.doesNotMatch(text, /stale cached transcript/, 'the superseded load must not overwrite the fresh capture');
  });
});

test('an expired/superseded Refresh keeps the displayed transcript intact', async t => {
  await withPage(t, { width: 390, height: 844 }, async ({ page }) => {
    await page.evaluate(() => {
      MuxReader.loadPages = async sid => ({
        pages: [{ schemaVersion: 1, sessionId: sid, fetchId: 'fetch-keep', page: 1, pages: 1,
          messages: [
            { role: 'user', text: 'keep this displayed message', ordinal: 1, ts: 1000 },
            { role: 'assistant', text: 'and this answer too', ordinal: 2, ts: 2000 },
          ] }],
        sessionId: sid, fetchId: 'fetch-keep', totalPages: 1,
      });
      MuxReader.refresh = async () => ({
        ok: false, expired: true, error: 'This transcript capture was superseded or expired — press Refresh again.',
      });
    });
    await page.evaluate(() => setMobileView('threads'));
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      [...document.querySelectorAll('#threadnav .tchip.mode')].find(b => b.textContent.trim() === 'Transcript').click();
    });
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() => document.querySelectorAll('#threads .th-body').length), 2);
    await page.evaluate(() => document.querySelector('#threadnav .tchip.refresh').click());
    await page.waitForTimeout(600);
    const state = await page.evaluate(() => ({
      bodies: [...document.querySelectorAll('#threads .th-body')].map(n => n.textContent),
      errorText: (document.querySelector('#threads .th-alt') || {}).textContent || '',
      empty: (document.querySelector('#threads .th-empty') || {}).textContent || '',
    }));
    assert.deepEqual(state.bodies, ['keep this displayed message', 'and this answer too']);
    assert.match(state.errorText, /superseded or expired/);
    assert.doesNotMatch(state.empty, /No messages/);
  });
});

test('an incomplete passive transcript capture asks the PC for the full capture instead of presenting a partial slice', async t => {
  await withPage(t, { width: 390, height: 844 }, async ({ page }) => {
    await page.evaluate(() => {
      window.__refreshCalls = 0;
      MuxReader.loadPages = async () => ({
        pages: [{
          schemaVersion: 1, sessionId: 'chat-alpha-1', fetchId: 'partial-fetch', page: 1, pages: 3,
          messages: [{ role: 'assistant', text: 'partial slice only', ordinal: 1, ts: 1000 }],
        }],
        sessionId: 'chat-alpha-1', fetchId: 'partial-fetch', totalPages: 3,
      });
      MuxReader.refresh = async () => {
        window.__refreshCalls++;
        return {
          ok: true, verified: true, pages: [{
            schemaVersion: 1, sessionId: 'chat-alpha-1', fetchId: 'full-fetch', page: 1, pages: 1,
            messages: [{ role: 'assistant', text: 'complete transcript after refresh', ordinal: 2, ts: 2000 }],
          }], sessionId: 'chat-alpha-1', fetchId: 'full-fetch', totalPages: 1,
        };
      };
    });
    await page.evaluate(() => setMobileView('threads'));
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      [...document.querySelectorAll('#threadnav .tchip.mode')].find(b => b.textContent.trim() === 'Transcript').click();
    });
    await page.waitForTimeout(800);
    const state = await page.evaluate(() => ({
      calls: window.__refreshCalls,
      text: document.querySelector('#threads').innerText,
    }));
    assert.equal(state.calls, 1, 'partial passive pages fall through to a PC refresh request');
    assert.match(state.text, /complete transcript after refresh/);
  });
});

// HAR-54: a hardware Escape while typing in the Threads composer is the app's key, exactly as it is in the
// sheet's prompt bar: one lone ESC byte to the session, and the composer keeps what the user typed.
test('phone Threads composer passes a hardware Escape to the session (HAR-54)', async t => {
  await withPage(t, { width: 390, height: 844 }, async ({ host, page }) => {
    await page.evaluate(() => setMobileView('threads'));
    await page.waitForTimeout(300);
    const ta = page.locator('#threadinput');
    await ta.fill('half typed');
    await ta.focus();
    const mark = host.messages.length;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    assert.equal(inputSince(host, mark), '\x1b', 'Escape in the Threads composer must reach the app as ONE ESC byte');
    assert.equal(await ta.inputValue(), 'half typed', 'Escape must not clear the composer');
    // Enter still sends as before: the Escape handler did not take the send path.
    await ta.press('Enter');
    await page.waitForTimeout(350);
    assert.equal(inputSince(host, mark), '\x1b' + 'half typed\r',
      'Enter still sends the composer text (text plus one CR) after an Escape');
  });
});
