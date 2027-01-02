'use strict';
// HAR-64 viewer half: the leaf-handoff pill and the dedicated Keys release tap, driven through the real
// relay on the shipped page. The pill must be readable on a phone and a desktop without stealing a tap
// (pointer-events:none) or resizing the terminal; it clears when the map clears; and the Keys-sheet
// release control sends ONLY Ctrl-\ (0x1c), never the Esc byte (HAR-54's separate path).
const assert = require('node:assert/strict');
const { test } = require('node:test');

const { RelayHarness, freePort, launchBrowser, waitFor, sleep } = require('./harness');

const SESSION = 'handoff-ui';
const TEST_TIMEOUT_MS = 30000;
let browser = null;
let browserError = null;

test.before(async () => {
  try { browser = await launchBrowser(); } catch (error) { browserError = error; }
});
test.after(async () => { if (browser) await browser.close(); });

function skipWithoutChromium(t) {
  if (browser) return false;
  t.skip(`Chromium unavailable; ${browserError && browserError.message}`);
  return true;
}

function makeSequence(frame) {
  const body = Buffer.from(JSON.stringify(frame), 'utf8').toString('base64url');
  return Buffer.concat([Buffer.from('\x1b]21338;', 'latin1'), Buffer.from(body, 'latin1'), Buffer.from('\x1b\\', 'latin1')]);
}

async function withPage(t, contextOptions, callback, sessionRow = {}) {
  const harness = new RelayHarness();
  harness.fixedPort = await freePort();
  harness.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${harness.fixedPort}`;
  await harness.start();
  const host = await harness.connectHost([{
    name: SESSION, alive: true, created: Date.now(), cols: 80, rows: 30, owner: 'muxtee',
    gridOwner: 'local', hasCommand: false, shellOnly: true, ready: true,
    ...sessionRow,
  }]);
  const context = await browser.newContext({ ...contextOptions });
  context.setDefaultTimeout(TEST_TIMEOUT_MS);
  context.setDefaultNavigationTimeout(TEST_TIMEOUT_MS);
  t.after(async () => {
    await context.close();
    host.close();
    await harness.stop();
  });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${harness.port}/?s=${SESSION}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window._sessions && window._sessions.length > 0);
  await page.evaluate(n => connect(n), SESSION);
  await page.waitForFunction(() => !!document.querySelector('#term .xterm'));
  await sleep(300);
  return callback({ harness, host, page });
}

const pillState = page => page.evaluate(() => {
  const el = document.querySelector('#handoff');
  if (!el) return { exists: false, visible: false, text: '' };
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2));
  const cs = getComputedStyle(el);
  return {
    exists: true,
    visible: !el.hidden && cs.display !== 'none' && r.width > 0 && r.height > 0,
    text: (el.textContent || '').trim(),
    rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
    pointerEvents: cs.pointerEvents,
    hitIsPill: !!(hit && (hit === el || el.contains(hit))),
    vw: window.innerWidth,
    vh: window.innerHeight,
  };
});

const waitPillText = (page, text) => page.waitForFunction(expected => {
  const el = document.querySelector('#handoff');
  return !!(el && !el.hidden && (el.textContent || '').trim() === expected);
}, text);

const waitPillHidden = page => page.waitForFunction(() => {
  const el = document.querySelector('#handoff');
  return !!(el && el.hidden);
});

const inputSince = (host, mark) => host.messages.slice(mark)
  .filter(m => m.t === 'i')
  .map(m => Buffer.from(String(m.d || ''), 'base64').toString('latin1'));

test('mobile: the pill names the leaf, wraps inside 360px, never steals a tap, and clears', async t => {
  if (skipWithoutChromium(t)) return;
  await withPage(t, {
    viewport: { width: 360, height: 740 }, screen: { width: 360, height: 740 },
    isMobile: true, hasTouch: true, deviceScaleFactor: 2,
  }, async ({ host, page }) => {
    assert.equal((await pillState(page)).visible, false, 'no pill before a handoff notice');

    const frame = (gen, handoff) => ({
      v: 1, gen, cols: 80, rows: 30, els: [], ...(handoff ? { handoff } : {}),
    });

    host.sendOutput(SESSION, makeSequence(frame(1, { active: true, label: '#5 probe', releaseKey: 'Ctrl-\\' })).toString('latin1'));
    await waitPillText(page, 'Leaf #5 probe owns terminal \u2014 Ctrl-\\ to return');
    const labelled = await pillState(page);
    assert.equal(labelled.visible, true);
    assert.ok(labelled.rect.left >= -0.5 && labelled.rect.right <= labelled.vw + 0.5,
      `pill must fit the phone width: ${JSON.stringify(labelled.rect)}`);
    assert.ok(labelled.rect.height > 0 && labelled.rect.height <= 64, `pill must stay compact: ${labelled.rect.height}`);
    assert.equal(labelled.pointerEvents, 'none', 'pill must never intercept terminal taps');
    assert.equal(labelled.hitIsPill, false, 'a tap at the pill centre lands on the terminal, not the pill');

    // Without a label the generic wording is used.
    host.sendOutput(SESSION, makeSequence(frame(2, { active: true, releaseKey: 'Ctrl-\\' })).toString('latin1'));
    await waitPillText(page, 'Leaf owns terminal \u2014 Ctrl-\\ to return');

    // A plain map (field omitted) clears it.
    host.sendOutput(SESSION, makeSequence(frame(3)).toString('latin1'));
    await waitPillHidden(page);
    assert.equal((await pillState(page)).text, '', 'cleared pill carries no stale text');

    // A hostile label is rendered as text, never as markup.
    host.sendOutput(SESSION, makeSequence(frame(4, {
      active: true, label: '<img src=x onerror="window.__handoffXss=1">', releaseKey: 'Ctrl-\\',
    })).toString('latin1'));
    await page.waitForFunction(() => {
      const el = document.querySelector('#handoff');
      return !!(el && !el.hidden && (el.textContent || '').includes('<img'));
    });
    const injected = await page.evaluate(() => ({
      imgs: document.querySelectorAll('#handoff img').length,
      fired: !!window.__handoffXss,
    }));
    assert.equal(injected.imgs, 0, 'label must be textContent, never innerHTML');
    assert.equal(injected.fired, false, 'label must not execute script');
  });
});

test('mobile 120-col tab: the wide-tab notice never overlays or dims the handoff pill', async t => {
  if (skipWithoutChromium(t)) return;
  await withPage(t, {
    viewport: { width: 360, height: 740 }, screen: { width: 360, height: 740 },
    isMobile: true, hasTouch: true, deviceScaleFactor: 2,
  }, async ({ host, page }) => {
    // The 14 Pro bug: a wide PC tab on a phone opens with #narrowgrid overlaying the top of #term. Before
    // the HAR-65 offset the pill was painted behind that opaque notice (a11y still found it, visibly dim).
    await page.waitForFunction(() => {
      const el = document.querySelector('#narrowgrid');
      return !!(el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0);
    });
    const noticeText = await page.evaluate(() => (document.querySelector('#narrowgrid .msg') || {}).textContent || '');
    assert.match(noticeText, /120 columns wide/, `wide-tab notice should describe the 120-col grid: ${noticeText}`);

    const frame = (gen, handoff) => makeSequence({
      v: 1, gen, cols: 120, rows: 30, els: [], ...(handoff ? { handoff } : {}),
    }).toString('latin1');
    host.sendOutput(SESSION, frame(1, { active: true, label: '#5 probe', releaseKey: 'Ctrl-\\' }));
    await waitPillText(page, 'Leaf #5 probe owns terminal \u2014 Ctrl-\\ to return');

    const layout = await page.evaluate(() => {
      const rect = selector => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
      };
      const pill = document.querySelector('#handoff');
      const notice = document.querySelector('#narrowgrid');
      if (!pill || !notice) return null;
      const pr = pill.getBoundingClientRect();
      const nr = notice.getBoundingClientRect();
      const cx = Math.round(pr.left + pr.width / 2), cy = Math.round(pr.top + pr.height / 2);
      const hit = document.elementFromPoint(cx, cy);
      const take = notice.querySelector('button.take');
      const tr = take.getBoundingClientRect();
      const takeHit = document.elementFromPoint(Math.round(tr.left + tr.width / 2), Math.round(tr.top + tr.height / 2));
      return {
        pill: rect('#handoff'), notice: rect('#narrowgrid'), term: rect('#term'),
        verticalOverlap: Math.max(0, Math.min(pr.bottom, nr.bottom) - Math.max(pr.top, nr.top)),
        pointerEvents: getComputedStyle(pill).pointerEvents,
        pillCenterHitsNotice: !!(hit && hit.closest && hit.closest('#narrowgrid')),
        pillCenterInsideTerm: !!(hit && hit.closest && hit.closest('#term')),
        takeHittable: !!(takeHit && (takeHit === take || take.contains(takeHit))),
        vw: window.innerWidth, vh: window.innerHeight,
      };
    });
    assert.ok(layout, 'pill and wide-tab notice must both exist');
    assert.ok(layout.pill.top >= layout.notice.bottom - 0.5,
      `pill must sit clear below the wide-tab notice: ${JSON.stringify(layout)}`);
    assert.equal(layout.verticalOverlap, 0, `pill must not intersect the notice: ${JSON.stringify(layout)}`);
    assert.ok(layout.pill.left >= -0.5 && layout.pill.right <= layout.vw + 0.5,
      `pill must stay inside the phone width: ${JSON.stringify(layout.pill)}`);
    assert.ok(layout.pill.bottom <= layout.vh + 0.5, `pill must stay inside the viewport: ${JSON.stringify(layout.pill)}`);
    assert.equal(layout.pointerEvents, 'none', 'pill must still never steal a tap');
    assert.equal(layout.pillCenterHitsNotice, false, 'the pill centre must not land on the notice overlay');
    assert.equal(layout.pillCenterInsideTerm, true, 'the pill centre must land on the terminal surface');
    assert.equal(layout.takeHittable, true, 'the notice Resize button must remain hittable');

    // The paused overlay shares the top-centre slot with the pill; with a handoff showing it must move
    // down with the pill and stay clear of both the notice and the pill.
    await page.evaluate(() => { toggleSelect(); });
    await page.waitForFunction(() => {
      const el = document.querySelector('#paused');
      return !!(el && !el.hidden);
    });
    const pausedLayout = await page.evaluate(() => {
      const r = selector => { const b = document.querySelector(selector).getBoundingClientRect(); return { top: b.top, bottom: b.bottom }; };
      const paused = document.querySelector('#paused');
      const pb = paused.getBoundingClientRect();
      const hit = document.elementFromPoint(Math.round(pb.left + pb.width / 2), Math.round(pb.top + pb.height / 2));
      return { paused: r('#paused'), pill: r('#handoff'), notice: r('#narrowgrid'),
        pausedHitsNotice: !!(hit && hit.closest && hit.closest('#narrowgrid')) };
    });
    assert.ok(pausedLayout.paused.top >= pausedLayout.pill.bottom - 1,
      `paused must sit below the shifted pill: ${JSON.stringify(pausedLayout)}`);
    assert.ok(pausedLayout.paused.top >= pausedLayout.notice.bottom - 1,
      `paused must sit below the notice: ${JSON.stringify(pausedLayout)}`);
    assert.equal(pausedLayout.pausedHitsNotice, false, 'paused must not be behind the notice overlay');

    // Clearing the handoff hides the pill while the wide-tab notice remains; the still-visible paused
    // overlay stays below the notice instead of sliding back behind it.
    host.sendOutput(SESSION, frame(2));
    await waitPillHidden(page);
    const cleared = await page.evaluate(() => {
      const el = document.querySelector('#narrowgrid');
      const paused = document.querySelector('#paused');
      return {
        pillHidden: document.querySelector('#handoff').hidden,
        noticeVisible: !!(el && getComputedStyle(el).display !== 'none'),
        pausedVisible: !!(paused && !paused.hidden),
        pausedTop: paused ? paused.getBoundingClientRect().top : -1,
        noticeBottom: el ? el.getBoundingClientRect().bottom : -1,
      };
    });
    assert.equal(cleared.pillHidden, true);
    assert.equal(cleared.noticeVisible, true, 'clearing the handoff must not dismiss the wide-tab notice');
    assert.equal(cleared.pausedVisible, true, 'clearing the handoff must not hide the paused overlay');
    assert.ok(cleared.pausedTop >= cleared.noticeBottom - 1,
      `paused must stay below the notice after the handoff clears: ${JSON.stringify(cleared)}`);
    await page.evaluate(() => { toggleSelect(); });

    // Dismissing the notice returns the pill to its normal top slot — no stale offset remains.
    host.sendOutput(SESSION, frame(3, { active: true, label: '#5 probe', releaseKey: 'Ctrl-\\' }));
    await waitPillText(page, 'Leaf #5 probe owns terminal \u2014 Ctrl-\\ to return');
    await page.locator('#narrowgrid button.x').click();
    await page.waitForFunction(() => !document.getElementById('narrowgrid'));
    const afterDismiss = await page.evaluate(() => {
      const r = selector => { const b = document.querySelector(selector).getBoundingClientRect(); return { top: b.top, bottom: b.bottom }; };
      return { pill: r('#handoff'), term: r('#term'), termVar: document.querySelector('#term').style.getPropertyValue('--narrowgrid-h') };
    });
    assert.equal(afterDismiss.termVar, '', 'dismissing the notice must clear the measured offset');
    assert.ok(afterDismiss.pill.top - afterDismiss.term.top >= 9 && afterDismiss.pill.top - afterDismiss.term.top <= 12,
      `pill must return to its 10px top slot after the notice is dismissed: ${JSON.stringify(afterDismiss)}`);
  }, { cols: 120 });
});

test('desktop: the pill stays readable and does not overlap the paused overlay', async t => {
  if (skipWithoutChromium(t)) return;
  await withPage(t, { viewport: { width: 1024, height: 700 } }, async ({ host, page }) => {
    host.sendOutput(SESSION, makeSequence({
      v: 1, gen: 1, cols: 80, rows: 30, els: [],
      handoff: { active: true, label: '#5 probe', releaseKey: 'Ctrl-\\' },
    }).toString('latin1'));
    await waitPillText(page, 'Leaf #5 probe owns terminal \u2014 Ctrl-\\ to return');
    const st = await pillState(page);
    assert.equal(st.visible, true);
    assert.ok(st.rect.left >= 0 && st.rect.right <= st.vw, 'pill inside the desktop viewport');
    assert.equal(st.pointerEvents, 'none');

    // Freezing the terminal shows #paused; the two top-centre pills must not stack on top of each other.
    await page.evaluate(() => { toggleSelect(); });
    await page.waitForFunction(() => {
      const el = document.querySelector('#paused');
      return !!(el && !el.hidden);
    });
    const rects = await page.evaluate(() => {
      const r = s => { const b = document.querySelector(s).getBoundingClientRect(); return { top: b.top, bottom: b.bottom }; };
      return { handoff: r('#handoff'), paused: r('#paused') };
    });
    assert.ok(rects.paused.top >= rects.handoff.bottom - 1,
      `paused overlay must sit below the handoff pill: ${JSON.stringify(rects)}`);
  });
});

test('mobile Keys: release control is dedicated to handoff and sends exactly 0x1c', async t => {
  if (skipWithoutChromium(t)) return;
  await withPage(t, {
    viewport: { width: 360, height: 740 }, screen: { width: 360, height: 740 },
    isMobile: true, hasTouch: true, deviceScaleFactor: 2,
  }, async ({ host, page }) => {
    await page.evaluate(() => sheetShow('keys'));
    await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));

    const release = () => page.evaluate(() => {
      const b = document.querySelector('#sheetrelease');
      if (!b) return { exists: false };
      const r = b.getBoundingClientRect();
      const hit = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2));
      return {
        exists: true, hidden: b.hidden, visible: !b.hidden && getComputedStyle(b).display !== 'none' && r.width > 0,
        left: r.left, right: r.right, height: r.height,
        hit: !!(hit && (hit === b || b.contains(hit))),
      };
    });

    const before = await release();
    assert.equal(before.exists, true, 'the Keys panel carries a release control');
    assert.equal(before.visible, false, 'release control is hidden while no leaf owns the terminal');

    host.sendOutput(SESSION, makeSequence({
      v: 1, gen: 1, cols: 80, rows: 30, els: [],
      handoff: { active: true, label: '#5 probe', releaseKey: 'Ctrl-\\' },
    }).toString('latin1'));
    await page.waitForFunction(() => {
      const b = document.querySelector('#sheetrelease');
      return !!(b && !b.hidden);
    });
    const shown = await release();
    assert.equal(shown.visible, true, 'release control appears while a leaf owns the terminal');
    assert.ok(shown.left >= -0.5 && shown.right <= 360.5, `release control fits 360px: ${JSON.stringify(shown)}`);
    assert.equal(shown.hit, true, 'release control is hittable');

    // Dedicated release tap is SINGLE-FLIGHT: a rapid double tap before the host clears the handoff
    // must send exactly one input frame carrying only 0x1c, and the control disables itself meanwhile.
    let mark = host.messages.length;
    await page.evaluate(() => {
      const b = document.querySelector('#sheetrelease');
      b.click(); b.click();
    });
    await page.waitForFunction(() => document.querySelector('#sheetrelease').disabled === true);
    const released = await waitFor(() => {
      const got = inputSince(host, mark);
      return got.length ? got : null;
    }, 'release input');
    await sleep(250);
    const afterDouble = inputSince(host, mark);
    assert.deepEqual(afterDouble, ['\x1c'], `double tap must send exactly one Ctrl-\\ (0x1c), got ${JSON.stringify(afterDouble)}`);
    assert.equal(afterDouble.join('').includes('\x1b'), false, 'release must not send Esc or a CSI-u Escape');

    // A heartbeat re-sending the SAME active notice must not re-arm the release while it is in flight.
    host.sendOutput(SESSION, makeSequence({
      v: 1, gen: 2, cols: 80, rows: 30, els: [],
      handoff: { active: true, label: '#5 probe', releaseKey: 'Ctrl-\\' },
    }).toString('latin1'));
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => document.querySelector('#sheetrelease').disabled), true,
      'a heartbeat must not re-arm the single-flight release');

    // The Esc core key stays separate: it must never send 0x1c.
    mark = host.messages.length;
    await page.locator('#actionsheet .shpanel.active .key.core', { hasText: /^Esc$/ }).first().tap();
    const escaped = await waitFor(() => {
      const got = inputSince(host, mark);
      return got.length ? got : null;
    }, 'Esc input');
    assert.equal(escaped.join('').includes('\x1c'), false, 'Esc must remain its own control, not the release byte');

    // Clearing the handoff hides the release control again and re-arms it for the next leaf.
    host.sendOutput(SESSION, makeSequence({ v: 1, gen: 3, cols: 80, rows: 30, els: [] }).toString('latin1'));
    await page.waitForFunction(() => {
      const b = document.querySelector('#sheetrelease');
      return !!(b && b.hidden && !b.disabled);
    });
  });
});

test('Keys release never queues across a disconnect and a cleared handoff stays cleared on reconnect', async t => {
  if (skipWithoutChromium(t)) return;
  await withPage(t, {
    viewport: { width: 360, height: 740 }, screen: { width: 360, height: 740 },
    isMobile: true, hasTouch: true, deviceScaleFactor: 2,
  }, async ({ host, page }) => {
    await page.evaluate(() => sheetShow('keys'));
    await page.waitForFunction(() => document.getElementById('app').classList.contains('sheet-open'));

    const handoffFrame = gen => makeSequence({
      v: 1, gen, cols: 80, rows: 30, els: [],
      handoff: { active: true, label: '#5 probe', releaseKey: 'Ctrl-\\' },
    }).toString('latin1');

    host.sendOutput(SESSION, handoffFrame(1));
    await page.waitForFunction(() => {
      const b = document.querySelector('#sheetrelease');
      return !!(b && !b.hidden);
    });

    // Drop the viewer socket and tap the release in the SAME tick, before the close event has cleared
    // handoffState: ws.close() sets readyState=CLOSING synchronously, so this exercises the actual
    // dispatch boundary. The release must not enter inputQueue (otherwise a later reconnect would flush
    // Ctrl-\ into a session that is no longer handed off).
    const mark = host.messages.length;
    await page.evaluate(() => {
      ws.close();
      document.querySelector('#sheetrelease').click();
    });
    await page.waitForFunction(() => document.querySelector('#sheetrelease').hidden === true);
    await page.evaluate(() => { document.querySelector('#sheetrelease').click(); });
    await sleep(150);
    assert.deepEqual(inputSince(host, mark), [], 'a release tapped while disconnected must not be queued');

    // The handoff clears while this viewer is away, then the page attaches again.
    host.sendOutput(SESSION, makeSequence({ v: 1, gen: 2, cols: 80, rows: 30, els: [] }).toString('latin1'));
    await sleep(150);
    await page.evaluate(n => connect(n), SESSION);
    await page.waitForFunction(() => ws && ws.readyState === 1);
    await sleep(300);
    const afterReconnect = await page.evaluate(() => {
      const pill = document.querySelector('#handoff');
      const b = document.querySelector('#sheetrelease');
      return { pillHidden: !!pill.hidden, buttonHidden: !!b.hidden, buttonDisabled: !!b.disabled };
    });
    assert.equal(afterReconnect.pillHidden, true, 'a cleared handoff must not resurrect the pill on reconnect');
    assert.equal(afterReconnect.buttonHidden, true, 'a cleared handoff must not resurrect the release button');
    assert.deepEqual(inputSince(host, mark), [], 'reconnect must not flush any queued release byte');

    // A fresh leaf handoff after the reconnect arms the control again.
    host.sendOutput(SESSION, handoffFrame(3));
    await page.waitForFunction(() => {
      const b = document.querySelector('#sheetrelease');
      return !!(b && !b.hidden && !b.disabled);
    });
  });
});
