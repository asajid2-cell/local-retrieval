'use strict';
// HAR-48 / HAR-50: a failure of something the user asked for must outlive flash()'s 1.4 s revert.
//  - the relay's `gridFail` on a 'd' control frame clears the "taking the grid" chip and stays on screen;
//  - a refused relaunch (409 + detail) stays on screen until dismissed or the next action.
const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { RelayHarness, REPO, freePort, launchBrowser, waitFor, sleep } = require('./harness');

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('onControl reads gridFail and both relaunch paths use the persistent toast', () => {
  const at = source.indexOf('function onControl(s){');
  const body = source.slice(at, at + 3000);
  assert.match(body, /m\.gridFail/, 'onControl ignores the relay\'s gridFail text');
  assert.equal((source.match(/flashFail\('Relaunch failed/g) || []).length, 2,
    'a relaunch failure still goes through the auto-reverting flash()');
  assert.doesNotMatch(source, /flash\('Relaunch failed/, 'a relaunch failure is erased after 1.4 s');
});

const TEST_TIMEOUT_MS = 10000;
const A = 'toast-a';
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
    localFirst: true, localViewers: 1, sessionId: `${name}-id`, generationId: 'gen-toast',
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

test('gridFail stops the taking-the-grid chip and persists; a refused relaunch persists until dismissed', async t => {
  if (!browser) return t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`);

  const harness = new RelayHarness();
  harness.start = () => startBrowserRelay(harness);
  let context = null;
  try {
    await harness.start();
    const host = await harness.connectHost([row(A)]);
    t.after(() => host.close());
    const answer = setInterval(() => {
      for (const m of host.messages) {
        if (m.t === 'sb' && !m.__answered) { m.__answered = true; try { host.sendScrollback(m.s, '', m); } catch (e) { /* host closing */ } }
      }
    }, 40);
    t.after(() => clearInterval(answer));

    context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
    context.setDefaultTimeout(TEST_TIMEOUT_MS);
    const page = await context.newPage();
    await page.route('**/api/sessions/*/relaunch', route => route.fulfill({
      status: 409, contentType: 'application/json',
      body: JSON.stringify({ error: 'relaunch refused', detail: 'the PC bridge is offline' }),
    }));
    await page.goto(`http://127.0.0.1:${harness.port}/?s=${A}`, { waitUntil: 'domcontentloaded' });
    await page.locator('#term').waitFor({ state: 'visible' });
    await waitFor(async () => {
      const text = await page.locator('#status').innerText();
      return text.includes(A) && text.includes('live') ? true : null;
    }, 'live A', TEST_TIMEOUT_MS);

    const toast = page.locator('#failtoast');
    assert.equal(await toast.isVisible(), false, 'the toast must be hidden until something fails');

    // --- HAR-48: a take the relay could not deliver ---
    await page.evaluate(() => {
      _gridBusy = 'take';
      _takeTimer = setTimeout(() => { _takeTimer = null; _gridBusy = null; }, 8000);
      updateSizeBtn();
      updateMeta();
    });
    assert.match(await page.locator('#statusmeta').innerText(), /taking the grid/);
    await page.evaluate(() => onControl('d' + JSON.stringify({
      cols: 100, rows: 30, gridOwner: 'local', gridEpoch: 21, gridFail: 'the PC did not acknowledge the grid take',
    })));
    assert.deepEqual(await page.evaluate(() => ({ busy: _gridBusy, timer: _takeTimer })), { busy: null, timer: null },
      'gridFail left the take pending, so the chip kept saying "taking the grid"');
    assert.doesNotMatch(await page.locator('#statusmeta').innerText(), /taking the grid/);
    assert.equal(await toast.isVisible(), true);
    assert.match(await toast.innerText(), /did not acknowledge the grid take/);
    await sleep(1800); // past flash()'s 1400 ms revert
    assert.equal(await toast.isVisible(), true, 'the grid failure disappeared with the 1.4 s flash');
    await page.locator('#failtoastclose').click();
    assert.equal(await toast.isVisible(), false, 'the close button must dismiss the failure');

    // A hosted pin reported as gridOwner "mine" resolves a pending take with no failure shown.
    await page.evaluate(() => { _gridBusy = 'take'; _takeTimer = setTimeout(() => {}, 8000); });
    await page.evaluate(() => onControl('d' + JSON.stringify({ cols: 100, rows: 30, gridOwner: 'mine', gridEpoch: 22 })));
    assert.deepEqual(await page.evaluate(() => ({ busy: _gridBusy, timer: _takeTimer })), { busy: null, timer: null },
      'a hosted pin owned by this device left the take spinner running');
    assert.equal(await toast.isVisible(), false);

    // --- HAR-50: a refused relaunch stays until dismissed ---
    await page.evaluate(() => { window.confirm = () => true; });
    await page.evaluate(() => relaunchSession(window._sessions[0]));
    await waitFor(async () => (await toast.isVisible()) ? true : null, 'relaunch failure toast', TEST_TIMEOUT_MS);
    assert.match(await toast.innerText(), /Relaunch failed.*the PC bridge is offline/);
    await sleep(1800);
    assert.equal(await toast.isVisible(), true, 'the relaunch failure vanished with the 1.4 s flash');
    assert.match(await toast.innerText(), /the PC bridge is offline/);
    await page.locator('#failtoastclose').click();
    assert.equal(await toast.isVisible(), false);
  } catch (e) {
    console.error(`HARNESS STDOUT:\n${(harness.stdout || '').slice(-3000)}`);
    console.error(`HARNESS STDERR:\n${(harness.stderr || '').slice(-3000)}`);
    throw e;
  } finally {
    if (context) await context.close();
    await harness.stop();
  }
});
