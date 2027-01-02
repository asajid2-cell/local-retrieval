'use strict';
// HAR-77: an attach that lands while the PC mux host link is down gets a 1013 close with reason
// "PC mux host offline". That is a transient link state, not a verdict about the session: the page used
// to route it through closeRefusal -> stopAttach (no reconnect, tab deselected, empty screen) and stayed
// dead until a manual reload — the iOS "sometimes the terminal fails to load" report. It must reconnect
// with the normal backoff and attach the moment the PC link is back.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { RelayHarness, FakeHost, HOST_CAPS, launchBrowser, waitFor, freePort } = require('./harness');

const NAME = 'retry-tab';
const SESSION = {
  name: NAME, alive: true, created: 1, lastOut: 1, cols: 80, rows: 24,
  owner: true, kind: 'local-tab', sessionId: NAME + '-id', generationId: 'gen-retry',
  streamBytes: 0, aliases: [], gridOwner: 'local', gridOwnerLabel: '', gridEpoch: 0,
  localFirst: true, localViewers: 1, hasCommand: false, shellOnly: true, ready: true,
};

let browser = null;
let browserError = null;
test.before(async () => {
  try { browser = await launchBrowser(); } catch (error) { browserError = error; }
});
test.after(async () => { if (browser) await browser.close(); });

test('a transient PC-mux-host-offline close reconnects and attaches once the host returns', async t => {
  if (!browser) { t.skip(`Chromium unavailable; ${browserError && browserError.message}`); return; }
  const h = new RelayHarness();
  h.fixedPort = await freePort();
  h.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${h.fixedPort}`;
  await h.start();
  t.after(async () => { await h.stop(); });
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  t.after(() => context.close());
  const page = await context.newPage();
  context.setDefaultTimeout(8000);
  context.setDefaultNavigationTimeout(8000);
  await page.goto(`http://127.0.0.1:${h.port}/`);
  await page.waitForFunction(() => typeof connect === 'function');
  // No host is connected yet: this attach is refused with 1013 "PC mux host offline".
  await page.evaluate(name => connect(name), NAME);
  await waitFor(async () => {
    const st = await page.evaluate(() => document.querySelector('#statustext')?.textContent || '');
    return /reconnecting/i.test(st) ? st : null;
  }, 'reconnecting status after the transient refusal', 4000);
  const after = await page.evaluate(() => ({
    current,
    emptyShown: document.querySelector('#empty').style.display !== 'none',
    status: document.querySelector('#statustext')?.textContent || '',
  }));
  assert.equal(after.current, NAME, 'current must stay set through the transient refusal (no stopAttach)');
  assert.equal(after.emptyShown, false, 'the empty screen must not take over on a transient refusal');

  // The PC host comes up: the page's own backoff retry attaches without a reload.
  const host = new FakeHost(h.port);
  t.after(() => host.close());
  await host.connect();
  host.sendHello([SESSION], { caps: [...HOST_CAPS, 'watch', 'watchAck'] });
  await page.waitForFunction(() => {
    const st = document.querySelector('#statustext')?.textContent || '';
    return /live/i.test(st) && ws && ws.readyState === 1;
  }, null, { timeout: 12000 });
  assert.equal(await page.evaluate(() => current), NAME);
});
