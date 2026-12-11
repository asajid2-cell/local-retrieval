'use strict';
// HAR-44 / HAR-49 / HAR-38: source-level contract for the Projects page (no DOM harness exists for it).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'projects.html'), 'utf8');

test('HAR-44: an unresolved running session names the missing identity and the next action', () => {
  assert.match(src, /const unresolved = !s\.sessionId \|\|/);
  assert.match(src, /Open and Mirror are off: /);
  assert.match(src, /no chat identity captured yet/);
  assert.match(src, /Next: type a message in that session, then refresh/);
});

test('HAR-44: Reclaim on an unresolved session carries an explicit extra warning in its confirmation', () => {
  assert.match(src, /reclaimSession\(s, row, ev\.currentTarget\)/);
  assert.match(src, /async function reclaimSession\(s, row, btn\)\{[\s\S]{0,600}?const unresolved = /);
  assert.match(src, /Its chat identity is not resolved/);
  assert.match(src, /\$\{idWarn\}/);
});

test('HAR-49: the PC-tabs copy no longer claims the size cannot be pinned', () => {
  assert.doesNotMatch(src, /cannot be pinned from here/);
  assert.match(src, /tap the size chip to take the grid/);
  assert.match(src, /hands the grid back/);
});

test('HAR-38: PC-tab rows render the tab title, falling back to the hash name', () => {
  assert.match(src, /const real=String\(s\.title\|\|''\)\.trim\(\);/);
  assert.match(src, /textContent=real \|\| s\.name/);
  assert.doesNotMatch(src, /querySelector\('\.t'\)\.textContent=s\.name;\s*\n?\s*const bits=\[\];\s*\n?\s*if\(s\.cols/);
});
