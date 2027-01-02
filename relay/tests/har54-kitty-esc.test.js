// HAR-54: the site Esc button must send CSI-u Escape (\x1b[27u) ONLY while the pane has enabled the
// Kitty keyboard protocol, and keep the lone 0x1b for shells, vim and every other pane.
//
// A live Gateway pane emits CSI > 1 u (push flags; bit 1 = disambiguate escape codes), pops with
// CSI < u, and reasserts with CSI < u + CSI > 1 u; a fresh viewer gets the stack rebuilt by muxd's
// TerminalReplayState.prefix(). The client mirrors that stack in mouseGuard.createMouseGuard so the
// Esc buttons can pick the right encoding without any per-app guessing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function extractFnSource(name) {
  const start = source.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, 'missing function ' + name);
  let depth = 0, end = -1;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  assert.notEqual(end, -1, 'unbalanced braces for ' + name);
  return source.slice(start, end);
}

function extractFn(name) {
  const ctx = {};
  vm.runInNewContext(extractFnSource(name) + '\nthis.' + name + ' = ' + name + ';', ctx);
  return ctx[name];
}

function makeGuard() {
  return extractFn('createMouseGuard')();
}

// The real seqForKey, modParam and escKeySeq wired to a real guard via the same globals they use
// in index.html. seqForKey reads `mods` and calls escKeySeq(), which reads `mouseGuard`.
function makeKeyDriver(guard) {
  const ctx = { mouseGuard: guard };
  vm.runInNewContext([
    extractFnSource('modParam'),
    extractFnSource('seqForKey'),
    extractFnSource('escKeySeq'),
    'this.mods = { ctrl: false, alt: false, shift: false };',
    'this.setMods = (c, a, s) => { mods.ctrl = !!c; mods.alt = !!a; mods.shift = !!s; };',
    'this.seqForKey = seqForKey;',
    'this.modParam = modParam;',
    'this.escKeySeq = escKeySeq;',
  ].join('\n'), ctx);
  return ctx;
}

const KITTY_ESC = '\x1b[27u';
const PLAIN_ESC = '\x1b';

test('defaults: no Kitty mode, Esc stays the lone 0x1b', () => {
  const guard = makeGuard();
  assert.equal(guard.kittyKeyboard(), 0);
  assert.equal(guard.escSequence(), PLAIN_ESC);
  const keys = makeKeyDriver(guard);
  assert.equal(keys.seqForKey('esc'), PLAIN_ESC);
});

test('CSI > 1 u (Gateway enable) turns Esc into CSI 27 u', () => {
  const guard = makeGuard();
  guard.ingestOutput('before\x1b[>1uafter', 1000);
  assert.equal(guard.kittyKeyboard(), 1);
  const keys = makeKeyDriver(guard);
  assert.equal(keys.seqForKey('esc'), KITTY_ESC);
  // The site buttons go through seqForKey -> escKeySeq, which resolves the same sequence.
  assert.equal(keys.escKeySeq(), KITTY_ESC);
});

test('only the disambiguate flag (bit 1) changes the Esc encoding', () => {
  const guard = makeGuard();
  guard.ingestOutput('\x1b[>2u', 1000);          // report event types only
  assert.equal(guard.kittyKeyboard(), 2);
  assert.equal(guard.escSequence(), PLAIN_ESC, 'flag 2 alone does not change the Escape key encoding');
  guard.ingestOutput('\x1b[=3u', 1001);          // 1 | 2
  assert.equal(guard.escSequence(), KITTY_ESC);
  guard.ingestOutput('\x1b[=1;3u', 1002);        // clear bit 1 from 3 -> 2
  assert.equal(guard.kittyKeyboard(), 2);
  assert.equal(guard.escSequence(), PLAIN_ESC);
});

test('push/pop stack: pop restores the previous flags, default pop is one, past the bottom is zero', () => {
  const guard = makeGuard();
  guard.ingestOutput('\x1b[>1u', 1000);          // stack [0], flags 1
  assert.equal(guard.escSequence(), KITTY_ESC);
  guard.ingestOutput('\x1b[>4u', 1001);          // stack [0,1], flags 4
  assert.equal(guard.kittyKeyboard(), 4);
  assert.equal(guard.escSequence(), PLAIN_ESC);
  guard.ingestOutput('\x1b[<u', 1002);           // pop default 1 -> flags 1
  assert.equal(guard.kittyKeyboard(), 1);
  assert.equal(guard.escSequence(), KITTY_ESC);
  guard.ingestOutput('\x1b[<u', 1003);           // pop -> flags 0
  assert.equal(guard.kittyKeyboard(), 0);
  assert.equal(guard.escSequence(), PLAIN_ESC);
  guard.ingestOutput('\x1b[<u', 1004);           // pop past the bottom stays 0
  assert.equal(guard.kittyKeyboard(), 0);
  // pop n: push 1, push 4, pop 2 -> back to empty / 0
  guard.ingestOutput('\x1b[>1u\x1b[>4u\x1b[<2u', 1005);
  assert.equal(guard.kittyKeyboard(), 0);
  assert.equal(guard.escSequence(), PLAIN_ESC);
  // Gateway reassert pair (<u then >1u) keeps depth at 1 rather than growing it
  guard.ingestOutput('\x1b[<u\x1b[>1u', 1006);
  assert.equal(guard.kittyKeyboard(), 1);
  guard.ingestOutput('\x1b[<u', 1007);
  assert.equal(guard.kittyKeyboard(), 0, 'a reassert grew the stack: one pop should return to 0');
});

test('CSI = flags ; mode u: 1 set (default), 2 OR, 3 clear', () => {
  const guard = makeGuard();
  guard.ingestOutput('\x1b[=1u', 1000);          // default mode 1 -> 1
  assert.equal(guard.kittyKeyboard(), 1);
  guard.ingestOutput('\x1b[=4;2u', 1001);        // OR -> 5
  assert.equal(guard.kittyKeyboard(), 5);
  assert.equal(guard.escSequence(), KITTY_ESC);
  guard.ingestOutput('\x1b[=1;3u', 1002);        // clear bit 1 -> 4
  assert.equal(guard.kittyKeyboard(), 4);
  assert.equal(guard.escSequence(), PLAIN_ESC);
  guard.ingestOutput('\x1b[=6;1u', 1003);        // replace -> 6
  assert.equal(guard.kittyKeyboard(), 6);
  guard.ingestOutput('\x1b[=0u', 1004);          // set 0
  assert.equal(guard.kittyKeyboard(), 0);
});

test('CSI ? u is the app QUERY (request), never a mode change', () => {
  const guard = makeGuard();
  guard.ingestOutput('\x1b[?u\x1b[?1u', 1000);
  assert.equal(guard.kittyKeyboard(), 0);
  assert.equal(guard.escSequence(), PLAIN_ESC);
});

test('a sequence split across output frames completes once the tail arrives', () => {
  const guard = makeGuard();
  guard.ingestOutput('\x1b[>', 1000);
  assert.equal(guard.kittyKeyboard(), 0, 'partial push must not arm before its final u');
  guard.ingestOutput('1u', 1001);
  assert.equal(guard.kittyKeyboard(), 1);
  assert.equal(guard.escSequence(), KITTY_ESC);
  // A second chunk must not re-apply the push from the carried tail (push is not idempotent):
  // one pop returning to 0 proves the stack depth is still 1.
  guard.ingestOutput('ordinary output after the push', 1002);
  guard.ingestOutput('\x1b[<u', 1003);
  assert.equal(guard.kittyKeyboard(), 0, 'the carried tail was re-scanned as a second push');
});

test('binary (Uint8Array) chunks parse the same as strings', () => {
  const guard = makeGuard();
  guard.ingestOutput(new Uint8Array(Buffer.from('x\x1b[>1uy')), 1000);
  assert.equal(guard.kittyKeyboard(), 1);
  assert.equal(guard.escSequence(), KITTY_ESC);
});

test('reset() clears Kitty state on reconnect AND session switch; the replay prefix rebuilds it', () => {
  const guard = makeGuard();
  guard.ingestOutput('\x1b[?1002h\x1b[?1006h\x1b[>1u', 1000);
  assert.equal(guard.inputAllowed(), true);
  assert.equal(guard.escSequence(), KITTY_ESC);

  // Same-session reconnect (keepModes=true): mouse modes are kept as before, Kitty is cleared because
  // muxd's attach prefix replays the authoritative stack.
  guard.reset(true);
  assert.equal(guard.inputAllowed(), true, 'same-session re-attach must still keep the mouse modes');
  assert.equal(guard.escSequence(), PLAIN_ESC, 'Kitty state must not survive an attach unverified');

  // The muxd/relay prefix for a Gateway pane resets any saved stack, sets the base flags (0) without
  // pushing, then pushes the current flags (1): exactly depth 1, so a single pop returns to 0.
  guard.ingestOutput('\x1b[<999u\x1b[=0u\x1b[>1u', 1100);
  assert.equal(guard.escSequence(), KITTY_ESC, 'the replay prefix must rebuild the Kitty stack');
  guard.ingestOutput('\x1b[<u', 1101);
  assert.equal(guard.escSequence(), PLAIN_ESC, 'prefix built an extra stack entry: one pop should be zero');

  // Session switch (keepModes=false) clears everything, including stale Kitty state.
  guard.reset(false);
  assert.equal(guard.escSequence(), PLAIN_ESC);
  assert.equal(guard.inputAllowed(), false);
});

test('a repaint prefix clears a previously connected viewer stack before restoring the new state', () => {
  const guard = makeGuard();
  // A viewer that previously had a saved flag 1 below its current flags.
  guard.ingestOutput('\x1b[=1u\x1b[>4u', 1000);
  assert.equal(guard.kittyKeyboard(), 4);
  // An authoritative repair now says: empty stack, flags 4. Without the reset, the stale saved 1 would
  // survive under it and the next pop would restore 1 (CSI-u Esc) instead of 0.
  guard.ingestOutput('\x1b[<999u\x1b[=4u', 1001);
  assert.equal(guard.escSequence(), PLAIN_ESC);
  guard.ingestOutput('\x1b[<u', 1002);
  assert.equal(guard.kittyKeyboard(), 0, 'stale saved stack survived under the repaint state');
});

test('mouse leak-latch reset does not erase the Kitty keyboard state', () => {
  const guard = makeGuard();
  guard.ingestOutput('\x1b[?1002h\x1b[?1006h\x1b[>1u', 1000);
  guard.noteForwarded('\x1b[<0;5;5M', 1000);
  guard.ingestOutput('echoed\x1b[<0;5;5M', 1100);
  assert.equal(guard.stats().blocked, true);
  assert.equal(guard.escSequence(), KITTY_ESC);
});

test('modifiers are unchanged: Esc never carries a modifier; other keys keep their sequences', () => {
  const guard = makeGuard();
  const keys = makeKeyDriver(guard);

  // Non-Kitty: Esc stays lone 0x1b even with sticky modifiers set (and the modifiers are not applied).
  keys.setMods(true, true, true);
  assert.equal(keys.seqForKey('esc'), PLAIN_ESC);
  assert.equal(keys.modParam(), 8);

  // Kitty: Esc is CSI 27 u with no modifier parameter, exactly as without modifiers.
  guard.ingestOutput('\x1b[>1u', 1000);
  keys.setMods(true, true, true);
  assert.equal(keys.seqForKey('esc'), KITTY_ESC, 'Esc under Kitty stayed bare (or took a modifier)');
  keys.setMods(false, false, false);
  assert.equal(keys.seqForKey('esc'), KITTY_ESC);

  // Arrows and the rest are untouched by Kitty mode: same bytes with and without modifiers.
  const cases = [
    [[false, false, false], 'up', '\x1b[A'],
    [[true, false, false], 'up', '\x1b[1;5A'],
    [[false, true, false], 'right', '\x1b[1;3C'],
    [[false, false, true], 'tab', '\x1b[Z'],
    [[false, true, false], 'enter', '\x1b\r'],
    [[false, false, false], 'bksp', '\x7f'],
  ];
  for (const [[c, a, s], key, expected] of cases) {
    keys.setMods(c, a, s);
    assert.equal(keys.seqForKey(key), expected, `kitty mode altered ${key} with mods ${c},${a},${s}`);
  }
});

test('source gate: every site Esc button resolves the Kitty-aware sequence, not a literal 0x1b', () => {
  assert.match(source, /if\(k==='esc'\)\s+return escKeySeq\(\);/,
    'seqForKey(esc) no longer goes through escKeySeq');
  assert.doesNotMatch(source, /key\('esc',\s*'\\x1b'/,
    'a picker-strip Esc button still hard-codes a lone ESC instead of escKeySeq');
  assert.equal((source.match(/key\('esc',\s*escKeySeq\b/g) || []).length, 2,
    'both picker-strip Esc buttons (picker + interrupt) must use escKeySeq');
  assert.match(source, /function escKeySeq\(\)\{[^}]*mouseGuard\.escSequence\(\)/,
    'escKeySeq must read the guard, not a constant');
  // Hardware Escape handlers (composer, sheet prompt, sheet Keys) must use the same mapping, never a
  // hard-coded lone ESC byte that a Kitty pane treats as an incomplete prefix.
  assert.doesNotMatch(source, /send\('i','\\x1b'\)/,
    'a hardware Escape handler still hard-codes send(i, 0x1b) instead of escKeySeq()');
  assert.equal((source.match(/send\('i', escKeySeq\(\)\)/g) || []).length, 3,
    'composer + sheet prompt + sheet Keys hardware Escape must all use escKeySeq()');
  // Custom Esc buttons are persisted semantically (plain 0x1b + esc:true), resolved at tap time.
  assert.match(source, /const isEsc=!!\(c\.named && c\.key==='esc'\); const storedSeq=isEsc \? '\\x1b' : seq;/,
    'custom Esc button creator must persist the semantic Esc, not a pane-specific CSI-u sequence');
  assert.equal((source.match(/sendRaw\(customSeq\(c\)\)/g) || []).length, 2,
    'both custom-button grids (sheet Keys + keybar) must resolve customSeq at tap time');
});

test('Kitty stack depth is capped so the <999u reset always clears it', () => {
  const guard = makeGuard();
  guard.ingestOutput('\x1b[>1u'.repeat(1000), 1000);
  assert.equal(guard.escSequence(), KITTY_ESC);
  guard.ingestOutput('\x1b[<999u', 1001);
  guard.ingestOutput('\x1b[<u', 1002);
  assert.equal(guard.kittyKeyboard(), 0,
    'stack grew past the cap: <999u reset left a saved entry that a later pop restored');
});

test('custom Esc buttons resolve at tap time: Kitty on Gateway, lone ESC on a shell; legacy CSI-u migrates', () => {
  const guard = makeGuard();
  const ctx = { mouseGuard: guard };
  vm.runInNewContext([
    extractFnSource('escKeySeq'),
    extractFnSource('customSeq'),
    'this.customSeq = customSeq;',
  ].join('\n'), ctx);
  const semantic = { label: 'Esc', seq: '\x1b', desc: 'ESC', esc: true };
  const legacy = { label: 'Esc', seq: KITTY_ESC, desc: 'ESC[27u' };
  const other = { label: '⇧Tab', seq: '\x1b[Z', desc: '⇧Tab' };
  // Shell: semantic and legacy custom Esc both send lone 0x1b; other combo unchanged.
  assert.equal(ctx.customSeq(semantic), PLAIN_ESC);
  assert.equal(ctx.customSeq(legacy), PLAIN_ESC, 'legacy baked CSI-u must not leak onto a shell');
  assert.equal(ctx.customSeq(other), '\x1b[Z');
  // Kitty pane: both resolve to CSI 27 u.
  guard.ingestOutput('\x1b[>1u', 1000);
  assert.equal(ctx.customSeq(semantic), KITTY_ESC);
  assert.equal(ctx.customSeq(legacy), KITTY_ESC);
  assert.equal(ctx.customSeq(other), '\x1b[Z');
});
