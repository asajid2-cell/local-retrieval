'use strict';
// T12: the phone must show the tab's REAL name - the app's own title (OSC 0/1/2 relayed by the tee) -
// while every request keeps addressing the stable session name. These tests pin the passthrough, the
// sanitisation, and that the page's label follows the title without changing what connect() opens.
const test = require('node:test');
const assert = require('node:assert/strict');
const { RelayHarness, FakeHost, freePort, launchBrowser, waitFor } = require('./harness');

function session(extra = {}) {
  return {
    name: 'tab-abc', alive: true, created: Date.now(), lastOut: Date.now(), cols: 80, rows: 24,
    hasCommand: false, shellOnly: true, ready: true, owner: true, kind: 'local-tab',
    sessionId: '', aliases: [], tail: '', ...extra,
  };
}

async function hostWith(t, title) {
  const h = new RelayHarness();
  await h.start(); t.after(() => h.stop());
  const host = new FakeHost(h.port); await host.connect(); t.after(() => host.close());
  host.sendHello([session({ title })]);
  return h;
}

test('a tab title reaches /api/sessions without replacing the name', async t => {
  const h = await hostWith(t, 'snap');
  const row = (await h.json('GET', '/api/sessions')).find(s => s.name === 'tab-abc');
  assert.ok(row, 'session missing');
  assert.equal(row.title, 'snap');
  assert.equal(row.name, 'tab-abc');
});

test('a title is bounded and stripped of control characters', async t => {
  const h = await hostWith(t, '  evil\u0000\u0007 name  ' + 'x'.repeat(300));
  const row = (await h.json('GET', '/api/sessions')).find(s => s.name === 'tab-abc');
  assert.ok(row.title.length <= 120, `title not capped: ${row.title.length}`);
  assert.doesNotMatch(row.title, /[\u0000-\u001f\u007f]/);
});

test('the page labels the tab with its title but connects by session name', async t => {
  let browser;
  try { browser = await launchBrowser(); } catch (e) { t.skip('Chromium unavailable: ' + (e && e.message)); return; }
  t.after(() => browser.close());
  const h = new RelayHarness();
  h.fixedPort = await freePort();
  h.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${h.fixedPort}`;
  await h.start(); t.after(() => h.stop());
  const host = new FakeHost(h.port); await host.connect(); t.after(() => host.close());
  host.sendHello([session({ title: 'snap' })]);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.goto(`http://127.0.0.1:${h.fixedPort}/?s=tab-abc`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => (window._sessions || []).some(s => s.name === 'tab-abc'));
  await page.evaluate(() => connect('tab-abc'));
  const diag = await page.evaluate(() => ({
    sessions: (window._sessions || []).map(s => ({ name: s.name, title: s.title })),
    tabs: Array.from(document.querySelectorAll('.tab .nm')).map(n => n.textContent.trim()).slice(0, 6),
  }));
  const label = await waitFor(() => page.evaluate(() => {
    const chip = Array.from(document.querySelectorAll('.tab .nm')).find(n => n.textContent.includes('snap'));
    return chip ? chip.textContent.trim() : null;
  }), 'tab labelled with the title: ' + JSON.stringify(diag));
  assert.match(label, /^snap/);
  assert.equal(await page.evaluate(() => current), 'tab-abc',
    'the identity the page opened must stay the session name');
});
