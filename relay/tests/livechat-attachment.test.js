'use strict';
// HAR-25a / HAR-78: MuxLiveChat attachment lifecycle/state hygiene unit tests.
// Covers attachment identity/generation transitions, replace vs reattach, stale response fencing,
// AbortController cancellation, bounded retention and reconnect cursor reconciliation.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'livechat.js'), 'utf8');

function loadLib() {
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'livechat.js' });
  return sandbox.window.MuxLiveChat;
}
const lib = loadLib();
const { AbortController } = globalThis;

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeFetchKit() {
  const calls = [];
  function fetchImpl(name, params, opts) {
    const d = deferred();
    const call = {
      name,
      params: params || {},
      opts: opts || {},
      signal: opts && opts.signal,
      promise: d.promise,
      resolve: d.resolve,
      reject: d.reject,
    };
    calls.push(call);
    return d.promise;
  }
  return { calls, fetch: fetchImpl };
}

function makeClock() {
  const timers = [];
  let next = 1;
  return {
    setTimeout(fn, ms) {
      const id = next++;
      timers.push({ id, fn, ms, cancelled: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.find(x => x.id === id);
      if (t) t.cancelled = true;
    },
    pending() { return timers.filter(t => !t.cancelled); },
  };
}

function makeController(opts = {}) {
  const fetchKit = opts.fetchKit || makeFetchKit();
  const clock = opts.clock || makeClock();
  const events = [];
  let bottom = opts.bottom !== undefined ? opts.bottom : true;
  const controller = lib.createAttachmentController({
    entries: {},
    fetch: fetchKit.fetch,
    AbortController,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: opts.now || (() => 100000),
    isActive: opts.isActive || (() => true),
    atBottom: () => bottom,
    onReplace: (name, info) => events.push({ type: 'replace', name, info }),
    notify: (name, kind) => events.push({ type: 'notify', name, kind }),
  });
  return { controller, fetchKit, clock, events, entries: controller.entries, setBottom: v => { bottom = v; } };
}

function base(over = {}) {
  return {
    ok: true,
    tab: 'A',
    streamKey: 'root|leaf1',
    speaker: 'Leaf 1: one',
    rootSessionId: 'root',
    viewedSessionId: 'leaf1',
    processSessionId: 'root',
    leaf: { sessionId: 'leaf1', number: 1, name: 'one', label: 'Leaf 1: one', isRoot: false },
    fileSize: 2000,
    startOffset: 1000,
    endOffset: 2000,
    fileId: 'gen-1',
    startAnchor: 'sa1',
    endAnchor: 'ea1',
    liveStatus: '',
    hasOlder: false,
    hasNewer: false,
    reset: false,
    resetReason: '',
    events: [],
    ...over,
  };
}

test('attachment identity: leaf reset replaces state and attachGen; session switch drops the old attachment', async () => {
  const { controller, fetchKit, events, entries } = makeController();
  controller.activate('A');
  const e = controller.entry('A');
  assert.equal(e.status, 'idle');
  assert.deepEqual(Object.keys(entries), ['A']);

  controller.load('A');
  assert.equal(e.status, 'loading');
  assert.equal(fetchKit.calls.length, 1);
  assert.equal(fetchKit.calls[0].name, 'A');
  assert.deepEqual({ ...fetchKit.calls[0].params }, {});
  fetchKit.calls[0].resolve(base({ events: [{ id: 'a1', role: 'user', text: 'one' }] }));
  await e.loadPromise;
  assert.equal(e.status, 'ready');
  assert.equal(e.attachGen, 1);
  assert.equal(e.resetGen, 1);
  assert.deepEqual(Array.from(e.events, x => x.id), ['a1']);
  const readyId = lib.attachmentIdentity(e);
  assert.equal(readyId.session, 'A');
  assert.equal(readyId.viewedSessionId, 'leaf1');
  assert.ok(lib.sameAttachment(readyId, lib.attachmentIdentity(e)));

  controller.poll('A');
  assert.equal(fetchKit.calls.length, 2);
  assert.equal(fetchKit.calls[1].params.key, 'root|leaf1');
  assert.equal(fetchKit.calls[1].params.gen, 'gen-1');
  assert.equal(fetchKit.calls[1].params.sig, 'ea1');
  assert.equal(fetchKit.calls[1].params.after, 2000);
  const pollPromise = e.inflightPromise;
  fetchKit.calls[1].resolve(base({
    events: [{ id: 'a1', role: 'user', text: 'one' }, { id: 'a2', role: 'assistant', text: 'two' }],
    endOffset: 2100, endAnchor: 'ea2',
  }));
  await pollPromise;
  assert.equal(e.attachGen, 1, 'same-leaf poll is a reattach and keeps the attachment generation');
  assert.deepEqual(Array.from(e.events, x => x.id), ['a1', 'a2']);
  assert.equal(e.endOffset, 2100);

  // Leaf replacement arrives as a reset snapshot with a new stream key/viewed leaf.
  controller.poll('A');
  const leafPoll = e.inflightPromise;
  fetchKit.calls[2].resolve(base({
    reset: true, resetReason: 'leaf-changed', streamKey: 'root|leaf2', speaker: 'Leaf 2: two',
    viewedSessionId: 'leaf2', leaf: { sessionId: 'leaf2', number: 2, name: 'two', label: 'Leaf 2: two', isRoot: false },
    startOffset: 500, endOffset: 900, events: [{ id: 'b1', role: 'user', text: 'leaf2' }],
  }));
  await leafPoll;
  assert.equal(e.attachGen, 2);
  assert.equal(e.resetGen, 2);
  assert.deepEqual(Array.from(e.events, x => x.id), ['b1'], 'old leaf events are replaced, not retained');
  assert.match(e.boundaryLabel, /Now viewing Leaf 2: two/);
  assert.ok(events.some(x => x.type === 'replace' && x.info.identityChanged && x.info.nextViewed === 'leaf2'),
    'poll reset rejects the old leaf and notifies the replace hook with the new leaf identity');
  assert.ok(!lib.sameAttachment(readyId, lib.attachmentIdentity(e)));

  // Session switch removes the prior attachment entirely and creates fresh state for the new session.
  controller.activate('B');
  assert.deepEqual(Object.keys(entries), ['B']);
  assert.equal(entries.A, undefined);
  const b = entries.B;
  assert.equal(b.status, 'idle');
  assert.equal(b.attachGen, 0);
  assert.equal(b.events.length, 0);
  assert.ok(events.some(x => x.type === 'replace' && x.info.sessionSwitch));

  // Returning to A starts fresh again (no hidden per-session cache).
  controller.activate('A');
  assert.deepEqual(Object.keys(entries), ['A']);
  assert.equal(entries.A.status, 'idle');
  assert.equal(entries.A.events.length, 0);
  assert.equal(entries.A.attachGen, 0);
});

test('late poll and paging settlements from a replaced attachment cannot unlock or poison the new one', async () => {
  const { controller, fetchKit } = makeController();
  controller.load('A');
  const e = controller.entry('A');
  fetchKit.calls[0].resolve(base({
    hasOlder: true, startOffset: 1000, endOffset: 2000,
    events: [{ id: 'a1', role: 'user', text: 'A' }],
  }));
  await e.loadPromise;

  // Start a poll on leaf1, then replace the leaf while it is still in flight.
  controller.poll('A');
  const oldPollCall = fetchKit.calls[1];
  const oldPollPromise = e.inflightPromise;
  assert.equal(e.inflight, true);
  const info = controller.applyTail('A', base({
    streamKey: 'root|leaf2', viewedSessionId: 'leaf2', speaker: 'Leaf 2: two',
    leaf: { sessionId: 'leaf2', number: 2, name: 'two', label: 'Leaf 2: two', isRoot: false },
    hasOlder: true, startOffset: 800, endOffset: 900,
    events: [{ id: 'b1', role: 'user', text: 'B' }],
  }));
  assert.equal(info.identityChanged, true);
  assert.equal(oldPollCall.signal.aborted, true, 'replacement aborts the old poll signal');
  assert.equal(e.attachGen, 2);
  assert.equal(e.inflight, false);

  // New poll on leaf2 is pending.
  controller.poll('A');
  const newPollCall = fetchKit.calls[2];
  const newPollPromise = e.inflightPromise;
  assert.equal(e.inflight, true);
  assert.equal(newPollCall.signal.aborted, false);

  // Old poll resolves late with an error: must not clear the new inflight lock or stamp an error.
  oldPollCall.resolve({ ok: false, code: 'stale-session', detail: 'old' });
  await oldPollPromise;
  assert.equal(e.inflight, true, 'late old poll settlement must not clear the new lock');
  assert.equal(e.lastError, '');
  assert.equal(e.code, '');
  assert.equal(e.status, 'ready');
  assert.deepEqual(Array.from(e.events, x => x.id), ['b1']);

  // Start paging on leaf2, then replace with leaf3 before it settles.
  controller.loadEarlier('A');
  const oldOlderCall = fetchKit.calls[3];
  const oldOlderPromise = e.olderPromise;
  assert.equal(e.loadingOlder, true);
  const info2 = controller.applyTail('A', base({
    streamKey: 'root|leaf3', viewedSessionId: 'leaf3', speaker: 'Leaf 3: three',
    leaf: { sessionId: 'leaf3', number: 3, name: 'three', label: 'Leaf 3: three', isRoot: false },
    hasOlder: true, startOffset: 300, endOffset: 500,
    events: [{ id: 'c1', role: 'user', text: 'C' }],
  }));
  assert.equal(info2.identityChanged, true);
  assert.equal(oldOlderCall.signal.aborted, true);
  assert.equal(newPollCall.signal.aborted, true, 'replacement also aborts the current poll');
  assert.equal(e.loadingOlder, false);

  controller.loadEarlier('A');
  const newOlderCall = fetchKit.calls[4];
  assert.equal(e.loadingOlder, true);

  // Late rejection from the old paging request must not clear the new paging lock or set olderError.
  oldOlderCall.reject(new Error('late old older failure'));
  await oldOlderPromise;
  await Promise.resolve();
  assert.equal(e.loadingOlder, true, 'late old paging rejection must not clear the new lock');
  assert.equal(e.olderError, '');
  assert.deepEqual(Array.from(e.events, x => x.id), ['c1']);

  newOlderCall.resolve(base({
    streamKey: 'root|leaf3', viewedSessionId: 'leaf3', speaker: 'Leaf 3: three',
    startOffset: 100, endOffset: 500, hasOlder: false,
    events: [{ id: 'old', role: 'assistant', text: 'older' }],
  }));
  await e.olderPromise;
  assert.equal(e.loadingOlder, false);
  assert.deepEqual(Array.from(e.events, x => x.id), ['old', 'c1']);

  // The abandoned poll from leaf2 also rejected late; the current state stays clean.
  newPollCall.reject(new Error('late network failure'));
  await newPollPromise;
  assert.equal(e.lastError, '');
  assert.equal(e.status, 'ready');
  assert.deepEqual(Array.from(e.events, x => x.id), ['old', 'c1']);
});

test('session replacement aborts in-flight work and ignores its late rejection', async () => {
  const { controller, fetchKit } = makeController();
  controller.load('A');
  const call = fetchKit.calls[0];
  const e = controller.entry('A');
  const loadPromise = e.loadPromise;
  assert.equal(call.signal.aborted, false);

  controller.activate('B');
  assert.equal(call.signal.aborted, true);
  call.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  await loadPromise;
  assert.equal(controller.entries.A, undefined);
  const b = controller.entry('B');
  assert.equal(b.status, 'idle');
  assert.equal(b.code, '');
  assert.equal(b.lastError, '');
});

test('retention caps retained events and chars; oldest trim happens at bottom and sets hasOlder', () => {
  const { controller, setBottom } = makeController();
  controller.activate('A');
  const e = controller.entry('A');
  const many = Array.from({ length: 1001 }, (_, i) => ({ id: 'e' + i, role: 'user', text: 'x' }));
  const res = controller.appendEvents(e, many, { atBottom: true });
  assert.equal(res.added, 1001);
  assert.equal(e.events.length, lib.ATTACH_MAX_EVENTS);
  assert.equal(e.events[0].id, 'e1');
  assert.equal(e.events[e.events.length - 1].id, 'e1000');
  assert.equal(e.hasOlder, true, 'dropping oldest marks older history available');
  assert.equal(e.ids.has('e0'), false);
  assert.equal(e.byId.e0, undefined);
  assert.equal(e.chars, 1000);

  // While scrolled up, oldest entries are not dropped; trimming is deferred until back at bottom.
  controller.activate('B');
  const b = controller.entry('B');
  setBottom(false);
  const more = Array.from({ length: 1005 }, (_, i) => ({ id: 'm' + i, role: 'user', text: 'y' }));
  controller.appendEvents(b, more, { atBottom: false });
  assert.equal(b.events.length, 1005);
  assert.equal(b.trimPending, true);
  assert.equal(b.hasOlder, false);
  assert.equal(controller.trimAtBottom('B'), 0, 'not at bottom yet');
  setBottom(true);
  assert.equal(controller.trimAtBottom('B'), 5);
  assert.equal(b.events.length, lib.ATTACH_MAX_EVENTS);
  assert.equal(b.events[0].id, 'm5');
  assert.equal(b.hasOlder, true);
  assert.equal(b.trimPending, false);

  // Character budget drops oldest events too; a revision of an existing event id does not duplicate it.
  controller.activate('C');
  const c = controller.entry('C');
  controller.appendEvents(c, [
    { id: 'h1', role: 'assistant', text: 'x'.repeat(600000) },
    { id: 'h2', role: 'assistant', text: 'y'.repeat(600000) },
  ], { atBottom: true });
  assert.equal(c.events.length, 1);
  assert.equal(c.events[0].id, 'h2');
  assert.ok(c.chars <= lib.ATTACH_MAX_CHARS);
  assert.equal(c.hasOlder, true);
  controller.appendEvents(c, [{ id: 'h2', role: 'assistant', text: 'z' }], { atBottom: true });
  assert.equal(c.events.length, 1);
  assert.equal(c.events[0].text, 'z');
  assert.equal(c.chars, 1);
});

test('load-earlier at the retention cap keeps the fetched older page visible until trimming at bottom', async () => {
  const { controller, fetchKit, setBottom } = makeController();
  controller.activate('A');
  const e = controller.entry('A');
  controller.appendEvents(e, Array.from({ length: 1000 }, (_, i) => ({ id: 'e' + i, role: 'user', text: 'x' })), { atBottom: true });
  e.status = 'ready'; e.streamKey = 'root|leaf1'; e.fileId = 'gen-1';
  e.startOffset = 5000; e.startAnchor = 'sa-top'; e.endOffset = 6000; e.hasOlder = true;
  assert.equal(e.events.length, 1000);
  fetchKit.calls.length = 0;
  setBottom(false);
  controller.loadEarlier('A');
  assert.equal(fetchKit.calls.length, 1);
  fetchKit.calls[0].resolve(base({
    events: Array.from({ length: 5 }, (_, i) => ({ id: 'old' + i, role: 'assistant', text: 'older' })),
    startOffset: 4900, startAnchor: 'sa-old', hasOlder: true, endOffset: 6000,
  }));
  await e.olderPromise;
  assert.deepEqual(Array.from(e.events.slice(0, 5), x => x.id), ['old0', 'old1', 'old2', 'old3', 'old4'],
    'fetched older page stays at the front instead of being discarded by a front trim');
  assert.equal(e.events.length, 1005);
  assert.equal(e.startOffset, 4900);
  assert.equal(e.trimPending, true);
  assert.equal(controller.trimAtBottom('A'), 0, 'trim stays deferred while scrolled up');
  setBottom(true);
  assert.equal(controller.trimAtBottom('A'), 5);
  assert.equal(e.events.length, 1000);
  assert.equal(e.events[0].id, 'e0');
  assert.equal(e.trimPending, false);
  assert.equal(e.frontTrimmed, true);
});

test('front-trimmed retention rebases paging from a fresh tail and restores discarded events (including startOffset 0)', async () => {
  for (const initialStart of [0, 1000]) {
    const { controller, fetchKit } = makeController();
    controller.activate('A');
    const e = controller.entry('A');
    const initial = Array.from({ length: 1000 }, (_, i) => ({ id: 'a' + i, role: 'user', text: 'x' }));
    controller.load('A');
    fetchKit.calls[0].resolve(base({
      events: initial, startOffset: initialStart, endOffset: initialStart + 1000,
      startAnchor: 'sa-init', endAnchor: 'ea-init', hasOlder: initialStart > 0,
    }));
    await e.loadPromise;
    assert.equal(e.events.length, 1000);

    // A tail append at the bottom drops a0..a4 and marks the front as trimmed; the old cursor is stale.
    controller.poll('A');
    const pollPromise = e.inflightPromise;
    const fresh = [{ id: 'p0', role: 'user', text: 'y' }, { id: 'p1', role: 'user', text: 'y' },
      { id: 'p2', role: 'user', text: 'y' }, { id: 'p3', role: 'user', text: 'y' }, { id: 'p4', role: 'user', text: 'y' }];
    fetchKit.calls[1].resolve(base({ events: fresh, endOffset: initialStart + 1005, endAnchor: 'ea2' }));
    await pollPromise;
    assert.equal(e.frontTrimmed, true);
    assert.equal(e.events.length, 1000);
    assert.equal(e.ids.has('a0'), false);
    assert.equal(e.startOffset, initialStart, 'stale cursor remains until rebase');

    // Load earlier must first rebase from a fresh tail (no before cursor), then page before the new cursor.
    const firstEarlier = controller.loadEarlier('A');
    const firstPromise = e.olderPromise;
    assert.equal(fetchKit.calls.length, 3);
    assert.deepEqual({ ...fetchKit.calls[2].params }, {}, 'rebase asks for the fresh tail');
    fetchKit.calls[2].resolve(base({
      events: initial.slice(500).concat(fresh), startOffset: 500, endOffset: 1100,
      startAnchor: 'sa-fresh', endAnchor: 'ea-fresh', hasOlder: true,
    }));
    await firstPromise;
    assert.equal(fetchKit.calls.length, 4, 'rebased tail immediately pages before its known cursor');
    assert.equal(fetchKit.calls[3].params.before, 500);
    const secondPromise = e.olderPromise;
    fetchKit.calls[3].resolve(base({
      events: initial.slice(0, 500), startOffset: 0, endOffset: 500,
      startAnchor: 'sa0', endAnchor: 'ea0', hasOlder: false,
    }));
    await secondPromise;
    assert.deepEqual(Array.from(e.events.slice(0, 5), x => x.id), ['a0', 'a1', 'a2', 'a3', 'a4'],
      'the discarded events are loadable again after the cursor rebase');
    assert.equal(e.events.length, 1005);
    assert.equal(e.startOffset, 0);
    assert.equal(e.hasOlder, false);
    assert.equal(e.trimPending, true, 'older page stays visible until the reader returns to the bottom');
    assert.ok(firstEarlier === e);
  }
});

test('a fresh-tail rebase that itself exceeds the character cap at offset zero is deferred, not front-trimmed', async () => {
  const { controller, fetchKit, setBottom } = makeController();
  controller.activate('A');
  const e = controller.entry('A');
  const initial = Array.from({ length: 1000 }, (_, i) => ({ id: 'a' + i, role: 'user', text: 'x' }));
  controller.load('A');
  fetchKit.calls[0].resolve(base({ events: initial, startOffset: 0, endOffset: 1000, hasOlder: true }));
  await e.loadPromise;
  controller.poll('A');
  const pollPromise = e.inflightPromise;
  fetchKit.calls[1].resolve(base({
    events: [{ id: 'p0', role: 'user', text: 'y' }], endOffset: 1100, endAnchor: 'ea2',
  }));
  await pollPromise;
  assert.equal(e.frontTrimmed, true);
  setBottom(false);
  controller.loadEarlier('A');
  const rebasePromise = e.olderPromise;
  assert.equal(fetchKit.calls.length, 3);
  assert.deepEqual({ ...fetchKit.calls[2].params }, {});
  // The fresh tail itself exceeds the 1M-char budget and reports offset zero (no older cursor).
  fetchKit.calls[2].resolve(base({
    events: [
      { id: 'huge1', role: 'assistant', text: 'h'.repeat(600000) },
      { id: 'huge2', role: 'assistant', text: 'j'.repeat(600000) },
    ],
    startOffset: 0, endOffset: 1400000, startAnchor: 'sa-huge', endAnchor: 'ea-huge', hasOlder: false,
  }));
  await rebasePromise;
  assert.deepEqual(Array.from(e.events, x => x.id), ['huge1', 'huge2'],
    'rebasing must not discard the fresh tail leading events');
  assert.equal(e.startOffset, 0);
  assert.equal(e.hasOlder, false);
  assert.equal(e.trimPending, true, 'retention is deferred until the reader returns to the bottom');
  assert.equal(fetchKit.calls.length, 3, 'no paging request is issued when the offset is already zero');
  assert.equal(controller.trimAtBottom('A'), 0, 'not at bottom yet');
  setBottom(true);
  assert.equal(controller.trimAtBottom('A'), 1);
  assert.deepEqual(Array.from(e.events, x => x.id), ['huge2']);
});

test('front-trimmed paging rebase that discovers a leaf replacement stays on the new leaf and does not page it', async () => {
  const { controller, fetchKit, events, setBottom } = makeController();
  controller.activate('A');
  const e = controller.entry('A');
  const initial = Array.from({ length: 1000 }, (_, i) => ({ id: 'a' + i, role: 'user', text: 'x' }));
  controller.load('A');
  fetchKit.calls[0].resolve(base({ events: initial, startOffset: 0, endOffset: 1000, hasOlder: true }));
  await e.loadPromise;
  controller.poll('A');
  const pollPromise = e.inflightPromise;
  fetchKit.calls[1].resolve(base({
    events: [{ id: 'p0', role: 'user', text: 'y' }], endOffset: 1100, endAnchor: 'ea2',
  }));
  await pollPromise;
  assert.equal(e.frontTrimmed, true);
  setBottom(false);
  events.length = 0;
  controller.loadEarlier('A');
  const rebasePromise = e.olderPromise;
  assert.equal(fetchKit.calls.length, 3);
  const replacement = Array.from({ length: 1001 }, (_, i) => ({ id: 'b' + i, role: 'assistant', text: 'z' }));
  fetchKit.calls[2].resolve(base({
    streamKey: 'root|leaf2', speaker: 'Leaf 2: two', viewedSessionId: 'leaf2',
    leaf: { sessionId: 'leaf2', number: 2, name: 'two', label: 'Leaf 2: two', isRoot: false },
    events: replacement, startOffset: 100, endOffset: 1101, hasOlder: true,
  }));
  await rebasePromise;
  assert.equal(e.events.length, 1000, 'a leaf replacement applies normal retention immediately');
  assert.deepEqual(Array.from(e.events, x => x.id), replacement.slice(1).map(x => x.id));
  assert.match(e.boundaryLabel, /Leaf 2: two/, 'the new leaf boundary must be preserved');
  assert.equal(fetchKit.calls.length, 3, 'must not auto-page the newly discovered leaf');
  assert.ok(events.some(x => x.type === 'replace'), 'leaf replacement is reported');
  assert.ok(events.some(x => x.type === 'notify' && x.kind === 'poll'));
});

test('an aborted load cannot wedge the attachment in loading', async () => {
  const a = makeController();
  a.controller.activate('A');
  const ea = a.controller.entry('A');
  a.controller.load('A');
  a.controller.abort('A');
  assert.equal(ea.status, 'unavailable');
  assert.equal(ea.code, 'aborted');
  assert.equal(ea.attemptedAt, 0);
  assert.ok(a.events.some(x => x.type === 'notify' && x.kind === 'status'));

  const b = makeController();
  b.controller.activate('A');
  const eb = b.controller.entry('A');
  b.controller.load('A');
  b.fetchKit.calls[0].resolve({ ok: false, code: 'aborted', detail: 'backgrounded' });
  await eb.loadPromise;
  assert.equal(eb.status, 'unavailable');
  assert.equal(eb.code, 'aborted');
  assert.equal(eb.attemptedAt, 0);
  assert.ok(b.events.some(x => x.type === 'notify' && x.kind === 'status'));

  const c = makeController();
  c.controller.activate('A');
  const ec = c.controller.entry('A');
  c.controller.load('A');
  c.fetchKit.calls[0].reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  await ec.loadPromise;
  assert.equal(ec.status, 'unavailable');
  assert.equal(ec.code, 'aborted');
  assert.equal(ec.attemptedAt, 0);
  assert.ok(c.events.some(x => x.type === 'notify' && x.kind === 'status'));
});

test('applyTail never reactivates an abandoned session attachment', async () => {
  const { controller, fetchKit } = makeController();
  controller.activate('A');
  controller.load('A');
  fetchKit.calls[0].resolve(base({ events: [{ id: 'a1', role: 'user', text: 'A' }] }));
  await controller.entry('A').loadPromise;
  controller.activate('B');
  const b = controller.entry('B');
  controller.load('B');
  const bLoad = fetchKit.calls[1];
  const info = controller.applyTail('A', base({
    reset: true, resetReason: 'leaf-changed', streamKey: 'root|leaf2', viewedSessionId: 'leaf2',
    events: [{ id: 'stale', role: 'user', text: 'stale A2' }],
  }));
  assert.equal(info.missing, true);
  assert.equal(info.identityChanged, false);
  assert.deepEqual(Object.keys(controller.entries), ['B'], 'missing attachment must not be reactivated');
  assert.equal(controller.activeSession(), 'B');
  assert.equal(bLoad.signal.aborted, false, 'current session load must not be aborted');
  assert.equal(b.status, 'loading');
  assert.equal(b.events.length, 0);
  fetchKit.calls[1].resolve(base({ events: [{ id: 'b1', role: 'user', text: 'B' }] }));
  await b.loadPromise;
  assert.deepEqual(Array.from(b.events, x => x.id), ['b1']);
});

test('same-session reconnect reconciles immediately from saved cursor and bypasses load backoff', async () => {
  const { controller, fetchKit, events } = makeController();
  controller.load('A');
  const e = controller.entry('A');
  fetchKit.calls[0].resolve(base({
    endOffset: 2000, endAnchor: 'ea1',
    events: [{ id: 'a1', role: 'user', text: 'A' }],
  }));
  await e.loadPromise;
  const genBefore = e.attachGen;
  fetchKit.calls.length = 0;
  events.length = 0;

  controller.reconcile('A');
  assert.equal(fetchKit.calls.length, 1, 'immediate reconcile issues a poll, not a fresh load');
  assert.deepEqual({ ...fetchKit.calls[0].params }, { key: 'root|leaf1', gen: 'gen-1', sig: 'ea1', after: 2000 });
  const pollPromise = e.inflightPromise;
  fetchKit.calls[0].resolve(base({
    events: [{ id: 'a1', role: 'user', text: 'A' }, { id: 'a2', role: 'assistant', text: 'B' }],
    endOffset: 2100, endAnchor: 'ea2',
  }));
  await pollPromise;
  assert.equal(e.attachGen, genBefore, 'reattach keeps attachment identity');
  assert.deepEqual(Array.from(e.events, x => x.id), ['a1', 'a2'], 'cursor replay does not duplicate existing ids');
  assert.equal(e.endOffset, 2100);
  assert.equal(e.boundaryLabel, '', 'same-leaf reattach does not add a switch boundary');

  // An unavailable entry inside the 5s load backoff must recover immediately on reconnect.
  e.status = 'unavailable';
  e.attemptedAt = 100000;
  e.code = 'unavailable';
  fetchKit.calls.length = 0;
  controller.reconcile('A');
  assert.equal(fetchKit.calls.length, 1, 'reconnect bypasses the 5s load backoff');
  assert.deepEqual({ ...fetchKit.calls[0].params }, {});
  fetchKit.calls[0].resolve(base({
    events: [{ id: 'r1', role: 'assistant', text: 'recovered' }],
    endOffset: 2200, endAnchor: 'ea3',
  }));
  await e.loadPromise;
  assert.equal(e.status, 'ready');
  assert.deepEqual(Array.from(e.events, x => x.id), ['r1']);
});
