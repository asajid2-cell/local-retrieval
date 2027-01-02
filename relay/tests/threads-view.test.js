'use strict';
// The phone thread view, driven in a real browser on a phone viewport against a loopback relay.
//
// The point of this view is that it is a RENDER of the session's own bytes: the relay sends terminal output
// exactly as it always has, and the page groups those rows into messages. So the test feeds the relay real
// terminal output (an agent-shaped screen) and asserts what the phone shows, that the terminal view still
// works, and that the composer reaches the session through the same input path - not a side channel.
const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { RelayHarness, REPO, freePort, launchBrowser, waitFor, sleep } = require('./harness');

const TEST_TIMEOUT_MS = 15000;
const SESSION = 'threads-probe';
const INSTALL = 'npm install --save-dev playwright --package-lock=false\nnpx playwright install chromium';

let browser = null;
let browserError = null;
test.before(async () => {
  try { browser = await launchBrowser(); }
  catch (error) { browserError = error; console.warn(`Chromium unavailable; skipping.\n${INSTALL}\n${error.message}`); }
});
test.after(async () => { console.error('CLEANUP browser'); if (browser) await browser.close(); });

async function startBrowserRelay(harness) {
  harness.port = await freePort();
  harness.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${harness.port}`;
  harness.proc = childProcess.spawn(process.execPath, ['server.js'], {
    cwd: REPO,
    env: {
      ...process.env,
      PORT: String(harness.port),
      MUX_HOST_TOKEN: 'test-token',
      MUX_TEST_MODE: '1',
      MUX_TEST_FIXTURE: '1',
      MUX_BIND_HOST: '127.0.0.1',
      MUX_AUTOHEAL: '0',
      MUX_STATE_DIR: harness.tmp,
      MUX_HOST_SB_WAIT_MS: '400',
      MUX_COMMAND_LEASE_MS: '1000',
      HLAUTH_BASE: 'http://127.0.0.1:1',
      ...harness.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  harness.stdout = '';
  harness.stderr = '';
  harness.proc.stdout.on('data', d => { harness.stdout += d.toString(); });
  harness.proc.stderr.on('data', d => { harness.stderr += d.toString(); });
  await waitFor(() => harness.stdout.includes(`multiplex-app on 127.0.0.1:${harness.port}`), 'browser relay start', 5000);
}

function teedRow(name) {
  return {
    name, alive: true, created: Date.now(), cols: 100, rows: 30,
    hasCommand: false, shellOnly: true, ready: true, kind: 'local-tab', owner: true,
    localFirst: true, localViewers: 1, sessionId: '', generationId: 'gen-threads', streamBytes: 0, aliases: [],
    gridOwner: 'local', gridOwnerLabel: '', gridEpoch: 7,
  };
}

// An agent-shaped screen. Each line is terminal output, exactly as the pty would emit it: the glyphs are the
// app's own, and the long line WRAPS at the relay's 100-column width, which the page must glue back together.
const SCREEN = [
  '',
  '⏺ Paired and drove the set, and found the real watch failure.',
  '',
  '  What the set did at 22:37-22:39:',
  '',
  '  Then playback died, in this order:',
  '  1. Cold start: encoder silent 44.6 s.',
  '  2. The manifest long-poll hit its stall deadline.',
  '',
  '✻ Cooked for 46m 39s',
  '❯ ',
].join('\r\n');

async function openPhone(harness) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 3,
    isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  });
  context.setDefaultTimeout(TEST_TIMEOUT_MS);
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${harness.port}/?s=${SESSION}`, { waitUntil: 'domcontentloaded' });
  await page.locator('#term').waitFor({ state: 'visible' });
  return { context, page };
}

async function boot(t) {
  const harness = new RelayHarness();
  harness.start = () => startBrowserRelay(harness);
  await harness.start();
  const host = await harness.connectHost([teedRow(SESSION)]);
  t.after(() => host.close());
  // The scrollback request is caused by a VIEWER attaching, so the page must open first.
  const { context, page } = await openPhone(harness);
  t.after(async () => { await context.close(); await harness.stop(); });
  await waitFor(() => host.messages.some(m => m.t === 'sb' && m.s === SESSION), 'scrollback request', TEST_TIMEOUT_MS);
  host.sendScrollback(SESSION, SCREEN);
  await waitFor(async () => {
    const text = await page.locator('#status').innerText();
    return text.includes(SESSION) && text.includes('live') ? true : null;
  }, 'live terminal status', TEST_TIMEOUT_MS);
  return { harness, host, page };
}

test('the phone shows the same session as a conversation, and the nav reaches it', async t => {
  if (!browser) return t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`);
  const { page } = await boot(t);

  // The view is reachable from the phone nav, and it is the nav that switches, not a URL.
  await page.locator('[data-mobile-view="threads"]').click();
  await page.locator('#threads').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#composer').isVisible(), true, 'the composer appears with the view');

  await waitFor(async () => (await page.locator('#threads .th-msg').count()) > 0, 'thread messages painted', TEST_TIMEOUT_MS);
  const msgs = await page.evaluate(() => [...document.querySelectorAll('#threads .th-msg')]
    .map(m => ({ role: [...m.classList].find(c => c !== 'th-msg'), who: m.querySelector('.th-who').textContent, text: m.querySelector('.th-body').textContent })));
  assert.ok(msgs.length >= 2, `an agent screen is several messages, got ${JSON.stringify(msgs.map(m => m.role))}`);
  assert.ok(msgs.some(m => m.role === 'assistant' && /Paired and drove the set/.test(m.text)), 'the assistant turn is a message');
  assert.ok(msgs.some(m => m.role === 'status' && /Cooked for/.test(m.text)), 'the run summary is its own message');
  // A bare `❯` row is the empty prompt line above the composer, not a message: showing it as an empty
  // bubble reads as a broken turn. The glyph-stripped body is what decides, and the tests above prove the
  // role mapping via classify() and the threads.test.js fixture, where the user turn has real text.
  assert.ok(!msgs.some(m => m.role === 'user' && m.text.trim() === ''),
    'a prompt row with nothing typed must not become an empty bubble');
  // Body lines belong to the message above them, never as standalone messages.
  assert.ok(!msgs.some(m => /^What the set did/.test(m.text.trim())), 'a body line did not become its own message');
  assert.ok(msgs.some(m => /What the set did/.test(m.text)), 'and it IS inside the message that owns it');
});

test('switching back to the terminal keeps the real grid, untouched', async t => {
  if (!browser) return t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`);
  const { page } = await boot(t);
  await page.locator('[data-mobile-view="threads"]').click();
  await page.locator('#threads').waitFor({ state: 'visible' });
  await sleep(300);
  await page.locator('[data-mobile-view="terminal"]').click();
  await page.locator('#term').waitFor({ state: 'visible' });
  await sleep(300);
  // The thread view is a render over the buffer; it must never have resized or reflowed the terminal.
  const st = await page.evaluate(() => ({ cols: term.cols, rows: term.rows, type: term.buffer.active.type, text: termVisibleText() }));
  assert.equal(st.type, 'normal', 'the terminal is on its normal screen');
  assert.ok(st.cols >= 20 && st.rows >= 8, `the grid is still a real grid: ${st.cols}x${st.rows}`);
  assert.match(st.text, /Paired and drove the set/, 'the terminal still holds the session output');
});

test('the composer sends through the session input path, byte for byte', async t => {
  if (!browser) return t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`);
  const { host, page } = await boot(t);
  await page.locator('[data-mobile-view="threads"]').click();
  await page.locator('#threads').waitFor({ state: 'visible' });
  host.messages.length = 0;
  await page.locator('#threadinput').fill('please check the logs');
  await page.locator('#sendthread').click();
  await waitFor(() => host.messages.some(m => m.t === 'i'), 'input frame from the composer', TEST_TIMEOUT_MS);
  await sleep(300);
  const sent = host.messages.filter(m => m.t === 'i').map(m => Buffer.from(m.d || '', 'base64').toString('latin1')).join('');
  assert.equal(sent, 'please check the logs\r',
    `the composer must deliver the text then exactly one CR, got ${JSON.stringify(sent)}`);
});


// ---- the conversation must follow OUTPUT, not a paint
//
// Live defect (2026-11-12): the list was refreshed only from term.onRender(), and xterm stops rendering while
// its element is display:none - which is exactly what #term is on the threads view. Opening the conversation
// therefore FROZE it: new turns landed in the buffer and never appeared, so a phone could not read anything
// that arrived after it opened the view. Driven here in a real browser on a phone viewport.
test('a turn that arrives while the conversation is open appears without touching the terminal', async t => {
  if (!browser) return t.skip(`Chromium unavailable. ${INSTALL} ${browserError && browserError.message}`);
  const { host, page } = await boot(t);
  // Open the conversation FIRST: renderThreads is a no-op on any other view, so a turn sent while the
  // terminal is showing lives only in the buffer until this view is opened.
  await page.click('[data-mobile-view="threads"]');
  await waitFor(async () => await page.evaluate(() => document.querySelectorAll('#threads .th-msg').length > 0), 'threads open', 4000);

  // A new turn arrives while the terminal pane is hidden. Nothing repaints that pane, so only an
  // output-driven refresh can put this on screen.
  host.sendOutput(SESSION, '\x1b[0m\u23fa Turn two: arrived while reading.\r\n\r\n');
  await waitFor(async () => /Turn two/.test(await page.evaluate(() => document.querySelector('#threads').textContent)),
    'the new turn must appear while the terminal is hidden', 4000);
});

test('scrolling back through history keeps the reader where they were', async t => {
  if (!browser) return t.skip(`Chromium unavailable. ${INSTALL} ${browserError && browserError.message}`);
  const { host, page } = await boot(t);
  await page.click('[data-mobile-view="threads"]');
  let payload = '';
  // Enough turns that the MIDDLE of the list is genuinely away from the bottom. With a short list, "middle"
  // clamps to the newest message, where pinning to the bottom is the correct behaviour.
  for (let i = 1; i <= 60; i++) payload += '\x1b[0m\u23fa Turn ' + i + ': message body number ' + i + '.\r\n\r\n';
  host.sendOutput(SESSION, payload);
  await waitFor(async () => await page.evaluate(() => document.querySelectorAll('#threads .th-msg').length >= 50), 'list built', 8000);

  // Read from the middle of the history.
  const mid = await page.evaluate(() => {
    const h = document.querySelector('#threads');
    h.scrollTop = Math.round(h.scrollHeight / 2);
    const bodies = [...h.querySelectorAll('.th-body')];
    const top = h.getBoundingClientRect().top;
    const first = bodies.find(b => b.getBoundingClientRect().bottom > top + 1);
    return { scrollTop: Math.round(h.scrollTop), anchor: first ? first.textContent.slice(0, 24) : null };
  });
  assert.ok(mid.scrollTop > 0, 'the list is scrollable, so there is history to read');

  // New output arrives. The reader must stay on the message they were reading, and the new turn must show.
  // A token that CANNOT already be in the list: the payload above is numbered 1..60, so waiting on "Turn 25"
  // would pass instantly without any rebuild and the test would prove nothing.
  host.sendOutput(SESSION, '\x1b[0m\u23fa FRESH-ARRIVAL: arrived while reading history.\r\n\r\n');
  await waitFor(async () => /FRESH-ARRIVAL/.test(await page.evaluate(() => document.querySelector('#threads').textContent)), 'new turn shown', 4000);

  const after = await page.evaluate(() => {
    const h = document.querySelector('#threads');
    const bodies = [...h.querySelectorAll('.th-body')];
    const top = h.getBoundingClientRect().top;
    const first = bodies.find(b => b.getBoundingClientRect().bottom > top + 1);
    return { scrollTop: Math.round(h.scrollTop), anchor: first ? first.textContent.slice(0, 24) : null };
  });
  assert.equal(after.anchor, mid.anchor, 'the reader stays on the same message');
  assert.ok(after.scrollTop > 0, 'and is not thrown to the top of the list');
});

const LIVE_CAP = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'har56-live-screen.json'), 'utf8'));
function liveAnsi(tick) {
  const rows = LIVE_CAP.rows.map(r => Object.assign({}, r));
  for (const r of rows) {
    if (/Nebulizing/.test(r.text)) {
      r.text = r.text.replace(/\(\d+s\b/, '(' + (49 + tick) + 's').replace(/↓\s*[\d.]+k tokens/, '↓ ' + (2.2 + tick / 10).toFixed(1) + 'k tokens');
    }
    if (/Thinking… 4s/.test(r.text)) {
      r.text = r.text.replace(/4s · ~422 tokens/, (4 + tick) + 's · ~' + (422 + tick * 3) + ' tokens');
    }
    if (/in\s*·\s*280 out\s*·\s*context/.test(r.text)) {
      r.text = r.text.replace(/712 in · 280 out/, (712 + tick) + ' in · ' + (280 + tick) + ' out');
    }
  }
  return '\x1b[2J\x1b[H' + rows.map(r => String(r.text || '')).join('\r\n');
}

function liveAnsiSustained(tick) {
  const rows = LIVE_CAP.rows.map(r => Object.assign({}, r));
  // Replace the spinner row with a real new turn so progress is visible while output continues.
  rows[43] = Object.assign({}, rows[43], { text: '⏺ Sustained live reply ' + tick });
  for (let i = 44; i <= 48; i++) rows[i] = Object.assign({}, rows[i], { text: '' });
  return '\x1b[2J\x1b[H' + rows.map(r => String(r.text || '')).join('\r\n');
}

test('HAR-56 live capture: repeated spinner/footer ticks do not flood the phone conversation', async t => {
  if (!browser) return t.skip(`Chromium unavailable. ${INSTALL} ${browserError && browserError.message}`);
  const harness = new RelayHarness();
  harness.start = () => startBrowserRelay(harness);
  await harness.start();
  const row = Object.assign(teedRow(SESSION), { cols: LIVE_CAP.cols, rows: LIVE_CAP.rows.length });
  const host = await harness.connectHost([row]);
  t.after(() => host.close());
  const { context, page } = await openPhone(harness);
  t.after(async () => { await context.close(); await harness.stop(); });
  await waitFor(() => host.messages.some(m => m.t === 'sb' && m.s === SESSION), 'scrollback request', TEST_TIMEOUT_MS);
  host.sendScrollback(SESSION, liveAnsi(0));
  await waitFor(async () => {
    const text = await page.locator('#status').innerText();
    return text.includes(SESSION) && text.includes('live') ? true : null;
  }, 'live terminal status', TEST_TIMEOUT_MS);

  await page.click('[data-mobile-view="threads"]');
  await waitFor(async () => await page.evaluate(() => document.querySelectorAll('#threads .th-msg').length > 0), 'threads open', 5000);
  await sleep(400);
  const snap = () => page.evaluate(() => ({
    count: document.querySelectorAll('#threads .th-msg').length,
    texts: [...document.querySelectorAll('#threads .th-body')].map(n => n.textContent),
    loadEarlier: (document.querySelector('#threads .th-earlier, #threads .th-later') || {}).textContent || '',
    scrollHeight: document.querySelector('#threads').scrollHeight,
    clientHeight: document.querySelector('#threads').clientHeight,
  }));
  let first = await snap();
  assert.ok(first.count >= 5 && first.count <= 12, `captured screen is one tight block, got ${first.count} bubbles`);
  assert.equal(first.texts.filter(x => /Running 3 bash commands/.test(x)).length, 1, 'no duplicate bash-progress bubble');
  assert.equal(first.texts.filter(x => /Peer request from Leaf 34/.test(x)).length, 1, 'peer request is one preserved bubble');
  assert.ok(!first.texts.some(x => /\bin\s*·\s*280 out\s*·\s*context\s+259/.test(x)), 'gateway footer is not a bubble');
  assert.ok(!/Load earlier/.test(first.loadEarlier), 'no bogus Load earlier count for one visible block');

  for (let tick = 1; tick <= 12; tick++) {
    host.sendOutput(SESSION, liveAnsi(tick));
    await sleep(120);
  }
  await sleep(500);
  const after = await snap();
  assert.equal(after.count, first.count, 'pure spinner/footer ticks must not add bubbles');
  assert.equal(after.texts.filter(x => /Running 3 bash commands/.test(x)).length, 1);
  assert.equal(after.texts.filter(x => /Peer request from Leaf 34/.test(x)).length, 1);
  assert.ok(after.scrollHeight > after.clientHeight, 'the live conversation is genuinely scrollable');
  assert.equal(after.loadEarlier, first.loadEarlier, 'Load earlier count is unchanged and truthful');
});

test('HAR-56 sustained live output still paints within the bounded sampling window', async t => {
  if (!browser) return t.skip(`Chromium unavailable. ${INSTALL} ${browserError && browserError.message}`);
  const harness = new RelayHarness();
  harness.start = () => startBrowserRelay(harness);
  await harness.start();
  const row = Object.assign(teedRow(SESSION), { cols: LIVE_CAP.cols, rows: LIVE_CAP.rows.length });
  const host = await harness.connectHost([row]);
  t.after(() => host.close());
  const { context, page } = await openPhone(harness);
  t.after(async () => { await context.close(); await harness.stop(); });
  await waitFor(() => host.messages.some(m => m.t === 'sb' && m.s === SESSION), 'scrollback request', TEST_TIMEOUT_MS);
  host.sendScrollback(SESSION, liveAnsi(0));
  await waitFor(async () => {
    const text = await page.locator('#status').innerText();
    return text.includes(SESSION) && text.includes('live') ? true : null;
  }, 'live terminal status', TEST_TIMEOUT_MS);
  await page.click('[data-mobile-view="threads"]');
  await waitFor(async () => await page.evaluate(() => document.querySelectorAll('#threads .th-msg').length > 0), 'threads open', 5000);
  await sleep(400);

  let stop = false;
  const burst = (async () => {
    for (let tick = 0; tick < 24 && !stop; tick++) {
      host.sendOutput(SESSION, liveAnsiSustained(tick));
      await sleep(80);
    }
  })();
  await waitFor(async () => await page.evaluate(() =>
    [...document.querySelectorAll('#threads .th-body')].some(n => /Sustained live reply/.test(n.textContent))
  ), 'new turn painted while output continues', 1400);
  stop = true;
  await burst;
  await sleep(400);
  const count = await page.evaluate(() => document.querySelectorAll('#threads .th-msg').length);
  assert.ok(count >= 2, 'sustained output paints the new turn without stalling until the burst ends');
});

test('HAR-56 hydration retries after a transient HTTP 503 and renders stored history', async t => {
  if (!browser) return t.skip(`Chromium unavailable. ${INSTALL} ${browserError && browserError.message}`);
  const harness = new RelayHarness();
  harness.start = () => startBrowserRelay(harness);
  await harness.start();
  const host = await harness.connectHost([teedRow(SESSION)]);
  t.after(() => host.close());
  t.after(async () => { await harness.stop(); });
  host.sendOutput(SESSION, '\x1b[2J\x1b[H⏺ Stored-only history survives a 503 retry\r\n');
  await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${harness.port}/api/threads/${SESSION}`);
    if (!r.ok) return null;
    const body = await r.json();
    return (body.leaves || []).flatMap(l => l.messages).some(m => /Stored-only history survives a 503 retry/.test(m.text)) ? true : null;
  }, 'stored turn available', 8000);
  // Move the live screen on so the stored turn is NOT present in the viewer's current screen; it can
  // only appear through hydration.
  host.sendOutput(SESSION, '\x1b[2J\x1b[H⏺ Live-only screen message\r\n');
  await sleep(300);

  const { context, page } = await openPhone(harness);
  t.after(() => context.close());
  let hits = 0;
  await page.route('**/api/threads/**', async route => {
    hits++;
    if (hits === 1) await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"busy"}' });
    else await route.continue();
  });
  await page.click('[data-mobile-view="threads"]');
  const text = await waitFor(async () => await page.evaluate(() => {
    const hit = [...document.querySelectorAll('#threads .th-body')].find(n => /Stored-only history survives a 503 retry/.test(n.textContent));
    return hit ? hit.textContent : null;
  }), 'hydration retried and rendered', 6000);
  assert.match(text, /Stored-only history survives a 503 retry/);
  assert.ok(hits >= 2, 'the first failed hydration was retried after the 503');
});

test('HAR-56 persistent 503 hydration failures are fenced by exponential backoff under repeated renders', async t => {
  if (!browser) return t.skip(`Chromium unavailable. ${INSTALL} ${browserError && browserError.message}`);
  const harness = new RelayHarness();
  harness.start = () => startBrowserRelay(harness);
  await harness.start();
  const host = await harness.connectHost([teedRow(SESSION)]);
  t.after(() => host.close());
  t.after(async () => { await harness.stop(); });
  host.sendOutput(SESSION, '\x1b[2J\x1b[H⏺ Initial live screen\r\n');
  await sleep(200);

  const { context, page } = await openPhone(harness);
  t.after(() => context.close());
  const reqTimes = [];
  await page.route('**/api/threads/**', async route => {
    reqTimes.push(Date.now());
    await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"busy"}' });
  });
  await page.click('[data-mobile-view="threads"]');
  await waitFor(() => reqTimes.length >= 1 ? true : null, 'first hydration request', 4000);
  // Repeated render signals during the retry window must not bypass the fence.
  for (let i = 0; i < 6; i++) {
    host.sendOutput(SESSION, `\x1b[2J\x1b[H⏺ Live screen update ${i}\r\n`);
    await sleep(100);
  }
  await waitFor(() => reqTimes.length >= 2 ? true : null, 'second hydration request after backoff', 3000);
  await sleep(300);
  assert.ok(reqTimes.length <= 4, `fenced retries stay bounded under render pressure (got ${reqTimes.length})`);
  const gap = reqTimes[1] - reqTimes[0];
  assert.ok(gap >= 300, `second request waits for the 400ms backoff fence (gap ${gap}ms)`);
});
