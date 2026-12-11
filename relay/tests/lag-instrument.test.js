'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const WebSocket = require('ws');
const { RelayHarness, FakeHost, HOST_CAPS, freePort, launchBrowser, sleep, waitFor } = require('./harness');

const session = { name: 'work', alive: true, created: 1, lastOut: 1, cols: 80, rows: 24,
  hasCommand: false, shellOnly: true, ready: true, kind: 'shell', sessionId: '', sessionUuid: 'u', aliases: [] };

async function attachViewer(t, h, helloExtra = {}) {
  const host = new FakeHost(h.port); await host.connect(); t.after(() => host.close());
  host.sendHello([session], helloExtra);
  const viewer = new WebSocket(`ws://127.0.0.1:${h.port}/ws?session=work`);
  await once(viewer, 'open'); t.after(() => viewer.close());
  const sb = await host.waitFor(m => m.t === 'sb', 'scrollback'); host.sendScrollback('work', '', sb);
  return { host, viewer };
}

async function exercise(t, env) {
  const h = new RelayHarness(env); await h.start(); t.after(() => h.stop());
  const { host, viewer } = await attachViewer(t, h);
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

// The rid is a separate control frame (`x<rid>`), consumed by the relay and never forwarded. It must not
// change the input bytes in either direction, and it must be a no-op when the relay is not instrumented.
test('an out-of-band rid never changes the input bytes when the relay is uninstrumented', async t => {
  const h = new RelayHarness({}); await h.start(); t.after(() => h.stop());
  const { host, viewer } = await attachViewer(t, h);
  viewer.send('xrid-abc');
  viewer.send('ix');
  const input = await host.waitFor(m => m.t === 'i', 'plain input');
  assert.equal(input.d, Buffer.from('x').toString('base64'));
  assert.equal(host.messages.some(m => m.t === 'instr'), false,
    'an uninstrumented relay must not forward the correlation frame');
  assert.equal(h.stdout.includes('INSTR '), false);
});

test('the rid rides its own host frame and joins the relay input record', async t => {
  const h = new RelayHarness({ MUX_INSTRUMENT: '1' }); await h.start(); t.after(() => h.stop());
  const { host, viewer } = await attachViewer(t, h);
  viewer.send('xrid-abc');
  viewer.send('ix');
  const instrFrame = await host.waitFor(m => m.t === 'instr', 'instr frame');
  const input = await host.waitFor(m => m.t === 'i', 'plain input');
  assert.equal(instrFrame.rid, 'rid-abc');
  assert.equal(instrFrame.s, 'work', 'the rid frame must carry the session so it shares the input lane');
  assert.equal(input.d, Buffer.from('x').toString('base64'), 'the input bytes must be untouched');
  const idxInstr = host.messages.findIndex(m => m.t === 'instr');
  const idxInput = host.messages.findIndex(m => m.t === 'i');
  assert.ok(idxInstr >= 0 && idxInstr < idxInput, 'the rid frame must precede its input');
  host.sendOutput('work', 'x');
  await sleep(50);
  const records = h.stdout.split(/\r?\n/).filter(line => line.startsWith('INSTR ')).map(line => JSON.parse(line.slice(6)));
  assert.ok(records.some(r => r.path === 'input' && r.rid === 'rid-abc'
    && r.relayReceiveToDispatchMs >= 0), 'relay input record must carry the rid and a monotonic duration');
  assert.ok(records.some(r => r.path === 'input-echo' && r.relayDispatchToFirstOutputMs >= 0));
});

test('the rid reaches the binary input lane too, without touching the payload', async t => {
  const h = new RelayHarness({ MUX_INSTRUMENT: '1' }); await h.start(); t.after(() => h.stop());
  const { host, viewer } = await attachViewer(t, h, { caps: [...HOST_CAPS, 'binaryFrames'] });
  viewer.send('xrid-bin');
  viewer.send('ix');
  const instrFrame = await host.waitFor(m => m.t === 'instr', 'instr frame');
  const binInput = await host.waitFor(m => m.__binary === true && m.kind === 'i', 'binary input');
  assert.equal(instrFrame.rid, 'rid-bin');
  assert.equal(instrFrame.s, 'work');
  assert.equal(binInput.payload.toString('utf8'), 'x', 'the binary payload must stay exactly the input');
});

// ---------------------------------------------------------------------------------------------------
// Page side: ?instr=1 records one send-to-output sample in a bounded ring; without it the ring must not
// exist at all and the input path carries no timing calls.
async function bootPage(t, browser, instr, env = {}) {
  const h = new RelayHarness(env);
  h.fixedPort = await freePort();
  h.env = { ...h.env, ALLOWED_WS_ORIGINS: `http://127.0.0.1:${h.fixedPort}` };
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
  return { page, host, relay: h };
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
  const input = await on.host.waitFor(m => m.t === 'i', 'plain input');
  assert.equal(input.d, Buffer.from('x').toString('base64'),
    'the page must never wrap the input payload');
  assert.equal(on.host.messages.some(m => m.t === 'instr'), false,
    'a page rid against an uninstrumented relay must not reach the host');
  on.host.sendOutput('work', '\r\nack');
  const sample = await waitFor(
    () => on.page.evaluate(() => (window.__muxInstr && window.__muxInstr[0]) || null),
    'page instrument sample',
  );
  assert.equal(sample.path, 'input');
  assert.ok(Number(sample.clientSendToPaintMs) >= 0,
    `sample has no send-to-output duration: ${JSON.stringify(sample)}`);
  assert.match(sample.rid, /^i[A-Za-z0-9]+$/);

  const off = await bootPage(t, browser, false);
  await off.page.evaluate(() => send('i', 'y'));
  await off.host.waitFor(m => m.t === 'i', 'plain input');
  off.host.sendOutput('work', '\r\nack');
  await sleep(200);
  assert.equal(await off.page.evaluate(() => window.__muxInstr === undefined), true,
    'the page must not allocate an instrument ring without ?instr=1');
});

test('a page rid reaches muxd on the host lane when the relay is instrumented', async t => {
  let browser;
  try { browser = await launchBrowser(); } catch (e) {
    t.skip('Chromium unavailable: ' + (e && e.message));
    return;
  }
  t.after(() => browser.close());
  const on = await bootPage(t, browser, true, { MUX_INSTRUMENT: '1' });
  await on.page.evaluate(() => send('i', 'x'));
  const instrFrame = await on.host.waitFor(m => m.t === 'instr', 'host instr frame');
  const input = await on.host.waitFor(m => m.t === 'i', 'plain input');
  assert.equal(input.d, Buffer.from('x').toString('base64'));
  on.host.sendOutput('work', '\r\nack');
  const sample = await waitFor(
    () => on.page.evaluate(() => (window.__muxInstr && window.__muxInstr[0]) || null),
    'page instrument sample',
  );
  assert.equal(instrFrame.rid, sample.rid, 'the rid muxd receives must be the page sample rid');
  assert.equal(instrFrame.s, 'work');
});
