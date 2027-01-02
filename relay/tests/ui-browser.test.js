const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');

const {
  RelayHarness,
  REPO,
  freePort,
  launchBrowser,
  waitFor,
} = require('./harness');

const TEST_TIMEOUT_MS = 8000;
const SESSION_NAME = 'ui-browser-test';
const INSTALL_COMMANDS = [
  'npm install --save-dev playwright --package-lock=false',
  'npx playwright install chromium',
].join('\n');
const MOBILE_CONTEXT = {
  viewport: { width: 390, height: 700 },
  screen: { width: 390, height: 700 },
  isMobile: true,
  hasTouch: true,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
};

let browser = null;
let browserError = null;

test.before(async () => {
  try {
    browser = await launchBrowser();
  } catch (error) {
    browserError = error;
    console.warn(
      `Chromium unavailable; skipping browser UI tests.\nInstall with:\n${INSTALL_COMMANDS}\nReason: ${error.message}`,
    );
  }
});

test.after(async () => {
  if (browser) await browser.close();
});

function skipWithoutChromium(t) {
  if (browser) return false;
  t.skip(`Chromium unavailable; run these commands first:\n${INSTALL_COMMANDS}\n${browserError && browserError.message}`);
  return true;
}

async function waitForQuiet(readValue, label, quietMs = 250, timeoutMs = TEST_TIMEOUT_MS) {
  let previous = Symbol('unset');
  let changedAt = Date.now();
  // await: readers may be async (page.evaluate), and an unawaited Promise is never === the last
  // one, so the value would look like it is changing forever and never settle.
  return await waitFor(async () => {
    const current = await readValue();
    if (current !== previous) {
      previous = current;
      changedAt = Date.now();
    }
    return Date.now() - changedAt >= quietMs;
  }, label, timeoutMs);
}

async function startBrowserRelay(harness) {
  // The real browser sends its page origin on the websocket handshake. The stock helper starts
  // before it knows the free port, so this preserves its lifecycle with a port-specific allowlist.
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
      MUX_TEST_PERSIST_FAULT_FILE: path.join(harness.tmp, '.persist-fault.json'),
      MUX_HOST_SB_WAIT_MS: '40',
      MUX_COMMAND_LEASE_MS: '1000',
      HLAUTH_BASE: 'http://127.0.0.1:1',
      ...harness.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  harness.stdout = '';
  harness.stderr = '';
  harness.proc.stdout.on('data', data => { harness.stdout += data.toString(); });
  harness.proc.stderr.on('data', data => { harness.stderr += data.toString(); });
  await waitFor(
    () => harness.stdout.includes(`multiplex-app on 127.0.0.1:${harness.port}`),
    'browser relay start',
    // Cold server boot on the shared dev box has been measured above 13s under load; the product
    // banner is the same, only the harness deadline was too tight and reported it as a product fail.
    20000,
  );
}

async function withBrowserRelay(session, callback) {
  const harness = new RelayHarness();
  let host = null;
  let context = null;
  try {
    // Keep the public RelayHarness shape used by the existing suite while injecting the dynamic
    // browser-origin setup before its real process is spawned.
    harness.start = () => startBrowserRelay(harness);
    await harness.start();
    host = await harness.connectHost([session]);
    context = await browser.newContext(MOBILE_CONTEXT);
    context.setDefaultTimeout(TEST_TIMEOUT_MS);
    context.setDefaultNavigationTimeout(TEST_TIMEOUT_MS);
    const page = await context.newPage();
    await callback({ harness, host, page });
  } finally {
    if (context) await context.close();
    if (host) host.close();
    await harness.stop();
  }
}

test('hosted kill browser retains confirmed identity when the name is replaced', async t => {
  if (skipWithoutChromium(t)) return;
  const session = { name: 'kill-browser', alive: true, shellOnly: true, sessionId: '', generationId: 'original-generation' };
  await withBrowserRelay(session, async ({ harness, host, page }) => {
    await page.goto(`http://127.0.0.1:${harness.port}/`);
    await page.getByRole('button', { name: 'Sessions', exact: true }).click();
    await page.getByRole('button', { name: 'Actions for kill-browser', exact: true }).click();
    const dialog = page.waitForEvent('dialog');
    const click = page.locator('#menu [data-a="kill"]').click();
    click.catch(() => {});
    const confirmation = await dialog;
    const replacement = { ...session, generationId: 'replacement-generation' };
    host.sendSessions([replacement]);
    await waitFor(async () => (await harness.json('GET', '/api/sessions'))[0]?.generationId === replacement.generationId, 'replacement projection');
    const request = page.waitForRequest(r => r.method() === 'DELETE');
    await confirmation.accept();
    await click;
    const sent = await request;
    assert.equal(sent.postDataJSON().generationId, session.generationId);
    assert.equal(sent.postDataJSON().sessionId, '');
    const response = await sent.response();
    assert.equal(response.status(), 409);
    assert.equal(host.messages.filter(m => m.t === 'kill').length, 0);
    assert.equal((await harness.json('GET', '/api/sessions'))[0].generationId, replacement.generationId);
  });
});

test('bulk hosted deletion retains history and sends each snapshot generation', async t => {
  if (skipWithoutChromium(t)) return;
  await withBrowserRelay({ name: 'bulk-one', alive: true, shellOnly: true, generationId: 'bulk-generation' }, async ({ harness, page }) => {
    const deletions = [], commands = [];
    let projectsRead = false;
    page.on('response', response => { if (response.url().endsWith('/api/projects')) projectsRead = true; });
    await page.route('**/api/projects', route => route.fulfill({ json: { appLive: true, collections: [], decks: [] } }));
    await page.route('**/api/sessions/bulk-one', route => {
      deletions.push(route.request().postDataJSON());
      return route.fulfill({ status: 409, json: { error: 'replacement preserved' } });
    });
    await page.route('**/api/app-commands', route => {
      commands.push(route.request().postDataJSON());
      return route.fulfill({ json: { id: 'must-not-clear' } });
    });
    await page.goto(`http://127.0.0.1:${harness.port}/`);
    await page.getByRole('button', { name: 'Sessions', exact: true }).click();
    await waitFor(() => projectsRead, 'live projection read');
    await page.locator('#managebtn').click();
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#killalltabs').click();
    await page.waitForFunction(() => document.querySelector('#statustext').textContent.includes('1 failed'));
    assert.equal(deletions.length, 1);
    assert.equal(deletions[0].generationId, 'bulk-generation');
    assert.equal(deletions[0].sessionId, '');
    assert.equal(commands.some(c => c.type === 'cleartabhistory'), false);
    assert.equal((await harness.json('GET', '/api/sessions')).length, 1);
  });
});

test('Projects reclaim cleans up a local agent through one revision-fenced intent', async t => {
  if (skipWithoutChromium(t)) return;
  // A plain local agent: no mux session hosts it. The old running-list control only offered a "kill"
  // that the PC bridge always refuses, so a local agent could never be stopped from the web.
  await withBrowserRelay({ name: 'projects-reclaim-host', alive: true, shellOnly: true }, async ({ harness, page }) => {
    const requests = [];
    let done = false;
    await page.route('**/api/projects', route => route.fulfill({ json: {
      appLive: true, bridgeLive: true, live: true, runningVerified: true, collections: [], decks: [],
      runningSessions: [{ pid: 321, tool: 'claude', sessionId: 'local-exact', title: 'Local exact', parent: 'fixture' }],
    } }));
    await page.route('**/pc/api/discovery/chats?*', route => route.fulfill({ json: {
      rows: [{ id: 'local-exact', tool: 'claude', revision: 'local-revision' }],
    } }));
    await page.route('**/api/app-commands', route => {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ json: { id: 'projects-reclaim-command' } });
    });
    await page.route('**/api/app-commands/projects-reclaim-command', route => done
      ? route.fulfill({ json: { status: 'done', detail: 'cleanup verified' } })
      : route.abort('failed'));
    page.on('dialog', dialog => dialog.accept());
    await page.goto(`http://127.0.0.1:${harness.port}/projects.html`);
    await page.locator('#runpill').click();
    const firstClick = page.locator('.runrow').getByRole('button', { name: 'Reclaim', exact: true }).click();
    firstClick.catch(() => {});
    await waitFor(() => requests.length === 1, 'Projects reclaim request');
    assert.equal(requests[0].type, 'reclaim');
    assert.equal(requests[0].confirmed, true);
    assert.equal(requests[0].sessionId, 'local-exact');
    assert.equal(requests[0].tool, 'claude');
    assert.equal(requests[0].expectedRevision, 'local-revision');
    const first = requests[0];
    // An unconfirmed outcome is not success: the row survives and the intent is retained, not replaced.
    await waitFor(() => page.evaluate(() => localStorage.length > 0), 'Projects retained reclaim intent');
    await page.reload();
    await page.locator('#runpill').click();
    done = true;
    await page.locator('.runrow').getByRole('button', { name: 'Reclaim', exact: true }).click();
    await waitFor(() => requests.length === 2, 'Projects reclaim reconciliation');
    assert.deepEqual(requests[1], first, 'the retained intent is replayed verbatim');
    await page.locator('.runrow').waitFor({ state: 'detached' });
  });
});

test('Projects reclaim refuses a running agent with no authoritative archived chat', async t => {
  if (skipWithoutChromium(t)) return;
  await withBrowserRelay({ name: 'projects-unarchived-host', alive: true, shellOnly: true }, async ({ harness, page }) => {
    const requests = [];
    const dialogs = [];
    await page.route('**/api/projects', route => route.fulfill({ json: {
      appLive: true, bridgeLive: true, live: true, runningVerified: true, collections: [], decks: [],
      runningSessions: [{ pid: 654, tool: 'codex', sessionId: 'unarchived-exact', title: 'Unarchived', parent: 'fixture' }],
    } }));
    await page.route('**/pc/api/discovery/chats?*', route => route.fulfill({ json: { rows: [] } }));
    await page.route('**/api/app-commands', route => {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ json: { id: 'should-not-happen' } });
    });
    page.on('dialog', dialog => { dialogs.push(dialog.message()); dialog.accept(); });
    await page.goto(`http://127.0.0.1:${harness.port}/projects.html`);
    await page.locator('#runpill').click();
    await page.locator('.runrow').getByRole('button', { name: 'Reclaim', exact: true }).click();
    await waitFor(() => dialogs.some(m => m.includes('no authoritative archived chat')), 'Projects reclaim refusal');
    assert.equal(requests.length, 0, 'an unarchived agent must not enqueue a cleanup command');
  });
});

test('Projects native rename preserves original revision and intent after reload', async t => {
  if (skipWithoutChromium(t)) return;
  await withBrowserRelay({ name: 'projects-native', alive: true, shellOnly: true }, async ({ harness, page }) => {
    let revision = 'native-original-revision', done = false;
    const requests = [];
    await page.route('**/api/projects', route => route.fulfill({ json: {
      appLive: true, bridgeLive: true, live: true, runningVerified: true, collections: [], decks: [],
      runningSessions: [{ pid: 123, tool: 'claude', sessionId: 'native-exact', title: 'Native exact', parent: 'fixture' }],
    } }));
    await page.route('**/pc/api/discovery/chats?*', route => route.fulfill({ json: { rows: [{ id: 'native-exact', tool: 'claude', revision }] } }));
    await page.route('**/api/app-commands', route => {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ json: { id: 'projects-native-command' } });
    });
    await page.route('**/api/app-commands/projects-native-command', route => done
      ? route.fulfill({ json: { status: 'done' } }) : route.abort('failed'));
    await page.goto(`http://127.0.0.1:${harness.port}/projects.html`);
    await page.locator('#runpill').click();
    await page.getByRole('button', { name: 'Rename native name' }).click();
    await page.locator('.reninput').fill('Durable native title');
    await page.locator('.rensave').click();
    await waitFor(() => requests.length === 1, 'Projects native first request');
    assert.equal(requests[0].expectedRevision, revision);
    const first = requests[0];
    revision = 'native-newer-revision';
    await page.reload();
    await page.locator('#runpill').click();
    await page.getByRole('button', { name: 'Rename native name' }).click();
    assert.equal(await page.locator('.reninput').inputValue(), 'Durable native title');
    await page.locator('.reninput').fill('Do not replace unknown intent');
    await page.locator('.rensave').click();
    await page.waitForFunction(() => document.querySelector('.renstat').textContent.includes('earlier native rename is unconfirmed'));
    assert.equal(requests.length, 1, 'a different title cannot replace the pending operation');
    await page.locator('.reninput').fill('Durable native title');
    done = true;
    await page.locator('.rensave').click();
    await waitFor(() => requests.length === 2, 'Projects native replay');
    assert.deepEqual(requests[1], first);
    await page.locator('.renedit').waitFor({ state: 'detached' });
  });
});

test('Projects empty unverified running snapshot is unknown rather than no agents', async t => {
  if (skipWithoutChromium(t)) return;
  await withBrowserRelay({ name: 'running-unknown', alive: true, shellOnly: true }, async ({ harness, page }) => {
    await page.route('**/api/projects', route => route.fulfill({ json: {
      bridgeLive: true, live: true, runningVerified: false, runningVerificationDetail: 'fixture scan unavailable',
      collections: [], decks: [], runningSessions: [],
    } }));
    await page.goto(`http://127.0.0.1:${harness.port}/projects.html`);
    await page.locator('#runpill').click();
    assert.match(await page.locator('#viewDetail').innerText(), /Cannot determine whether agents are running/);
    assert.doesNotMatch(await page.locator('#viewDetail').innerText(), /No agents running|0 agents/);
  });
});

test('Projects open running view marks a later failed scan without discarding last-known rows', async t => {
  if (skipWithoutChromium(t)) return;
  await withBrowserRelay({ name: 'running-transition', alive: true, shellOnly: true }, async ({ harness, page }) => {
    let verified = true;
    await page.route('**/api/projects', route => route.fulfill({ json: {
      bridgeLive: true, live: true, runningVerified: verified,
      runningVerificationDetail: verified ? '' : 'fixture subsequent scan failed',
      collections: [], decks: [],
      runningSessions: [{ pid: 456, tool: 'claude', sessionId: '', identityStatus: 'unresolved', parent: 'fixture' }],
    } }));
    await page.goto(`http://127.0.0.1:${harness.port}/projects.html`);
    await page.locator('#runpill').click();
    assert.equal(await page.locator('.runrow').count(), 1);
    assert.equal(await page.getByRole('button', { name: 'Rename native name' }).isDisabled(), true);
    verified = false;
    await page.waitForResponse(async response => response.url().endsWith('/api/projects') && (await response.json()).runningVerified === false, { timeout: 20000 });
    await page.waitForFunction(() => document.querySelector('#viewDetail').textContent.includes('fixture subsequent scan failed'));
    assert.equal(await page.locator('.runrow').count(), 1, 'last-known unidentified process must remain visible');
    assert.doesNotMatch(await page.locator('#viewDetail').innerText(), /Live claude\/codex agents/);
  });
});

async function withSessionPage(options, callback) {
  const session = {
    name: SESSION_NAME,
    alive: true,
    created: Date.now(),
    cols: options.cols || 80,
    rows: options.rows || 24,
    localViewers: options.localViewers || 0,
    hasCommand: false,
    shellOnly: true,
    ready: true,
  };
  await withBrowserRelay(session, async resources => {
    const { harness, host, page } = resources;
    // Count the viewport reports the CLIENT sends. The storm this suite exists to catch lives here,
    // client -> relay, and never reaches the host: the relay only forwards a `resize` when the
    // NEGOTIATED grid changes, and a scroll does not change cols/rows, so counting host frames
    // reports zero whether the bug is present or not.
    await page.addInitScript(() => {
      window.__vReports = 0;
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        try { if (typeof data === 'string' && data[0] === 'v') window.__vReports += 1; } catch (e) {}
        return send.call(this, data);
      };
    });
    await page.goto(`http://127.0.0.1:${harness.port}/?s=${SESSION_NAME}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.locator('#term').waitFor({ state: 'visible' });
    await waitFor(
      () => host.messages.some(message => message.t === 'sb' && message.s === SESSION_NAME),
      'terminal scrollback request',
      TEST_TIMEOUT_MS,
    );
    host.sendScrollback(SESSION_NAME, 'browser harness output\n');
    await waitFor(async () => {
      const text = await page.locator('#status').innerText();
      return text.includes(SESSION_NAME) && text.includes('live') ? true : null;
    }, 'live terminal status', TEST_TIMEOUT_MS);
    await callback(resources);
  });
}

test('native rename retries its original durable request after reload and revision change', async t => {
  if (skipWithoutChromium(t)) return;
  await withBrowserRelay({ name: SESSION_NAME, alive: true, shellOnly: true, ready: true }, async ({ harness, page }) => {
    let revision = 'original-revision';
    let confirmed = false;
    const requests = [];
    await page.route('**/pc/api/discovery/chats?*', route => route.fulfill({
      json: { rows: [{ id: 'rename-chat', tool: 'claude', revision }], total: 1 },
    }));
    await page.route('**/api/app-commands', route => {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ json: { id: 'rename-receipt' } });
    });
    await page.route('**/api/app-commands/rename-receipt', route => confirmed
      ? route.fulfill({ json: { status: 'done', detail: 'native rename reconciled' } })
      : route.abort('failed'));
    await page.goto(`http://127.0.0.1:${harness.port}/`);
    const open = () => page.evaluate(() => openRenameDialog({
      name: 'unchanged-tab', sessionId: 'rename-chat', tool: 'claude', nativeTitle: 'Original title',
    }));
    await open();
    await page.locator('#renamenative').fill('Desired title');
    await page.locator('#dorename').click();
    await waitFor(() => requests.length === 1, 'first native request', TEST_TIMEOUT_MS);
    const first = requests[0];
    // Reload while PC completion is unavailable; subsequent discovery has a different revision.
    revision = 'later-revision';
    await page.reload();
    confirmed = true;
    await open();
    assert.equal(await page.locator('#renamenative').inputValue(), 'Desired title', 'reopen restores pending title');
    await page.locator('#renamenative').fill('Different title');
    await page.locator('#dorename').click();
    await waitFor(async () => (await page.locator('#renamestatus').innerText()).includes('earlier native rename is unconfirmed'), 'replacement intent refusal', TEST_TIMEOUT_MS);
    assert.equal(requests.length, 1, 'unresolved rename cannot be replaced by a new payload');
    await page.locator('#renamenative').fill('Desired title');
    await page.locator('#dorename').click();
    await waitFor(() => requests.length === 2, 'replayed native request', TEST_TIMEOUT_MS);
    assert.deepEqual(requests[1], first, 'queue admission must not discard the original intent or revision');
    await page.waitForFunction(() => !document.querySelector('#renamedlg').open);
    assert.equal(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('mux.native-rename.v1:')).length), 0, 'terminal success clears the pending workflow');
  });
});

// SCOPE, measured rather than assumed: this does NOT reproduce the production freeze. That bug
// needed a real mobile visual viewport whose offsetTop shifts under the keyboard, and headless
// chromium reports offsetTop 0 and never shifts, so the document never grows and the loop never
// starts — verified by restoring the exact regression (marginTop write + a visualViewport 'scroll'
// listener) and watching this test stay green. The guard for THAT regression is the source-level
// assertion in mobile-input.test.js, which does go red. What this test genuinely covers is the
// adjacent guarantee: ordinary scrolling must not push viewport reports at the server.
test('mobile page scrolling does not resize the terminal in a report storm', async t => {
  if (skipWithoutChromium(t)) return;

  await withSessionPage({}, async ({ host, page }) => {
    await waitFor(
      () => host.messages.some(message => message.t === 'resize'),
      'initial terminal size report',
      TEST_TIMEOUT_MS,
    );
    await waitForQuiet(
      () => host.messages.filter(message => message.t === 'resize').length,
      'initial terminal size reports settle',
    );
    host.messages.length = 0;
    await page.evaluate(() => { window.__vReports = 0; });

    await page.mouse.move(8, 8);
    for (let i = 0; i < 8; i += 1) await page.mouse.wheel(0, 160);
    await page.evaluate(() => {
      window.scrollTo(0, 1);
      if (window.visualViewport) {
        for (let i = 0; i < 8; i += 1) {
          window.visualViewport.dispatchEvent(new Event('scroll'));
        }
      }
    });
    await waitForQuiet(
      () => page.evaluate(() => window.__vReports),
      'post-scroll viewport reports settle',
    );

    const vReports = await page.evaluate(() => window.__vReports);
    const resizeReports = host.messages.filter(message => message.t === 'resize');
    // Scrolling changes nothing about the grid, so a correct client re-measures at most once and
    // reports nothing. The freeze was this number climbing with every scroll event, each one
    // re-measuring and pushing the PTY to resize.
    assert.ok(
      vReports <= 1,
      `The terminal stays responsive while the page is scrolled: scrolling sent ${vReports} viewport reports to the server (a resize storm is what froze the terminal mid-keystroke).`,
    );
    assert.ok(
      resizeReports.length <= 1,
      `The PTY is not resized by scrolling: expected at most one host resize, got ${resizeReports.length}.`,
    );
  });
});

test('the first keybar tap sends a key and keeps the terminal focused', async t => {
  if (skipWithoutChromium(t)) return;

  await withSessionPage({ localViewers: 1 }, async ({ host, page }) => {
    // T9: the Keys nav item opens the ONE keyboard sheet's Keys section; the core keys are there.
    await page.locator('[data-mobile-view="keys"]').click();
    await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));
    await page.locator('[data-sheet="keys"]').click();
    await page.waitForFunction(() => document.getElementById('actionsheet').dataset.section === 'keys');
    const enterButton = page.locator('#actionsheet .shpanel.active .key.core', { hasText: /⏎/ }).first();
    await waitFor(
      () => enterButton.isVisible(),
      'visible terminal key sheet',
      TEST_TIMEOUT_MS,
    );

    const terminalInput = page.locator('#term .xterm-helper-textarea');
    await terminalInput.focus();
    assert.equal(
      await page.evaluate(() => {
        const input = document.querySelector('#term .xterm-helper-textarea');
        return document.activeElement === input;
      }),
      true,
      'The terminal input is focused before the keybar tap so the user can continue typing.',
    );

    host.messages.length = 0;
    await enterButton.click();
    const inputFrame = await waitFor(
      () => host.messages.find(message => message.t === 'i' && message.s === SESSION_NAME),
      'first keybar tap action',
      TEST_TIMEOUT_MS,
    );
    assert.equal(
      Buffer.from(inputFrame.d || '', 'base64').toString('utf8'),
      '\r',
      'The first keybar tap sends Enter to the terminal instead of requiring a second tap.',
    );
    assert.equal(
      await page.evaluate(() => {
        const input = document.querySelector('#term .xterm-helper-textarea');
        return document.activeElement === input;
      }),
      true,
      'The terminal keeps focus after the first keybar tap so the next keystroke still reaches it.',
    );
  });
});

test('the horizontal pan affordance moves a terminal wider than the mobile viewport', async t => {
  if (skipWithoutChromium(t)) return;

  await withSessionPage({ cols: 120, rows: 40, localViewers: 1 }, async ({ page }) => {
    const before = await waitFor(async () => {
      const state = await page.evaluate(() => {
        const term = document.querySelector('#term');
        const affordance = document.querySelector('#scrollstate');
        return {
          className: term && term.className,
          scrollLeft: term && term.scrollLeft,
          scrollWidth: term && term.scrollWidth,
          clientWidth: term && term.clientWidth,
          affordanceHidden: !affordance || affordance.hidden,
          affordanceText: affordance ? affordance.textContent : '',
        };
      });
      return state.className.includes('pan')
        && state.scrollWidth > state.clientWidth
        && !state.affordanceHidden
        && state.affordanceText.includes('pan')
        ? state
        : null;
    }, 'horizontal pan affordance', TEST_TIMEOUT_MS);
    assert.ok(
      before.scrollWidth > before.clientWidth,
      'The terminal shows a reachable horizontal pan affordance when shared columns exceed the mobile viewport.',
    );

    const terminal = page.locator('#term');
    const touch = x => ({
      identifier: 1,
      clientX: x,
      clientY: 300,
      pageX: x,
      pageY: 300,
      screenX: x,
      screenY: 300,
    });
    await terminal.dispatchEvent('touchstart', {
      touches: [touch(300)],
      bubbles: true,
      cancelable: true,
    });
    await terminal.dispatchEvent('touchmove', {
      touches: [touch(100)],
      bubbles: true,
      cancelable: true,
    });
    await terminal.dispatchEvent('touchend', {
      touches: [],
      bubbles: true,
      cancelable: true,
    });

    const after = await waitFor(async () => {
      const scrollLeft = await page.locator('#term').evaluate(element => element.scrollLeft);
      return scrollLeft > before.scrollLeft ? scrollLeft : null;
    }, 'horizontal pan movement', TEST_TIMEOUT_MS);
    assert.ok(
      after > before.scrollLeft,
      'Dragging the pan affordance moves the terminal view so the user can reach columns outside the phone viewport.',
    );
  });
});

test('the chats page shows PC archive unavailable when discovery is unreachable and Retry recovers', async t => {
  if (skipWithoutChromium(t)) return;

  await withBrowserRelay({
    name: SESSION_NAME,
    alive: true,
    created: Date.now(),
    cols: 80,
    rows: 24,
    hasCommand: false,
    shellOnly: true,
    ready: true,
  }, async ({ harness, page }) => {
    let reachable = false;
    const pageFixture = {
      query: '', offset: 0, limit: 40, total: 1, hasMore: false,
      coverage: {
        complete: false, indexedFiles: 0, totalFiles: 0,
        message: 'Transcript search index has not started.',
      },
      rows: [{
        id: 'chat-recovered', title: 'Recovered chat', tool: 'claude',
        workspaceLabel: 'fixture', updatedAt: '2026-12-10T00:00:00Z',
        tags: [], phrases: [], userMsgCount: 2, pinned: false,
        resumable: true, muxName: 'chat-recovered',
      }],
    };
    const facetsFixture = { total: 1, tags: [], phrases: [], projects: [] };
    await page.route('**/multiplex/pc/api/discovery/**', route => {
      if (!reachable) return route.abort('failed');
      const url = route.request().url();
      return route.fulfill({ json: url.includes('/facets') ? facetsFixture : pageFixture });
    });
    await page.goto(`http://127.0.0.1:${harness.port}/chats.html`, {
      waitUntil: 'domcontentloaded',
    });
    await waitFor(async () => {
      const status = await page.locator('#status').innerText();
      const state = await page.locator('#state').innerText();
      return status.includes('PC archive unavailable') && state.includes('PC archive unavailable')
        ? true
        : null;
    }, 'PC archive unavailable state', TEST_TIMEOUT_MS);

    const statusText = await page.locator('#status').innerText();
    const state = page.locator('#state');
    assert.equal(
      await state.isVisible(),
      true,
      'The chats page keeps an explicit unavailable state visible instead of leaving the user at a spinner.',
    );
    assert.match(
      statusText,
      /PC archive unavailable/,
      'The chats status tells the user that the PC archive is unavailable.',
    );
    assert.doesNotMatch(
      statusText,
      /Connecting|Loading/,
      'The chats status stops presenting an infinite loading state when the PC archive cannot be reached.',
    );
    assert.equal(
      await page.locator('#connretry').isVisible(),
      true,
      'an unreachable archive must expose a Retry connection control',
    );
    const retryBox = await page.locator('#connretry').boundingBox();
    assert.ok(retryBox && retryBox.x >= 0 && retryBox.x + retryBox.width <= 391, 'Retry connection stays inside the 390px viewport');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true,
      'long archive error text wraps instead of pushing Retry connection off a 390px viewport');

    reachable = true;
    await page.locator('#connretry').click();
    await waitFor(async () => {
      const text = await page.locator('#status').innerText();
      return text.includes('PC archive connected') && await page.locator('#chatlist .chat').count() === 1
        ? true
        : null;
    }, 'PC archive recovered state', TEST_TIMEOUT_MS);
    assert.equal(await page.locator('#connretry').isVisible(), false);
    assert.equal(await page.locator('#state').isVisible(), false);
    const recoveredText = await page.locator('#status').innerText();
    assert.match(await page.locator('#status').getAttribute('class'), /\bonline\b/,
      'a live archive stays online while the transcript index is only partial');
    assert.match(recoveredText, /PC archive connected/);
    assert.match(recoveredText, /1 matching chat/);
    assert.doesNotMatch(recoveredText, /Transcript search index/,
      'the connection badge does not inherit the transcript-index caveat');
    assert.equal(await page.locator('#coverage').isVisible(), true);
    assert.match(await page.locator('#coverage').innerText(), /Transcript search index has not started/);
    assert.equal(await page.locator('#chatlist .chat .resume').count(), 2,
      'the recovered chat keeps its Resume and Resume as Gateway controls');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true,
      'the online status and partial-index caveat fit a 390px viewport without horizontal overflow');
  });
});

test('Projects reports a live PC bridge even when the desktop app is closed', async t => {
  if (skipWithoutChromium(t)) return;
  await withBrowserRelay({ name: 'projects-connection', alive: true, shellOnly: true }, async ({ harness, page }) => {
    // Real relay state: only the always-on bridge pushed its running heartbeat; the desktop app never
    // synced. This is the shape the live PC currently serves (appLive false, bridgeLive true, app stamps 0).
    const pushed = await harness.json('POST', '/api/running', {
      schemaVersion: 3, runningSessions: [], runningVerified: true, host: 'test-pc',
    });
    assert.equal(pushed.ok, true);
    const projection = await harness.json('GET', '/api/projects');
    assert.equal(projection.appLive, false);
    assert.equal(projection.bridgeLive, true);
    assert.equal(projection.syncedAt, 0);
    await page.goto(`http://127.0.0.1:${harness.port}/projects.html`, { waitUntil: 'domcontentloaded' });
    await waitFor(async () => {
      const text = await page.locator('#synctext').innerText();
      return /PC connected/.test(text) && /test-pc/.test(text) && /desktop app closed/.test(text) ? true : null;
    }, 'Projects bridge-live connection state', TEST_TIMEOUT_MS);
    assert.match(await page.locator('#syncbar').getAttribute('class'), /\blive\b/);
    assert.equal(await page.locator('#containerbtn').isEnabled(), true);
    assert.equal(await page.locator('#wscolbtn').isEnabled(), false);
    assert.equal(await page.locator('#retrypill').isVisible(), false);
    assert.doesNotMatch(await page.locator('#synctext').innerText(), /Not synced yet/);
  });
});

test('Projects connection failure is explicit, offline is actionable, and Retry PC recovers in place', async t => {
  if (skipWithoutChromium(t)) return;
  await withBrowserRelay({ name: 'projects-retry', alive: true, shellOnly: true }, async ({ harness, page }) => {
    const phaseReads = { abort: 0, malformed: 0, offline: 0, online: 0 };
    let phase = 'malformed';
    const offline = {
      schemaVersion: 3, decks: [], collections: [], allChats: [],
      host: '', syncedAt: 0, appSyncedAt: 0, runningSyncedAt: 0,
      runningSessions: [], runningVerified: false, runningVerificationDetail: '',
      appLive: false, bridgeLive: false, live: false,
    };
    const online = {
      schemaVersion: 3, decks: [], collections: [], allChats: [],
      host: 'test-pc', syncedAt: 0, appSyncedAt: 0, runningSyncedAt: Date.now(),
      runningSessions: [], runningVerified: true, runningVerificationDetail: '',
      appLive: false, bridgeLive: true, live: true,
    };
    await page.route('**/api/projects', route => {
      phaseReads[phase] += 1;
      if (phase === 'abort') return route.abort('failed');   // explicit transport failure
      if (phase === 'malformed') return route.fulfill({ json: [] });   // HTTP 200 with a non-object payload
      return route.fulfill({ json: phase === 'offline' ? offline : online });
    });
    await page.goto(`http://127.0.0.1:${harness.port}/projects.html`, { waitUntil: 'domcontentloaded' });
    await waitFor(async () => {
      const text = await page.locator('#synctext').innerText();
      return phaseReads.malformed === 1 && /Could not load projects/.test(text)
        && await page.locator('#retrypill').isVisible() && await page.locator('#retrypill').isEnabled() ? true : null;
    }, 'Projects malformed-response state', TEST_TIMEOUT_MS);
    assert.equal(await page.locator('#containerbtn').isEnabled(), false);
    assert.match(await page.locator('#viewList').innerText(), /Projects could not be loaded/, 'a malformed truthy response must not become page data');
    assert.equal(phaseReads.malformed, 1, 'initial load performs one malformed-response projects read');

    phase = 'abort';
    await page.locator('#retrypill').click();
    await waitFor(async () => {
      const text = await page.locator('#synctext').innerText();
      return phaseReads.abort === 1 && /Could not load projects/.test(text)
        && await page.locator('#retrypill').isVisible() && await page.locator('#retrypill').isEnabled() ? true : null;
    }, 'Projects failed-fetch state', TEST_TIMEOUT_MS);
    assert.equal(await page.locator('#containerbtn').isEnabled(), false);
    assert.match(await page.locator('#viewList').innerText(), /Projects could not be loaded/);
    assert.equal(phaseReads.abort, 1, 'Retry performs one aborted projects read');

    phase = 'offline';
    await page.locator('#retrypill').click();
    await waitFor(async () => {
      const text = await page.locator('#synctext').innerText();
      return phaseReads.offline === 1 && /PC offline/.test(text)
        && await page.locator('#retrypill').isVisible() && await page.locator('#retrypill').isEnabled() ? true : null;
    }, 'Projects offline state', TEST_TIMEOUT_MS);
    assert.equal(await page.locator('#containerbtn').isEnabled(), false);
    assert.equal(phaseReads.offline, 1, 'Retry performs one offline projects read');

    phase = 'online';
    await page.locator('#retrypill').click();
    await waitFor(async () => {
      const text = await page.locator('#synctext').innerText();
      return phaseReads.online === 1 && /PC connected/.test(text) && /test-pc/.test(text)
        && !(await page.locator('#retrypill').isVisible()) ? true : null;
    }, 'Projects recovered state', TEST_TIMEOUT_MS);
    assert.equal(await page.locator('#containerbtn').isEnabled(), true);
    assert.equal(await page.locator('#retrypill').isVisible(), false);
    assert.deepEqual(phaseReads, { abort: 1, malformed: 1, offline: 1, online: 1 }, 'each phase reads the current projection once');
  });
});

test('Projects keeps rows on a post-load failure, disables stale actions, and recovers on Retry now', async t => {
  if (skipWithoutChromium(t)) return;
  await withBrowserRelay({ name: 'projects-postload', alive: true, shellOnly: true }, async ({ harness, page }) => {
    let fail = false;
    let reads = 0;
    const healthy = {
      schemaVersion: 3,
      decks: [{ id: 'deck-1', name: 'Deck' }],
      collections: [{ id: 'col-1', name: 'Work', deckId: 'deck-1', chats: [
        { id: 'chat-1', title: 'Recovered chat', tool: 'claude', muxName: 'chat-1', resumable: true },
      ] }],
      allChats: [], host: 'CRACKERBARREL',
      runningSessions: [], runningVerified: true, runningVerificationDetail: '',
      syncedAt: Date.now(), appSyncedAt: Date.now(), runningSyncedAt: Date.now(),
      appLive: true, bridgeLive: true, live: true,
    };
    await page.route('**/api/projects', route => {
      reads += 1;
      if (fail) return route.abort('failed');
      return route.fulfill({ json: { ...healthy, syncedAt: Date.now(), appSyncedAt: Date.now(), runningSyncedAt: Date.now() } });
    });
    await page.goto(`http://127.0.0.1:${harness.port}/projects.html`, { waitUntil: 'domcontentloaded' });
    await waitFor(async () => {
      const text = await page.locator('#synctext').innerText();
      return /PC connected/.test(text) && await page.locator('#viewList .crow').count() === 1 ? true : null;
    }, 'Projects healthy initial load', TEST_TIMEOUT_MS);
    assert.equal(await page.locator('#containerbtn').isEnabled(), true);
    assert.equal(await page.locator('#wscolbtn').isEnabled(), true);

    fail = true;
    await page.evaluate(() => load());
    await waitFor(async () => (await page.locator('#synctext').innerText()).includes('Could not load projects'), 'Projects post-load failure state', TEST_TIMEOUT_MS);
    assert.equal(await page.locator('#viewList .crow').count(), 1, 'last rows stay visible while the read is failing');
    assert.equal(await page.locator('#containerbtn').isEnabled(), false, 'stale container actions are disabled');
    assert.equal(await page.locator('#wscolbtn').isEnabled(), false, 'stale workspace actions are disabled');
    assert.equal(await page.evaluate(() => bridgeLive()), false, 'row actions cannot trust the stale snapshot');
    const retry = page.locator('#retrypill');
    assert.equal(await retry.isVisible(), true);
    const box = await retry.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 391, 'Retry now stays inside the 390px viewport');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true,
      'the wrapped Projects syncbar does not overflow a 390px viewport');

    fail = false;
    await retry.click();
    await waitFor(async () => {
      const text = await page.locator('#synctext').innerText();
      return /PC connected/.test(text) && /CRACKERBARREL/.test(text) ? true : null;
    }, 'Projects post-load recovery', TEST_TIMEOUT_MS);
    assert.equal(await page.locator('#viewList .crow').count(), 1);
    assert.equal(await page.locator('#containerbtn').isEnabled(), true);
    assert.equal(await page.locator('#wscolbtn').isEnabled(), true);
    assert.equal(await page.locator('#retrypill').isVisible(), false);
    assert.ok(reads >= 2);
  });
});

test('Chats opens sessions for Resume and Resume as Gateway and copies the Gateway command', async t => {
  if (skipWithoutChromium(t)) return;
  await withBrowserRelay({ name: 'chats-actions', alive: true, shellOnly: true }, async ({ harness, page }) => {
    const commands = [];
    const copies = [];
    const pageFixture = {
      query: '', offset: 0, limit: 40, total: 2, hasMore: false,
      rows: [
        { id: 'chat-claude', title: 'Gateway chat', tool: 'claude', workspaceLabel: 'fixture', updatedAt: '2026-12-10T00:00:00Z', tags: [], phrases: [], userMsgCount: 1, pinned: false, resumable: true, muxName: 'chat-claude' },
        { id: 'chat-codex', title: 'Codex chat', tool: 'codex', workspaceLabel: 'fixture', updatedAt: '2026-12-10T00:00:00Z', tags: [], phrases: [], userMsgCount: 1, pinned: false, resumable: true, muxName: 'chat-codex' },
      ],
    };
    const facetsFixture = { total: 2, tags: [], phrases: [], projects: [] };
    await page.addInitScript(() => {
      window.__opened = [];
      window.__copied = [];
      window.open = (url, target) => { window.__opened.push({ url: String(url), target: String(target || '') }); return { closed: false, focus() {} }; };
      try {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async value => { window.__copied.push(String(value)); } },
        });
      } catch (error) {}
    });
    await page.route('**/multiplex/pc/api/discovery/**', route => {
      const url = route.request().url();
      if (url.includes('/copy')) {
        const body = route.request().postDataJSON();
        copies.push(body);
        return route.fulfill({ json: { sessionId: body.sessionId, tool: body.tool, mode: body.mode, payload: 'claude --resume exact-gateway-command' } });
      }
      return route.fulfill({ json: url.includes('/facets') ? facetsFixture : pageFixture });
    });
    await page.route('**/api/projects', route => route.fulfill({ json: { appLive: false, bridgeLive: true, live: true, collections: [], decks: [], allChats: [] } }));
    await page.route('**/api/sessions', route => route.fulfill({ json: [] }));
    await page.route('**/api/app-commands', route => {
      const body = route.request().postDataJSON();
      commands.push(body);
      return route.fulfill({ json: { id: 'cmd-' + commands.length, intentId: body.intentId, fingerprint: 'a'.repeat(64), status: 'pending' } });
    });
    await page.route('**/api/app-commands/by-intent/*', route => {
      const url = new URL(route.request().url());
      const intentId = decodeURIComponent(url.pathname.split('/').pop());
      return route.fulfill({ json: { id: 'cmd-done', intentId, fingerprint: 'a'.repeat(64), status: 'done', detail: 'mux session started' } });
    });

    await page.goto(`http://127.0.0.1:${harness.port}/chats.html`, { waitUntil: 'domcontentloaded' });
    await page.locator('#chatlist .chat').first().waitFor();
    const claudeRow = page.locator('.chat[data-chat-id="chat-claude"]');
    const codexRow = page.locator('.chat[data-chat-id="chat-codex"]');

    await claudeRow.getByRole('button', { name: 'Resume as Gateway', exact: true }).click();
    await waitFor(async () => (await page.evaluate(() => window.__opened.length)) === 1, 'Gateway resume navigation', TEST_TIMEOUT_MS);
    assert.deepEqual(commands[0].type, 'startmux');
    assert.equal(commands[0].sessionId, 'chat-claude');
    assert.equal(commands[0].tool, 'claude');
    assert.equal(commands[0].launchMode, 'gateway');
    assert.deepEqual(await page.evaluate(() => window.__opened[0]), { url: './?s=chat-claude', target: '_blank' });
    assert.match(await claudeRow.locator('.rowstatus').innerText(), /Resumed as chat-claude/);

    await codexRow.getByRole('button', { name: 'Resume', exact: true }).click();
    await waitFor(async () => (await page.evaluate(() => window.__opened.length)) === 2, 'native resume navigation', TEST_TIMEOUT_MS);
    assert.equal(commands[1].type, 'startmux');
    assert.equal(commands[1].sessionId, 'chat-codex');
    assert.equal(commands[1].tool, 'codex');
    assert.equal(Object.hasOwn(commands[1], 'launchMode'), false);
    assert.deepEqual(await page.evaluate(() => window.__opened[1]), { url: './?s=chat-codex', target: '_blank' });

    await claudeRow.locator('details summary').click();
    await claudeRow.getByRole('button', { name: 'Copy Gateway command', exact: true }).click();
    await waitFor(async () => (await page.evaluate(() => window.__copied.length)) === 1, 'Gateway command copy', TEST_TIMEOUT_MS);
    assert.equal(copies.length, 1);
    assert.equal(copies[0].sessionId, 'chat-claude');
    assert.equal(copies[0].tool, 'claude');
    assert.equal(copies[0].mode, 'command');
    assert.equal(copies[0].launchMode, 'gateway');
    assert.deepEqual(await page.evaluate(() => window.__copied[0]), 'claude --resume exact-gateway-command');
    assert.match(await claudeRow.locator('.rowstatus').innerText(), /Copied Gateway command/);
  });
});
