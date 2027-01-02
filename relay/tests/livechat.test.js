'use strict';
// HAR-61: structured live Gateway events - owner-gated relay bridge + role-separated renderer rules.
// The event fixture was captured from a REAL live Gateway transcript excerpt (normalized by muxd):
// operator turn, assistant prose, thinking, tool calls/results, Gateway peer messages, system and
// compaction records. Nothing here cuts up a terminal screen.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const WebSocket = require('ws');
const { RelayHarness, HOST_CAPS, waitFor } = require('./harness');

const EVENTS_FIXTURE = path.join(__dirname, 'fixtures', 'har61-livechat-events.json');
const FIXTURE = JSON.parse(fs.readFileSync(EVENTS_FIXTURE, 'utf8'));
const RENDER_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'livechat.js'), 'utf8');

function loadRenderer() {
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(RENDER_SRC, sandbox, { filename: 'livechat.js' });
  return sandbox.window.MuxLiveChat;
}

const SESSION = 'tab-2bf8';

test('real fixture keeps speaker roles separate and groups labelled runs', () => {
  const LC = loadRenderer();
  const events = FIXTURE.events;
  const roles = events.reduce((acc, ev) => { acc[ev.role] = (acc[ev.role] || 0) + 1; return acc; }, {});
  assert.deepEqual(Object.keys(roles).sort(), ['assistant', 'compaction', 'peer', 'system', 'thought', 'tool', 'toolcall', 'user']);
  assert.equal(roles.user, 1, 'only the real operator message is a user event');
  assert.equal(roles.peer, 2, 'cross-session and Gateway peer messages stay peer events');

  // Cross-session message must never look like the operator in the rendered data.
  const peer = events.find(e => e.peer && e.peer.senderSession === '0206159d-3ece-42fd-9dcb-6ab82d48e833');
  assert.ok(peer, 'cross-session peer message present in the real fixture');
  assert.equal(peer.role, 'peer');
  assert.equal(peer.peer.kind, 'message');
  assert.ok(!peer.text.includes('[message from another session'));

  const grouped = LC.assignShowWho([
    { id: 'a1', role: 'assistant', text: 'first' },
    { id: 't1', role: 'thought', text: 'thinking meanwhile' },
    { id: 'a2', role: 'assistant', text: 'second' },
    { id: 'u1', role: 'user', text: 'operator' },
    { id: 'u2', role: 'user', text: 'operator again' },
    { id: 'p1', role: 'peer', text: 'peer body', peer: { sender: 'Leaf 21', kind: 'reply', summary: 's' } },
    { id: 'c1', role: 'toolcall', text: 'read', toolName: 'Leaf' },
    { id: 'r1', role: 'tool', text: 'ok', toolName: 'Leaf' },
    { id: 'r2', role: 'tool', text: 'ok2', toolName: 'Leaf' },
    { id: 'a3', role: 'assistant', text: 'after tools' },
  ]);
  assert.deepEqual(Array.from(grouped, g => g.showWho), [true, false, false, true, false, true, true, false, false, true]);
  // consecutive assistant prose is one speaker run (thought does not break it or impersonate the user)
  assert.equal(LC.speakerKey({ role: 'peer', peer: { sender: 'Leaf 21' } }), 'peer:Leaf 21');
  assert.equal(LC.speakerKey({ role: 'thought' }), 'thought');
});

async function withRelay(t, caps, fn) {
  const harness = new RelayHarness();
  try {
    await harness.start();
    const host = await harness.connectHost([
      { name: SESSION, sessionId: '', alive: true, created: Date.now(), cols: 209, rows: 51,
        owner: 'muxtee', gridOwner: 'local', hasCommand: true, shellOnly: false, ready: true, tool: 'claude' },
    ], { caps });
    try { await fn({ harness, host }); } finally { host.close(); }
  } finally {
    await harness.stop();
  }
}

function respondLiveChat(host, seen, extra) {
  host.ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    if (!m || m.t !== 'livechat') return;
    seen.push(m);
    host.ws.send(JSON.stringify({ t: 'livechatr', s: m.s, rid: m.rid, ...extra(m) }));
  });
}

test('relay bridges livechat requests to the PC host and sanitizes the reply', async t => {
  await withRelay(t, [...HOST_CAPS, 'livechat'], async ({ harness, host }) => {
    const seen = [];
    respondLiveChat(host, seen, m => ({
      ok: true, tab: m.s, streamKey: FIXTURE.streamKey, speaker: FIXTURE.speaker,
      rootSessionId: 'd02db832-ace0-42b6-948d-d98a6bd80e4d', viewedSessionId: '674546f0-5a0e-453b-8612-cfbbaa3275c8',
      processSessionId: 'd02db832-ace0-42b6-948d-d98a6bd80e4d',
      leaf: { sessionId: '674546f0-5a0e-453b-8612-cfbbaa3275c8', number: 13, name: 'babyboy', label: 'Leaf 13: babyboy', isRoot: false },
      fileSize: 123456, startOffset: 100, endOffset: 200, fileId: 'gen-1', startAnchor: 'sa', endAnchor: 'ea',
      hasOlder: true, hasNewer: false,
      reset: false, resetReason: '',
      events: FIXTURE.events,
      transcriptPath: 'C:\\Users\\Ahmed\\.claude\\projects\\secret.jsonl', // must never reach the browser
    }));

    const res = await harness.request('GET', `/api/livechat/${SESSION}?after=100&key=${encodeURIComponent(FIXTURE.streamKey)}&gen=gen-1&sig=ea`);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.streamKey, FIXTURE.streamKey);
    assert.equal(res.body.speaker, 'Leaf 13: babyboy');
    assert.equal(res.body.leaf.number, 13);
    assert.equal(res.body.reset, false);
    assert.equal(res.body.hasOlder, true);
    assert.equal(res.body.fileId, 'gen-1');
    assert.equal(res.body.startAnchor, 'sa');
    assert.equal(res.body.endAnchor, 'ea');
    assert.equal(res.body.events.length, FIXTURE.events.length);
    assert.equal(res.body.events.find(e => e.role === 'peer').role, 'peer');
    assert.ok(!JSON.stringify(res.body).includes('transcriptPath'), 'path field stripped');
    assert.ok(!JSON.stringify(res.body).includes('secret.jsonl'), 'raw path never exposed');

    assert.equal(seen.length, 1);
    assert.equal(seen[0].t, 'livechat');
    assert.equal(seen[0].s, SESSION);
    assert.equal(seen[0].after, 100);
    assert.equal(seen[0].before, undefined);
    assert.equal(seen[0].key, FIXTURE.streamKey);
    assert.equal(seen[0].gen, 'gen-1');
    assert.equal(seen[0].sig, 'ea');
    assert.ok(seen[0].rid);
  });
});

test('relay validates cursors and passes before pages through', async t => {
  await withRelay(t, [...HOST_CAPS, 'livechat'], async ({ harness, host }) => {
    const seen = [];
    respondLiveChat(host, seen, m => m.before !== undefined
      ? { ok: true, tab: m.s, streamKey: FIXTURE.streamKey, speaker: FIXTURE.speaker,
          fileSize: 1000, startOffset: 0, endOffset: Number(m.before), hasOlder: false, hasNewer: true,
          reset: false, resetReason: '', events: FIXTURE.events.slice(0, 3) }
      : { ok: false, code: 'no-gateway-session', detail: 'no Gateway session is running under this tab' });

    const bad = await harness.request('GET', `/api/livechat/${SESSION}?after=abc`);
    assert.equal(bad.status, 400);
    assert.equal(bad.body.ok, false);
    assert.equal(bad.body.code, 'bad-cursor');
    const both = await harness.request('GET', `/api/livechat/${SESSION}?after=10&before=20`);
    assert.equal(both.status, 400);
    assert.equal(seen.length, 0, 'invalid cursors never reach the PC host');

    const before = await harness.request('GET', `/api/livechat/${SESSION}?before=50&key=${encodeURIComponent(FIXTURE.streamKey)}&gen=g2&sig=sa`);
    assert.equal(before.status, 200, before.text);
    assert.equal(before.body.events.length, 3);
    assert.equal(before.body.hasOlder, false);
    assert.equal(before.body.hasNewer, true);
    assert.equal(seen[0].before, 50);
    assert.equal(seen[0].after, undefined);
    assert.equal(seen[0].gen, 'g2');
    assert.equal(seen[0].sig, 'sa');

    const nope = await harness.request('GET', `/api/livechat/${SESSION}`);
    assert.equal(nope.status, 200);
    assert.equal(nope.body.ok, false);
    assert.equal(nope.body.code, 'no-gateway-session');

    const badName = await harness.request('GET', '/api/livechat/bad%2Fname');
    assert.equal(badName.status, 400);
  });
});

test('relay refuses an old host lacking livechat and gates public reads', async t => {
  await withRelay(t, HOST_CAPS, async ({ harness }) => {
    const unsupported = await harness.request('GET', `/api/livechat/${SESSION}`);
    assert.equal(unsupported.status, 503, unsupported.text);
    assert.equal(unsupported.body.ok, false);
    assert.equal(unsupported.body.code, 'unsupported');
    assert.match(String(unsupported.body.detail || ''), /livechat/i);
    assert.match(String(unsupported.headers['cache-control'] || ''), /no-store/i);

    // public (non-loopback, unauthenticated) request is owner-gated like every other /api route
    const pub = await harness.request('GET', `/api/livechat/${SESSION}`, undefined, { 'x-forwarded-for': '8.8.8.8' });
    assert.equal(pub.status, 401, pub.text);
  });
});

test('relay allowlists nested peer metadata and refuses over-budget event pages without slicing', async t => {
  await withRelay(t, [...HOST_CAPS, 'livechat'], async ({ harness, host }) => {
    const seen = [];
    let mode = 'peer';
    respondLiveChat(host, seen, () => mode === 'peer' ? ({
      ok: true, tab: SESSION, streamKey: FIXTURE.streamKey, speaker: 'Leaf 13: babyboy',
      fileSize: 1, startOffset: 0, endOffset: 1, fileId: 'g', startAnchor: '', endAnchor: '',
      hasOlder: false, hasNewer: false, reset: false, resetReason: '',
      events: [{
        id: 'p1', role: 'peer', text: 'redacted text only', ts: '2027-01-01T10:00:00Z',
        peer: { sender: 'Leaf 1', kind: 'message', summary: 'S'.repeat(900), text: 'RAW SECRET BODY', extra: 'drop me' },
      }],
    }) : ({
      ok: true, tab: SESSION, streamKey: FIXTURE.streamKey, speaker: 'Leaf 13: babyboy',
      fileSize: 1, startOffset: 0, endOffset: 1, fileId: 'g', startAnchor: '', endAnchor: '',
      hasOlder: false, hasNewer: false, reset: false, resetReason: '',
      events: Array.from({ length: 401 }, (_, i) => ({ id: 'e' + i, role: 'system', text: 'x' })),
    }));
    const res = await harness.request('GET', `/api/livechat/${SESSION}?after=0&key=${encodeURIComponent(FIXTURE.streamKey)}&gen=g&sig=x`);
    assert.equal(res.status, 200, res.text);
    const peer = res.body.events[0].peer;
    assert.equal(peer.text, undefined, 'nested raw peer body is never forwarded');
    assert.equal(peer.extra, undefined, 'only allowlisted peer keys survive');
    assert.ok(peer.summary.length <= 300);
    assert.equal(peer.sender, 'Leaf 1');
    mode = 'overflow';
    const over = await harness.request('GET', `/api/livechat/${SESSION}?after=0&key=${encodeURIComponent(FIXTURE.streamKey)}&gen=g&sig=x`);
    assert.equal(over.status, 200, over.text);
    assert.equal(over.body.ok, false, 'an over-budget host page is refused, not silently sliced');
    assert.equal(over.body.code, 'bad-host-reply');
  });
});

test('relay forwards a composer leaf fence immediately before the next input and only once', async t => {
  await withRelay(t, [...HOST_CAPS, 'livechat'], async ({ harness, host }) => {
    const hostSeen = [];
    host.ws.on('message', raw => {
      try { const m = JSON.parse(raw.toString()); if (m) hostSeen.push(m); } catch {}
    });
    const viewer = new WebSocket(`ws://127.0.0.1:${harness.port}/ws?session=${SESSION}&cols=100&rows=30`);
    await new Promise((res, rej) => { viewer.once('open', res); viewer.once('error', rej); });
    try {
      const acks = [];
      viewer.on('message', raw => {
        const s = raw.toString();
        if (s[0] === 'F') { try { acks.push(JSON.parse(s.slice(1))); } catch {} }
      });
      viewer.send('f' + JSON.stringify({ s: SESSION, rid: 'fence-1', key: FIXTURE.streamKey, leaf: '674546f0-5a0e-453b-8612-cfbbaa3275c8' }));
      viewer.send('ihello');
      await waitFor(() => hostSeen.some(m => m.t === 'i'), 'fenced input forwarded to host');
      const fenceIdx = hostSeen.findIndex(m => m.t === 'fence');
      const inputIdx = hostSeen.findIndex(m => m.t === 'i');
      assert.ok(fenceIdx >= 0 && fenceIdx < inputIdx, 'fence arrives before its input');
      const fence = hostSeen[fenceIdx];
      assert.equal(fence.kind, 'livechat');
      assert.equal(fence.s, SESSION);
      assert.equal(fence.rid, 'fence-1');
      assert.ok(fence.channelId, 'fence carries correlated client channel id');
      assert.equal(fence.key, FIXTURE.streamKey);
      assert.equal(fence.leaf, '674546f0-5a0e-453b-8612-cfbbaa3275c8');
      assert.equal(Buffer.from(hostSeen[inputIdx].d, 'base64').toString(), 'hello');
      // The host acknowledgement for that exact fence reaches only the originating client as F-frame.
      host.ws.send(JSON.stringify({ t: 'fencer', s: SESSION, rid: 'fence-1', channelId: fence.channelId, ok: true, key: fence.key, leaf: fence.leaf }));
      await waitFor(() => acks.some(a => a.rid === 'fence-1' && a.ok === true), 'correlated fence ack back to viewer');
      const before = hostSeen.length;
      viewer.send('iworld');
      await waitFor(() => hostSeen.slice(before).some(m => m.t === 'i'), 'plain input after fence');
      assert.equal(hostSeen.slice(before).filter(m => m.t === 'fence').length, 0, 'fence is one-shot');
    } finally {
      viewer.close();
    }
  });
});

test('relay single-flights identical livechat polls and rejects pending on host disconnect', async t => {
  await withRelay(t, [...HOST_CAPS, 'livechat'], async ({ harness, host }) => {
    const seen = [];
    host.ws.on('message', raw => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (!m || m.t !== 'livechat') return;
      seen.push(m);
      setTimeout(() => {
        host.ws.send(JSON.stringify({ t: 'livechatr', s: m.s, rid: m.rid, ok: true, tab: m.s,
          streamKey: FIXTURE.streamKey, speaker: FIXTURE.speaker, events: [],
          startOffset: 0, endOffset: 0, fileId: 'g', startAnchor: '', endAnchor: '',
          hasOlder: false, hasNewer: false, reset: false, resetReason: '' }));
      }, 120);
    });
    const url = `/api/livechat/${SESSION}?after=25&key=${encodeURIComponent(FIXTURE.streamKey)}&gen=g&sig=x`;
    const [a, b] = await Promise.all([harness.request('GET', url), harness.request('GET', url)]);
    assert.equal(a.status, 200, a.text);
    assert.equal(b.status, 200, b.text);
    assert.equal(seen.length, 1, 'two identical concurrent polls share one PC host round trip');

    // disconnect while a host request is pending -> immediate explicit host-offline, not a 5s hang
    const pendingSeenBefore = seen.length;
    host.ws.removeAllListeners('message');
    host.ws.on('message', raw => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m && m.t === 'livechat') seen.push(m);
    });
    const pendingReq = harness.request('GET', `/api/livechat/${SESSION}?after=77&key=k&gen=g&sig=x`);
    await waitFor(() => seen.length > pendingSeenBefore, 'pending host livechat message');
    host.close();
    const refused = await pendingReq;
    assert.equal(refused.status, 503, refused.text);
    assert.equal(refused.body.ok, false);
    assert.equal(refused.body.code, 'host-offline');
  });
});
