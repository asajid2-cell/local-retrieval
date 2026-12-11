'use strict';
// The address bar must always name the selected session (HAR-45). Measured live: clicking a tab, creating a
// session and killing the selected one all changed the view but left `?s=` on the first deep link, so a
// reload or a copied URL returned to a stale session. Explicit user switches push a history entry;
// implicit ones (first attach, auto-select after a kill) replace it.
const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { RelayHarness, REPO, freePort, launchBrowser, waitFor } = require('./harness');

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('connect() writes the selected session to the URL and explicit switches push', () => {
  assert.match(source, /function syncUrl\(/, 'no URL sync helper exists');
  const at = source.indexOf("current = name; LS.set('mux_last', name);");
  assert.notEqual(at, -1);
  assert.match(source.slice(at, at + 160), /syncUrl\(name, prevName\)/,
    'connect() no longer writes the selected session into the address bar');
  assert.match(source, /history\.pushState/, 'an explicit switch can never add a history entry');
  assert.match(source, /addEventListener\('popstate'/, 'back/forward does not re-select the session');
});

const TEST_TIMEOUT_MS = 10000;
const A = 'url-a';
const B = 'url-b';
const C = 'url-c';
const NEW = 'url-new';
const INSTALL = 'npm install --save-dev playwright --package-lock=false\nnpx playwright install chromium';

let browser = null;
let browserError = null;
test.before(async () => {
  try { browser = await launchBrowser(); }
  catch (error) { browserError = error; console.warn(`Chromium unavailable; skipping the live half.\n${INSTALL}\n${error.message}`); }
});
test.after(async () => { if (browser) await browser.close(); });

function row(name) {
  return {
    name, alive: true, created: Date.now(), cols: 100, rows: 30,
    hasCommand: true, shellOnly: false, ready: true, kind: 'local-tab', owner: true,
    localFirst: true, localViewers: 1, sessionId: `${name}-id`, generationId: 'gen-url',
    streamBytes: 0, aliases: [], gridOwner: 'local', gridOwnerLabel: '', gridEpoch: 20,
  };
}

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
      MUX_HOST_SB_WAIT_MS: '40',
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

test('?s= follows tab click, create, kill-switch and survives a reload', async t => {
  if (!browser) return t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`);

  const harness = new RelayHarness();
  harness.start = () => startBrowserRelay(harness);
  let context = null;
  try {
    await harness.start();
    const host = await harness.connectHost([row(A), row(B), row(C)]);
    t.after(() => host.close());
    // Answer every attach's scrollback request so each tab reaches "live".
    const answer = setInterval(() => {
      for (const m of host.messages) {
        if (m.t === 'sb' && !m.__answered) { m.__answered = true; try { host.sendScrollback(m.s, '', m); } catch (e) { /* host closing */ } }
      }
    }, 40);
    t.after(() => clearInterval(answer));

    context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
    context.setDefaultTimeout(TEST_TIMEOUT_MS);
    const page = await context.newPage();
    const search = () => page.evaluate(() => location.search);
    const live = name => waitFor(async () => {
      const text = await page.locator('#status').innerText();
      return text.includes(name) && text.includes('live') ? true : null;
    }, `live ${name}`, TEST_TIMEOUT_MS);

    // A stale deep link at A; the tab click on B must move the URL.
    await page.goto(`http://127.0.0.1:${harness.port}/?s=${A}`, { waitUntil: 'domcontentloaded' });
    await page.locator('#term').waitFor({ state: 'visible' });
    await live(A);
    assert.equal(await search(), `?s=${A}`);
    const entries0 = await page.evaluate(() => history.length);

    await page.locator('#tabs .tab', { hasText: B }).click();
    await live(B);
    assert.equal(await search(), `?s=${B}`, 'a tab click left the URL on the previous session');
    assert.equal(await page.evaluate(() => history.length), entries0 + 1, 'an explicit switch must push a history entry');

    // Back returns to A (no extra entry), forward returns to B.
    await page.goBack();
    await live(A);
    assert.equal(await search(), `?s=${A}`);
    await page.goForward();
    await live(B);
    assert.equal(await search(), `?s=${B}`);

    // Create through the New dialog: the new session becomes selected and the URL follows.
    await page.locator('#new').click();
    await page.locator('#newname').fill(NEW);
    await page.locator('#createnew').click();
    const create = await host.waitFor(m => m.t === 'create' && m.s === NEW, 'create request');
    const created = row(NEW);
    host.sendCreateResult(create, { session: created });
    host.sendSessions([row(A), row(B), row(C), created]);
    await live(NEW);
    assert.equal(await search(), `?s=${NEW}`, 'creating a session left the URL on the previous one');

    // Kill the selected session: the view auto-selects another and the URL must follow (replace, not push).
    const entries1 = await page.evaluate(() => history.length);
    page.once('dialog', d => d.accept());
    await page.locator('#tabs .tab', { hasText: NEW }).locator('.kebab').click();
    await page.locator('#menu button[data-a="kill"]').click();
    await host.waitFor(m => m.t === 'kill' && m.s === NEW, 'kill request');
    host.sendKilled(NEW);
    host.sendSessions([row(A), row(B), row(C)]);
    await waitFor(async () => {
      const s = await search();
      return /^\?s=url-[abc]$/.test(s) ? s : null;
    }, 'URL leaves the killed session', TEST_TIMEOUT_MS);
    const selected = await page.evaluate(() => current);
    assert.equal(await search(), `?s=${selected}`, 'the URL does not name the session the view switched to');
    assert.equal(await page.evaluate(() => history.length), entries1, 'an automatic kill-switch must replace, not push');

    // Reload lands on the selected session.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await live(selected);
    assert.equal(await search(), `?s=${selected}`);

    // An unknown deep link falls back to a real session and rewrites the URL to it.
    await page.goto(`http://127.0.0.1:${harness.port}/?s=no-such-session`, { waitUntil: 'domcontentloaded' });
    await waitFor(async () => {
      const s = await search();
      return /^\?s=url-[abc]$/.test(s) ? s : null;
    }, 'unknown name falls back to a real session', TEST_TIMEOUT_MS);
    await live((await search()).slice(3));
  } catch (e) {
    console.error(`HARNESS STDOUT:\n${(harness.stdout || '').slice(-3000)}`);
    console.error(`HARNESS STDERR:\n${(harness.stderr || '').slice(-3000)}`);
    throw e;
  } finally {
    if (context) await context.close();
    await harness.stop();
  }
});
