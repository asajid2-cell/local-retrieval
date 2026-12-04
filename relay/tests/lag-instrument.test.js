'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const WebSocket = require('ws');
const { RelayHarness, FakeHost, freePort, launchBrowser, sleep, waitFor } = require('./harness');

const session = { name: 'work', alive: true, created: 1, lastOut: 1, cols: 80, rows: 24,
  hasCommand: false, shellOnly: true, ready: true, kind: 'shell', sessionId: '', sessionUuid: 'u', aliases: [] };

async function exercise(t, env) {
  const h = new RelayHarness(env); await h.start(); t.after(() => h.stop());
  const host = new FakeHost(h.port); await host.connect(); t.after(() => host.close());
  host.sendHello([session]);
  const viewer = new WebSocket(`ws://127.0.0.1:${h.port}/ws?session=work`);
  await once(viewer, 'open'); t.after(() => viewer.close());
  const sb = await host.waitFor(m => m.t === 'sb', 'scrollback'); host.sendScrollback('work', '', sb);
  viewer.send('ix');
  const input = await host.waitFor(m => m.t === 'i', 'plain input');
  assert.equal(input.d, Buffer.from('x').toString('base64'));
  host.sendOutput('work', 'x');
  await sleep(50);
  return h.stdout;
}

test('instrument off preserves plain input without INSTR output', async t => {
  const stdout = await exercise(t, {});
  assert.equal(stdout.includes('INSTR '), false);
});

test('instrumented plain input reports relay forwarding and first echo timings', async t => {
  const stdout = await exercise(t, { MUX_INSTRUMENT: '1' });
  const records = stdout.split(/\r?\n/).filter(line => line.startsWith('INSTR ')).map(line => JSON.parse(line.slice(6)));
  assert.ok(records.some(r => r.path === 'input' && r.relayForwardMs >= 0));
  assert.ok(records.some(r => r.path === 'input-echo' && r.relaySendToFirstEchoMs >= 0));
});

// ---------------------------------------------------------------------------------------------------
// Page side: ?instr=1 records one send-to-output sample in a bounded ring; without it the ring must not
// exist at all and the input path carries no timing calls.
async function bootPage(t, browser, instr) {
  const h = new RelayHarness();
  h.fixedPort = await freePort();
  h.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${h.fixedPort}`;
  await h.start(); t.after(() => h.stop());
  const host = new FakeHost(h.port); await host.connect(); t.after(() => host.close());
  host.sendHello([session]);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.goto(`http://127.0.0.1:${h.fixedPort}/?s=work${instr ? '&instr=1' : ''}`,
    { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window._sessions && window._sessions.some(x => x.name === 'work'));
  await page.evaluate(() => connect('work'));
  const sb = await host.waitFor(m => m.t === 'sb', 'scrollback');
  host.sendScrollback('work', 'boot', sb);
  await page.waitForFunction(() => document.getElementById('status').innerText.includes('live'));
  return { page, host };
}

test('the page records a send-to-output sample only with ?instr=1', async t => {
  let browser;
  try { browser = await launchBrowser(); } catch (e) {
    t.skip('Chromium unavailable: ' + (e && e.message));
    return;
  }
  t.after(() => browser.close());
  const on = await bootPage(t, browser, true);
  await on.page.evaluate(() => send('i', 'x'));
  await on.host.waitFor(m => m.t === 'i', 'plain input');
  on.host.sendOutput('work', '\r\nack');
  const sample = await waitFor(
    () => on.page.evaluate(() => (window.__muxInstr && window.__muxInstr[0]) || null),
    'page instrument sample',
  );
  assert.equal(sample.path, 'input');
  assert.ok(Number(sample.clientSendToPaintMs) >= 0,
    `sample has no send-to-output duration: ${JSON.stringify(sample)}`);

  const off = await bootPage(t, browser, false);
  await off.page.evaluate(() => send('i', 'y'));
  await off.host.waitFor(m => m.t === 'i', 'plain input');
  off.host.sendOutput('work', '\r\nack');
  await sleep(200);
  assert.equal(await off.page.evaluate(() => window.__muxInstr === undefined), true,
    'the page must not allocate an instrument ring without ?instr=1');
});
