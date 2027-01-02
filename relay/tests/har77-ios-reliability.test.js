'use strict';
// HAR-77: iOS Safari terminal reliability/perf. These pin the shipped page's static properties for the
// fixes whose runtime behaviour is covered elsewhere (webgl-renderer.test.js for the sampler, the relay
// suites for the grid protocol): the wide-tab notice must be opaque (a translucent one let the terminal's
// title row ghost through as a "stale title-bar fragment"), the unreadable-grid branch must schedule a
// paint heal after its font change (the black terminal under that banner), the paint verify must skip a
// hidden page, and a transient 1013 "PC mux host offline" close must reconnect instead of dead-ending.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function section(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.notEqual(from, -1, `missing section start: ${start}`);
  assert.notEqual(to, -1, `missing section end: ${end}`);
  return source.slice(from, to);
}

test('the wide-tab notice is opaque so the terminal cannot ghost through it', () => {
  const block = section('#narrowgrid {', '}');
  assert.match(block, /background:var\(--panel-2\)/);
  assert.doesNotMatch(block, /rgba\([^)]*\)\s*;/, 'a translucent background let the app title row show through');
});

test('the unreadable-grid branch heals the surface after changing the font', () => {
  const branch = section("tabFitPaneMode='unreadable'", 'clearNarrowGridNotice();');
  assert.match(branch, /schedulePaintHeal\(/,
    'a font change to the readable floor must schedule a paint verify/heal');
  assert.doesNotMatch(branch, /healTerminalSurface\(/,
    'healTerminalSurface would re-enter fitTabOwnedGrid via scheduleViewportFit and loop');
});

test('the paint verify stands down while the page is hidden', () => {
  const fn = section('function verifyTerminalPaint', 'function schedulePaintHeal');
  assert.match(fn, /if\(document\.hidden\) return;/);
  assert.ok(fn.indexOf('if(document.hidden) return;') < fn.indexOf('terminalPaintLooksBlank()'),
    'the hidden check must come before any canvas readback');
});

test('a transient PC-mux-host-offline close reconnects instead of dead-ending the attach', () => {
  const fn = section('function transientAttachRefusal', 'function scheduleReconnect');
  assert.match(fn, /PC mux host offline/i, 'the PC link flap close reason is classified transient');
  const connect = section('sock.onclose = ev =>', 'sock.onerror = () => {};');
  assert.match(connect, /transientAttachRefusal\(ev\) \? '' : closeRefusal\(ev\)/,
    'the onclose path must not route a transient refusal into stopAttach');
  assert.match(connect, /if\(refused\)\{ stopAttach\(name, refused\); return; \}/,
    'permanent refusals (dormant, legacy, protocol mismatch) still stop');
});

test('the WebGL blank check reads one downscaled crop in one getImageData call', () => {
  const fn = section('function webglCanvasHasVisiblePixels', 'function domRowsHaveVisibleText');
  assert.match(fn, /drawImage\(canvas, srcX, srcY, srcW, srcH, 0, 0, WEBGL_SAMPLE_W, WEBGL_SAMPLE_H\)/,
    'the visible crop must be scaled into the small scratch');
  assert.match(fn, /getImageData\(0, 0, WEBGL_SAMPLE_W, WEBGL_SAMPLE_H\)/,
    'one getImageData over the small scratch');
  assert.doesNotMatch(fn, /sampleCanvasGrid\(/, 'no per-pixel grid sampling over the full copy');
  assert.equal((fn.match(/getImageData\(/g) || []).length, 1, 'exactly one getImageData call');
});
