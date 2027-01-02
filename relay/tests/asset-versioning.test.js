'use strict';
// HAR-51: the page and its local scripts must move together across a deploy. HTML is no-store, but a
// browser can still reuse a cached chats.js/picker.js/reader.js URL for hours; every local non-vendor
// script URL served by a page therefore carries the current build stamp, and the server emits the
// same version for every HTML page (chats/projects/reader included) from index.html's __muxBuild.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { RelayHarness } = require('./harness');

const PUBLIC = path.join(__dirname, '..', 'public');
const OLD_STAMP = '2027-01-01-har61-live-events';

function readPublic(name) {
  return fs.readFileSync(path.join(PUBLIC, name), 'utf8');
}

function pageStamp() {
  const page = readPublic('index.html');
  const match = /window\.__muxBuild\s*=\s*'([^']+)'/.exec(page);
  assert.ok(match, 'index.html must declare window.__muxBuild');
  return match[1];
}

function localScriptSrcs(html) {
  return [...html.matchAll(/<script\b[^>]*\bsrc=(["'])([^"']+)\1[^>]*>/gi)]
    .map(match => match[2])
    .filter(src => !/(?:^|\/)vendor\//i.test(src))
    .filter(src => !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src));
}

test('HAR-51 build stamp is bumped and page + segmenter agree', () => {
  const stamp = pageStamp();
  assert.notEqual(stamp, OLD_STAMP, 'bump __muxBuild when changing relay pages/modules');
  assert.match(stamp, /^\d{4}-\d{2}-\d{2}-\S/);
  const page = readPublic('index.html');
  const fallbackStamps = [...page.matchAll(/window\.__muxBuild\s*=\s*(?:window\.__muxBuild\s*\|\|\s*)?'([^']+)'/g)].map(match => match[1]);
  assert.ok(fallbackStamps.length >= 2, 'index.html must declare the build stamp in head and fallback');
  for (const declared of fallbackStamps) assert.equal(declared, stamp, 'index.html build declarations must match');
  const segmenter = readPublic('threads.js');
  const segMatch = /var BUILD\s*=\s*'([^']+)'/.exec(segmenter);
  assert.ok(segMatch, 'threads.js must declare a build stamp');
  assert.equal(segMatch[1], stamp, 'page and segmenter must ship as one build');
});

test('every served relay page versions its local script URLs with the build stamp', async () => {
  const expected = {
    '/': ['intent-journal.js', 'attention-ui.js', 'input-lease.js', 'input-continuity.js', 'picker.js', 'fleet.js'],
    '/index.html': ['intent-journal.js', 'attention-ui.js', 'input-lease.js', 'input-continuity.js', 'picker.js', 'fleet.js'],
    '/chats.html': ['intent-journal.js', 'picker.js', 'chats.js'],
    '/projects.html': ['intent-journal.js'],
    '/reader.html': ['intent-journal.js', 'reader.js'],
  };
  const harness = new RelayHarness();
  await harness.start();
  try {
    const stamp = pageStamp();
    const encoded = encodeURIComponent(stamp);
    const allPages = [];
    const staticModulesSeen = new Set();
    for (const [pagePath, modules] of Object.entries(expected)) {
      const res = await harness.request('GET', pagePath);
      assert.equal(res.status, 200, `${pagePath} must serve`);
      assert.match(String(res.headers['cache-control'] || ''), /no-store/i, `${pagePath} must be no-store`);
      assert.doesNotMatch(String(res.headers['cache-control'] || ''), /max-age=14400/i, `${pagePath} must not carry the 4h cache TTL`);
      allPages.push(res.text);

      const srcs = localScriptSrcs(res.text);
      for (const src of srcs) {
        const url = new URL(src, 'http://relay.local/');
        assert.equal(url.searchParams.get('v'), stamp, `${pagePath} script ${src} must carry ?v=<build stamp>`);
        staticModulesSeen.add(url.pathname.replace(/^\//, ''));
      }
      for (const name of modules) {
        assert.ok(srcs.some(src => src.startsWith(name + '?v=' + encoded)),
          `${pagePath} must load ${name} under the build stamp (saw ${JSON.stringify(srcs)})`);
      }
    }

    // index.html's dynamic inline script lines keep their existing ?v=__muxBuild contract unchanged;
    // these three modules are already requested under the stamp and must not regress to bare URLs.
    const rawIndex = readPublic('index.html');
    const indexRes = await harness.request('GET', '/index.html');
    const index = indexRes.text;
    const dynamicLines = rawIndex.split(/\r?\n/).filter(line => line.includes('document.write('));
    assert.ok(dynamicLines.length >= 3, 'index.html must keep its dynamic script lines');
    for (const line of dynamicLines) {
      assert.ok(index.includes(line), 'inline script body must be byte-identical after versioning');
    }
    for (const module of ['reader.js', 'threads.js', 'livechat.js']) {
      assert.ok(new RegExp(module.replace('.', '\\.') + '\\?v=').test(index),
        `index.html must request ${module} under its build stamp`);
    }

    // Vendored scripts remain byte-bare (pinned by vendor version), and every top-level local JS
    // module must appear under the build stamp in at least one page.
    const allSrcs = [...index.matchAll(/<script\b[^>]*\bsrc=(["'])([^"']+)\1[^>]*>/gi)].map(match => match[2]);
    const vendorSrcs = allSrcs.filter(src => /(?:^|\/)vendor\//i.test(src));
    assert.ok(vendorSrcs.length >= 3, 'index.html vendor scripts must still be present');
    for (const src of vendorSrcs) assert.ok(!/[?&]v=/.test(src), `vendor script ${src} must stay unversioned`);
    const combinedPages = allPages.join('\n');
    const allModules = fs.readdirSync(PUBLIC).filter(name => name.endsWith('.js'));
    assert.ok(allModules.length >= 10, 'local JS inventory should not shrink silently');
    for (const name of allModules) {
      const dynamicRef = new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\?v=').test(combinedPages);
      assert.ok(staticModulesSeen.has(name) || dynamicRef,
        `local module ${name} must be served under the build stamp (static or dynamic)`);
    }

    // HEAD parity: same headers and byte length as GET, with no body.
    for (const pagePath of ['/', '/chats.html']) {
      const getRes = await harness.request('GET', pagePath);
      const headRes = await harness.request('HEAD', pagePath);
      assert.equal(headRes.status, 200, `HEAD ${pagePath} must succeed`);
      assert.equal(headRes.text, '', `HEAD ${pagePath} must not return a body`);
      assert.match(String(headRes.headers['content-type'] || ''), /text\/html/i);
      assert.match(String(headRes.headers['cache-control'] || ''), /no-store/i);
      assert.equal(String(headRes.headers['content-length']), String(Buffer.byteLength(getRes.text, 'utf8')));
    }

    // A versioned JS URL serves the exact source bytes with revalidation (not the 4h browser TTL).
    const chatsSource = readPublic('chats.js');
    const versioned = await harness.request('GET', `/chats.js?v=${encoded}`);
    assert.equal(versioned.status, 200);
    assert.equal(versioned.text, chatsSource);
    assert.match(String(versioned.headers['cache-control'] || ''), /no-cache/i);
    assert.match(String(versioned.headers['cache-control'] || ''), /must-revalidate/i);
    assert.doesNotMatch(String(versioned.headers['cache-control'] || ''), /max-age=14400/i);
  } finally {
    await harness.stop();
  }
});
