'use strict';
// LEAVING THE PAGE AND COMING BACK.
//
// The report (owner, 2026-12-04, from a phone): "Whenever we move out the website and move back in it
// resizes and zooms in weirdly."
//
// Two independent mechanisms put a phone into that state, and both are exercised by the same transition:
//
//  1. A PINCHED PAGE IS REMEMBERED ACROSS AN APP SWITCH. The browser restores the page scale on return,
//     and applyViewport() sized #app from the VISUAL viewport - which is the layout viewport DIVIDED by
//     that scale. At 2x on a 390x844 screen the shell became 422px tall inside an 844px page: a half-size
//     app in the top-left corner, which reads as "it resized and zoomed in". Measured live below.
//
//  2. A REMEMBERED A+/A- ZOOM THRASHES THE FONT. On a tab-owned grid with a saved zoom, the fit branch
//     re-solves the font from the cell metrics it just caused the renderer to re-measure, and every solve
//     schedules another one. Because a cell is quantised to device pixels the equation has no fixed point:
//     measured at 49x30 / 1.4x the font cycled 20.1 -> 19.9 -> 20.4 -> 20.2 -> 20.0 -> 20.5 -> 20.3 every
//     frame, so the pane visibly resizes and zooms on its own, and again after every leave/return.
//
// The invariant both defects break: after a return there is ONE settled fit, at the same cell metrics the
// pane had before the leave, and the shell is the size of the page - not the size of a pinch.
const test = require('node:test');
const assert = require('node:assert/strict');
const { RelayHarness, freePort, launchBrowser } = require('./harness');

const INSTALL = 'npm install --save-dev playwright --package-lock=false\nnpx playwright install chromium';
const SESSION = 'phone';

let browser = null, browserError = null;
test.before(async () => {
  try { browser = await launchBrowser(); } catch (e) { browserError = e; }
});
test.after(async () => { if (browser) await browser.close(); });

// A teed PC tab: its grid is the pane's, so the fit (not the relay) owns the font on this device.
async function withPhone(t, opts, fn) {
  if (!browser) { t.skip(`Chromium unavailable.\n${INSTALL}\n${browserError && browserError.message}`); return; }
  const harness = new RelayHarness();
  let host = null, context = null;
  try {
    harness.fixedPort = await freePort();
    harness.env.ALLOWED_WS_ORIGINS = `http://127.0.0.1:${harness.fixedPort}`;
    await harness.start();
    host = await harness.connectHost([{
      name: SESSION, alive: true, created: Date.now(), cols: opts.cols || 49, rows: opts.rows || 30,
      hasCommand: true, owner: true, kind: 'local-tab', ready: true,
      localViewers: 1, gridOwner: 'local', gridEpoch: 1,
    }]);
    context = await browser.newContext({
      viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, locale: 'en-US',
    });
    if (opts.tabScale !== undefined) {
      await context.addInitScript(v => { try { localStorage.setItem('mux_tab_font', String(v)); } catch (e) {} }, opts.tabScale);
    }
    context.setDefaultTimeout(15000);
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${harness.port}/?s=${SESSION}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window._sessions && window._sessions.some(s => s.name === 'phone'));
    await page.evaluate(() => connect('phone'));
    await page.waitForFunction(() => !!document.querySelector('#term .xterm-helper-textarea'));
    await page.evaluate(() => setMobileView('terminal'));
    await page.waitForTimeout(900);
    await fn({ harness, host, page, context });
  } finally {
    if (context) await context.close();
    if (host) host.close();
    await harness.stop();
  }
}

// Leave the page (as an app switch does), take a narrower viewport once, and come back.
async function leaveAndReturn(page) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
  });
  await page.waitForTimeout(200);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForTimeout(500);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(900);
}

const fontOf = page => page.evaluate(() => term.options.fontSize);
const paneOf = page => page.evaluate(() => {
  const t = document.querySelector('#term');
  return { w: t.clientWidth, h: t.clientHeight, cols: term.cols, rows: term.rows };
});

async function sampleFonts(page, n = 8, gap = 80) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    out.push(await fontOf(page));
    if (i < n - 1) await page.waitForTimeout(gap);
  }
  return out;
}

test('a remembered A+/A- zoom settles on one font instead of re-solving it every frame', async t => {
  await withPhone(t, { cols: 49, rows: 30, tabScale: 1.4 }, async ({ page }) => {
    const fonts = await sampleFonts(page, 8, 80);
    assert.ok(fonts.every(f => f === fonts[0]),
      `the zoom fit must reach a fixed point; the font changed while idle: ${JSON.stringify(fonts)}`);
  });
});

test('a return after a viewport excursion restores the same cell metrics with no zoom change', async t => {
  await withPhone(t, { cols: 49, rows: 30, tabScale: 1.4 }, async ({ page }) => {
    const before = await paneOf(page);
    const fontBefore = await fontOf(page);

    await leaveAndReturn(page);

    const after = await paneOf(page);
    const fonts = await sampleFonts(page, 8, 80);
    assert.equal(after.w, before.w, 'the pane is back to the same width');
    assert.equal(after.h, before.h, 'and the same height');
    assert.equal(after.cols, before.cols, 'the grid did not resize across the leave');
    assert.equal(after.rows, before.rows, 'on either axis');
    assert.ok(fonts.every(f => f === fonts[0]),
      `a resumed page must settle, not keep refitting: ${JSON.stringify(fonts)}`);
    assert.ok(Math.abs(fonts[0] - fontBefore) <= 0.2,
      `the remembered zoom must come back at the size it left with: ${fontBefore} -> ${fonts[0]}`);
  });
});

test('after a return the remembered-zoom fit is idempotent: a second fit changes nothing', async t => {
  await withPhone(t, { cols: 49, rows: 30, tabScale: 1.4 }, async ({ page }) => {
    const fontBefore = await fontOf(page);
    await leaveAndReturn(page);
    // A heal, the ResizeObserver and a 'd' frame all re-run the fit after a return. The second run must
    // agree with the first; a fit that re-solves the font from the metrics it just repainted does not.
    const f1 = await page.evaluate(() => { fitTabOwnedGrid(); return term.options.fontSize; });
    const f2 = await page.evaluate(() => { fitTabOwnedGrid(); return term.options.fontSize; });
    const f3 = await page.evaluate(() => { fitTabOwnedGrid(); return term.options.fontSize; });
    assert.equal(f2, f1, `a repeated fit must not change the font: ${f1} -> ${f2}`);
    assert.equal(f3, f2, `nor on the next one: ${f2} -> ${f3}`);
    assert.ok(Math.abs(f1 - fontBefore) <= 0.2, `and the zoom returns at its own size: ${fontBefore} -> ${f1}`);
  });
});

test('a default-zoom teed grid returns to the identical font after a viewport excursion', async t => {
  await withPhone(t, { cols: 49, rows: 30 }, async ({ page }) => {
    const fontBefore = await fontOf(page);
    const before = await paneOf(page);
    await leaveAndReturn(page);
    const after = await paneOf(page);
    const fonts = await sampleFonts(page, 6, 80);
    assert.equal(after.cols, before.cols, 'the grid is unchanged');
    assert.equal(after.rows, before.rows, 'on either axis');
    assert.equal(fonts[0], fontBefore, 'the fit returns to the same font');
    assert.ok(fonts.every(f => f === fontBefore), `and holds it: ${JSON.stringify(fonts)}`);
  });
});

test('a remembered pinch does not shrink the shell into the corner of the page', async t => {
  await withPhone(t, { cols: 49, rows: 30 }, async ({ page, context }) => {
    const cdp = await context.newCDPSession(page);
    // The browser restores this scale when the page comes back from an app switch.
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
    await page.waitForTimeout(500);
    const shell = await page.evaluate(() => ({
      styleHeight: document.querySelector('#app').style.height,
      innerHeight: window.innerHeight,
      visualHeight: Math.round(visualViewport.height),
      scale: visualViewport.scale,
    }));
    assert.ok(shell.scale > 1.5, 'the page really is pinched for this case');
    assert.equal(shell.styleHeight, shell.innerHeight + 'px',
      `the shell must keep the layout viewport's height under a remembered pinch, not the ${shell.visualHeight}px visual one; got ${shell.styleHeight}`);
  });
});
