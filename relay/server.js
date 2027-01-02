// Multiplex app: relays browser terminals to muxd on the Windows PC. muxd owns the ConPTY sessions
// locally; this VPS mirrors them and stores lightweight web state. Legacy tmux sessions are reported
// only as blocking diagnostics. They are never created, attached, renamed, or killed by this relay.
const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync, execFile } = require('child_process');
const { durableJsonLoad, durableJsonWrite, durableJsonWriteAsync, durableWrite, fsyncDirectory, recoveryWriteFailureReport } = require('./durable-state');
const { createHealthAlerts, startHealthAlerts, degradedReasons } = require("./health-alerts");
const { createNotifier, createJournalNotifier } = require("./notify");
const { createRetention, pruneTranscripts: pruneTranscriptRetention } = require('./retention');
// Every acknowledged state mutation commits through durable-state.js before it is published in memory.
const { createLeaseConduit } = require('./lease-conduit');
const screenModel = require('./screen-model');
// The durable conversation: the same segmenter the phone runs, fed by the server's own screen model, so
// the Threads view has history whether or not a viewer was attached when the turns happened.
const { createThreadStore } = require('./thread-store');
// OSC 21338: the renderer's semantic element map. The relay strips the sequence from the byte
// stream (a browser must never see it) and forwards the decoded map as its own viewer frame.
const elementMap = require('./element-map');
// The write lease lives in muxd. This relay holds no lease key and makes no lease decision; the
// conduit forwards client-signed frames byte-for-byte and caches muxd's notices as UI hints only.
const leaseConduit = createLeaseConduit();
// Global state retention (the periodic whole-directory pass) lives in retention.js; it is installed
// after the stores it prunes are declared. Until then every gauge reads as null.
let _retention = null;
function retentionGauges() { return _retention ? _retention.gauges() : null; }
function hostTokenOk(t) { if (!HOST_TOKEN || !t || t.length !== HOST_TOKEN.length) return false; try { return crypto.timingSafeEqual(Buffer.from(t), Buffer.from(HOST_TOKEN)); } catch { return false; } }

const app = express();
const TEST_MODE = process.env.MUX_TEST_MODE === '1';
const TEST_MARKER = process.env.MUX_TEST_FIXTURE === '1';
const STATE_DIR = process.env.MUX_STATE_DIR || __dirname;
if (TEST_MODE && (!TEST_MARKER || String(process.env.MUX_BIND_HOST || '').trim() !== '127.0.0.1')) {
  throw new Error('MUX_TEST_MODE requires MUX_TEST_FIXTURE=1 and MUX_BIND_HOST=127.0.0.1');
}
fs.mkdirSync(STATE_DIR, { recursive: true });
const threadStore = createThreadStore(STATE_DIR);
// One debounced observation per session: output arrives in bursts, and segmenting on every chunk would
// cost the same work many times for one unchanged screen. A trailing observation is what sees the last
// frame of a burst, which is the one that carries a completed message.
const threadObserveTimers = new Map();
// No viewer means no session STATE object (`sessions` is created on attach), but the conversation must
// still be observed - that is the whole point of keeping it server-side. So the element-map strip state
// the feed needs lives per session here, outside the viewer state, and is dropped when the session ends.
const observeStrip = new Map();
function observeStripFor(name) {
  let strip = observeStrip.get(name);
  if (!strip) { strip = elementMap.createStripState(); observeStrip.set(name, strip); }
  return strip;
}
function forgetObserver(name) {
  const timer = threadObserveTimers.get(name);
  if (timer) { clearTimeout(timer); threadObserveTimers.delete(name); }
  observeStrip.delete(name);
  screenModel.dispose(name);
}
function observeThreadsSoon(name, cols) {
  if (!screenModel.available() || !name) return;
  const now = Date.now();
  const prev = threadObserveTimers.get(name);
  const firstAt = (prev && prev._firstAt) || now;
  if (prev) clearTimeout(prev);
  // Trailing debounce bounded at 2s: a repaint burst is observed once it goes quiet (settled screen), while
  // sustained output still gets periodic observations instead of starving forever.
  const delay = Math.max(0, Math.min(800, 2000 - (now - firstAt)));
  const timer = setTimeout(() => {
    threadObserveTimers.delete(name);
    screenModel.drain(name, alive => {
      if (!alive) return;
      try { threadStore.observe(name, screenModel.rows(name), cols); } catch (error) {
        console.error('[threads] observe failed for ' + name + ': ' + (error && error.message));
      }
    });
  }, delay);
  timer._firstAt = firstAt;
  if (timer.unref) timer.unref();
  threadObserveTimers.set(name, timer);
}
let persistenceFailure = '';
let persistenceBlocked = '';
function requirePersistenceWritable() {
  if (persistenceBlocked) throw new Error('persistence is blocked pending operator recovery: ' + persistenceBlocked);
}
// Async state writes to the SAME file must not overlap: each one reads the current file for the .bak,
// then renames and reads back, so two concurrent requests could interleave the backup, the rename and
// the in-memory `_projects` update. Chain them per path; a failed write does not break the chain.
const jsonStateWriteChains = new Map();
function serializeJsonStateWrite(file, run) {
  const previous = jsonStateWriteChains.get(file) || Promise.resolve();
  const next = previous.then(run);
  jsonStateWriteChains.set(file, next.then(() => {}, () => {}));
  return next;
}
async function writeJsonStateAsync(file, value) {
  requirePersistenceWritable();
  await serializeJsonStateWrite(file, () => durableJsonWriteAsync(file, value));
  persistenceFailure = "";
}
function writeJsonState(file, value) {
  requirePersistenceWritable();
  durableJsonWrite(file, value);
  persistenceFailure = '';
}
// The running projection's LIVENESS fields are transient by construction: every boot zeroes
// runningSyncedAt/runningVerified/syncedAt/appSyncedAt (below), so persisting them protects nothing —
// the next start discards them anyway. The bridge still pushes them on its ~12s liveness tick, and each
// push was rewriting the whole 401KB store twice (durableWrite writes the .bak then the file), which
// blocked the event loop for ~240-420ms on the box's spinning disk. So we persist projects.json only
// when the DURABLE subset actually changes: collections/decks/allChats plus the tab presentation the
// closed-GUI bridge owns. A push that only advances liveness updates memory and returns without a write.
const PROJECTS_VOLATILE_KEYS = new Set(['runningSessions', 'runningVerified', 'runningVerificationDetail',
  'runningSyncedAt', 'syncedAt', 'appSyncedAt']);
function projectsDurableSubset(value) {
  const out = {};
  for (const key of Object.keys(value || {}).sort()) {
    if (!PROJECTS_VOLATILE_KEYS.has(key)) out[key] = value[key];
  }
  return out;
}
// Did anything DURABLE change between what is live and the candidate? Cheap short-circuit first, then a
// JSON compare of the durable subset only. A false "unchanged" would silently drop a real edit, so the
// comparison is over every durable key, not a hand-picked few.
function projectsDurableChanged(next, prev) {
  const nextKeys = Object.keys(next || {}).filter(k => !PROJECTS_VOLATILE_KEYS.has(k));
  const prevKeys = Object.keys(prev || {}).filter(k => !PROJECTS_VOLATILE_KEYS.has(k));
  if (nextKeys.length !== prevKeys.length) return true;
  return JSON.stringify(projectsDurableSubset(next)) !== JSON.stringify(projectsDurableSubset(prev));
}
function writeBytesState(file, value) {
  requirePersistenceWritable();
  durableWrite(file, value);
  persistenceFailure = '';
}
function recordPersistenceFailure(error) {
  persistenceFailure = String(error && error.message || error || 'unknown persistence failure');
  if (error && (error.unknown || error.recoveryError))
    persistenceBlocked = persistenceFailure;
  console.error('[persistence] ' + persistenceFailure);
  return persistenceFailure;
}
function failPersistence(res, error) {
  recordPersistenceFailure(error);
  return res.status(503).json({ error: 'state persistence failed' });
}
app.use(express.json({ limit: '6mb' }));   // the desktop app pushes its whole projects projection
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON body' });
  return next(err);
});

// --- hl-auth gate: OWNER ONLY ----------------------------------------------------------------------
// Self-gate like the other harmonizerlabs apps: read the hl_session cookie, ask hl-auth's internal
// verify oracle, and allow only the owner. Not signed in -> bounce to /auth/login; signed in but not
// owner -> 403. Decision cached ~60s per cookie. Fails closed.
const HLAUTH_BASE = process.env.HLAUTH_BASE || 'http://127.0.0.1:4200';
const HL_KEY = process.env.HL_INTERNAL_KEY || '';
const HL_COOKIE = process.env.HLAUTH_COOKIE || 'hl_session';
const HL_LOGIN = (process.env.HLAUTH_PUBLIC_BASE || 'https://harmonizerlabs.cc') + '/auth/login';
const AUTH_CACHE_TTL_MS = Math.max(1, +process.env.MUX_AUTH_CACHE_TTL_MS || 60000);
const AUTH_CACHE_MAX = Math.max(1, +process.env.MUX_AUTH_CACHE_MAX || 512);
const _authCache = new Map();
function cookieVal(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : null;
}
async function isOwner(token, req) {
  if (!token) return false;
  const realIp = req && req.headers ? req.headers['x-real-ip'] : null;
  const userAgent = req && req.headers ? req.headers['user-agent'] : null;
  // The verdict now depends on what the client presented, so the cache key must too:
  // a token cached as owner from one address must not answer for another.
  const cacheKey = token + '\n' + (realIp || '') + '\n' + (userAgent || '');
  const now = Date.now();
  for (const [cachedToken, entry] of _authCache) {
    if (entry.exp <= now) _authCache.delete(cachedToken);
  }
  const hit = _authCache.get(cacheKey);
  if (hit) {
    _authCache.delete(cacheKey);
    _authCache.set(cacheKey, hit);
    return hit.owner;
  }
  try {
    const _verifyHeaders = { 'x-internal-key': HL_KEY, 'x-session-token': token };
    if (realIp) _verifyHeaders['x-forwarded-for'] = realIp;
    if (userAgent) _verifyHeaders['user-agent'] = userAgent;
    const r = await fetch(HLAUTH_BASE + '/internal/verify', { headers: _verifyHeaders });
    const j = await r.json();
    const owner = !!(j.authenticated && j.user && j.user.isOwner);
    _authCache.delete(cacheKey);
    while (_authCache.size >= AUTH_CACHE_MAX) _authCache.delete(_authCache.keys().next().value);
    _authCache.set(cacheKey, { exp: Date.now() + AUTH_CACHE_TTL_MS, owner });
    return owner;
  } catch { return false; }
}
function isTrustedLocal(req) {
  // Direct loopback with NO nginx forwarding header = a trusted local caller (the owner's desktop app
  // reaching in over its own owner-only SSH to this VPS). Public traffic always arrives via nginx,
  // which sets X-Forwarded-For, so it can never spoof this.
  const ra = req.socket.remoteAddress || '';
  return !req.headers['x-forwarded-for'] && (ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1');
}
// Loopback is NOT a trust boundary on this host: containers run with network_mode: host and share
// 127.0.0.1, so any compromised app satisfies isTrustedLocal(). Loopback therefore only admits the
// narrow desktop-bridge data routes below (each re-checks isTrustedLocal itself) and never grants
// terminal or general API access. Everything else requires the owner cookie.
const LOCAL_BRIDGE_ROUTES = [
  { m: 'GET',  p: /^\/api\/health\/?$/ },        // multiplex-healthcheck.timer polls this from loopback
  { m: 'POST', p: /^\/api\/projects\/?$/ },
  { m: 'POST', p: /^\/api\/running\/?$/ },
  { m: 'GET',  p: /^\/api\/app-commands\/?$/ },
];
function isLocalBridgeRoute(req) {
  const p = String(req.originalUrl || req.url || '').split('?')[0];
  return LOCAL_BRIDGE_ROUTES.some(r => r.m === req.method && r.p.test(p));
}
// Command consumption is a separate capability: loopback alone is not consumer identity.
// No owner cookie, host credential, or test-mode exemption substitutes for this token.
const COMMAND_BRIDGE_TOKEN = process.env.MUX_COMMAND_BRIDGE_TOKEN || '';
const COMMAND_BRIDGE_HEADER = 'x-mux-command-bridge';
function commandBridgeTokenOk(value) {
  if (!COMMAND_BRIDGE_TOKEN || typeof value !== 'string' || !value) return false;
  const presented = Buffer.from(value);
  const expected = Buffer.from(COMMAND_BRIDGE_TOKEN);
  return presented.length === expected.length && crypto.timingSafeEqual(presented, expected);
}
function isCommandBridgeRoute(req) {
  // Match Express's default case-insensitive routing, including its optional trailing slash.
  return req.method === 'POST'
    && /^\/api\/app-commands\/(?:lease|[^/]+\/ack)\/?$/i.test(String(req.path || ''));
}
// The PC pulls an upload's bytes over the same capability that leases commands (HAR-47).
function isUploadPullRoute(req) {
  return req.method === 'GET' && /^\/api\/app-commands\/uploads\/[^/]+\/[^/]+\/?$/i.test(String(req.path || ''));
}
function refuseUnlessCommandBridge(req, res) {
  if (!COMMAND_BRIDGE_TOKEN) return res.status(503).json({ error: 'command bridge credential not configured' });
  if (!isTrustedLocal(req) || !commandBridgeTokenOk(req.headers[COMMAND_BRIDGE_HEADER]))
    return res.status(403).json({ error: 'local command bridge credential required' });
  return null;
}
// Dedicated dispatch capability for the ops-bot fix factory. Deliberately narrow: it authorises
// exactly ONE route (POST /api/sessions/:name/relaunch) for an allowlisted session name, and
// nothing else. It is NOT the hl-auth service key and NOT an owner session, so a compromised
// ops-bot cannot use it to list sessions, attach a terminal, upload, or enqueue app-commands.
// muxd still resolves the command from its own manifest, so the relay never carries an executable.
const DISPATCH_KEY = process.env.MUX_DISPATCH_KEY || '';
const DISPATCH_SESSIONS = new Set(String(process.env.MUX_DISPATCH_SESSIONS || 'fixbot-worker')
  .split(',').map(s => s.trim()).filter(Boolean));
function dispatchRouteOk(req) {
  if (!DISPATCH_KEY || req.method !== 'POST') return false;
  const p = String(req.originalUrl || req.url || '').split('?')[0];
  const m = p.match(/^\/api\/sessions\/([^/]+)\/relaunch\/?$/);
  if (!m) return false;
  let name; try { name = decodeURIComponent(m[1]); } catch { return false; }
  if (!DISPATCH_SESSIONS.has(name)) return false;
  const t = String(req.headers['x-mux-dispatch-key'] || '');
  if (t.length !== DISPATCH_KEY.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(t), Buffer.from(DISPATCH_KEY)); } catch { return false; }
}
// Cross-Site WebSocket Hijacking guard for /ws: WebSocket upgrades are NOT covered by CORS and the
// browser auto-attaches the hl_session cookie, so a browser upgrade must present an allowlisted Origin.
// A missing Origin is a non-browser client (tests/tools) — allowed only under TEST_MODE.
const ALLOWED_WS_ORIGINS = (process.env.ALLOWED_WS_ORIGINS || 'https://harmonizerlabs.cc')
  .split(',').map(s => s.trim()).filter(Boolean);
function wsOriginOk(req) {
  const origin = req.headers.origin;
  if (!origin) return TEST_MODE;   // no Origin = not a browser; /ws is browser-only in prod
  return ALLOWED_WS_ORIGINS.includes(origin);
}
// TEST-ONLY loopback trust, and the ONLY definition of it — the HTTP gate and the /ws upgrade must
// consult the same function or they drift, which is exactly what happened: aa74650 correctly removed
// ambient loopback trust from BOTH, and the campaign's test path was then restored on the HTTP side
// only, so every viewer-attach test answered 1008 while every HTTP test passed.
//
// The campaign's relay tests were authored against a relay that trusted loopback outright. The fix is
// NOT to restore that bypass — master removed it on purpose, because containers run with
// network_mode: host and share 127.0.0.1, so any compromised co-tenant satisfied isTrustedLocal().
// Requiring BOTH an explicit MUX_TEST_MODE=1 opt-in AND a loopback peer keeps production posture
// bit-identical: MUX_TEST_MODE is never set in a deploy, so this returns false there and both call
// sites fall through to the real owner check. Same precedent as wsOriginOk above.
//
// Both halves are load-bearing and tests/ws-auth-gate.test.js proves each one separately: drop the
// TEST_MODE half and an unauthenticated loopback caller gets a terminal; drop the isTrustedLocal half
// and anything arriving through nginx (which stamps X-Forwarded-For) does.
function testModeLocalTrust(req) {
  const pathName = String(req.originalUrl || req.url || '').split('?')[0];
  // Intent recovery is explicitly owner-authenticated even in test mode: treating an intent id as a
  // local capability would make the durable browser journal a command-disclosure oracle.
  if (/^\/api\/app-commands\/by-intent\/[^/]+\/?$/.test(pathName)) return false;
  return TEST_MODE && isTrustedLocal(req);
}

function intentRecoveryRoute(req) {
  const pathName = String(req.originalUrl || req.url || '').split('?')[0];
  return req.method === 'GET' && /^\/api\/app-commands\/by-intent\/[^/]+\/?$/.test(pathName);
}
// Page pushes require a live per-fetch lease credential; reads remain owner-only.
const TRANSCRIPT_BRIDGE_HEADER = 'x-mux-transcript-bridge';
function isTranscriptBridgePush(req) {
  return req.method === 'POST'
    && /^\/api\/transcripts\/[^/]+$/.test(String(req.path || ''))
    && !!transcriptPushAuthority(req.params.sessionId || req.path.split('/').pop(), req.headers[TRANSCRIPT_BRIDGE_HEADER]);
}
app.use(async (req, res, next) => {
  // This gate must precede every owner/local/test exemption, including terminal ACK retries.
  if (isCommandBridgeRoute(req) || isUploadPullRoute(req)) {
    const refusal = refuseUnlessCommandBridge(req, res);
    if (refusal) return refusal;
    return next();
  }
  // INTEGRATION NOTE: r.2.16 arrived with a blanket `if (isTrustedLocal(req)) return next();` here.
  // That bypass was deliberately REMOVED on master — containers run network_mode: host and share
  // 127.0.0.1, so loopback is not a trust boundary and any compromised app satisfied it. Restoring it
  // while merging would have silently undone that fix, so the narrow route list below stands and the
  // transcript push gets its own scoped, token-checked exemption instead.
  if (isTranscriptBridgePush(req)) return next();   // re-verified in the route; see the transcript store
  if (isTrustedLocal(req) && isLocalBridgeRoute(req) && !intentRecoveryRoute(req)) return next();   // loopback admits ONLY the desktop-bridge routes
  if (dispatchRouteOk(req)) return next();   // scoped fix-factory dispatch capability
  if (testModeLocalTrust(req)) return next();
  // The native client credential (A1) governs the native client across the WHOLE owner surface, not
  // just /ws. A native app has no hl_session cookie to present, and A3 (full parity) has it drive the
  // same owner-gated /api/* routes the browser uses - create/kill/rename/heal/tail, and principal
  // registration - so the same credential is admitted here. Same token, same constant-time compare,
  // same env guard as the /ws upgrade gate; one credential, one auth path.
  // Strictly ADDITIVE: this branch only ADMITS a valid native credential and otherwise falls through to
  // the unchanged testMode/cookie logic below, so no existing request changes behaviour. A browser
  // sends no Authorization header and is untouched; a wrong Bearer simply meets the owner cookie gate.
  if (nativeViewerTokenOk(bearerViewerToken(req))) return next();
  if (await isOwner(cookieVal(req, HL_COOKIE), req)) return next();
  const tok = cookieVal(req, HL_COOKIE);
  if (!tok) {
    const prefix = req.headers['x-forwarded-prefix'] || process.env.PUBLIC_RETURN || '/multiplex';
    if ((req.headers.accept || '').includes('text/html')) return res.redirect(HL_LOGIN + '?next=' + encodeURIComponent(prefix));
    return res.status(401).json({ error: 'login required' });
  }
  return res.status(403).send('Forbidden â€” owner only.');
});

// Isolated fixture-only PC proxy. Production has this mapping in nginx; the bounded fixture
// supplies an explicit loopback target so the real browser page can use the same relay URL shape.
const TEST_PC_BASE = String(process.env.MUX_TEST_PC_BASE || '').replace(/\/+$/, '');
if (TEST_MODE && TEST_PC_BASE) {
  let testPcUrl;
  try { testPcUrl = new URL(TEST_PC_BASE); } catch { throw new Error('MUX_TEST_PC_BASE must be a valid loopback URL'); }
  if (testPcUrl.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1'].includes(testPcUrl.hostname))
    throw new Error('MUX_TEST_PC_BASE must target loopback over http');
  if (testPcUrl.username || testPcUrl.password || testPcUrl.pathname !== '/')
    throw new Error('MUX_TEST_PC_BASE must be a bare loopback origin');
  process.env.MUX_TEST_PC_BASE = testPcUrl.origin;
  app.use('/multiplex/pc', async (req, res, next) => {
    try {
      const target = TEST_PC_BASE + req.originalUrl.replace(/^\/multiplex\/pc/, '');
      const targetUrl = new URL(target);
      if (targetUrl.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1'].includes(targetUrl.hostname))
        return res.status(502).json({ error: 'fixture proxy target escaped loopback' });
      if (targetUrl.port !== testPcUrl.port)
        return res.status(502).json({ error: 'fixture proxy target changed port' });
      const headers = { accept: req.headers.accept || 'application/json' };
      if (!['GET', 'HEAD'].includes(req.method)) headers['Content-Type'] = 'application/json';
      if (req.headers.authorization) headers.authorization = req.headers.authorization;
      else if (process.env.MUX_TEST_PC_AUTH) headers.authorization = process.env.MUX_TEST_PC_AUTH;
      const upstream = await fetch(target, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : JSON.stringify(req.body || {}) });
      const text = await upstream.text();
      res.status(upstream.status).type(upstream.headers.get('content-type') || 'application/json').send(text);
    } catch (error) { next(error); }
  });
}

// THE BUILD STAMP IN index.html IS THE ONE VERSION FOR EVERY LOCAL SCRIPT IT SERVES. The pages are
// no-store, but a browser may still reuse a cached chats.js/picker.js/reader.js URL for hours after a
// deploy. Versioning every local script URL with the current stamp turns a new deploy into a new URL,
// so a warm tab cannot run an old module against a new page. All public HTML pages are pre-rendered
// once at startup from this same stamp; vendored files stay untouched (pinned). Local CSS is not
// versioned here (there are none outside vendor/ today; extend the same way if one is added).
const PUBLIC_DIR = path.join(__dirname, 'public');
function readPublicBuildStamp() {
  const page = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const match = /window\.__muxBuild\s*=\s*'([^']+)'/.exec(page);
  if (!match || !match[1]) throw new Error('relay/public/index.html must declare window.__muxBuild');
  return match[1];
}
const PUBLIC_BUILD_STAMP = readPublicBuildStamp();
function addVersionParam(src, version) {
  if (!src || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src)) return src;
  const hashIdx = src.indexOf('#');
  const base = hashIdx === -1 ? src : src.slice(0, hashIdx);
  const fragment = hashIdx === -1 ? '' : src.slice(hashIdx);
  const queryIdx = base.indexOf('?');
  const pathPart = queryIdx === -1 ? base : base.slice(0, queryIdx);
  if (/(?:^|\/)vendor\//i.test(pathPart)) return src;
  const query = queryIdx === -1 ? '' : base.slice(queryIdx + 1);
  if (/(?:^|&)v=/.test(query)) return src;
  const separator = queryIdx === -1 ? '?' : (base.endsWith('?') || base.endsWith('&') ? '' : '&');
  return base + separator + 'v=' + version + fragment;
}
function versionLocalScriptUrls(html, stamp = PUBLIC_BUILD_STAMP) {
  const version = encodeURIComponent(stamp);
  // Walk real script elements only; HTML comments and inline script bodies (including document.write
  // strings) are consumed as whole matches and never rewritten.
  return html.replace(/<!--[\s\S]*?-->|<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (full, attrs, body) => {
    if (attrs === undefined) return full;
    const srcMatch = /(^|\s)(src\s*=\s*)(["'])([^"']+)\3/i.exec(attrs);
    if (!srcMatch) return full;
    const versioned = addVersionParam(srcMatch[4], version);
    if (versioned === srcMatch[4]) return full;
    const rebuiltSrc = `${srcMatch[1]}${srcMatch[2]}${srcMatch[3]}${versioned}${srcMatch[3]}`;
    const attrsWithVersion = attrs.slice(0, srcMatch.index) + rebuiltSrc + attrs.slice(srcMatch.index + srcMatch[0].length);
    return `<script${attrsWithVersion}>${body}</script>`;
  });
}
function renderPublicHtmlPages(stamp) {
  const pages = new Map();
  const names = fs.readdirSync(PUBLIC_DIR).filter(name => name.endsWith('.html')).sort();
  for (const name of names) {
    const rendered = Buffer.from(versionLocalScriptUrls(fs.readFileSync(path.join(PUBLIC_DIR, name), 'utf8'), stamp), 'utf8');
    pages.set('/' + name, rendered);
    if (name === 'index.html') pages.set('/', rendered);
  }
  return pages;
}
const PUBLIC_HTML_PAGES = renderPublicHtmlPages(PUBLIC_BUILD_STAMP);
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const body = PUBLIC_HTML_PAGES.get(req.path || '/');
  if (!body) return next();
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Length', String(body.length));
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  if (req.method === 'HEAD') return res.end();
  res.end(body);
});

app.use(express.static(PUBLIC_DIR, {
  setHeaders(res, filePath) {
    const p = String(filePath || '');
    if (p.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      return;
    }
    // THE PAGE AND ITS SCRIPTS ARE ONE BUILD OR THEY ARE BROKEN. threads.js is a segmenter the page was
    // written against: an old copy parses the app's carousel with the old rules, so a tap lands on the
    // wrong leaf and the surface reads as if nothing was ever fixed. Vendored third-party files are
    // pinned by version and may stay cacheable; everything this repo edits must revalidate.
    if (!/[\\/]vendor[\\/]/.test(p)) res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  }
}));

const SAFE = s => String(s || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48);
function strictMuxName(value) {
  const raw = String(value || '').trim();
  const safe = SAFE(raw);
  return safe && safe === raw ? safe : '';
}
function opaqueIdentity(value) {
  const raw = String(value || '').trim();
  return raw && /^[A-Za-z0-9._-]+$/.test(raw) ? raw : '';
}
// ---- PC SESSION HOST link (P2/P3 â€” the ownership flip) ---------------------------------------------
// muxd on the PC owns each session's ConPTY locally and dials OUT to us over one multiplexed WebSocket
// (/host, token-gated). Sessions live on the PC: Wi-Fi drops / VPS reboots / relay deploys only cost the
// VIEWER a blip â€” the agent never notices. If this link is down, creation/attach fail loudly instead of
// making a VPS tmux twin that can silently diverge.
const HOST_TOKEN = process.env.MUX_HOST_TOKEN || '';
// ---- NATIVE VIEWER credential (A1) ----------------------------------------------------------------
// The iOS app is a first-class client of the SAME /ws viewer socket the browser uses. It has no
// browser Origin and no hl_session cookie, so it presents a scoped bearer credential instead, as an
// `Authorization: Bearer <token>` header on the upgrade request:
//   GET /ws?session=<name>&cols=&rows=&dev=&label=   Authorization: Bearer <token>
// A header, NOT a `?viewer=` query param: a token in a URL lands in access logs, proxy logs, referrers
// and crash reports, which a device credential must not. This mirrors the relay's only other scoped
// token, the bridge Bearer (MUX_BRIDGE_TOKEN).
// It is accepted at the EXISTING upgrade gate as an alternative to the wsOriginOk + owner-cookie pair
// (one auth path); the browser branch is left bit-identical. The token must be DISTINCT from the host
// and bridge tokens - interchangeable credentials are not scoped credentials, the same rule the bridge
// enforces. If it collides with either, the native path stays closed rather than aliasing them.
const NATIVE_VIEWER_TOKEN = process.env.MUX_NATIVE_VIEWER_TOKEN || '';
const NATIVE_VIEWER_USABLE = !!NATIVE_VIEWER_TOKEN
  && NATIVE_VIEWER_TOKEN !== HOST_TOKEN
  && NATIVE_VIEWER_TOKEN !== (process.env.MUX_BRIDGE_TOKEN || '');
if (NATIVE_VIEWER_TOKEN && !NATIVE_VIEWER_USABLE)
  console.error('[native-viewer] MUX_NATIVE_VIEWER_TOKEN must differ from MUX_HOST_TOKEN/MUX_BRIDGE_TOKEN; native /ws attach stays closed');
function nativeViewerTokenOk(t) {
  if (!NATIVE_VIEWER_USABLE || !t || t.length !== NATIVE_VIEWER_TOKEN.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(t), Buffer.from(NATIVE_VIEWER_TOKEN)); } catch { return false; }
}
// Extract a Bearer token from an `Authorization` header. Returns the token string when the scheme is
// Bearer (possibly empty, so "presented but blank" is distinguishable from "absent"), or null when no
// Bearer authorization was presented at all (the browser case, which falls through to wsOriginOk).
function bearerViewerToken(req) {
  const raw = req && req.headers && req.headers.authorization;
  if (typeof raw !== 'string') return null;
  const m = raw.match(/^\s*Bearer\s+(.*)$/i);
  return m ? m[1].trim() : null;
}
let hostWs = null;                 // the PC's muxd link (one at a time; newest wins)
let hostLabel = '';
const hostSessions = new Map();    // name -> { alive, created, lastOut, tail }
// A just-created hosted session muxd hasn't reported back yet. A muxd status push (built before it
// processed our `create`) must NOT evict this optimistic entry â€” otherwise the imminent /ws attach or a
// boot-recreate sees no hosted session, makes a tmux TWIN, and two agents resume one transcript (A2 #1).
// Clear-scrollback + clear-screen + home: prefixes a scrollback replay so a reconnecting viewer that
// still shows the pre-drop screen doesn't get the replay stacked ON TOP of it (A2 #2/#3).
// The muxd ring contains raw PTY bytes and can begin after a TUI entered private modes.
// Reset those modes before replay so stale alternate-screen/mouse state cannot poison a viewer.
const CLEAR_SCREEN = Buffer.from(
  '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?2004l' +
  '\x1b[?1049l\x1b[?25h\x1b[0m\x1b[3J\x1b[2J\x1b[H'
);
// State L: no trustworthy screen. The viewer is given a defined starting state instead of a blank
// terminal or a stale screen with live bytes appended. Sent once, before any live byte, and never
// assumed to be erased - the app's next full frame is the repair.
const STATE_BANNER = Buffer.from('[scrollback unavailable - showing live output]\r\n');
// Hosted sessions are PC-local first. Web attach must become live quickly; scrollback is a bounded
// convenience replay, not something allowed to stall live terminal bytes for multiple seconds.
const HOST_SB_BYTES = +process.env.MUX_HOST_SB_BYTES || 800000;
const HOST_SB_WAIT_MS = +process.env.MUX_HOST_SB_WAIT_MS || 900;
const HOST_SB_REQUEST_TIMEOUT_MS = Math.max(
  HOST_SB_WAIT_MS + 100,
  +process.env.MUX_HOST_SB_REQUEST_TIMEOUT_MS || 3000,
);
// How long an attach waits for the tee to say whether its watch actually produced a snapshot. Short: a
// healthy tee answers inside one round trip, and the fallback (just ask for scrollback) is cheap and safe.
const WATCH_ACK_WAIT_MS = Math.max(150, +process.env.MUX_WATCH_ACK_WAIT_MS || 400);
const MAX_TERM_COLS = 1000;
const MAX_TERM_ROWS = 300;
function clampTermDimension(value, fallback, maximum) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 2
    ? Math.min(maximum, Math.floor(parsed))
    : fallback;
}
const REQUIRED_HOST_PROTOCOL = 4;
const REQUIRED_HOST_CAPS = new Set(['create', 'createAck', 'kill', 'rename', 'heal', 'tail', 'scrollback']);
let hostProtocol = { protocol: 0, caps: [] };
// Slot table for binaryFrames, rebuilt on each accepted hello; null when the current muxd did not
// advertise the capability, which is what keeps an old host link on the JSON path.
let hostBinarySlots = null;

// ---- HOST FRAME LIVENESS: TCP-alive-but-stalled is invisible, and that is the failure we actually had
// muxd's pump_status() pushes a `t:"sessions"` frame every 5s, unconditionally, for as long as its event
// loop runs. That makes the frame a heartbeat for free - and it is the ONLY one the relay has.
//
// `host.connected` (hostWs.readyState === 1) cannot see the failure that mattered: when muxd's loop
// stalled, the socket stayed open, so the relay reported a healthy host while no output frame moved for
// three days. A readiness check answers "is the TCP session up", never "is the process running".
//
// The staleness bound is deliberately far looser than the 5s cadence. A stall is a MINUTES-to-HOURS
// event; a threshold near the cadence would page on a garbage-collection pause or a Wi-Fi blip, and a
// monitor that cries wolf is one an operator learns to ignore. This threshold is also what gives the
// signal its specificity: a relay process that is ITSELF wedged cannot evaluate it, so a stale frame age
// is evidence about muxd specifically.
//
// No skip-when-idle branch: pump_status() has no idle case, so a silent muxd is a stalled muxd, not a
// quiet one. The cost of being wrong is bounded to one health field, and inventing an idle exemption for
// a condition muxd does not have would suppress the only symptom the 3-day stall produced.
const HOST_FRAME_STALE_MS = Math.max(1000, Number(process.env.MUX_HOST_FRAME_STALE_MS) || 15000);
// Instrumentation is deliberately inert unless enabled: the hot path pays only this startup boolean.
const MUX_INSTRUMENT = /^(1|true|yes)$/i.test(process.env.MUX_INSTRUMENT || '');
function instr(record) { if (MUX_INSTRUMENT) console.log('INSTR ' + JSON.stringify(record)); }
let hostFrame = { helloAt: 0, sessionsAt: 0 };
const hostInputOrigins = new Map();
function rememberHostInputOrigin(key, clientId) {
  const prior = hostInputOrigins.get(key);
  if (prior) clearTimeout(prior.timer);
  const timer = setTimeout(() => hostInputOrigins.delete(key), 20000);
  if (timer.unref) timer.unref();
  hostInputOrigins.set(key, { clientId, timer });
}
const hostUp = () => !!(hostWs && hostWs.readyState === 1);
function sendHost(obj) { if (hostUp()) { try { hostWs.send(JSON.stringify(obj)); return true; } catch {} } return false; }
// An unsigned `i` body is the other half of the Lever-4 fast path: when muxd advertised binaryFrames and
// this session has a slot, the bytes go as one binary frame with no base64 in either direction. A session
// with no slot (created since the last hello) falls back to the JSON frame, which is also the only format
// an old muxd understands — so the capability gate and the slot check are the whole compatibility story.
function sendHostLiveChatFence(name, client) {
  const fence = client && client.liveChatFence;
  if (client) client.liveChatFence = null;
  if (!fence) return true;
  return sendHost({ t: 'fence', s: name, kind: 'livechat', rid: fence.rid, channelId: client.id, key: fence.key, leaf: fence.leaf });
}
function sendHostInput(name, channelId, body, rid = '') {
  if (!hostUp()) return false;
  // The correlation id rides its own small frame so the input bytes are never touched and BOTH host
  // lanes can carry it (the binary frame has no rid field). An uninstrumented muxd ignores an unknown
  // frame type; an instrumented one applies it to the very next input.
  if (rid && !sendHost({ t: 'instr', s: name, rid })) return false;
  const index = hostBinarySlots ? hostBinarySlots.names.get(name) : undefined;
  if (index !== undefined) {
    const frame = encodeHostBinary('i', index, body);
    if (frame) { try { hostWs.send(frame); return true; } catch {} }
  }
  return sendHost({ t: 'i', s: name, channelId, d: Buffer.from(body).toString('base64') });
}
function sendHostInputRedraw(name) {
  if (!hostUp()) return false;
  const index = hostBinarySlots ? hostBinarySlots.names.get(name) : undefined;
  if (index !== undefined) {
    const frame = encodeHostBinary('r', index, Buffer.alloc(0));
    if (frame) { try { hostWs.send(frame); return true; } catch {} }
  }
  return sendHost({ t: 'redraw', s: name });
}
// §7.2: a stream owner only forwards bytes while a viewer is watching, so the relay fires `watch` on the
// first attach and `unwatch` on the last detach. This is advisory - an old muxd ignores both frames and
// forwards unconditionally, which is why it is gated on the cap rather than assumed. The per-session
// flag makes the transition idempotent so two attaches do not double-fire a watch.
// Returns true only when it actually TOLD a stream owner to start watching. That transition makes the tee
// push a full ring snapshot (a resync), which is what lets the attach path below skip its own scrollback
// request instead of paying for the same history twice.
function syncWatch(name, st, watched) {
  if (!st) return false;
  const next = !!watched;
  if (!!st.watchedHost === next) return false;
  st.watchedHost = next;
  if (!hostSupportsCap('watch')) return false;
  const host = hostSessions.get(name);
  if (!host || !host.owner) return false;   // only a stream-owner session has a watchable link
  sendHost({ t: next ? 'watch' : 'unwatch', s: name });
  return next;
}
// A fresh host link is a fresh muxd whose stream owners all start unwatched, so every session the relay
// still has viewers for must be re-watched even though its own flag did not change. Forgetting this is
// exactly the bug where a reconnected tab silently stops mirroring.
function resyncAllWatches() {
  for (const [name, st] of sessions) {
    if (!st.watchedHost) continue;
    st.watchedHost = false;      // drop the flag so syncWatch re-fires against the new link
    syncWatch(name, st, st.clients.size > 0);
  }
}
// ---- Lever 4: binary host-link frames --------------------------------------------------------------
// The `o` and unsigned `i` frames are the two hot paths between muxd and the relay. Both used to base64
// the payload into a JSON dict only for the relay to decode it back out — a double conversion the relay
// pays per frame, per viewer. `binaryFrames` (negotiated in hello) lets the pair send a BINARY websocket
// frame with a four-byte header: [version][kind][session-index:uint16][raw payload]. The index addresses
// the hello's own session list, so the frame carries an integer instead of repeating a name, and every
// frame that is not one of these two kinds stays JSON and keeps its field-level checks.
const HOST_BINARY_VERSION = 1;
const HOST_BINARY_HEADER = 4;
const HOST_BINARY_KIND = { r: 0, i: 1, o: 2 };
const HOST_BINARY_KIND_REVERSE = new Map(Object.entries(HOST_BINARY_KIND).map(([k, v]) => [v, k]));
// The slot table is rebuilt from every accepted hello, because the session set can change while the link
// is down and the index has to address the list the CURRENT hello announced.
function hostBinaryIndex(list) {
  const names = new Map();               // name -> slot
  const at = [];                          // slot -> name
  let i = 0;
  for (const name of (list || [])) {
    if (names.has(name) || i >= 0x10000) continue;
    names.set(name, i); at.push(name); i += 1;
  }
  return { names, at };
}
function encodeHostBinary(kind, index, payload) {
  if (index == null || index < 0) return null;
  const header = Buffer.allocUnsafe(HOST_BINARY_HEADER);
  header[0] = HOST_BINARY_VERSION;
  header[1] = HOST_BINARY_KIND[kind];
  header.writeUInt16BE(index, 2);
  return Buffer.concat([header, Buffer.isBuffer(payload) ? payload : Buffer.from(payload)]);
}
// Same exactness rule as the receive side: an unknown version, kind or an out-of-range slot is refused
// whole, never guessed at. Returns { kind, name, payload } or null.
function decodeHostBinary(raw, count, dest) {
  if (!Buffer.isBuffer(raw) || raw.length < HOST_BINARY_HEADER) return null;
  if (raw[0] !== HOST_BINARY_VERSION) return null;
  const kind = HOST_BINARY_KIND_REVERSE.get(raw[1]);
  if (!kind) return null;
  const index = raw.readUInt16BE(2);
  if (index >= count || !dest[index]) return null;
  return { kind, name: dest[index], payload: raw.subarray(HOST_BINARY_HEADER) };
}
const hostedHas = name => hostUp() && hostSessions.has(name);

// A host that still holds its socket but has stopped pushing `sessions` frames is WEDGED, not up. It
// accepts a frame and answers nothing, so every request against it burns its entire deadline and then
// reports only "did not confirm the change" -- 15s of a click that reads as a hang and names no cause.
// The age was already measured for /api/health (see tests/host-frame-liveness.test.js); these expose the
// same measurement to the REQUEST paths so a stalled host is refused at once and by name.
function hostFrameAge() {
  return hostUp() && hostFrame.sessionsAt ? Date.now() - hostFrame.sessionsAt : null;
}
function hostStallReason() {
  const age = hostFrameAge();
  if (age === null || age <= HOST_FRAME_STALE_MS) return '';
  return `PC mux host is connected but not responding (no status frame for ${Math.round(age / 1000)}s); restart MuxdSessionHost on the PC`;
}
const pendingHostCreates = new Map();
const pendingHostKills = new Map();
const pendingHostPrincipals = new Map();
let _hostRequestSeq = 0;
function normalizeHostSession(s) {
  // agentTruth carries an "exe" key, which the forbidden-remote-key scan reads as the PC smuggling an
  // executable path into the relay — and a hit there closes the whole host link with 1008. It is a bare
  // image name (re-sanitized to one in normalizeAgentTruth), so scan the payload WITHOUT that subtree
  // instead of rejecting every session muxd reports.
  if (containsForbiddenRemoteKey(withoutAgentTruth(s))) return null;
  const name = strictMuxName(s && s.name);
  if (!name || name !== String(s && s.name || '')) return null;
  const sessionId = String(s.sessionId || '').trim();
  if (sessionId && !opaqueIdentity(sessionId)) return null;
  const rawAliases = Array.isArray(s.aliases) ? s.aliases.map(value => String(value || '').trim()) : [];
  if (rawAliases.some(value => value && !opaqueIdentity(value))) return null;
  const aliases = Array.isArray(s.aliases)
    ? rawAliases.filter(Boolean)
        .filter(id => id.toLowerCase() !== sessionId.toLowerCase())
        .filter((id, index, all) => all.findIndex(other => other.toLowerCase() === id.toLowerCase()) === index)
    : [];
  const alive = !!s.alive;
  const hasCommand = !!s.hasCommand;
  const shellOnly = Object.prototype.hasOwnProperty.call(s, 'shellOnly') ? !!s.shellOnly : (alive && !hasCommand);
  const value = {
    // The child app's own tab title (OSC 0/1/2 through the tee), i.e. the name the local terminal shows.
    // Display only, bounded and control-free; `name` stays the identity every request addresses.
    title: String(s.title || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120),
    alive, created: s.created || 0, lastOut: s.lastOut || 0, tail: String(s.tail || ''),
    cols: clampTermDimension(s.cols, 0, MAX_TERM_COLS),
    rows: clampTermDimension(s.rows, 0, MAX_TERM_ROWS),
    heal: !!s.heal, owner: !!s.owner,
    adopted: !!s.adopted, externalOwner: !!s.externalOwner,
    localFirst: !!s.localFirst, localViewers: s.localViewers || 0,
    hasCommand, shellOnly, ready: Object.prototype.hasOwnProperty.call(s, 'ready') ? !!s.ready : alive,
    // Per-session, from the tee's hello through muxd: this tab answers `watch` with a `watchAck`.
    watchAck: !!s.watchAck,
    kind: String(s.kind || (alive ? (shellOnly ? 'shell' : 'command') : 'dormant')),
    // A teed PC tab (muxtee) IS the local terminal, mirrored - not a relaunchable mux session. The UI
    // badges it and groups it apart from plain shells (§7.3).
    localTab: String(s.kind || '') === 'local-tab',
    sessionId, aliases, identityPending: !!s.identityPending,
    generationId: commandIntentId(s.generationId),
    // Additive (P2-B): the host's forwarded-raw counter at this record. An old muxd omits it, and
    // the anchor is then 0 - positional replies still require the sb reply's own fields, so an old
    // host simply keeps the time cut.
    streamBytes: Number.isSafeInteger(Number(s.streamBytes)) && Number(s.streamBytes) >= 0
      ? Number(s.streamBytes) : null,
    // Grid ownership (GRID-OWNERSHIP-CONTRACT.md). `owner` above stays the historical bool; these are
    // the committed grid authority. An old muxd omits them and every session reads as local, which is
    // exactly today's behaviour.
    gridOwner: String(s.gridOwner || '') === 'pin' ? 'pin' : 'local',
    gridOwnerLabel: String(s.gridOwnerLabel || '').slice(0, 64),
    gridEpoch: Number.isSafeInteger(Number(s.gridEpoch)) && Number(s.gridEpoch) >= 0 ? Number(s.gridEpoch) : 0,
    tool: ['claude', 'codex'].includes(s.tool) ? s.tool : '',
    childPid: Number.isSafeInteger(Number(s.childPid)) && Number(s.childPid) > 0 ? Number(s.childPid) : 0,
    agentState: String(s.agentState || ''), agentLabel: String(s.agentLabel || ''),
    agentDetail: String(s.agentDetail || ''), agentConfidence: String(s.agentConfidence || ''),
    // OS-verified process truth (muxd cap "agentTruth"). Additive on protocol 4: a host that does not
    // send it leaves both of these falsy and every downstream decision falls back to today's behavior.
    agentStateSource: String(s.agentStateSource || ''), agentTruth: normalizeAgentTruth(s.agentTruth),
    sessionUuid: String(s.sessionUuid || '').slice(0, 128),
  };
  return value;
}
// Every `agentTruth` subtree removed, at any depth — the scan runs on what is left. The subtree is not
// exempt from scrutiny, it is scrutinised differently: normalizeAgentTruth() rebuilds it from a
// four-field allow-list and re-sanitizes `exe` down to a bare image name, so nothing path- or
// command-shaped inside it can ever reach hostSessions no matter what the PC put there.
function withoutAgentTruth(value) {
  if (Array.isArray(value)) return value.map(withoutAgentTruth);
  if (!value || typeof value !== 'object') return value;
  const rest = {};
  for (const [key, child] of Object.entries(value))
    if (key !== 'agentTruth') rest[key] = withoutAgentTruth(child);
  return rest;
}
function normalizeAgentTruth(truth) {
  if (!truth || typeof truth !== 'object' || Array.isArray(truth)) return null;
  // Bare image name only ("claude.exe"). Anything with a separator, space or quote is not an image name
  // and is dropped to '' — the relay must never end up holding something command-shaped from the PC.
  const exe = String(truth.exe || '').trim();
  return {
    procAlive: !!truth.procAlive,
    cpuActiveRecent: !!truth.cpuActiveRecent,
    exe: /^[A-Za-z0-9._+-]{1,60}$/.test(exe) ? exe : '',
    // The pid of the deepest non-conhost descendant muxd saw. Kept because it is the only way to tell
    // "the session's own child is the agent" from "an agent was launched UNDER that child's shell" -
    // exe is the shell's own image in the bare-shell case, so it cannot answer that. A pid is a number,
    // never command-shaped; anything else is dropped to 0.
    agentPid: Number.isSafeInteger(Number(truth.agentPid)) && Number(truth.agentPid) > 0
      ? Number(truth.agentPid) : 0,
    checkedUtc: String(truth.checkedUtc || '').slice(0, 64),
  };
}
function normalizeHostSessionList(list) {
  if (list != null && !Array.isArray(list)) return null;
  const incoming = new Map();
  for (const session of (list || [])) {
    const name = strictMuxName(session && session.name);
    if (!name || name !== String(session && session.name || '') || incoming.has(name)) return null;
    const value = normalizeHostSession(session);
    if (!value) return null;
    incoming.set(name, value);
  }
  return incoming;
}
function announcedHostProtocol(message) {
  const announced = {
    protocol: Number(message && message.protocol || 0),
    caps: Array.isArray(message && message.caps) ? message.caps.map(String) : [],
    instanceId: String(message && message.instanceId || '').slice(0, 128),
  };
  if (!Number.isInteger(announced.protocol) || announced.protocol !== REQUIRED_HOST_PROTOCOL) return null;
  const caps = new Set(announced.caps);
  for (const required of REQUIRED_HOST_CAPS) if (!caps.has(required)) return null;
  return announced;
}
function requestHostCreate(message, timeoutMs = 20000, suppliedIntentId = '') {
  if (!hostUp()) return Promise.resolve({ ok: false, detail: 'PC mux host offline' });
  const stall = hostStallReason();
  if (stall) return Promise.resolve({ ok: false, status: 503, detail: stall });
  const expectedName = strictMuxName(message && message.s);
  if (!expectedName) return Promise.resolve({ ok: false, detail: 'invalid mux session name' });
  const rid = commandIntentId(suppliedIntentId)
    || 'hc' + Date.now().toString(36) + '-' + (++_hostRequestSeq).toString(36);
  const fingerprint = crypto.createHash('sha256').update(stableJson(message)).digest('hex');
  const existing = pendingHostCreates.get(rid);
  if (existing) {
    if (existing.expectedName !== expectedName || existing.fingerprint !== fingerprint)
      return Promise.resolve({
        ok: false,
        status: 409,
        error: 'intent id conflict',
        detail: 'create intent id is already bound to a different payload',
      });
    return existing.promise;
  }
  const promise = new Promise(resolve => {
    const timer = setTimeout(() => {
      pendingHostCreates.delete(rid);
      resolve({ ok: false, detail: 'muxd did not acknowledge the create request' });
    }, timeoutMs);
    pendingHostCreates.set(rid, {
      expectedName,
      fingerprint,
      promise: null,
      finish: result => {
        clearTimeout(timer);
        resolve(result);
      },
    });
    if (!sendHost({ ...message, rid })) {
      clearTimeout(timer);
      pendingHostCreates.delete(rid);
      resolve({ ok: false, detail: 'host socket closed before create could be sent' });
    }
  });
  const pending = pendingHostCreates.get(rid);
  if (pending) pending.promise = promise;
  return promise;
}
// §3.4 principal registration: the native app registers its public key as a principal for one session.
// muxd owns the registry and decides roles/aclRevision/leaseEpoch, so this is a rid-correlated request
// over the owner link exactly like create - the relay carries it and returns muxd's granted tuple
// unchanged. The signed input.durable transcript never passes through here; that is the conduit path.
function requestHostPrincipal(message, timeoutMs = 15000) {
  if (!hostUp()) return Promise.resolve({ ok: false, status: 503, error: 'PC mux host offline', detail: 'PC mux host offline' });
  const stall = hostStallReason();
  if (stall) return Promise.resolve({ ok: false, status: 503, error: 'PC mux host not responding', detail: stall });
  const rid = 'hp' + Date.now().toString(36) + '-' + (++_hostRequestSeq).toString(36);
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      pendingHostPrincipals.delete(rid);
      resolve({ ok: false, status: 504, error: 'muxd did not answer the principal request', detail: 'muxd did not answer the principal registration request' });
    }, timeoutMs);
    pendingHostPrincipals.set(rid, {
      expectedSession: String(message.s || ''),
      finish: result => { clearTimeout(timer); resolve(result); },
    });
    if (!sendHost({ ...message, rid })) {
      clearTimeout(timer);
      pendingHostPrincipals.delete(rid);
      resolve({ ok: false, status: 503, error: 'host socket closed before the principal request could be sent', detail: 'the registration was not sent; a later muxd connection will not have it' });
    }
  });
}
function hostProtocolOk() {
  if (!hostUp() || hostProtocol.protocol !== REQUIRED_HOST_PROTOCOL) return false;
  const caps = new Set(hostProtocol.caps || []);
  for (const c of REQUIRED_HOST_CAPS) if (!caps.has(c)) return false;
  return true;
}
function hostSupportsCap(cap) {
  return hostUp() && (hostProtocol.caps || []).map(String).includes(cap);
}
function hostProtocolDetail() {
  if (!hostUp()) return 'muxd is not connected';
  const stall = hostStallReason();
  if (stall) return stall;
  return `muxd protocol ${hostProtocol.protocol || 'unknown'} lacks the required capabilities; restart MuxdSessionHost to load the current muxd`;
}
function requireHostProtocol(res, action) {
  if (!hostProtocolOk()) {
    failHost(res, 503, 'PC mux host protocol mismatch', `${action}: ${hostProtocolDetail()}`);
    return false;
  }
  // A stalled host passes every check above -- the socket is up and the protocol still agrees -- and then
  // answers nothing. Refuse it here, before the request reaches a deadline it was never going to meet.
  const stall = hostStallReason();
  if (stall) {
    failHost(res, 503, 'PC mux host not responding', `${action}: ${stall}`);
    return false;
  }
  return true;
}
function requireHostCapability(res, cap, action) {
  if (!requireHostProtocol(res, action)) return false;
  if (hostSupportsCap(cap)) return true;
  failHost(res, 503, 'PC mux host protocol mismatch', `${action}: muxd is missing capability "${cap}"; restart MuxdSessionHost to load the current muxd`);
  return false;
}
function waitForHostState(check, timeoutMs = 6000) {
  return new Promise(resolve => {
    const started = Date.now();
    const tick = () => {
      let value = null;
      try { value = check(); } catch {}
      if (value) return resolve({ ok: true, value });
      // Every caller is waiting on hostSessions, which only a `sessions` frame can refresh -- so once the
      // host has stopped sending them the wait is already lost. Report the stall now instead of spinning
      // out the rest of the deadline and blaming muxd for "not confirming".
      const stall = hostStallReason();
      if (stall) return resolve({ ok: false, error: stall });
      if (Date.now() - started >= timeoutMs) return resolve({ ok: false, error: 'muxd did not confirm the change' });
      setTimeout(tick, 100);
    };
    tick();
  });
}
function failHost(res, status, error, detail) {
  return res.status(status).json({ ok: false, error, detail: detail || '' });
}
// E4: on-demand deep tail from muxd (previews) â€” request/response correlated by rid, 2.5s timeout.
const pendingTails = new Map(); let _rid = 0;
function requestHostTail(name, lines) {
  if (!hostUp()) return Promise.resolve(null);
  const rid = 'r' + (++_rid);
  return new Promise(resolve => {
    const to = setTimeout(() => { pendingTails.delete(rid); resolve(null); }, 2500);
    // TRUST: a tail is terminal truth, so muxd may sign it. The relay never validates the signature
    // (it holds no key and is not the trusted origin) — it only remembers the latest one per session so
    // the fleet glance can hand it to the client that CAN verify it. No sig ⇒ forget the stale one.
    pendingTails.set(rid, (txt, sig) => {
      clearTimeout(to);
      if (sig) _tailSigs.set(name, sig); else _tailSigs.delete(name);
      resolve(txt);
    });
    sendHost({ t: 'tail', s: name, lines, rid });
  });
}
// Structured live chat events (HAR-61): same request/response shape as tails, correlated by rid. The PC
// answers `livechatr`; a missing capability or host is reported distinctly so the page can fall back
// honestly instead of blaming the session.
const pendingLiveChats = new Map(); const liveChatFlights = new Map(); let _liveChatRid = 0;
function requestHostLiveChat(name, opts = {}) {
  if (!hostUp()) return Promise.resolve({ ok: false, code: 'host-offline' });
  if (!hostSupportsCap('livechat')) return Promise.resolve({ ok: false, code: 'unsupported' });
  const dedupeKey = JSON.stringify([name, opts.after ?? null, opts.before ?? null,
    opts.key || '', opts.gen || '', opts.sig || '']);
  const inflight = liveChatFlights.get(dedupeKey);
  if (inflight) return inflight;
  if (pendingLiveChats.size >= 64) return Promise.resolve({ ok: false, code: 'busy' });
  const rid = 'lc' + (++_liveChatRid);
  const flight = new Promise(resolve => {
    const to = setTimeout(() => { pendingLiveChats.delete(rid); resolve({ ok: false, code: 'timeout' }); }, 5000);
    pendingLiveChats.set(rid, (payload) => { clearTimeout(to); resolve(payload); });
    const msg = { t: 'livechat', s: name, rid };
    if (opts.after !== undefined && opts.after !== null) msg.after = Number(opts.after);
    if (opts.before !== undefined && opts.before !== null) msg.before = Number(opts.before);
    if (opts.key) msg.key = String(opts.key);
    if (opts.gen) msg.gen = String(opts.gen);
    if (opts.sig) msg.sig = String(opts.sig);
    if (!sendHost(msg)) {
      clearTimeout(to);
      pendingLiveChats.delete(rid);
      resolve({ ok: false, code: 'host-offline' });
    }
  });
  liveChatFlights.set(dedupeKey, flight);
  flight.finally(() => { if (liveChatFlights.get(dedupeKey) === flight) liveChatFlights.delete(dedupeKey); });
  return flight;
}
// NO SYNCHRONOUS SPAWN ON THE STREAMING LOOP. This used to be execSync, so every call FREEZED the event
// loop -- no keystroke forwarded, no PTY output flushed, no ws frame written -- until the child exited.
// Measured on the dev box (win32, tmux NOT installed, so the number is only process spawn and contains
// no tmux IPC at all): 14.9ms p50, 18.2ms p95, 230.7ms max per call. Timer lateness p95 across the loop
// went 11.0ms -> 105.9ms (max 629.9ms) with these probes running. That is a lower bound, and the 1500ms
// timeout above is the tail.
//
// It is reached from every /ws upgrade (so it used to block attach), listSessions() on GET /api/sessions
// (polled every 4s BY EVERY OPEN TAB), /api/health, and every mutating route. Six tabs idling is ~6
// spawns per 4s window on the process whose entire job is relaying bytes promptly -- the concrete
// mechanical explanation for the "stuttery" complaint, and for a create/erase that feels delayed in odd
// ways rather than merely slow.
//
// The shape is now: an async refresh fills a snapshot, and the hot readers (listSessions, the route
// guards, the upgrade handler) read that snapshot SYNCHRONOUSLY and NEVER spawn. A stale-but-present
// snapshot is served while a refresh is in flight, so a caller never queues behind the child, and only
// the first caller of a window pays the spawn -- on the thread pool, where it cannot stall the loop.
//
// Staleness is acceptable here BY DESIGN: legacy tmux sessions are a blocking diagnostic that the relay
// never creates and that an operator is expected to clean up manually, so noticing one up to TTL late
// costs nothing. The one case that must NOT be late is an operator killing a legacy session to unblock
// a name: the refresh is kicked off on every call, so the next request after that TTL already sees it.
// Do not reach for this snapshot for anything with real freshness requirements.
const LEGACY_TMUX_TTL_MS = Math.max(0, +process.env.MUX_LEGACY_TMUX_TTL_MS || 2000);
let _legacyTmux = { at: 0, names: [], probes: 0 };
let _legacyRefreshing = false;
function readLegacyTmuxProbe() {
  return new Promise(resolve => {
    // execFile, not execSync: the child runs off the event loop, so a slow or hung tmux costs a
    // callback instead of every byte the relay was supposed to forward in the meantime.
    execFile('tmux', ['list-sessions', '-F', '#{session_name}'], { encoding: 'utf8', timeout: 1500 }, (err, stdout) => {
      if (err) return resolve([]);
      resolve(String(stdout || '').trim().split('\n').map(SAFE).filter(Boolean));
    });
  });
}
function refreshLegacyTmux() {
  if (_legacyRefreshing) return;
  _legacyRefreshing = true;
  readLegacyTmuxProbe().then(names => {
    _legacyTmux = { at: Date.now(), names, probes: _legacyTmux.probes + 1 };
  }).catch(() => {
    // A probe that could not run is an empty list, never a stale one: "we could not ask" must not read
    // as "the legacy session is gone" (nor as "it is still there"). The stamp still advances so a
    // failing probe cannot turn into a spawn per request.
    _legacyTmux = { at: Date.now(), names: [], probes: _legacyTmux.probes + 1 };
  }).finally(() => { _legacyRefreshing = false; });
}
function legacyTmuxNames() {
  const now = Date.now();
  const fresh = _legacyTmux.at && now - _legacyTmux.at < LEGACY_TMUX_TTL_MS;
  if (!fresh) refreshLegacyTmux();
  return _legacyTmux.names;
}

// `tmux -V` is a second synchronous spawn in the same health path, and it answers a question whose
// answer cannot change while the process runs: whether a tmux BINARY exists. Probing it per request
// spent an event-loop freeze to re-learn a constant. Cached for the process lifetime; a tmux installed
// mid-run is picked up on the next restart, which is the only time it could have appeared.
let _tmuxAvailable = null;
function tmuxAvailableCached() {
  if (_tmuxAvailable !== null) return _tmuxAvailable;
  try { execSync(`tmux -V`, { encoding: "utf8", timeout: 1500 }); _tmuxAvailable = true; }
  catch { _tmuxAvailable = false; }
  return _tmuxAvailable;
}
function tmuxHas(name) { const n = SAFE(name); return !!n && legacyTmuxNames().includes(n); }
function legacyDetail(name) {
  return `legacy VPS tmux session "${name}" exists; relay refuses to attach/manage tmux. Clean it manually after confirming it is not a live agent.`;
}
function failLegacy(res, name) {
  return failHost(res, 409, 'legacy tmux session exists', legacyDetail(name));
}

// Per-session attention status for the tab dots:
//   green  = command-backed agent is producing output recently (likely still working)
//   yellow = command-backed agent is alive but quiet (likely waiting for the human)
//   white  = neutral shell, no agent command is registered
//   red    = stopped/blocker: command returned to a shell, legacy conflict, detached mirror, etc.
const _sessState = new Map();   // name -> { everAgent }  (lets a bare shell read RED instead of WHITE)
const _stateCache = new Map();  // name -> { at, state }   throttle hosted-tail classification bursts
                                 // polls (4s interval Ã— several clients) must not spawn a subprocess per call
// NOTE: named paneAgentState (NOT sessionState) â€” there's already a sessionState() for window-sizing below.
function paneAgentState(name, content) {
  if (content === undefined) {
    const cached = _stateCache.get(name);
    if (cached && Date.now() - cached.at < 1500) return cached.state;
    content = '';
  }
  const mem = _sessState.get(name) || { everAgent: false };
  // Only the TAIL (bottom status line + footer) is reliable: a turn in flight shows "esc to interrupt"
  // there, and an idle agent shows its footer there. Scanning the whole pane would false-green an idle
  // agent off a previous turn's "(45s Â· 12k tokens)" left in scrollback (validated against live sessions).
  // Strip trailing blank/newline padding so the window isn't off-by-one, and widen to 10 lines so the live status line ABOVE
  // the input box + footer is included (that's where "esc to interrupt" sits during a turn).
  const tail = content.replace(/\s+$/, '').split('\n').slice(-10).join('\n');
  const working = /esc to inter|still thinking/i.test(tail);
  const agentUI = working || /âµâµ|auto mode (on|off)|for agents|shift\+tab to cycle|\? for shortcuts|\/goal (active|paused)|\b(gpt-[0-9][\w.-]*|opus [0-9]|sonnet [0-9]|haiku [0-9])\b/i.test(tail);
  if (agentUI) mem.everAgent = true;
  _sessState.set(name, mem);
  const state = working ? 'green' : agentUI ? 'yellow' : (mem.everAgent ? 'red' : 'white');
  _stateCache.set(name, { at: Date.now(), state });
  return state;
}
const AGENT_WORKING_FRESH_MS = Math.max(5000, Number(process.env.MUX_AGENT_WORKING_FRESH_MS || 25000));
const AGENT_STARTING_GRACE_MS = Math.max(5000, Number(process.env.MUX_AGENT_STARTING_GRACE_MS || 45000));
function cleanTerminalForState(s) {
  return String(s || '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    // Older muxd builds stripped ESC from CSI sequences like ESC[0 q, leaving "[0 q".
    .replace(/\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}
function fmtAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'unknown';
  if (ms < 1500) return 'just now';
  if (ms < 60000) return Math.round(ms / 1000) + 's ago';
  if (ms < 3600000) return Math.round(ms / 60000) + 'm ago';
  return Math.round(ms / 3600000) + 'h ago';
}
function tailLooksAtShellPrompt(tail) {
  const lines = cleanTerminalForState(tail).split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(-8);
  return lines.some(l =>
    /^(?:PS\s+)?[A-Za-z]:\\[^>]{0,180}>\s*$/.test(l) ||
    /^[\w.\-]+@[\w.\-]+:[^#$]{0,180}[#$]\s*$/.test(l)
  );
}
// A probe older than this is not evidence any more — the process could have died (or been relaunched)
// in the gap. Applied symmetrically so a host clock running ahead of the relay does not look "fresh
// forever" in one direction and permanently stale in the other.
const AGENT_TRUTH_MAX_AGE_MS = Math.max(5000, Number(process.env.MUX_AGENT_TRUTH_MAX_AGE_MS || 45000));
// Fresh OS-level process truth from muxd, or null. Null covers every degraded case — host too old to
// advertise the capability, field absent, probe degraded to "heuristic", unparseable or stale
// timestamp — and null means "decide exactly the way we did before agentTruth existed".
function hostProcessTruth(h) {
  if (!hostSupportsCap('agentTruth')) return null;
  const truth = h && h.agentTruth;
  if (!truth || String(h.agentStateSource || '') !== 'process') return null;
  const checked = Date.parse(truth.checkedUtc || '');
  if (!Number.isFinite(checked)) return null;
  if (Math.abs(Date.now() - checked) > AGENT_TRUTH_MAX_AGE_MS) return null;
  return truth;
}
// Is a live agent running UNDER this session's direct child? The case this answers is a teed PC tab: the
// tab's child is a plain shell (so hasCommand is false and shellOnly is true) and the agent was typed in
// afterwards, which makes it a DESCENDANT of that child. muxd's probe names the deepest non-conhost
// descendant; when that pid differs from the session's own childPid, an agent is genuinely below the
// shell rather than the shell itself. Fresh process truth only — a stale probe proves nothing, and a host
// without the capability answers false, which is exactly the old behaviour.
function agentUnderShellProven(h) {
  const truth = hostProcessTruth(h);
  if (!truth || !truth.procAlive) return false;
  const childPid = Number(h && h.childPid || 0);
  const agentPid = Number(truth.agentPid || 0);
  return childPid > 0 && agentPid > 0 && agentPid !== childPid;
}
function hostAgentStatus(h) {
  const s = String(h && h.agentState || '').toLowerCase();
  if (!['working', 'attention', 'stopped', 'neutral', 'dormant'].includes(s)) return null;
  const state = s === 'working' ? 'green' : s === 'attention' ? 'yellow' :
                s === 'stopped' ? 'red' : s === 'dormant' ? 'dormant' : 'white';
  return {
    state,
    agentState: s,
    agentLabel: String(h.agentLabel || '') || (s === 'attention' ? 'waiting for you' : s),
    agentDetail: String(h.agentDetail || ''),
    agentConfidence: String(h.agentConfidence || 'medium'),
    needsAttention: s === 'attention' || s === 'stopped',
    // "stopped" is the host's heuristic read of a footer and is NOT proof of death; only an explicit
    // dormant declaration (muxd knows there is no process) opens the death-recovery gate here.
    healEligible: s === 'dormant',
  };
}
function attentionStatusForHosted(name, h, opts = {}) {
  if (opts.detachedLocal) return {
    state: 'detached', agentState: 'detached', agentLabel: 'detached local agent',
    agentDetail: 'agent process is alive locally, but muxd mirror is detached', agentConfidence: 'high',
    needsAttention: true,
  };
  // Explicit host dormancy is the one death signal that predates agentTruth and is still authoritative:
  // muxd is telling us the session has no process at all, so recovery is warranted without a probe.
  if (opts.dormant || !h || h.alive === false) return {
    state: 'dormant', agentState: 'dormant', agentLabel: 'dormant',
    agentDetail: 'no shell or agent is running until you relaunch it', agentConfidence: 'high',
    needsAttention: false, healEligible: true,
  };
  if (!h.hasCommand || h.shellOnly) return {
    state: 'white', agentState: 'neutral', agentLabel: 'plain shell',
    agentDetail: 'live terminal, no agent command registered', agentConfidence: 'high',
    needsAttention: false,
  };
  // Precedence: fresh OS truth > host heuristic (agentState) > our own pane regex. The OS is the only
  // source that can prove death, so it is also the only thing besides host dormancy that may mark a
  // session heal-eligible — a footer that merely LOOKS like a shell prompt never gets to kill an agent.
  const truth = hostProcessTruth(h);
  if (truth && !truth.procAlive) return {
    state: 'red', agentState: 'stopped', agentLabel: 'agent stopped',
    agentDetail: 'muxd confirms the agent process tree is gone' + (truth.exe ? ` (last seen: ${truth.exe})` : ''),
    agentConfidence: 'high', needsAttention: true, agentStateSource: 'process', healEligible: true,
  };
  const procAlive = !!(truth && truth.procAlive);
  const provided = hostAgentStatus(h);
  // A live process outranks a "stopped" call from either heuristic: the host's own footer read and our
  // pane regex both false-red on an agent that has simply printed something prompt-shaped.
  if (provided && !(procAlive && provided.state === 'red')) return provided;
  if (!provided && !procAlive && tailLooksAtShellPrompt(h.tail || '')) return {
    state: 'red', agentState: 'stopped', agentLabel: 'agent stopped',
    agentDetail: 'the command-backed session returned to a shell prompt', agentConfidence: 'high',
    needsAttention: true,
  };
  const now = Date.now();
  const lastOut = Number(h.lastOut || 0);
  const created = Number(h.created || 0);
  const lastOutAgeMs = lastOut ? now - lastOut : NaN;
  const createdAgeMs = created ? now - created : NaN;
  const source = procAlive ? { agentStateSource: 'process' } : {};
  if ((Number.isFinite(lastOutAgeMs) && lastOutAgeMs <= AGENT_WORKING_FRESH_MS) ||
      (Number.isFinite(createdAgeMs) && createdAgeMs <= AGENT_STARTING_GRACE_MS)) {
    return {
      state: 'green', agentState: 'working', agentLabel: 'agent working',
      agentDetail: 'terminal output updated ' + fmtAge(lastOutAgeMs), agentConfidence: 'medium',
      needsAttention: false, lastOutAgeMs, ...source,
    };
  }
  // A quiet agent that is still burning CPU is thinking, not waiting for you — only the OS can see that.
  if (procAlive && truth.cpuActiveRecent) return {
    state: 'green', agentState: 'working', agentLabel: 'agent working',
    agentDetail: 'no terminal output for ' + fmtAge(lastOutAgeMs) + ', but the agent process is using CPU',
    agentConfidence: 'high', needsAttention: false, lastOutAgeMs, ...source,
  };
  return {
    state: 'yellow', agentState: 'attention', agentLabel: 'waiting for you',
    agentDetail: 'no terminal output for ' + fmtAge(lastOutAgeMs), agentConfidence: 'medium',
    needsAttention: true, lastOutAgeMs, ...source,
  };
}
// ---- ATTENTION EPISODES -> one phone push per episode ---------------------------------------------
// An "episode" is one continuous stretch of a hosted session needing the human (agentState attention
// or stopped). We push ONCE per episode, and only after the state has HELD for a settle window, so the
// half-second yellow flicker between an agent's turns never buzzes a phone. The state has to clear
// (back to working/neutral/dormant) and re-enter before another push is allowed. Episodes are
// persisted, so a relay restart mid-episode does not re-fire a push the human already got.
// Deliberately NOT episodes here: host-link-down and heal-give-up. Those are ops-health alerts on the
// separate health lane; folding them in would let a VPS blip masquerade as "your agent is waiting".
// createNotifier is required once at the top of the file — the attention lane and the ops-health lane
// both use the same transport, and two independent leaves each added their own top-level require here.
const attentionNotifier = createNotifier();
const NOTIFY_SETTLE_MS = Math.max(TEST_MODE ? 10 : 1000, Number(process.env.MUX_NOTIFY_SETTLE_MS) || 20000);
// Deep link matches what the web UI's "copy link" builds (public/index.html): <base>/?s=<name>.
const NOTIFY_LINK_BASE = String(process.env.MUX_PUBLIC_BASE || process.env.HLAUTH_PUBLIC_BASE || '').trim().replace(/\/+$/, '');
const ATTENTION_EPISODES_FILE = STATE_DIR + '/attention-episodes.json';
const attentionEpisodes = new Map();   // name -> { since, notified }
{
  const loaded = durableJsonLoad(
    ATTENTION_EPISODES_FILE,
    [],
    value => Array.isArray(value) && value.every(entry => (
      Array.isArray(entry) && entry.length === 2
      && !!strictMuxName(entry[0])
      && entry[1] && typeof entry[1] === 'object'
      && Number.isFinite(Number(entry[1].since))
      && typeof entry[1].notified === 'boolean'
    )),
  );
  if (!Array.isArray(loaded)) throw new Error('persisted attention-episode state must be an entry array');
  for (const [name, episode] of loaded)
    attentionEpisodes.set(name, { since: Number(episode.since) || 0, notified: !!episode.notified });
}
function saveAttentionEpisodes() {
  // A push ledger must never take the host link down: record the failure like every other writer does
  // and keep serving. Worst case a restart re-pushes one episode, which beats dropping muxd's frame.
  try { writeJsonState(ATTENTION_EPISODES_FILE, [...attentionEpisodes]); }
  catch (error) { recordPersistenceFailure(error); }
}
// '' unless this session is in an episode-worthy state. Reuses the tab-dot classifier verbatim so the
// phone and the browser can never disagree about who is waiting.
function attentionEpisodeState(name) {
  const h = hostSessions.get(name);
  if (!h) return '';
  const dormant = h.alive === false;
  const attn = attentionStatusForHosted(name, h, { dormant, detachedLocal: dormant && locallyRunningMuxName(name) });
  const state = String(attn && attn.agentState || '');
  return (state === 'attention' || state === 'stopped') ? state : '';
}
// ---- PER-SESSION NOTIFICATION MUTE ---------------------------------------------------------------
// Muting a session does NOT stop the episode state machine — the episode still opens, settles and
// closes, only the outgoing push is swallowed. That way unmuting never dumps a backlog of stale buzzes
// for a session that has been waiting all night; you get the NEXT episode. Mutes are keyed by session
// name and are deliberately NOT pruned when the session disappears: a tab you silenced stays silenced
// across kill/relaunch, which is the whole point of a per-session mute.
const NOTIFY_MUTES_FILE = STATE_DIR + '/notify-mutes.json';
const notifyMutes = new Set();
{
  const loaded = durableJsonLoad(
    NOTIFY_MUTES_FILE,
    [],
    value => Array.isArray(value) && value.every(entry => !!strictMuxName(entry)),
  );
  if (!Array.isArray(loaded)) throw new Error('persisted notify-mute state must be a name array');
  for (const name of loaded) notifyMutes.add(String(name));
}
function saveNotifyMutes() { writeJsonState(NOTIFY_MUTES_FILE, [...notifyMutes]); }
function pushAttentionEpisode(name, state, heldMs) {
  if (!attentionNotifier.enabled) return;
  if (notifyMutes.has(name)) return;                     // muted: the episode is consumed, silently
  const h = hostSessions.get(name) || {};
  const label = String(h.agentLabel || '') || (state === 'stopped' ? 'agent stopped' : 'waiting for you');
  const detail = String(h.agentDetail || '');
  const click = NOTIFY_LINK_BASE ? NOTIFY_LINK_BASE + '/?s=' + encodeURIComponent(name) : '';
  attentionNotifier.push({
    title: name + ' - ' + label,
    body: `${name}: ${label}${detail ? ' (' + detail + ')' : ''}\nheld ${Math.round(heldMs / 1000)}s${click ? '\n' + click : ''}`,
    tags: [state === 'stopped' ? 'octagonal_sign' : 'bell'],
    priority: state === 'stopped' ? 'high' : 'default',
    click,
  }).then(result => {
    if (result && !result.ok && !result.disabled)
      console.error(`[notify] attention push for ${name} failed: ${result.error || result.status}`);
  }).catch(() => {});
}
let attentionSweepTimer = null;   // { timer, at } — one pending re-check, always the earliest due one
function scheduleAttentionSweep(delayMs) {
  if (!Number.isFinite(delayMs)) return;                 // nothing pending -> hold no timer at all
  const at = Date.now() + delayMs;
  if (attentionSweepTimer && attentionSweepTimer.at <= at) return;
  if (attentionSweepTimer) clearTimeout(attentionSweepTimer.timer);
  const timer = setTimeout(() => {
    attentionSweepTimer = null;
    try { sweepAttentionEpisodes(); }
    catch (error) { console.error('[notify] attention sweep failed: ' + (error && error.message || error)); }
  }, Math.max(1, delayMs));
  if (typeof timer.unref === 'function') timer.unref();  // never hold the process open for a maybe-push
  attentionSweepTimer = { timer, at };
}
// Runs on every host session update AND on its own settle timer: the settle window has to be able to
// elapse without muxd sending another frame, or a session that goes quiet and stays quiet never fires.
function sweepAttentionEpisodes() {
  if (!hostUp()) return;                                 // link-down is the health lane's alert, not ours
  const now = Date.now();
  let dirty = false;
  let soonestMs = Infinity;
  for (const name of [...attentionEpisodes.keys()]) {
    if (!hostSessions.has(name)) { attentionEpisodes.delete(name); dirty = true; }
  }
  for (const name of hostSessions.keys()) {
    const state = attentionEpisodeState(name);
    const open = attentionEpisodes.get(name);
    if (!state) {
      if (open) { attentionEpisodes.delete(name); dirty = true; }   // cleared: the next entry may push
      continue;
    }
    if (!open) {
      attentionEpisodes.set(name, { since: now, notified: false });
      dirty = true;
      soonestMs = Math.min(soonestMs, NOTIFY_SETTLE_MS);
      continue;
    }
    if (open.notified) continue;                         // already buzzed for THIS episode
    const heldMs = now - open.since;
    if (heldMs < NOTIFY_SETTLE_MS) { soonestMs = Math.min(soonestMs, NOTIFY_SETTLE_MS - heldMs); continue; }
    open.notified = true;
    dirty = true;
    pushAttentionEpisode(name, state, heldMs);
  }
  if (dirty) saveAttentionEpisodes();
  scheduleAttentionSweep(soonestMs);
}

function listSessions() {
  let list = [];
  const legacy = new Set(legacyTmuxNames());
  // PC-HOSTED sessions are the only actionable sessions. If a legacy tmux name collides, surface the
  // conflict on the hosted row instead of silently hiding or killing the legacy process.
  if (hostUp()) {
    for (const [name, h] of hostSessions) {
      const chat = projectedChatForHosted(h, name);
      const attached = (sessions.get(name) ? [...sessions.get(name).clients.values()].some(c => c.hosted) : false);
      const protocolOk = hostProtocolOk();
      const alive = h.alive !== false;
      const dormant = !alive;
      const detachedLocal = dormant && locallyRunningMuxName(name);
      const attn = attentionStatusForHosted(name, h, { dormant, detachedLocal });
      list.push({ name, title: String(h.title || ''), windows: 1, created: h.created || 0, attached, activity: h.lastOut || 0,
                  state: attn.state, agentState: attn.agentState, agentLabel: attn.agentLabel,
                  agentDetail: attn.agentDetail, agentConfidence: attn.agentConfidence,
                  needsAttention: !!attn.needsAttention, lastOutAgeMs: attn.lastOutAgeMs,
                  notifyMuted: notifyMutes.has(name),   // per-session phone-push mute (attention episodes)
                  agentStateSource: String(attn.agentStateSource || ''),
                  // Death-recovery gate: true only when the OS says the process tree is gone, or muxd
                  // itself declared the session dormant. Never set off a pane-regex read alone.
                  healEligible: !!attn.healEligible,
                  autoheal: !!h.heal, hosted: true,
                  alive, dormant, detachedLocal, cols: h.cols || 0, rows: h.rows || 0,
                  owner: !!h.owner, adopted: !!h.adopted, externalOwner: !!h.externalOwner,
                  hasCommand: !!h.hasCommand, shellOnly: !!h.shellOnly, ready: !!h.ready,
                  // Additive: fresh OS truth that a live agent is running under this row's direct child
                  // (a teed tab's shell with the agent typed in). False everywhere the host cannot prove
                  // it, so a reader that ignores the field sees today's record exactly.
                  agentUnderShell: agentUnderShellProven(h),
                  kind: h.kind || (dormant ? 'dormant' : (h.shellOnly ? 'shell' : 'command')),
                  // §7.3: a teed PC tab is a local terminal the relay mirrors, not a mux session. The badge
                  // and the PC-tabs group key on this flag, so it is derived here rather than inferred from
                  // the kind string at the call site.
                  localTab: (h.kind || '') === 'local-tab',
                  // Whether THIS tab's tee answers `watch` with a `watchAck` (carried from its hello through
                  // muxd). Exposed so the page and the probes can see the same per-session fact the attach
                  // path gates its resync wait on - an old tee reads false and keeps the old paint path.
                  watchAck: !!h.watchAck,
                  sessionId: String(chat && chat.id || h.sessionId || ''), aliases: Array.isArray(h.aliases) ? h.aliases : [],
                  identityPending: !!h.identityPending,
                  generationId: String(h.generationId || ''),
                  authoritativeSessionId: String(h.sessionId || ''),
                  authoritativeTool: String(h.tool || ''),
                  tool: String(chat && chat.tool || h.tool || ''),
                  chatTitle: String(chat && chat.title || ''), projectMuxName: String(chat && chat.muxName || ''),
                  nativeTitle: String(chat && chat.nativeTitle || ''), appTitle: String(chat && chat.appTitle || ''),
                  chatLinked: !!chat,
                  tabColor: tabMetaFor(name).color, tabKind: tabMetaFor(name).kind,   // per-tab tint + "remote-resumed"
                  tabHistory: tabHistoryFor(name),   // past chats this tab has hosted â†’ relaunch-picker + add-historical-to-collection
                  localViewers: h.localViewers || 0, localFirst: !!h.localFirst,
                  detail: detachedLocal && h.adopted ? 'The local agent is still running, but its mirror sidecar is detached. Mirror the local session again to restore web terminal control.'
                         : detachedLocal ? 'Local agent process is still running, but the muxd mirror is detached. New muxrun sessions re-register automatically; restart this one through mux to restore web terminal control.'
                         : dormant ? 'Dormant mux session: no shell or agent is running until you relaunch it or run mux locally.' : '',
                  hostProtocol: hostProtocol.protocol || 0, hostProtocolOk: protocolOk,
                  hostProtocolDetail: protocolOk ? '' : hostProtocolDetail(),
                  legacyTwin: legacy.has(name),
                  legacyDetail: legacy.has(name) ? legacyDetail(name) : '' });
    }
  }
  for (const name of legacy) {
    if (list.some(s => s.name === name)) continue;
    list.push({ name, windows: 0, created: 0, attached: false, activity: 0, state: 'red',
                agentState: 'blocked', agentLabel: 'legacy blocker', agentDetail: legacyDetail(name),
                agentConfidence: 'high', needsAttention: true, notifyMuted: notifyMutes.has(name),
                autoheal: false, hosted: false, legacy: true, legacyBlocked: true,
                detail: legacyDetail(name) });
  }
  const live = new Set(list.map(s => s.name));   // prune state memory for sessions that no longer exist
  for (const k of _sessState.keys()) if (!live.has(k)) _sessState.delete(k);
  for (const k of _stateCache.keys()) if (!live.has(k)) _stateCache.delete(k);
  return list;
}

app.get('/api/sessions', (req, res) => res.json(listSessions()));

// THE DURABLE CONVERSATION. The Threads view renders what the session showed; this keeps that render on
// the relay, fed by the server's own screen model, so a reader who reloaded or was never attached still
// has the turns. Read-only apart from the owner-only explicit archive+reset below: no path here invents
// a message.
app.get('/api/threads/:name', (req, res) => {
  const name = strictMuxName(req.params.name);
  if (!name) return res.status(400).json({ error: 'invalid session name' });
  res.json(threadStore.list(name));
});

// STRUCTURED LIVE EVENTS FOR A GATEWAY TAB (HAR-61). The screen model is a paint canvas; the Gateway
// session's own transcript JSONL (on the PC, updated live) is the ordered event stream. muxd resolves the
// registered tab identity to the transcript currently displayed and serves bounded event pages by byte
// cursor; the relay only bridges the request/response like `tail`, and never accepts a path or writes
// anything. Owner-gated by the global auth gate above like every other /api route.
const LIVE_CHAT_MAX_CURSOR = 1e12;
function parseLiveCursor(value, label) {
  if (value === undefined || value === '') return { ok: true, value: undefined };
  const text = String(value);
  if (!/^\d{1,16}$/.test(text)) return { ok: false, error: label + ' must be a non-negative integer' };
  const number = Number(text);
  if (!Number.isSafeInteger(number) || number > LIVE_CHAT_MAX_CURSOR) return { ok: false, error: label + ' is out of range' };
  return { ok: true, value: number };
}
function pickLiveChatResult(raw, rid) {
  if (!raw || typeof raw !== 'object') return { ok: false, code: 'bad-host-reply', detail: 'muxd returned no live chat result' };
  if (raw.ok === false) {
    return { ok: false, code: String(raw.code || 'unavailable'), detail: String(raw.detail || '') };
  }
  if (Array.isArray(raw.events) && raw.events.length > 400) {
    return { ok: false, code: 'bad-host-reply', detail: 'livechat event page exceeded the wire budget' };
  }
  const events = Array.isArray(raw.events) ? raw.events.map(ev => {
    const out = {
      id: String(ev && ev.id || ''),
      role: String(ev && ev.role || 'text'),
      text: String(ev && ev.text || ''),
      ts: String(ev && ev.ts || ''),
    };
    if (ev && ev.kind) out.kind = String(ev.kind);
    if (ev && ev.toolName) out.toolName = String(ev.toolName).slice(0, 200);
    if (ev && ev.toolId) out.toolId = String(ev.toolId).slice(0, 200);
    if (ev && ev.input) out.input = String(ev.input).slice(0, 8000);
    if (ev && ev.peer && typeof ev.peer === 'object') {
      // Allowlist/bound nested peer metadata at the relay boundary too (never forward raw nested text).
      out.peer = {};
      for (const [key, cap] of [['kind', 40], ['sender', 300], ['senderSession', 120],
        ['messageId', 120], ['replyTo', 120], ['summary', 300]]) {
        if (ev.peer[key] !== undefined && ev.peer[key] !== null && ev.peer[key] !== '') {
          out.peer[key] = String(ev.peer[key]).slice(0, cap);
        }
      }
    }
    if (ev && ev.systemKind) out.systemKind = String(ev.systemKind).slice(0, 80);
    if (ev && ev.error) out.error = true;
    if (ev && ev.trigger) out.trigger = String(ev.trigger).slice(0, 80);
    if (ev && ev.preTokens) out.preTokens = Number(ev.preTokens) || 0;
    return out;
  }).filter(ev => ev.id) : [];
  const out = {
    ok: true,
    tab: String(raw.tab || ''),
    streamKey: String(raw.streamKey || ''),
    rootSessionId: String(raw.rootSessionId || ''),
    processSessionId: String(raw.processSessionId || ''),
    viewedSessionId: String(raw.viewedSessionId || ''),
    speaker: String(raw.speaker || ''),
    leaf: raw.leaf && typeof raw.leaf === 'object' ? {
      sessionId: String(raw.leaf.sessionId || ''),
      number: raw.leaf.number === undefined ? null : raw.leaf.number,
      name: String(raw.leaf.name || ''),
      label: String(raw.leaf.label || ''),
      isRoot: !!raw.leaf.isRoot,
    } : null,
    liveStatus: String(raw.liveStatus || ''),
    fileSize: Number(raw.fileSize) || 0,
    startOffset: Number(raw.startOffset) || 0,
    endOffset: Number(raw.endOffset) || 0,
    fileId: String(raw.fileId || ''),
    startAnchor: String(raw.startAnchor || ''),
    endAnchor: String(raw.endAnchor || ''),
    hasOlder: !!raw.hasOlder,
    hasNewer: !!raw.hasNewer,
    reset: !!raw.reset,
    resetReason: String(raw.resetReason || ''),
    events,
  };
  return out;
}
app.get('/api/livechat/:name', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
  const name = strictMuxName(req.params.name);
  if (!name) return res.status(400).json({ ok: false, code: 'bad-name', error: 'invalid session name' });
  if (!requireHostProtocol(res, 'live chat events')) return;
  if (!hostSupportsCap('livechat')) {
    res.status(503).json({ ok: false, code: 'unsupported', error: 'PC mux host protocol mismatch',
      detail: 'live chat events: muxd is missing capability "livechat"; restart MuxdSessionHost to load the current muxd' });
    return;
  }
  const after = parseLiveCursor(req.query.after, 'after');
  if (!after.ok) return res.status(400).json({ ok: false, code: 'bad-cursor', error: after.error });
  const before = parseLiveCursor(req.query.before, 'before');
  if (!before.ok) return res.status(400).json({ ok: false, code: 'bad-cursor', error: before.error });
  if (after.value !== undefined && before.value !== undefined) {
    return res.status(400).json({ ok: false, code: 'bad-cursor', error: 'after and before are mutually exclusive' });
  }
  const key = typeof req.query.key === 'string' ? req.query.key.slice(0, 200) : '';
  const gen = typeof req.query.gen === 'string' ? req.query.gen.slice(0, 200) : '';
  const sig = typeof req.query.sig === 'string' ? req.query.sig.slice(0, 64) : '';
  const raw = await requestHostLiveChat(name, { after: after.value, before: before.value, key, gen, sig });
  if (raw && raw.code === 'host-offline') {
    return res.status(503).json({ ok: false, code: 'host-offline', error: 'PC mux host not connected', detail: 'live chat events require muxd' });
  }
  if (raw && raw.code === 'timeout') {
    return res.status(504).json({ ok: false, code: 'timeout', error: 'PC mux host did not answer live chat request', detail: 'muxd timed out resolving live chat events' });
  }
  res.json(pickLiveChatResult(raw, name));
});

// Explicit owner-only reset of one session's thread store (harmonizerlabs owner cookie / native
// credential via the global auth gate above). The raw active store is first copied to a verified
// `.pre-reset.json` archive; only if that read-back matches byte-for-byte is the active file cleared.
// On any archive failure the active store is left untouched and the error is returned.
app.post('/api/threads/:name/reset', (req, res) => {
  const name = strictMuxName(req.params.name);
  if (!name) return res.status(400).json({ error: 'invalid session name' });
  try {
    const out = threadStore.resetWithArchive(name);
    res.json({ ok: true, name, removed: out.removed, archived: out.archived });
  } catch (error) {
    res.status(500).json({ error: 'reset failed: ' + (error && error.message ? error.message : String(error)) });
  }
});

// Read-only access path for a v1 record archived during the HAR-56 clean migration.
app.get('/api/threads/:name/legacy', (req, res) => {
  const name = strictMuxName(req.params.name);
  if (!name) return res.status(400).json({ error: 'invalid session name' });
  const body = threadStore.legacy(name);
  if (!body) return res.status(404).json({ error: 'no legacy archive for this session' });
  res.json(body);
});

// FLEET GLANCE: one request answers "what is every session doing right now" — every /api/sessions row
// plus a hard-bounded tail snippet. Snippets ride the same muxd tail command as the per-session
// preview, so they are terminal truth (muxd signs them; the trusted-origin client verifies the sig we
// pass through here — the relay only relays and briefly caches the plaintext). The glance must NEVER
// be the slow path: fetches fan out in parallel (total latency ≈ one 2.5s tail timeout, not N of them),
// a short cache absorbs refresh bursts, and a host that is offline or silent degrades each row to its
// last-known state + cached tail instead of failing the request.
const FLEET_SNIPPET_LINES = 2;
const FLEET_SNIPPET_BYTES = 2048;
const FLEET_CACHE_MS = 5000;
const _fleetCache = new Map();   // name -> { at, snippet, sig, degraded }
const _tailSigs = new Map();     // name -> muxd's signature over the last tail it sent
function fleetSnippet(text) {
  const lines = String(text == null ? '' : text).replace(/\s+$/, '').split('\n');
  const snippet = lines.slice(-FLEET_SNIPPET_LINES).join('\n');
  return snippet.length > FLEET_SNIPPET_BYTES ? snippet.slice(-FLEET_SNIPPET_BYTES) : snippet;
}
async function fleetSnippetFor(name, cachedTail) {
  const hit = _fleetCache.get(name);
  if (hit && Date.now() - hit.at < FLEET_CACHE_MS) return hit;
  const live = hostSupportsCap('tail') ? await requestHostTail(name, FLEET_SNIPPET_LINES) : null;
  const degraded = live == null;
  const entry = { at: Date.now(), snippet: fleetSnippet(degraded ? cachedTail : live),
                  sig: degraded ? '' : String(_tailSigs.get(name) || ''), degraded };
  _fleetCache.set(name, entry);
  return entry;
}
app.get('/api/fleet', async (req, res) => {
  const rows = listSessions();
  const liveNames = new Set(rows.map(r => r.name));
  for (const k of _fleetCache.keys()) if (!liveNames.has(k)) _fleetCache.delete(k);
  for (const k of _tailSigs.keys()) if (!liveNames.has(k)) _tailSigs.delete(k);
  const snippets = await Promise.all(rows.map(row => row.hosted
    ? fleetSnippetFor(row.name, (hostSessions.get(row.name) || {}).tail)
    : Promise.resolve({ snippet: '', sig: '', degraded: true })));
  res.json({
    hostUp: hostUp(),
    hostProtocolOk: hostProtocolOk(),
    snippetLines: FLEET_SNIPPET_LINES,
    snippetBytes: FLEET_SNIPPET_BYTES,
    at: Date.now(),
    sessions: rows.map((row, i) => ({
      ...row,
      snippet: snippets[i].snippet,
      snippetSig: snippets[i].sig,
      snippetDegraded: !!snippets[i].degraded,
    })),
  });
});

function hasForbiddenRemoteField(body) { return containsForbiddenRemoteKey(body); }
async function queueStartMuxAndWait(name, sessionId, tool, intentId = '', takeover = false) {
  if (!takeover) {
    const localOwner = ensureNoLocalOwnerForMuxName(name, sessionId);
    if (!localOwner.ok) return { ok: false, status: 409, error: 'local copy is already running', detail: localOwner.detail };
  }
  let queued;
  try {
    queued = enqueueAppCommand({ intentId, type: 'startmux', muxName: name, sessionId, tool, takeover: !!takeover });
  } catch (error) {
    if (error.intentConflict)
      return { ok: false, status: 409, error: 'intent id conflict', detail: error.message };
    return {
      ok: false,
      status: 503,
      error: 'state persistence failed',
      detail: recordPersistenceFailure(error),
    };
  }
  const command = queued.command;
  const result = await waitForCommandResult(command.id, 30000);
  if (!result.ok)
    return {
      ok: false,
      status: result.retryable ? 504 : 409,
      error: result.retryable ? 'PC bridge did not confirm mux start' : 'PC bridge refused mux start',
      detail: result.detail,
    };
  const visible = await waitForHostState(() => {
    const hosted = hostSessions.get(name);
    if (!hosted || hosted.alive === false || !hosted.hasCommand) return null;
    if (!sessionId) return hosted;
    const ids = [hosted.sessionId, ...(Array.isArray(hosted.aliases) ? hosted.aliases : [])]
      .filter(Boolean).map(id => String(id).toLowerCase());
    return ids.includes(String(sessionId).toLowerCase()) ? hosted : null;
  }, 15000);
  if (!visible.ok)
    return { ok: false, status: 504, error: 'PC bridge start was not visible on muxd', detail: visible.error };
  return { ok: true, created: true, hosted: true, via: 'pc-bridge', session: visible.value };
}

// Create a blank shell directly in muxd, or ask the PC bridge to start a trusted fresh CLI by tool.
// Executable commands never cross or persist on the relay.
app.post('/api/sessions', async (req, res) => {
  const body = req.body || {};
  if (hasForbiddenRemoteField(body)) return res.status(400).json({ error: 'executable commands and local paths are forbidden' });
  const name = strictMuxName(body.name);
  if (!name) return res.status(400).json({ error: 'name required' });
  if (tmuxHas(name)) return failLegacy(res, name);
  const tool = String(body.tool || '').toLowerCase();
  const intentId = commandIntentId(body.intentId)
    || 'session-' + Date.now().toString(36) + '-' + crypto.randomBytes(8).toString('hex');
  if (body.intentId && !commandIntentId(body.intentId))
    return res.status(400).json({ error: 'invalid intent id' });
  if (tool && !['claude', 'codex'].includes(tool)) return res.status(400).json({ error: 'tool must be claude or codex' });
  const existing = hostSessions.get(name);
  if (!tool && hostedHas(name) && existing && existing.alive !== false)
    return res.json({ ok: true, name, created: false, hosted: true, owner: !!existing.owner, hostProtocol: hostProtocol.protocol || 0 });
  if (tool) {
    const result = await queueStartMuxAndWait(name, '', tool, intentId);
    if (!result.ok) return failHost(res, result.status, result.error, result.detail);
    return res.json({ ok: true, name, ...result, hostProtocol: hostProtocol.protocol || 0 });
  }
  if (!requireHostProtocol(res, 'refusing to start PC-local mux session')) return;
  const result = await requestHostCreate(
    { t: 'create', s: name, cols: 140, rows: 40, heal: false },
    15000,
    intentId,
  );
  if (!result.ok || !result.session)
    return failHost(
      res,
      result.status || 504,
      result.error || 'PC-local mux session not confirmed',
      result.detail || 'muxd acknowledgement omitted the created session',
    );
  res.json({ ok: true, name, created: !!result.created, hosted: true, owner: !!(result.session && result.session.owner), hostProtocol: hostProtocol.protocol || 0 });
});

function hostSessionHasSavedCommand(h) {
  return !!(h && h.hasCommand && !h.shellOnly);
}

// Explicit relaunch is a user-confirmed ownership transfer. If a matching local writer exists, route
// through the PC bridge so it can stop and verify that exact owner before muxd starts the replacement.
app.post('/api/sessions/:name/relaunch', async (req, res) => {
  const name = strictMuxName(req.params.name);
  if (!name) return res.status(400).json({ error: 'name required' });
  if (tmuxHas(name)) return failLegacy(res, name);
  if (!requireHostCapability(res, 'relaunch', 'refusing to relaunch PC-local mux session')) return;

  const body = req.body || {};
  if (hasForbiddenRemoteField(body)) return res.status(400).json({ error: 'executable commands and local paths are forbidden' });
  const requestedSessionId = body.sessionId ? opaqueIdentity(body.sessionId) : '';
  const requestedTool = String(body.tool || '').trim().toLowerCase();
  const intentId = commandIntentId(body.intentId)
    || 'relaunch-' + Date.now().toString(36) + '-' + crypto.randomBytes(8).toString('hex');
  if (body.intentId && !commandIntentId(body.intentId))
    return res.status(400).json({ error: 'invalid intent id' });
  if (body.sessionId && !requestedSessionId) return res.status(400).json({ error: 'invalid session identity' });
  if (requestedTool && !['claude', 'codex'].includes(requestedTool))
    return res.status(400).json({ error: 'tool must be claude or codex' });
  const existing = hostSessions.get(name);
  const hostedIds = new Set([String(existing && existing.sessionId || ''), ...(Array.isArray(existing && existing.aliases) ? existing.aliases : [])].filter(Boolean).map(x => x.toLowerCase()));
  const canUseSaved = hostSessionHasSavedCommand(existing)
    && (!requestedSessionId || hostedIds.has(requestedSessionId.toLowerCase()));
  if (!canUseSaved && !requestedSessionId) {
    return res.status(400).json({
      error: 'session identity required',
      detail: 'This mux tab has no saved command identity; choose a projected chat so the PC can resolve it locally.',
    });
  }
  const localOwner = ensureNoLocalOwnerForMuxName(name, requestedSessionId || String(existing && existing.sessionId || ''));
  if (!canUseSaved || !localOwner.ok) {
    const bridgeSessionId = requestedSessionId || String(existing && existing.sessionId || '');
    const bridgeTool = requestedTool || String(existing && existing.tool || '');
    const result = await queueStartMuxAndWait(name, bridgeSessionId, bridgeTool, intentId, !localOwner.ok);
    if (!result.ok) return failHost(res, result.status, result.error, result.detail);
    return res.json({ ok: true, name, created: true, relaunched: true, hosted: true,
      stoppedLocal: !localOwner.ok, via: 'pc-bridge', hostProtocol: hostProtocol.protocol || 0 });
  }
  const createFrame = { t: 'create', s: name, relaunch: true };
  if (Number(body.cols) > 0) createFrame.cols = Number(body.cols);
  if (Number(body.rows) > 0) createFrame.rows = Number(body.rows);
  const result = await requestHostCreate(createFrame, 20000, intentId);
  if (!result.ok)
    return failHost(
      res,
      result.status || 504,
      result.error || 'PC-local mux relaunch not confirmed',
      result.detail,
    );
  res.json({ ok: true, name, created: true, relaunched: true, hosted: true,
             stoppedLocal: false, owner: !!(result.session && result.session.owner),
             hostProtocol: hostProtocol.protocol || 0 });
});

// Tail preview of a session's live pane (on demand: long-press / hover / palette) so you can tell what
// a session is doing before attaching â€” last N lines, name-sanitized.
app.get('/api/sessions/:name/tail', async (req, res) => {
  const name = strictMuxName(req.params.name);
  if (!name) return res.status(400).json({ error: 'invalid session name' });
  const lines = Math.min(200, Math.max(1, +req.query.lines || 14));
  if (tmuxHas(name)) return failLegacy(res, name);
  if (hostedHas(name)) {   // hosted: pull a proper-depth tail from muxd (fallback to the cached status tail)
    if (!requireHostProtocol(res, 'refusing to read hosted tail')) return;
    const txt = await requestHostTail(name, lines);
    const h = hostSessions.get(name);
    return res.json({ name, tail: txt != null ? txt : String((h && h.tail) || '').split('\n').slice(-lines).join('\n') });
  }
  res.status(404).json({ error: 'session not found' });
});

// --- durable mutation intents ------------------------------------------------------------------
// Direct (non-queued) mutations — kill, rename, auto-resume, upload keep/delete — are as replay-prone
// as the queued app commands: a phone that loses the response retries, and without a dedup key the
// second request executes again. Clients carry an intentId from the browser intent journal; we record
// the first outcome under it and replay that outcome instead of re-running the handler. Same intentId
// + different payload is a client bug, so it is refused (409) rather than silently executing.
// Retryable outcomes (the ones the journal deliberately retries) drop the record so the retry runs.
const MUTATION_INTENTS_FILE = STATE_DIR + '/mutation-intents.json';
const MUTATION_INTENT_LIMIT = 512;
const MUTATION_INTENT_RETENTION_MS = 24 * 60 * 60 * 1000;
const MUTATION_INTENT_INFLIGHT_MS = 30000;
// An in-flight record that survived a restart was never observed to finish, so it is NOT replayable:
// only completed outcomes are reloaded, and anything else re-executes on the client's next retry.
let _mutationIntents = (durableJsonLoad(MUTATION_INTENTS_FILE, [], Array.isArray) || [])
  .filter(record => record && typeof record === 'object')
  .map(record => ({
    intentId: commandIntentId(record.intentId),
    fingerprint: /^[a-f0-9]{64}$/.test(String(record.fingerprint || '')) ? String(record.fingerprint) : '',
    ts: Number(record.ts) || 0,
    inflight: false,
    code: Number(record.code) || 0,
    body: record.body && typeof record.body === 'object' ? record.body : null,
  }))
  .filter(record => record.intentId && record.fingerprint && record.code >= 200 && record.code < 400);
function mutationFingerprint(scope, payload) {
  return crypto.createHash('sha256').update(scope + '\n' + stableJson(payload)).digest('hex');
}
function mutationIntentRetryable(code) {
  return code === 408 || code === 425 || code === 429 || code >= 500;
}
function compactMutationIntents(candidate, now = Date.now()) {
  return candidate
    .filter(record => record.inflight || now - record.ts <= MUTATION_INTENT_RETENTION_MS)
    .slice(-MUTATION_INTENT_LIMIT);
}
function commitMutationIntents(candidate) {
  candidate = compactMutationIntents(candidate);
  try {
    writeJsonState(MUTATION_INTENTS_FILE, candidate);
  } catch (error) {
    if (error.committed) _mutationIntents = candidate;
    throw error;
  }
  _mutationIntents = candidate;
}
// Wrap a mutating route so a client-supplied intentId makes it exactly-once. No intentId => the raw
// legacy path, unchanged, so an older cached page keeps working.
function withMutationIntent(scope, fingerprintOf, handler) {
  return async (req, res) => {
    const intentId = commandIntentId(req.body && req.body.intentId);
    if (!intentId) return await handler(req, res);
    const fingerprint = mutationFingerprint(scope, fingerprintOf(req));
    const now = Date.now();
    const existing = _mutationIntents.find(record => record.intentId === intentId);
    if (existing) {
      if (existing.fingerprint !== fingerprint)
        return res.status(409).json({ error: 'intent id already used for a different operation' });
      if (!existing.inflight) return res.status(existing.code).json(existing.body);
      if (now - existing.ts <= MUTATION_INTENT_INFLIGHT_MS)
        return res.status(409).json({ error: 'operation already in flight' });
    }
    const claimed = { intentId, fingerprint, ts: now, inflight: true, code: 0, body: null };
    try {
      commitMutationIntents([..._mutationIntents.filter(r => r.intentId !== intentId), claimed]);
    } catch (error) {
      return failPersistence(res, error);
    }
    let settled = false;
    const settle = body => {
      const code = res.statusCode || 200;
      const next = _mutationIntents.filter(record => record.intentId !== intentId);
      if (!mutationIntentRetryable(code))
        next.push({ ...claimed, ts: Date.now(), inflight: false, code, body: body && typeof body === 'object' ? body : null });
      try {
        commitMutationIntents(next);
      } catch (error) {
        // The response is already on its way out; losing the ledger write must not swallow it.
        _mutationIntents = next;
        console.error('[intents] could not record mutation outcome: ' + (error && error.message || error));
      }
    };
    const sendJson = res.json.bind(res);
    res.json = body => { if (!settled) { settled = true; settle(body); } return sendJson(body); };
    try {
      return await handler(req, res);
    } catch (error) {
      if (!settled) { settled = true; res.statusCode = 500; settle(null); }
      throw error;
    }
  };
}

// Rename a session (keeps it running) — "close tab" must never be the only way to manage a session.
app.patch('/api/sessions/:name', withMutationIntent('session.rename', req => ({
  name: strictMuxName(req.params.name),
  to: strictMuxName(req.body && req.body.name),
}), async (req, res) => {
  const name = strictMuxName(req.params.name);
  const to = strictMuxName(req.body && req.body.name);
  if (!name) return res.status(400).json({ error: 'invalid session name' });
  if (!to) return res.status(400).json({ error: 'name required' });
  if (to === name) return res.json({ ok: true, name: to });
  if (tmuxHas(to)) return failLegacy(res, to);
  if (hostSessions.has(to)) return res.status(409).json({ error: 'name already in use' });
  if (hostedHas(name)) {   // E1: hosted rename â†’ muxd renames the session key (keeps the pty), we migrate state
    if (tmuxHas(name)) return failLegacy(res, name);
    if (!requireHostProtocol(res, 'refusing to rename a hosted session')) return;
    let intent;
    try {
      intent = beginRenameIntent(name, to);
      if (!intent) return res.status(409).json({ error: 'another rename involving this session is pending' });
      applyRenameIntentPins(intent, true);
    } catch (error) {
      try {
        reconcileRenameIntents();
      } catch (reconcileError) {
        return failPersistence(res, reconcileError);
      }
      return failPersistence(res, error);
    }
    if (!sendHost({ t: 'rename', s: name, to })) {
      try {
        applyRenameIntentPins(intent, false);
        completeRenameIntent(intent.id);
      } catch (error) {
        return failPersistence(res, error);
      }
      return failHost(res, 503, 'PC mux host offline', 'host socket closed before rename could be sent');
    }
    const confirmed = await waitForHostState(() => hostSessions.has(to) && !hostSessions.has(name), 6000);
    if (!confirmed.ok) {
      return failHost(res, 504, 'muxd rename not confirmed', confirmed.error);
    }
    try {
      completeRenameIntent(intent.id);
    } catch (error) {
      return failPersistence(res, error);
    }
    const st = sessions.get(name); if (st) { for (const c of st.clients.values()) { try { c.ws.close(4001, 'renamed'); } catch {} } bumpBoundaryEpoch(name); clearSeedTimer(st); st.seedHold = null; screenModel.forget(name); sessions.delete(name); }  // viewers reconnect under the new name
    return res.json({ ok: true, name: to, hosted: true });
  }
  if (tmuxHas(name)) return failLegacy(res, name);
  res.status(404).json({ error: 'session not found' });
}));

app.delete('/api/sessions/:name', withMutationIntent('session.kill', req => ({
  name: strictMuxName(req.params.name),
  sessionId: req.body && req.body.sessionId,
  generationId: req.body && req.body.generationId,
}), async (req, res) => {
  const name = strictMuxName(req.params.name);
  if (!name) return res.status(400).json({ error: 'invalid session name' });
  if (tmuxHas(name)) return failLegacy(res, name);
  const { sessionId, generationId } = req.body || {};
  if (typeof sessionId !== 'string' || (sessionId && opaqueIdentity(sessionId) !== sessionId)
      || !generationId || commandIntentId(generationId) !== generationId)
    return res.status(400).json({ error: 'exact sessionId and generationId required' });
  if (!requireHostCapability(res, 'relayKillFence', 'refusing to kill a hosted session')) return;
  const hosted = hostSessions.get(name);
  if (!hosted) return res.status(409).json({ error: 'selected session is absent; stop outcome is unconfirmed' });
  if (hosted.sessionId !== sessionId || hosted.generationId !== generationId)
    return res.status(409).json({ error: 'selected session identity or generation changed; refresh before deleting' });
  const detachedAdopted = !!(hosted.adopted && hosted.alive === false && locallyRunningMuxName(name));
  const rid = crypto.randomUUID();
  const confirmed = await new Promise(resolve => {
    const finish = result => { clearTimeout(timer); pendingHostKills.delete(rid); resolve(result); };
    const timer = setTimeout(() => finish({ ok: false, status: 504, detail: 'muxd stop outcome unconfirmed' }), 6000);
    pendingHostKills.set(rid, { name, sessionId, generationId, finish });
    if (!sendHost({ t: 'kill', s: name, rid, sessionId, generationId }))
      finish({ ok: false, status: 503, detail: 'host socket closed before kill could be sent' });
  });
  if (!confirmed.ok) return failHost(res, confirmed.status || 409, 'muxd kill not confirmed', confirmed.detail);
  res.json({
    ok: true,
    detail: detachedAdopted
      ? 'Adopted mirror removed; the local terminal and its agent are still running.'
      : 'Session ended.',
  });
}));

// PER-TAB auto-resume toggle. muxd persists and enforces the policy locally.
app.post('/api/sessions/:name/autoheal', withMutationIntent('session.autoheal', req => ({
  name: strictMuxName(req.params.name),
  on: !!(req.body && req.body.on),
}), async (req, res) => {
  const name = strictMuxName(req.params.name);
  if (!name) return res.status(400).json({ error: 'name required' });
  const on = !!(req.body && req.body.on);
  if (tmuxHas(name)) return failLegacy(res, name);
  if (!hostedHas(name)) return res.status(404).json({ error: 'session not found' });
  if (!requireHostProtocol(res, 'refusing to change hosted auto-resume')) return;
  if (!sendHost({ t: 'heal', s: name, on }))
    return failHost(res, 503, 'PC mux host offline', 'host socket closed before auto-resume change could be sent');
  const confirmed = await waitForHostState(() => {
    const h = hostSessions.get(name);
    return h && !!h.heal === on ? h : null;
  }, 6000);
  if (!confirmed.ok)
    return failHost(res, 504, 'muxd auto-resume change not confirmed', confirmed.error);
  res.json({ ok: true, name, autoheal: on });
}));

// PER-TAB attention-notification mute. Owner-gated by the global middleware above like every other
// /api route. Unlike autoheal this never touches muxd: the mute lives entirely in relay state, so it
// still works while the PC host is offline (which is exactly when you want to silence a stuck tab).
app.post('/api/sessions/:name/notify', (req, res) => {
  const name = strictMuxName(req.params.name);
  if (!name) return res.status(400).json({ error: 'name required' });
  if (!req.body || typeof req.body.on !== 'boolean')
    return res.status(400).json({ error: 'on must be a boolean' });
  const on = req.body.on;
  const wasMuted = notifyMutes.has(name);
  if (wasMuted === on) {                                 // muted+on, or unmuted+off => a real change
    if (on) notifyMutes.delete(name); else notifyMutes.add(name);
    try { saveNotifyMutes(); }
    catch (error) {
      if (on) notifyMutes.add(name); else notifyMutes.delete(name);   // memory must match the disk
      return res.status(503).json({ error: 'state persistence failed', detail: recordPersistenceFailure(error) });
    }
  }
  res.json({ ok: true, name, notify: on, notifyMuted: !on });
});

// --- project sync: the desktop app pushes its collections/chats projection here while it's open, so
// the web can show your projects and resume chats remotely. POST is loopback-only (the app reaches in
// over its own SSH); GET is owner-gated (the web). `live` = the app pushed within the last ~45s. ------
const PROJECTS_FILE = STATE_DIR + '/projects.json';
const PROJECTION_SCHEMA_VERSION = 3;
const FORBIDDEN_REMOTE_KEYS = new Set([
  'muxcommand', 'command', 'cmd', 'cwd', 'pcpath', 'path', 'sourcepath',
  'workspace', 'workingdirectory', 'exe', 'executable', 'arguments',
]);
function containsForbiddenRemoteKey(value) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsForbiddenRemoteKey);
  for (const [key, child] of Object.entries(value))
    if (FORBIDDEN_REMOTE_KEYS.has(String(key).toLowerCase()) || containsForbiddenRemoteKey(child)) return true;
  return false;
}
function projectionHasInvalidIdentity(body) {
  const chats = [];
  for (const collection of (Array.isArray(body && body.collections) ? body.collections : []))
    chats.push(...(Array.isArray(collection && collection.chats) ? collection.chats : []));
  chats.push(...(Array.isArray(body && body.allChats) ? body.allChats : []));
  for (const chat of chats) {
    if (chat && chat.id && !opaqueIdentity(chat.id)) return true;
    if (chat && chat.muxName && !strictMuxName(chat.muxName)) return true;
    if (Array.isArray(chat && chat.aliases) && chat.aliases.some(alias => alias && !opaqueIdentity(alias))) return true;
  }
  for (const running of (Array.isArray(body && body.runningSessions) ? body.runningSessions : []))
    if (running && running.sessionId && !opaqueIdentity(running.sessionId)) return true;
  const tabs = body && body.muxTabChats;
  if (tabs && typeof tabs === 'object' && !Array.isArray(tabs)) {
    for (const [name, tab] of Object.entries(tabs)) {
      if (!strictMuxName(name)) return true;
      if (tab && tab.id && !opaqueIdentity(tab.id)) return true;
      for (const history of (Array.isArray(tab && tab.history) ? tab.history : []))
        if (history && history.id && !opaqueIdentity(history.id)) return true;
    }
  }
  const tabMeta = body && body.muxTabMeta;
  if (tabMeta && typeof tabMeta === 'object' && !Array.isArray(tabMeta))
    for (const name of Object.keys(tabMeta))
      if (!strictMuxName(name)) return true;
  return false;
}
const text = (v, max = 500) => String(v || '').slice(0, max);
function normalizeChat(chat) {
  chat = chat || {};
  const id = opaqueIdentity(chat.id);
  return {
    id,
    aliases: (Array.isArray(chat.aliases) ? chat.aliases : [])
      .map(opaqueIdentity).filter(Boolean)
      .filter(alias => alias.toLowerCase() !== id.toLowerCase())
      .filter((alias, index, all) => all.findIndex(other => other.toLowerCase() === alias.toLowerCase()) === index)
      .slice(0, 64),
    title: text(chat.title),
    nativeTitle: text(chat.nativeTitle), appTitle: text(chat.appTitle), tool: text(chat.tool, 20),
    muxName: strictMuxName(chat.muxName), running: !!chat.running, updatedAt: text(chat.updatedAt, 64),
    workspaceLabel: text(chat.workspaceLabel, 200), collection: chat.collection == null ? null : text(chat.collection, 200),
    collectionDeckId: chat.collectionDeckId == null ? null : text(chat.collectionDeckId, 200),
    collectionDeck: chat.collectionDeck == null ? null : text(chat.collectionDeck, 200),
  };
}
function normalizeRunning(row) {
  row = row || {};
  return {
    pid: Number(row.pid) || 0, tool: text(row.tool, 20), sessionId: opaqueIdentity(row.sessionId),
    sessionAliases: (Array.isArray(row.sessionAliases) ? row.sessionAliases : []).map(opaqueIdentity).filter(Boolean),
    identityStatus: ['resolved', 'unresolved', 'unverifiable'].includes(row.identityStatus) ? row.identityStatus : '',
    identitySource: text(row.identitySource, 200),
    parent: text(row.parent, 200), startedAt: text(row.startedAt, 64),
    title: row.title == null ? null : text(row.title), collection: row.collection == null ? null : text(row.collection, 200),
    collectionDeckId: row.collectionDeckId == null ? null : text(row.collectionDeckId, 200),
    collectionDeck: row.collectionDeck == null ? null : text(row.collectionDeck, 200),
    realTitle: row.realTitle == null ? null : text(row.realTitle),
  };
}
function normalizeMuxTabChats(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [rawName, raw] of Object.entries(value)) {
    const name = strictMuxName(rawName);
    if (!name || !raw || typeof raw !== 'object') continue;
    out[name] = {
      id: opaqueIdentity(raw.id), tool: text(raw.tool, 20), title: text(raw.title),
      history: (Array.isArray(raw.history) ? raw.history : []).slice(0, 30).map(h => ({
        id: opaqueIdentity(h && h.id), tool: text(h && h.tool, 20), title: text(h && h.title),
        at: text(h && h.at, 64),
      })).filter(h => h.id),
    };
  }
  return out;
}
function normalizeMuxTabMeta(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [rawName, raw] of Object.entries(value)) {
    const name = strictMuxName(rawName);
    if (!name || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    out[name] = { color: text(raw.color, 32), kind: text(raw.kind, 64) };
  }
  return out;
}
function emptyProjects() {
  return {
    schemaVersion: PROJECTION_SCHEMA_VERSION, decks: [], collections: [], allChats: [], host: '',
    syncedAt: 0, appSyncedAt: 0, runningSyncedAt: 0, runningSessions: [],
    muxTabChats: {}, muxTabMeta: {}, runningVerified: false, runningVerificationDetail: '',
  };
}
function normalizeProjects(body, previous = emptyProjects()) {
  const now = Date.now();
  return {
    schemaVersion: PROJECTION_SCHEMA_VERSION,
    decks: (Array.isArray(body.decks) ? body.decks : []).map(d => ({ id: text(d && d.id, 200), name: text(d && d.name, 200) })),
    collections: (Array.isArray(body.collections) ? body.collections : []).map(c => ({
      id: text(c && c.id, 200), name: text(c && c.name, 200), deckId: text(c && c.deckId, 200),
      deckName: text(c && c.deckName, 200), chats: (Array.isArray(c && c.chats) ? c.chats : []).map(normalizeChat),
    })),
    allChats: (Array.isArray(body.allChats) ? body.allChats : []).map(normalizeChat),
    runningSessions: (Array.isArray(body.runningSessions) ? body.runningSessions : []).map(normalizeRunning),
    muxTabChats: normalizeMuxTabChats(body.muxTabChats),
    muxTabMeta: normalizeMuxTabMeta(body.muxTabMeta),
    runningVerified: body.runningVerified === true,
    runningVerificationDetail: text(body.runningVerificationDetail, 1000),
    host: text(body.host, 200),
    syncedAt: now, appSyncedAt: now, runningSyncedAt: now,
  };
}
function validPersistedProjection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (!Array.isArray(value.decks)
      || !Array.isArray(value.collections)
      || !Array.isArray(value.allChats)
      || !Array.isArray(value.runningSessions)) return false;
  if (!Object.prototype.hasOwnProperty.call(value, 'schemaVersion')) return true;
  return value.schemaVersion === PROJECTION_SCHEMA_VERSION
    && !containsForbiddenRemoteKey(value)
    && !projectionHasInvalidIdentity(value);
}
let _projects = emptyProjects();
{
  const loaded = durableJsonLoad(
    PROJECTS_FILE,
    null,
    validPersistedProjection,
  );
  const legacyProjection = !!loaded
    && typeof loaded === 'object'
    && !Array.isArray(loaded)
    && !Object.prototype.hasOwnProperty.call(loaded, 'schemaVersion');
  if (legacyProjection) {
    // Pre-schema projections contain the same user-facing collections but may also carry old
    // command/path fields. Normalize through the strict allowlist instead of refusing startup.
    _projects = normalizeProjects(loaded);
  } else if (
    loaded
    && loaded.schemaVersion === PROJECTION_SCHEMA_VERSION
    && !containsForbiddenRemoteKey(loaded)
    && !projectionHasInvalidIdentity(loaded)
  ) {
    _projects = normalizeProjects(loaded);
  }
  // A relay restart invalidates process-liveness assertions. Keep display data, but require a
  // fresh desktop/headless push before ownership-sensitive actions trust it.
  _projects.syncedAt = 0;
  _projects.appSyncedAt = 0;
  _projects.runningSyncedAt = 0;
  _projects.runningVerified = false;
}
// Rewrite recognized state through the allowlist on every boot. Invalid state is recovered by
// durableJsonLoad from its backup or fails startup without overwriting the primary.
writeJsonState(PROJECTS_FILE, _projects);
function appSyncedAt() { return _projects.appSyncedAt || _projects.syncedAt || 0; }
function runningSyncedAt() { return _projects.runningSyncedAt ?? _projects.syncedAt ?? 0; }
function appLive() { return Date.now() - appSyncedAt() < 45000; }
function bridgeLive() { return Date.now() - runningSyncedAt() < 45000; }
function runningVerified() { return bridgeLive() && _projects.runningVerified === true; }
function projectsHealth() {
  const now = Date.now();
  const appAt = appSyncedAt();
  const runningAt = runningSyncedAt();
  const pendingCommands = _commands.filter(c => c.status === 'pending' || c.status === 'leased').length;
  return {
    appLive: appAt > 0 && now - appAt < 45000,
    bridgeLive: runningAt > 0 && now - runningAt < 45000,
    runningVerified: runningVerified(),
    runningVerificationDetail: String(_projects.runningVerificationDetail || ''),
    appAgeMs: appAt > 0 ? now - appAt : null,
    runningAgeMs: runningAt > 0 ? now - runningAt : null,
    decks: Array.isArray(_projects.decks) ? _projects.decks.length : 0,
    collections: Array.isArray(_projects.collections) ? _projects.collections.length : 0,
    allChats: Array.isArray(_projects.allChats) ? _projects.allChats.length : 0,
    runningSessions: Array.isArray(_projects.runningSessions) ? _projects.runningSessions.length : 0,
    pendingCommands,
  };
}
function currentRunningIds() {
  return new Set((Array.isArray(_projects.runningSessions) ? _projects.runningSessions : [])
    .map(s => String(s && s.sessionId || '').toLowerCase())
    .filter(Boolean));
}
function chatIds(chat) {
  const ids = [];
  const add = v => {
    const s = String(v || '').trim();
    if (s && !ids.some(x => x.toLowerCase() === s.toLowerCase())) ids.push(s);
  };
  add(chat && chat.id);
  add(chat && chat.sessionId);
  if (Array.isArray(chat && chat.aliases)) for (const a of chat.aliases) add(a);
  if (Array.isArray(chat && chat.Aliases)) for (const a of chat.Aliases) add(a);
  return ids;
}
function projectedChatCandidates(name, sessionId = '') {
  const muxName = strictMuxName(name);
  const sid = String(sessionId || '').toLowerCase();
  return allProjectedChats().filter(chat => {
    if (!chat) return false;
    if (muxName && String(chat.muxName || '') === muxName) return true;
    if (sid && chatIds(chat).some(id => id.toLowerCase() === sid)) return true;
    return false;
  });
}
function locallyRunningMuxName(name) {
  if (!runningVerified()) return false;
  const runningIds = currentRunningIds();
  if (!runningIds.size) return false;
  for (const chat of allProjectedChats()) {
    if (String(chat && chat.muxName || '') === name && chatIds(chat).some(id => runningIds.has(id.toLowerCase()))) return true;
  }
  return false;
}
function allProjectedChats() {
  const out = [];
  for (const col of (Array.isArray(_projects.collections) ? _projects.collections : []))
    for (const chat of (Array.isArray(col.chats) ? col.chats : [])) out.push(chat);
  for (const chat of (Array.isArray(_projects.allChats) ? _projects.allChats : [])) out.push(chat);
  return out;
}
// Past chats a tab has hosted (from the app's per-tab session history), for the relaunch picker +
// add-historical-to-collection. Sanitized shape the web can render/act on.
// Per-tab presentation (color + kind) the app projected, for tinting the tab / marking a resumed-remote.
function tabMetaFor(name) {
  const mtm = _projects && _projects.muxTabMeta;
  const t = mtm && name && typeof mtm === 'object' ? mtm[name] : null;
  return { color: String((t && t.color) || ''), kind: String((t && t.kind) || '') };
}
function tabHistoryFor(name) {
  const mtc = _projects && _projects.muxTabChats;
  const t = mtc && name && typeof mtc === 'object' ? mtc[name] : null;
  const hist = t && Array.isArray(t.history) ? t.history : [];
  return hist.filter(h => h && h.id).slice(0, 30).map(h => ({
    id: String(h.id), tool: String(h.tool || ''), title: String(h.title || h.id), at: String(h.at || ''),
  }));
}
function projectedChatForHosted(hosted, name) {
  const hostedIds = new Set([
    String(hosted && hosted.sessionId || ''),
    ...(Array.isArray(hosted && hosted.aliases) ? hosted.aliases : []),
  ].filter(Boolean).map(id => id.toLowerCase()));
  if (hostedIds.size)
    for (const chat of allProjectedChats())
      if (chatIds(chat).some(id => hostedIds.has(id.toLowerCase()))) return chat;
  if (hostedIds.size) return null;
  // Shell-launched tab (no muxd command) â†’ the app's deterministic resolver linked it to its LIVE chat
  // (agent matched to this tab by ancestor pid; id from the resume flag or the tab's newest transcript).
  const mtc = _projects && _projects.muxTabChats;
  const t = mtc && name && typeof mtc === 'object' ? mtc[name] : null;
  if (t && t.id) return { id: String(t.id), tool: String(t.tool || ''), title: String(t.title || name), muxName: String(name) };
  return null;
}
function runningChatForMuxName(name) {
  const muxName = strictMuxName(name);
  if (!muxName || !runningVerified()) return null;
  const running = Array.isArray(_projects.runningSessions) ? _projects.runningSessions : [];
  if (!running.length) return null;
  const byId = new Map(running.map(r => [String(r && r.sessionId || '').toLowerCase(), r]));
  for (const chat of allProjectedChats()) {
    if (String(chat && chat.muxName || '') !== muxName) continue;
    const run = chatIds(chat).map(id => byId.get(id.toLowerCase())).find(Boolean);
    if (run) return { chat, run };
  }
  return null;
}
function ensureNoLocalOwnerForMuxName(name, sessionId = '') {
  const requestedId = String(sessionId || '').trim();
  const candidates = projectedChatCandidates(name, requestedId);
  if (!runningVerified()) {
    if (requestedId || candidates.length)
      return { ok: false, stopped: false, detail: 'could not verify local running sessions'
          + (_projects.runningVerificationDetail ? ` (${_projects.runningVerificationDetail})` : '')
          + '; refusing remote resume because it could create a second writer.' };
    return { ok: true, stopped: false };
  }
  const running = Array.isArray(_projects.runningSessions) ? _projects.runningSessions : [];
  const byId = new Map(running.map(r => [String(r && r.sessionId || '').toLowerCase(), r]));
  for (const chat of candidates) {
    const run = chatIds(chat).map(id => byId.get(id.toLowerCase())).find(Boolean);
    if (run) return localOwnerRefusal(name, chat, run);
  }
  if (requestedId) {
    const run = byId.get(requestedId.toLowerCase());
    if (run) return localOwnerRefusal(name, { id: requestedId, title: name }, run);
  }
  const found = runningChatForMuxName(name);
  if (!found) return { ok: true, stopped: false };
  return localOwnerRefusal(name, found.chat, found.run);
}
function verifyMirrorTarget(name, sessionId, pid, tool) {
  if (!runningVerified())
    return { ok: false, detail: 'could not verify local running sessions'
        + (_projects.runningVerificationDetail ? ` (${_projects.runningVerificationDetail})` : '') };
  const running = Array.isArray(_projects.runningSessions) ? _projects.runningSessions : [];
  const row = running.find(item => Number(item && item.pid || 0) === Number(pid));
  if (!row) return { ok: false, detail: `pid ${pid} is no longer a live local agent` };
  if (String(row.sessionId || '').toLowerCase() !== String(sessionId || '').toLowerCase())
    return { ok: false, detail: `pid ${pid} does not own session ${sessionId}` };
  if (String(row.tool || '').toLowerCase() !== String(tool || '').toLowerCase())
    return { ok: false, detail: `pid ${pid} is ${row.tool || 'an unknown tool'}, not ${tool}` };
  const hosted = hostSessions.get(strictMuxName(name));
  if (hosted && hosted.alive !== false) {
    const ids = [hosted.sessionId, ...(Array.isArray(hosted.aliases) ? hosted.aliases : [])]
      .filter(Boolean).map(value => String(value).toLowerCase());
    if (hosted.adopted && hosted.externalOwner
        && Number(hosted.childPid || 0) === Number(pid)
        && ids.includes(String(sessionId).toLowerCase()))
      return { ok: true, alreadyMirrored: true };
    return { ok: false, detail: `mux session ${name} is already owned by a different live terminal` };
  }
  return { ok: true, alreadyMirrored: false };
}
function localOwnerRefusal(name, chat, run) {
  chat = chat || {};
  run = run || {};
  const label = String(chat.title || name || 'this chat');
  const sid = String(chat.id || run.sessionId || '');
  const pid = Number(run.pid || 0);
  return {
    ok: false,
    stopped: false,
    detail: `${label} is already running locally${pid ? ` (pid ${pid})` : ''}${sid ? ` as ${sid}` : ''}; refusing remote relaunch because it would create a second writer.`,
  };
}
function normalizedCollectionsForCurrentRunning() {
  const cols = Array.isArray(_projects.collections) ? _projects.collections : [];
  if (!runningVerified()) return cols;
  const runningIds = currentRunningIds();
  return cols.map(col => ({
    ...col,
    chats: Array.isArray(col.chats) ? col.chats.map(chat => ({
      ...chat,
      running: chatIds(chat).some(id => runningIds.has(id.toLowerCase())),
    })) : [],
  }));
}
function normalizedAllChatsForCurrentRunning() {
  const chats = Array.isArray(_projects.allChats) ? _projects.allChats : [];
  if (!runningVerified()) return chats;
  const runningIds = currentRunningIds();
  return chats.map(chat => ({
    ...chat,
    running: chatIds(chat).some(id => runningIds.has(id.toLowerCase())),
  }));
}
app.post('/api/projects', async (req, res) => {
  const b = req.body || {};
  if (Number(b.schemaVersion) !== PROJECTION_SCHEMA_VERSION)
    return res.status(409).json({ error: 'projection schema mismatch', expected: PROJECTION_SCHEMA_VERSION });
  if (containsForbiddenRemoteKey(b))
    return res.status(400).json({ error: 'projection contains executable command or local path fields' });
  if (projectionHasInvalidIdentity(b))
    return res.status(400).json({ error: 'projection contains an invalid opaque identity' });
  const candidate = normalizeProjects(b, _projects);
  // A metadata-only mirror push (collections/decks changed) carries no fresh liveness evidence.
  // Keep the last verified running set rather than letting a metadata sync manufacture a "0 running".
  if (b.metadataOnly === true) {
    candidate.runningSessions = _projects.runningSessions;
    candidate.runningVerified = _projects.runningVerified;
    candidate.runningVerificationDetail = _projects.runningVerificationDetail;
    candidate.runningSyncedAt = _projects.runningSyncedAt;
  }
  // A full projection that repeats the durable content (same collections/decks, e.g. a re-push that
  // changed nothing) must not pay the blocking rewrite. Liveness still advances in memory.
  if (!projectsDurableChanged(candidate, _projects)) {
    _projects = candidate;
    return res.json({ ok: true, syncedAt: candidate.syncedAt, persisted: false });
  }
  try {
    await writeJsonStateAsync(PROJECTS_FILE, candidate);
  } catch (error) {
    if (error.committed) _projects = candidate;
    return failPersistence(res, error);
  }
  _projects = candidate;
  res.json({ ok: true, syncedAt: candidate.syncedAt, persisted: true });
});
app.get('/api/projects', (req, res) => {
  const a = appSyncedAt(), r = runningSyncedAt();
  res.json({
    schemaVersion: PROJECTION_SCHEMA_VERSION,
    decks: Array.isArray(_projects.decks) ? _projects.decks : [],
    collections: normalizedCollectionsForCurrentRunning(), host: _projects.host || '',
    allChats: normalizedAllChatsForCurrentRunning(),
    runningSessions: _projects.runningSessions || [],
    runningVerified: runningVerified(),
    runningVerificationDetail: String(_projects.runningVerificationDetail || ''),
    syncedAt: a, appSyncedAt: a, runningSyncedAt: r,
    appLive: Date.now() - a < 45000,
    bridgeLive: Date.now() - r < 45000,
    live: Date.now() - r < 45000,
  });
});

// --- ARCHIVE INDEX: the resumable-chat picker's catalogue -------------------------------------------
// The desktop bridge pushes a capped, opaque-id-only index of resumable chats; the browser reads it to
// offer "resume this chat over there". Two DIFFERENT principals, two DIFFERENT credentials:
//   POST  = the desktop bridge, proving itself with the scoped MUX_BRIDGE_TOKEN (Authorization: Bearer).
//   GET   = the browser owner, proving itself with the hl_session owner cookie.
// Ambient loopback is NOT authorization here: reaching the socket says nothing about who is calling.
// An owner cookie cannot push, a bridge credential cannot read, and neither is the host-link token.
const ARCHIVE_INDEX_FILE = STATE_DIR + '/archive-index.json';
const ARCHIVE_INDEX_SCHEMA_VERSION = 1;
const ARCHIVE_INDEX_MAX_ROWS = 500;
const ARCHIVE_INDEX_MAX_BYTES = 2 * 1024 * 1024;
const ARCHIVE_INDEX_LIVE_MS = 45000;
// `cwd` is deliberately allowed here (a display string the picker shows) while every other executable
// or local-path key stays forbidden — the app-side contract carries cwd and nothing else path-shaped.
const ARCHIVE_INDEX_FORBIDDEN_KEYS = new Set([...FORBIDDEN_REMOTE_KEYS].filter(k => k !== 'cwd'));
function archiveIndexHasForbiddenKey(value) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(archiveIndexHasForbiddenKey);
  for (const [key, child] of Object.entries(value))
    if (ARCHIVE_INDEX_FORBIDDEN_KEYS.has(String(key).toLowerCase()) || archiveIndexHasForbiddenKey(child)) return true;
  return false;
}
// A distinct scoped credential for bridge-only routes. Unset => the route is closed, not open; equal to
// the host-link token => also closed, because interchangeable credentials are not scoped credentials.
const BRIDGE_TOKEN = process.env.MUX_BRIDGE_TOKEN || '';
const BRIDGE_TOKEN_USABLE = !!BRIDGE_TOKEN && BRIDGE_TOKEN !== HOST_TOKEN;
if (BRIDGE_TOKEN && !BRIDGE_TOKEN_USABLE)
  console.error('[bridge] MUX_BRIDGE_TOKEN must differ from MUX_HOST_TOKEN; bridge routes stay closed');
function bearerCredential(req) {
  const m = /^Bearer[ \t]+(\S+)$/i.exec(String(req.headers.authorization || '').trim());
  return m ? m[1] : '';
}
function bridgeTokenOk(t) {
  if (!BRIDGE_TOKEN_USABLE || !t || t.length !== BRIDGE_TOKEN.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(t), Buffer.from(BRIDGE_TOKEN)); } catch { return false; }
}
// Returns null when the caller is the bridge; otherwise the response has already been sent.
function refuseUnlessBridge(req, res) {
  if (!BRIDGE_TOKEN_USABLE) return res.status(503).json({ error: 'bridge credential not configured' });
  if (!bridgeTokenOk(bearerCredential(req))) return res.status(403).json({ error: 'bridge credential required' });
  return null;
}
function emptyArchiveIndex() {
  return { schemaVersion: ARCHIVE_INDEX_SCHEMA_VERSION, host: '', chats: [], updatedAt: 0 };
}
function normalizeArchiveChat(chat) {
  const c = chat && typeof chat === 'object' && !Array.isArray(chat) ? chat : {};
  const updatedAt = Number(c.updatedAt);
  return {
    id: opaqueIdentity(c.id),
    title: text(c.title, 200),
    tool: text(c.tool, 40),
    cwd: text(c.cwd, 300),
    workspaceLabel: text(c.workspaceLabel, 200),
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? Math.floor(updatedAt) : 0,
    muxName: strictMuxName(c.muxName),
    resumable: c.resumable === true,
  };
}
function validArchiveChat(row) {
  return !!row.id && !!row.title && !!row.tool && row.updatedAt > 0;
}
function validPersistedArchiveIndex(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && value.schemaVersion === ARCHIVE_INDEX_SCHEMA_VERSION
    && Array.isArray(value.chats)
    && value.chats.length <= ARCHIVE_INDEX_MAX_ROWS
    && !archiveIndexHasForbiddenKey(value);
}
let _archiveIndex = durableJsonLoad(ARCHIVE_INDEX_FILE, null, validPersistedArchiveIndex) || emptyArchiveIndex();
// `updatedAt` is data recency and survives a restart; liveness does not. Same doctrine as the projection
// above: after a relay restart the picker still lists chats, but must not claim the app is answering
// until a push lands on THIS process.
let _archiveIndexPushedAt = 0;
function archiveIndexLive() { return _archiveIndexPushedAt > 0 && Date.now() - _archiveIndexPushedAt < ARCHIVE_INDEX_LIVE_MS; }
app.post('/api/archive-index', (req, res) => {
  const refusal = refuseUnlessBridge(req, res);
  if (refusal) return refusal;
  const b = req.body || {};
  if (Number(b.schemaVersion) !== ARCHIVE_INDEX_SCHEMA_VERSION)
    return res.status(409).json({ error: 'archive index schema mismatch', expected: ARCHIVE_INDEX_SCHEMA_VERSION });
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > ARCHIVE_INDEX_MAX_BYTES || Buffer.byteLength(JSON.stringify(b)) > ARCHIVE_INDEX_MAX_BYTES)
    return res.status(413).json({ error: 'archive index too large', maxBytes: ARCHIVE_INDEX_MAX_BYTES });
  if (!Array.isArray(b.chats))
    return res.status(400).json({ error: 'archive index requires a chats array' });
  if (b.chats.length > ARCHIVE_INDEX_MAX_ROWS)
    return res.status(413).json({ error: 'archive index too many rows', maxRows: ARCHIVE_INDEX_MAX_ROWS });
  if (archiveIndexHasForbiddenKey(b))
    return res.status(400).json({ error: 'archive index contains executable command or local path fields' });
  const chats = b.chats.map(normalizeArchiveChat);
  if (!chats.every(validArchiveChat))
    return res.status(400).json({ error: 'archive index row missing an opaque id, title, tool, or updatedAt' });
  const candidate = {
    schemaVersion: ARCHIVE_INDEX_SCHEMA_VERSION,
    host: text(b.host, 200),
    chats,
    updatedAt: Date.now(),
  };
  try {
    writeJsonState(ARCHIVE_INDEX_FILE, candidate);
  } catch (error) {
    if (error.committed) { _archiveIndex = candidate; _archiveIndexPushedAt = candidate.updatedAt; }
    return failPersistence(res, error);
  }
  _archiveIndex = candidate;
  _archiveIndexPushedAt = candidate.updatedAt;
  res.json({ ok: true, count: chats.length, updatedAt: candidate.updatedAt });
});
app.get('/api/archive-index', async (req, res) => {
  if (!(await isOwner(cookieVal(req, HL_COOKIE), req))) return res.status(403).json({ error: 'owner only' });
  const updatedAt = _archiveIndex.updatedAt || 0;
  res.json({
    schemaVersion: ARCHIVE_INDEX_SCHEMA_VERSION,
    host: _archiveIndex.host || '',
    chats: Array.isArray(_archiveIndex.chats) ? _archiveIndex.chats : [],
    count: Array.isArray(_archiveIndex.chats) ? _archiveIndex.chats.length : 0,
    updatedAt,
    ageMs: updatedAt > 0 ? Date.now() - updatedAt : null,
    appLive: archiveIndexLive(),
  });
});
// LIGHT partial update: the always-on headless server keeps the running list + `live` fresh when the
// heavy desktop app is closed, WITHOUT clobbering the collections projection the app last pushed. Loopback
// only (the server reaches in over its own SSH, same as the app's /api/projects push).
app.post('/api/running', async (req, res) => {
  if (!isTrustedLocal(req)) return res.status(403).json({ error: 'forbidden' });
  const b = req.body || {};
  if (Number(b.schemaVersion) !== PROJECTION_SCHEMA_VERSION)
    return res.status(409).json({ error: 'projection schema mismatch', expected: PROJECTION_SCHEMA_VERSION });
  if (containsForbiddenRemoteKey(b))
    return res.status(400).json({ error: 'running projection contains local path fields' });
  if (projectionHasInvalidIdentity(b))
    return res.status(400).json({ error: 'running projection contains an invalid opaque identity' });
  const candidate = {
    ..._projects,
    runningSessions: (Array.isArray(b.runningSessions) ? b.runningSessions : []).map(normalizeRunning),
    runningVerified: b.runningVerified === true,
    runningVerificationDetail: String(b.runningVerificationDetail || ''),
    host: b.host ? String(b.host) : _projects.host,
    runningSyncedAt: Date.now(),
  };
  // The bridge that owns the closed-GUI lane owns the store's tab colour/history too, so it may carry
  // those two sections on this light push (it does so only after a settabcolor/cleartabhistory it ran).
  // Present means complete: REPLACE, never merge — clearing a colour and clearing a history are the
  // REMOVAL of keys, which a merge could not express, so a stale tint would outlive the clear.
  if (Object.prototype.hasOwnProperty.call(b, 'muxTabMeta')) candidate.muxTabMeta = normalizeMuxTabMeta(b.muxTabMeta);
  if (Object.prototype.hasOwnProperty.call(b, 'muxTabChats')) candidate.muxTabChats = normalizeMuxTabChats(b.muxTabChats);
  // Liveness-only push: the durable subset is untouched, so skip the blocking rewrite. Memory still
  // advances (bridgeLive/appLive read the live _projects), and the next durable change writes it all out.
  if (!projectsDurableChanged(candidate, _projects)) {
    _projects = candidate;
    return res.json({ ok: true, runningSyncedAt: candidate.runningSyncedAt, persisted: false });
  }
  try {
    await writeJsonStateAsync(PROJECTS_FILE, candidate);
  } catch (error) {
    if (error.committed) _projects = candidate;
    return failPersistence(res, error);
  }
  _projects = candidate;
  res.json({ ok: true, runningSyncedAt: candidate.runningSyncedAt, persisted: true });
});

// muxd is the sole owner of persisted launch commands, boot recovery, and self-heal.
// The relay only toggles muxd policy and forwards explicit, opaque control intent.

// ---- PC reachability probe + /api/health (P0 observability, D7). A lightweight TCP-connect to the PC's
// sshd port (no ssh process spawn) so health can report whether the ssh-back is even reachable + its RTT â€”
// the Jul 2 .146â†’.154 DHCP orphaning would have shown here instantly as pc.reachable=false.
let _winHost = '192.168.1.146';
try { const _c = fs.readFileSync((process.env.HOME || '') + '/.ssh/config', 'utf8'); const _m = _c.match(/Host\s+win\b[\s\S]*?HostName\s+(\S+)/i); if (_m) _winHost = _m[1]; } catch {}
let _pcHealth = TEST_MODE ? { reachable: true, rttMs: 0, host: 'test', at: Date.now() } : { reachable: null, rttMs: null, host: _winHost, at: 0 };
// When the PC becomes unreachable, it may just have moved to a new DHCP IP (Jul 2: .146â†’.154 orphaned the
// fleet). Kick the MAC-based resolver (runs the ping-sweep in its own subprocess â€” never blocks this loop),
// then reload the (possibly updated) HostName so the next ssh-back + boot-recreate target the new address.
let _lastReresolve = 0;
function reresolveWin() {
  const now = Date.now(); if (now - _lastReresolve < 60000) return; _lastReresolve = now;
  execFile((process.env.HOME || '') + '/bin/resolve-win.sh', { timeout: 20000 }, () => {
    try {
      const c = fs.readFileSync((process.env.HOME || '') + '/.ssh/config', 'utf8');
      const m = c.match(/Host\s+win\b[\s\S]*?HostName\s+(\S+)/i);
      if (m && m[1] !== _winHost) { console.log(`[dhcp] PC moved â†’ win now ${m[1]} (was ${_winHost})`); _winHost = m[1]; setTimeout(probePc, 500); }
    } catch {}
  });
}
function probePc() {
  const net = require('net'); const t0 = Date.now();
  const sock = net.connect({ host: _winHost, port: 22, timeout: 4000 });
  const done = (ok) => { _pcHealth = { reachable: ok, rttMs: ok ? Date.now() - t0 : null, host: _winHost, at: Date.now() }; try { sock.destroy(); } catch {} if (!ok) reresolveWin(); };
  sock.on('connect', () => done(true));
  sock.on('error', () => done(false));
  sock.on('timeout', () => done(false));
}
// The sshd probe above answers "can we reach the PC", which stays TRUE when the PC's archive server has
// died: the reverse tunnel (`ssh -N -R 8765`) never notices its upstream is gone, so the VPS port stays
// bound and drops every forwarded connection — /multiplex/pc/api/discovery returns 502 while pc.reachable
// is a healthy green. That is exactly how a dead archive server went unreported for ~15h on 2026-09-26
// (24 WER access-violation reports, one every few days, and the site read as "PC archive unavailable"
// until someone opened the desktop app).
//
// So probe the mount the browser actually uses — loopback:8765, the port the tunnel publishes — and
// require a REAL answer from the archive server. A TCP connect is not enough: a bound-but-dead port
// accepts the connection and then fails, which is the whole failure being detected.
let _pcArchive = TEST_MODE ? { ok: true, rttMs: 0, at: Date.now(), error: null } : { ok: null, rttMs: null, at: 0, error: null };
const PC_ARCHIVE_URL = process.env.MUX_PC_ARCHIVE_URL || 'http://127.0.0.1:8765/healthz';
function probePcArchive() {
  const t0 = Date.now();   // `http` is already required at the top of this file
  const fail = (error) => { _pcArchive = { ok: false, rttMs: null, at: Date.now(), error: error || 'no answer' }; };
  const req = http.get(PC_ARCHIVE_URL, { timeout: 5000 }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => { if (body.length < 4096) body += chunk; });
    res.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(body); } catch {}
      // The service name is checked, not just ok: nginx and hl-auth also answer on this box, and a 200
      // from the wrong thing must not read as a live archive.
      if (res.statusCode === 200 && parsed && parsed.ok === true && parsed.service === 'codex-local-retrieval') {
        _pcArchive = { ok: true, rttMs: Date.now() - t0, at: Date.now(), error: null };
      } else {
        fail(res.statusCode === 200 ? 'unexpected health body' : `HTTP ${res.statusCode}`);
      }
    });
  });
  req.on('timeout', () => { req.destroy(); fail('timed out'); });
  req.on('error', (error) => fail((error && error.code) || String(error)));
}
let _probeBootTimer = null, _probeTimer = null;   // held so the restart drain can let the event loop empty
let _archiveProbeBootTimer = null, _archiveProbeTimer = null;
if (!TEST_MODE) {
  _probeBootTimer = setTimeout(probePc, 2000); _probeTimer = setInterval(probePc, 30000);
  _archiveProbeBootTimer = setTimeout(probePcArchive, 2500); _archiveProbeTimer = setInterval(probePcArchive, 30000);
}
// r.1.4.3 opened an `app.get('/api/health', ...)` here, but r.1.17 had already lifted this body out
// into healthSnapshot() so the ops-alert lane could read health without going through HTTP — and it
// registers the route below. Taking both openers would have bound /api/health twice.
function healthSnapshot() {
  const tmuxAvailable = tmuxAvailableCached();
  const legacyNames = legacyTmuxNames();
  const armed = [...hostSessions.values()].filter(h => h && h.heal).length;
  const gaveUp = 0;
  // The host's frame age, in the only two cases where it means anything: connected, and already stamped.
  // Null everywhere else, so "no link" and "no heartbeat yet" stay distinguishable from "stalled" -
  // collapsing them into one falsy value is how a metric turns into a confident wrong answer.
  const hostFrameAgeMs = hostUp() && hostFrame.sessionsAt ? Date.now() - hostFrame.sessionsAt : null;
  const hostFrameStale = hostFrameAgeMs !== null && hostFrameAgeMs > HOST_FRAME_STALE_MS;
  const projects = projectsHealth();
  const retention = retentionGauges();
  // A2 #9: if the PC host is down, armed sessions are hosted-and-unreachable (can't be healed) → surface
  // that as degraded instead of a falsely-green dot. Legacy tmux names are also degraded blockers.
  const hostedArmedDown = 0;
  // A store recovered from its .bak but whose primary could not be rewritten. The value in memory is
  // correct, so this is not an outage — but the primary on disk is still the bad copy until the next
  // save lands, so it stays visible instead of reading as a clean boot.
  const stateRecoveryFailures = recoveryWriteFailureReport();
  const degraded = TEST_MODE
    ? (!hostUp() || !hostProtocolOk() || hostFrameStale || legacyNames.length > 0 || !!persistenceFailure || renameIntents.length > 0 || uploadRecoveryWarnings.length > 0 || stateRecoveryFailures.length > 0)
    : (!hostUp() || !hostProtocolOk() || hostFrameStale || _pcHealth.reachable === false || _pcArchive.ok === false || gaveUp > 0 || hostedArmedDown > 0 || legacyNames.length > 0 || !projects.bridgeLive || !!persistenceFailure || renameIntents.length > 0 || uploadRecoveryWarnings.length > 0 || stateRecoveryFailures.length > 0);
  const snapshot = { ok: !degraded, degraded, uptimeSec: Math.round(process.uptime()), tmuxAvailable, sessions: hostSessions.size,
           // Whether the reattach screen model is actually running in THIS deployment. `inert` means the
           // two xterm deps did not load (a production install without them), so reattach falls back to the
           // byte replay - correct, but slower, and until now invisible. A live field is the point.
           screenModel: screenModel.available() ? 'live' : 'inert',
           // `archive` rides inside `pc` because it is the same question asked properly: `reachable` is
           // "the PC's sshd answers", `archive.ok` is "the mount /multiplex/pc proxies to actually
           // serves chat discovery". They diverge exactly when the PC-side server has died.
           legacySessions: legacyNames.length, legacyNames, legacyPolicy: "blocked", armed, gaveUp, hostedArmedDown, pc: { ..._pcHealth, archive: _pcArchive },
           // How many times we have actually spawned tmux. Each one is a hard event-loop freeze, so
           // this is the rate to watch if the terminal feels stuttery — and it is what proves the
           // TTL cache is doing its job rather than being assumed to.
           legacyProbes: _legacyTmux.probes,
           projects,
           persistence: { ok: !persistenceFailure && !persistenceBlocked, detail: persistenceBlocked || persistenceFailure, blocked: !!persistenceBlocked },
           stateRecoveryFailures,
           pendingRenameIntents: renameIntents.length,
           uploadRecoveryWarnings,
           // State growth is observable BEFORE it is a problem: total bytes on disk plus a
           // size/count gauge per store, and plaintext exposure kept separate from the opaque
           // signed envelopes we hold in custody but never read.
           stateDirBytes: retention ? retention.stateDirBytes : null,
           retention,
           host: { connected: hostUp(), name: hostLabel, sessions: hostSessions.size, protocol: hostProtocol.protocol, caps: hostProtocol.caps, protocolOk: hostProtocolOk(),
                   // `connected` is TCP state and stays true through the stall this field exists to catch.
                   // frameAgeMs is the measured gap since muxd's last 5s push (null = nothing to measure);
                   // frameStale is the threshold applied HERE, so no consumer has to re-derive it with a
                   // window of its own and drift.
                   frameAgeMs: hostFrameAgeMs, frameStale: hostFrameStale, frameStaleMs: HOST_FRAME_STALE_MS },
           node: process.version, at: Date.now() };
  // `degraded` alone says something is wrong but never what, which forces every consumer to re-derive
  // the answer from the same fields and drift independently. Publish the breakdown instead: the ops
  // alert body already uses it, and the on-box healthcheck reports it verbatim rather than hardcoding
  // a second copy of the disjunction.
  //
  // Precisely: this answers "why is `ok` false". It is empty whenever the relay is not degraded, even
  // if a term it could name is individually true — otherwise the field would contradict `degraded` on
  // every relay with no desktop app open. degradedReasons() mirrors the PRODUCTION disjunction, where
  // bridgeLive IS a term; TEST_MODE drops that term from `degraded`, so tests must not expect reasons.
  snapshot.degradedReasons = degraded ? degradedReasons(snapshot) : [];
  return snapshot;
}

app.get('/api/health', (req, res) => {
  res.json(healthSnapshot());
});


// --- app command queue: the owner (web) enqueues actions for the desktop app; the app polls + acks them.
// Today: "kill" a live agent session. Enqueue is owner-gated (the global auth middleware above); pull +
// ack are loopback-only (only the app, reaching in over its own SSH, can read the queue or run anything).
const COMMANDS_FILE = STATE_DIR + '/app-commands.json';
const COMMAND_LEASE_MS = Math.max(100, Number(process.env.MUX_COMMAND_LEASE_MS) || 120000);
const COMMAND_TERMINAL_RETENTION_MS = Math.max(
  24 * 60 * 60 * 1000,
  Number(process.env.MUX_COMMAND_TERMINAL_RETENTION_MS) || 90 * 24 * 60 * 60 * 1000,
);
const COMMAND_TERMINAL_LIMIT = Math.max(
  1000,
  Number(process.env.MUX_COMMAND_TERMINAL_LIMIT) || 10000,
);
const COMMAND_REPLAY_POLICY = new Map([
  ['kill', 'refused'],
  ['transcript', 'read-only'],
  ['transcriptfetch', 'read-only'],
  ['fetchfile', 'intent-fenced'],
  ['rename', 'idempotent'],
  ['setapptitle', 'idempotent'],
  ['addtocollection', 'idempotent'],
  ['removefromcollection', 'idempotent'],
  ['setfavorite', 'idempotent'],
  ['archive', 'idempotent'],
  ['setphrases', 'idempotent'],
  ['settag', 'idempotent'],
  ['deckcreate', 'intent-fenced'],
  ['collectioncreate', 'intent-fenced'],
  ['deckrename', 'intent-fenced'],
  ['collectionrename', 'intent-fenced'],
  ['collectionmove', 'intent-fenced'],
  ['deckdelete', 'intent-fenced'],
  ['collectiondelete', 'intent-fenced'],
  ['collectionrecover', 'intent-fenced'],
  ['collectionpurge', 'intent-fenced'],
  ['collectionempty', 'intent-fenced'],
  ['collectionsettag', 'intent-fenced'],
  ['collectionreorder', 'intent-fenced'],
  ['deckreorder', 'intent-fenced'],
  ['captureworkspace', 'intent-fenced'],
  ['checkpointcreate', 'intent-fenced'],
  ['checkpointrename', 'intent-fenced'],
  ['checkpointdelete', 'intent-fenced'],
  ['checkpointspawn', 'intent-fenced'],
  ['branchcreate', 'intent-fenced'],
  ['startmux', 'intent-fenced'],
  ['mirrorlocal', 'intent-fenced'],
  ['startchat', 'intent-fenced'],
  ['reclaim', 'intent-fenced'],
  ['cleartabhistory', 'idempotent'],
  ['settabcolor', 'idempotent'],
]);
let _commands = [];
function commandIntentId(value) {
  const raw = String(value || '').trim();
  return /^[A-Za-z0-9._-]{1,128}$/.test(raw) ? raw : '';
}
const STARTCHAT_ALLOWED_FIELDS = new Set([
  'type', 'intentId', 'muxName', 'title', 'tool', 'checkpointId', 'workspaceId', 'subfolder',
  'deckId', 'collectionId', 'collection', 'phrase', 'checkpointRevision', 'collectionRevision', 'launchMode', 'handoffFromId',
]);
const STARTCHAT_MAX_TEXT = 200;
function startChatString(source, key) {
  if (!Object.prototype.hasOwnProperty.call(source, key)) return '';
  if (typeof source[key] !== 'string') return null;
  return source[key].trim().slice(0, STARTCHAT_MAX_TEXT);
}
function startChatIdentity(source, key) {
  if (!Object.prototype.hasOwnProperty.call(source, key)) return '';
  if (typeof source[key] !== 'string') return null;
  const value = source[key].trim();
  if (!value) return '';
  if (!opaqueIdentity(value) || value === '.' || value === '..' || /[\\/:]/.test(value)) return null;
  return value;
}
function startChatSubfolder(source) {
  if (!Object.prototype.hasOwnProperty.call(source, 'subfolder')) return '';
  if (typeof source.subfolder !== 'string') return null;
  const value = source.subfolder.trim();
  if (!value) return '';
  if (
    value === '.'
    || value === '..'
    || /[\\\/]/.test(value)
    || /[<>:"|?*\u0000-\u001f]/.test(value)
    || /[. ]$/.test(value)
    || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i.test(value)
  ) return null;
  return value.slice(0, STARTCHAT_MAX_TEXT);
}
function normalizeStartChatFields(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const muxName = Object.prototype.hasOwnProperty.call(source, 'muxName')
    ? (typeof source.muxName === 'string' ? strictMuxName(source.muxName) : null)
    : '';
  const tool = Object.prototype.hasOwnProperty.call(source, 'tool')
    ? (typeof source.tool === 'string' ? source.tool.trim().toLowerCase() : null)
    : '';
  const fields = {
    intentId: Object.prototype.hasOwnProperty.call(source, 'intentId')
      ? (typeof source.intentId === 'string' ? commandIntentId(source.intentId) : null)
      : '',
    muxName,
    title: startChatString(source, 'title'),
    tool,
    checkpointId: startChatIdentity(source, 'checkpointId'),
    checkpointRevision: startChatString(source, 'checkpointRevision'),
    collectionRevision: startChatString(source, 'collectionRevision'),
    workspaceId: startChatIdentity(source, 'workspaceId'),
    subfolder: startChatSubfolder(source),
    deckId: startChatIdentity(source, 'deckId'),
    collectionId: startChatIdentity(source, 'collectionId'),
    collection: startChatString(source, 'collection'),
    phrase: startChatString(source, 'phrase'),
    launchMode: startChatString(source, 'launchMode'),
    handoffFromId: startChatIdentity(source, 'handoffFromId'),
  };
  return Object.values(fields).some(value => value === null) ? null : fields;
}
function startChatValidationError(fields) {
  if (!fields || !fields.intentId) return 'startchat requires a valid intent id';
  if (!fields.muxName) return 'startchat requires a valid mux session name';
  if (!fields.deckId) return 'startchat requires a valid deck identity';
  if (fields.launchMode && !['native', 'gateway', 'deepseek', 'luna'].includes(fields.launchMode)) return 'unsupported startchat launch mode';
  if (fields.handoffFromId && (fields.tool !== 'claude' || fields.launchMode !== 'gateway' || fields.checkpointId)) return 'handoff requires new Claude Gateway chat';
  if (fields.collectionId && fields.collection)
    return 'startchat collectionId and collection are mutually exclusive';
  if (fields.collectionId && !fields.collectionRevision) return 'startchat requires collection revision';
  if (fields.checkpointId) {
    if (!fields.checkpointRevision) return 'startchat requires checkpoint revision';
    if (fields.tool || fields.workspaceId || fields.subfolder)
      return 'checkpoint startchat cannot include tool, workspaceId, or subfolder';
    return '';
  }
  if (!['claude', 'codex'].includes(fields.tool))
    return 'blank startchat requires tool claude or codex';
  if (!fields.workspaceId) return 'blank startchat requires workspaceId';
  return '';
}
function normalizeStartChatPayload(body) {
  const unknown = Object.keys(body).find(key => !STARTCHAT_ALLOWED_FIELDS.has(key));
  if (unknown) return { error: `startchat field is not allowed: ${unknown}` };
  const fields = normalizeStartChatFields(body);
  const error = startChatValidationError(fields);
  return error ? { error } : { fields };
}
function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}
function commandFingerprint(command) {
  const payload = {
    type: String(command.type || ''), sessionId: String(command.sessionId || ''),
    tool: String(command.tool || ''), pid: Number(command.pid) || 0,
    uploadId: String(command.uploadId || ''), filename: String(command.filename || ''),
    title: String(command.title || ''), keep: !!command.keep, label: String(command.label || ''),
    muxName: String(command.muxName || ''), sessionName: String(command.sessionName || ''),
    insert: String(command.insert || ''), collection: String(command.collection || ''),
    collectionId: String(command.collectionId || ''), deckId: String(command.deckId || ''),
    targetDeckId: String(command.targetDeckId || ''), name: String(command.name || ''),
    expectedRecentlyDeletedRevision: String(command.expectedRecentlyDeletedRevision || ''),
    sessionIds: Array.isArray(command.sessionIds) ? command.sessionIds.map(String) : [],
    deckIds: Array.isArray(command.deckIds) ? command.deckIds.slice() : [],
    ...(['startmux', 'startchat'].includes(command.type) ? { launchMode: command.launchMode || '' } : {}),
    ...(command.type === 'startchat' ? { handoffFromId: command.handoffFromId || '' } : {}),
    tabs: Array.isArray(command.tabs) ? command.tabs : [],
    tag: String(command.tag || ''), enabled: !!command.enabled,
    deck: String(command.deck || ''), deckName: String(command.deckName || ''),
    checkpointRevision: String(command.checkpointRevision || ''), collectionRevision: String(command.collectionRevision || ''),
    checkpointId: String(command.checkpointId || ''), snapshotId: String(command.snapshotId || ''), workspaceId: String(command.workspaceId || ''),
    expectedRevision: String(command.expectedRevision || ''), expectedCollectionRevision: String(command.expectedCollectionRevision || ''), expectedDeletedRevision: String(command.expectedDeletedRevision || ''), favorite: !!command.favorite,
    archived: !!command.archived,
    ...(command.type === 'reclaim' ? { confirmed: command.confirmed === true } : {}),
    phrases: Array.isArray(command.phrases) ? command.phrases : [],
    subfolder: String(command.subfolder || ''), phrase: String(command.phrase || ''),
    takeover: !!command.takeover,
  };
  return crypto.createHash('sha256').update(stableJson(payload)).digest('hex');
}
// The client's proof of who authorized an operation. OPAQUE here on purpose: the relay bounds its size,
// stores it byte-stable, and hands it back on lease so the enforcing side can verify it. replayPolicy has
// always described an operation's SEMANTICS (dedup/replay safety); it has never described authorization,
// and a relay-minted lease token is not authority either. Read-only commands still need a principal.
const PRINCIPAL_AUTH_MAX_BYTES = 4096;
const COMMAND_REQUIRES_PRINCIPAL_AUTH = new Set(['transcriptfetch']);
function principalAuthEnvelope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  let text;
  try { text = JSON.stringify(value); } catch { return null; }
  if (!text || text === '{}' || Buffer.byteLength(text, 'utf8') > PRINCIPAL_AUTH_MAX_BYTES) return null;
  return JSON.parse(text);
}
const TRANSCRIPT_GRANT_TTL_MS = 5 * 60 * 1000;
function transcriptGrantProof(grant) {
  return crypto.createHmac('sha256', COMMAND_BRIDGE_TOKEN)
    .update(JSON.stringify([grant.scheme, grant.intent, grant.sessionId, grant.subject, grant.expiresAt, grant.nonce]))
    .digest('hex');
}
function transcriptGrantSubject(req) {
  return crypto.createHash('sha256').update(testModeLocalTrust(req)
    ? 'isolated-owner' : String(cookieVal(req, HL_COOKIE) || '')).digest('hex');
}
function validTranscriptGrant(grant, sessionId, req) {
  if (!COMMAND_BRIDGE_TOKEN || !principalAuthEnvelope(grant) || grant.scheme !== 'mux-owner-read-v1'
      || grant.intent !== 'archive.read' || grant.sessionId !== sessionId
      || grant.subject !== transcriptGrantSubject(req)
      || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now()
      || grant.expiresAt > Date.now() + TRANSCRIPT_GRANT_TTL_MS
      || typeof grant.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(grant.nonce)
      || typeof grant.proof !== 'string' || !/^[a-f0-9]{64}$/.test(grant.proof)) return false;
  return crypto.timingSafeEqual(Buffer.from(grant.proof), Buffer.from(transcriptGrantProof(grant)));
}
app.post('/api/principal-auth', (req, res) => {
  if (!COMMAND_BRIDGE_TOKEN) return res.status(503).json({ error: 'transcript authorization unavailable' });
  const sessionId = opaqueIdentity(req.body && req.body.sessionId);
  if (!sessionId || req.body.intent !== 'archive.read')
    return res.status(400).json({ error: 'one opaque session and archive.read intent required' });
  const grant = { scheme: 'mux-owner-read-v1', intent: 'archive.read', sessionId,
    subject: transcriptGrantSubject(req), expiresAt: Date.now() + TRANSCRIPT_GRANT_TTL_MS,
    nonce: crypto.randomBytes(16).toString('hex') };
  grant.proof = transcriptGrantProof(grant);
  res.set('Cache-Control', 'no-store').json(grant);
});
// §3.4: register the native client's public key as a principal for one session. Owner-gated (the
// hl_session cookie the browser uses, or the native credential). muxd is the sole authority - it owns
// the registry and grants roles/aclRevision/leaseEpoch - so the relay is a conduit that returns muxd's
// granted tuple unchanged. The signed input.durable transcript never reaches this route.
const PRINCIPAL_FIELD_RE = /^[A-Za-z0-9._-]{1,128}$/;   // mirrors muxd's own principal/key/session id rule
app.post('/api/principals', async (req, res) => {
  const body = req.body || {};
  const session = strictMuxName(body.session);
  const principalId = String(body.principalId || '');
  const keyId = String(body.keyId || '');
  const publicKeyPem = String(body.publicKeyPem || '').trim();
  const roles = Array.isArray(body.roles) ? body.roles.map(String) : [];
  if (!session || session !== String(body.session || ''))
    return res.status(400).json({ error: 'a valid mux session name is required' });
  if (!PRINCIPAL_FIELD_RE.test(principalId)) return res.status(400).json({ error: 'principalId is malformed' });
  if (!PRINCIPAL_FIELD_RE.test(keyId)) return res.status(400).json({ error: 'keyId is malformed' });
  if (!/^-----BEGIN PUBLIC KEY-----/.test(publicKeyPem))
    return res.status(400).json({ error: 'a PEM-encoded public key is required' });
  if (!hostedHas(session)) return res.status(404).json({ error: 'no such hosted session' });
  if (!requireHostCapability(res, 'principalRegister', 'principal registration')) return;
  const result = await requestHostPrincipal({
    t: 'principal', op: 'register', s: session, principalId, keyId, publicKeyPem, roles,
  });
  if (!result.ok) {
    const payload = { error: result.error || 'principal registration failed' };
    if (result.detail) payload.detail = result.detail;
    if (result.code) payload.code = result.code;
    return res.status(result.status || 502).json(payload);
  }
  const hosted = hostSessions.get(session);
  res.json({
    ok: true,
    // The live muxd instance the signed proof must cite - reported here so the client never guesses it.
    instanceId: String(hostProtocol.instanceId || ''),
    // muxd's durable session identity (NOT the relay session name); fall back to the host's own record.
    sessionUuid: result.sessionUuid || String(hosted && hosted.sessionUuid || ''),
    principalId: result.principalId || principalId,
    keyId: result.keyId || keyId,
    roles: result.roles && result.roles.length ? result.roles : roles,
    aclRevision: result.aclRevision,
    leaseEpoch: result.leaseEpoch,
    leaseHolder: result.leaseHolder || '',
  });
});
// The app learns the live muxd instance id once after connect (the value its signed proofs must cite)
// without registering first - e.g. on a re-attach when its key is already registered.
app.get('/api/principals/capabilities', (req, res) => {
  res.json({
    instanceId: String(hostProtocol.instanceId || ''),
    protocol: hostProtocol.protocol || 0,
    caps: Array.isArray(hostProtocol.caps) ? hostProtocol.caps : [],
    principalRegister: hostSupportsCap('principalRegister'),
  });
});
function createdContainerId(type, status, value) {
  if (status !== 'done' || !['deckcreate', 'collectioncreate'].includes(type)) return '';
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,200}$/.test(value) ? value : '';
}
// The PC's own failure text, bounded and control-free, so a phone can say WHY a fetch failed (HAR-47).
function pcFailureDetail(detail, exitCode) {
  const text = String(detail == null ? '' : detail).replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 300);
  const code = Number.isInteger(Number(exitCode)) && exitCode !== null && exitCode !== '' && exitCode !== undefined ? Number(exitCode) : null;
  return [text, code === null ? '' : `(exit code ${code})`].filter(Boolean).join(' ');
}
function commandOutcomeDetail(type, status, onPc = false, uncertain = false, pcDetail = '', pcExitCode = null) {
  if (status === 'pending' || status === 'leased') return '';
  if (uncertain)
    return `${type} outcome is uncertain; automatic replay is fenced and authoritative reconciliation is required`;
  if (type === 'fetchfile') {
    if (status === 'done') return 'downloaded to PC';
    const base = onPc ? 'downloaded to PC but prompt insertion failed' : 'file download failed';
    const why = pcFailureDetail(pcDetail, pcExitCode);
    if (!why) return base;
    // The PC app already prefixes its own text with the base; say it once.
    return why.toLowerCase().startsWith(base.toLowerCase()) ? why : `${base}: ${why}`;
  }
  const labels = {
    startmux: ['mux session started', 'PC bridge could not start mux session'],
    mirrorlocal: ['local terminal mirrored', 'PC bridge could not mirror local terminal'],
    startchat: ['chat started', 'PC bridge could not start chat'],
    kill: ['session stopped', 'PC bridge could not stop session'],
    transcript: ['transcript opened', 'PC bridge could not open transcript'],
    transcriptfetch: ['transcript ready to read here', 'PC bridge could not fetch the transcript'],
    rename: ['session renamed', 'PC bridge could not rename session'],
    setapptitle: ['title updated', 'PC bridge could not update title'],
    addtocollection: ['collection updated', 'PC bridge could not update collection'],
    cleartabhistory: ['tab history cleared', 'PC bridge could not clear tab history'],
    settabcolor: ['tab color updated', 'PC bridge could not update tab color'],
  };
  const pair = labels[type] || ['command completed', 'PC bridge command failed'];
  return status === 'done' ? pair[0] : pair[1];
}
{
  const loadedCommands = durableJsonLoad(COMMANDS_FILE, [], Array.isArray);
  if (!Array.isArray(loadedCommands)) throw new Error('persisted app command queue must be an array');
  _commands = loadedCommands.map(c => {
    const status = ['pending', 'leased', 'done', 'failed'].includes(String(c.status))
      ? String(c.status)
      : 'failed';
    const type = String(c.type || '');
    const startChatFields = type === 'startchat'
      ? normalizeStartChatFields({ ...c, intentId: commandIntentId(c.intentId) || commandIntentId(c.id) })
      : null;
    if (type === 'startchat' && startChatValidationError(startChatFields)) return null;
    const command = {
    id: opaqueIdentity(c.id), intentId: commandIntentId(c.intentId) || commandIntentId(c.id),
    type,
    replayPolicy: type === 'startchat'
      ? COMMAND_REPLAY_POLICY.get(type)
      : String(c.replayPolicy || COMMAND_REPLAY_POLICY.get(type) || ''),
    sessionId: opaqueIdentity(c.sessionId),
    generationId: commandIntentId(c.generationId),
    tool: ['claude', 'codex'].includes(String(c.tool || '').toLowerCase()) ? String(c.tool).toLowerCase() : '',
    pid: Number(c.pid) || 0,
    uploadId: /^u[a-z0-9]+-[a-z0-9]+$/i.test(String(c.uploadId || '')) ? String(c.uploadId) : '',
    filename: String(c.filename || '').replace(/\\/g, '/').split('/').pop().slice(0, 120),
    title: String(c.title || '').slice(0, 200), keep: !!c.keep,
    label: String(c.label || ''), muxName: strictMuxName(c.muxName), sessionName: strictMuxName(c.sessionName),
    insert: String(c.insert || ''), collection: String(c.collection || '').slice(0, 200),
    collectionId: String(c.collectionId || '').slice(0, 200), deckId: String(c.deckId || '').slice(0, 200),
    deck: String(c.deck || '').slice(0, 200), deckName: String(c.deckName || '').slice(0, 200),
    name: String(c.name || '').trim().slice(0, 200), snapshotId: String(c.snapshotId || '').slice(0, 200), targetDeckId: String(c.targetDeckId || '').slice(0, 200),
    expectedRevision: commandIntentId(c.expectedRevision), expectedCollectionRevision: commandIntentId(c.expectedCollectionRevision), expectedDeletedRevision: commandIntentId(c.expectedDeletedRevision), expectedRecentlyDeletedRevision: commandIntentId(c.expectedRecentlyDeletedRevision), favorite: !!c.favorite,
    archived: !!c.archived, enabled: !!c.enabled, tag: String(c.tag || ''),
    ...(type === 'reclaim' ? { confirmed: c.confirmed === true } : {}),
    phrases: Array.isArray(c.phrases) ? c.phrases.map(x => String(x)) : [],
    sessionIds: Array.isArray(c.sessionIds) ? c.sessionIds.slice() : [],
    deckIds: Array.isArray(c.deckIds) ? c.deckIds.slice() : [],
    ...(['startmux', 'startchat'].includes(type) ? { launchMode: c.launchMode || '' } : {}),
    ...(type === 'startchat' ? { handoffFromId: c.handoffFromId || '' } : {}),
    tabs: Array.isArray(c.tabs) ? c.tabs : [],
    ...(type === 'startchat' ? {
      checkpointId: startChatFields.checkpointId,
      checkpointRevision: startChatFields.checkpointRevision,
      collectionRevision: startChatFields.collectionRevision,
      workspaceId: startChatFields.workspaceId,
      subfolder: startChatFields.subfolder,
      phrase: startChatFields.phrase,
      title: startChatFields.title,
      tool: startChatFields.tool,
      muxName: startChatFields.muxName,
      collection: startChatFields.collection,
      collectionId: startChatFields.collectionId,
      deckId: startChatFields.deckId,
    } : {}),
    takeover: !!c.takeover,
    principalAuth: principalAuthEnvelope(c.principalAuth),
    ...(type === 'transcriptfetch' && Number.isInteger(c.before) && c.before > 0 ? { before: c.before } : {}),
    ts: Number(c.ts) || 0,
    status,
    detail: commandOutcomeDetail(
      type,
      status,
      !!c.onPc,
      status === 'failed' && c.uncertain === true,
    ),
    uncertain: status === 'failed' && c.uncertain === true,
    ...(type === 'startchat' ? { reconcileOnly: c.reconcileOnly === true } : {}),
    ...(createdContainerId(type, status, c.resultId) ? { resultId: createdContainerId(type, status, c.resultId) } : {}),
    doneAt: Number(c.doneAt) || 0,
    leaseOwner: status === 'leased' ? commandIntentId(c.leaseOwner) : '',
    leaseToken: status === 'leased' || status === 'done' || status === 'failed'
      ? commandIntentId(c.leaseToken)
      : '',
    leaseExpiresAt: status === 'leased' ? Number(c.leaseExpiresAt) || 0 : 0,
    attempt: Math.max(0, Number(c.attempt) || 0),
  };
    command.fingerprint = type === 'startchat'
      ? commandFingerprint(command)
      : (/^[a-f0-9]{64}$/.test(String(c.fingerprint || ''))
      ? String(c.fingerprint)
      : commandFingerprint(command));
    return command;
  }).filter(c => c && c.id && c.intentId);
}
function saveCommands(candidate = _commands) { writeJsonState(COMMANDS_FILE, candidate); }
function compactCommands(candidate, now = Date.now()) {
  const live = candidate.filter(command => command.status === 'pending' || command.status === 'leased'
    || (command.status === 'failed' && command.uncertain === true));
  const terminal = candidate
    .filter(command => command.status === 'done' || command.status === 'failed')
    .filter(command => now - (Number(command.doneAt) || Number(command.ts) || 0) <= COMMAND_TERMINAL_RETENTION_MS)
    .sort((a, b) => (Number(b.doneAt) || Number(b.ts) || 0) - (Number(a.doneAt) || Number(a.ts) || 0))
    .slice(0, COMMAND_TERMINAL_LIMIT);
  const keep = new Set([...live, ...terminal]);
  return candidate.filter(command => keep.has(command));
}
function commitCommands(candidate) {
  candidate = compactCommands(candidate);
  try {
    saveCommands(candidate);
  } catch (error) {
    if (error.committed) _commands = candidate;
    throw error;
  }
  _commands = candidate;
}
_commands = compactCommands(_commands);
saveCommands(_commands);
let _cmdSeq = 0;
function enqueueAppCommand(b) {
  const id = 'c' + Date.now().toString(36) + '-' + (++_cmdSeq).toString(36);
  const intentId = commandIntentId(b.intentId) || id;
  const type = String(b.type || '');
  const replayPolicy = COMMAND_REPLAY_POLICY.get(type) || '';
  if (!replayPolicy) throw new Error('command type has no declared replay policy');
  const startChatFields = type === 'startchat' ? normalizeStartChatFields(b) : null;
  const cmd = { id, intentId, type, replayPolicy,
                sessionId: String(b.sessionId || ''), generationId: commandIntentId(b.generationId), tool: String(b.tool || ''),
                pid: Number(b.pid) || 0, uploadId: String(b.uploadId || ''), filename: String(b.filename || ''),
                title: String(b.title || '').slice(0, 200), keep: !!b.keep, label: String(b.label || ''),
                muxName: String(b.muxName || ''), sessionName: String(b.sessionName || ''), insert: String(b.insert || ''),
                collection: String(b.collection || '').slice(0, 200), collectionId: String(b.collectionId || '').slice(0, 200),
                deckId: String(b.deckId || '').slice(0, 200), deck: String(b.deck || '').slice(0, 200),
                deckName: String(b.deckName || '').slice(0, 200),
                name: String(b.name || '').trim().slice(0, 200), snapshotId: String(b.snapshotId || '').slice(0, 200), targetDeckId: String(b.targetDeckId || '').slice(0, 200),
                expectedDeletedRevision: commandIntentId(b.expectedDeletedRevision), expectedRecentlyDeletedRevision: commandIntentId(b.expectedRecentlyDeletedRevision),
                takeover: !!b.takeover,
                expectedRevision: commandIntentId(b.expectedRevision), expectedCollectionRevision: commandIntentId(b.expectedCollectionRevision), favorite: !!b.favorite,
                archived: !!b.archived, enabled: !!b.enabled, tag: String(b.tag || ''),
                ...(type === 'reclaim' ? { confirmed: b.confirmed === true } : {}),
                phrases: Array.isArray(b.phrases) ? b.phrases.map(x => String(x)) : [],
                sessionIds: Array.isArray(b.sessionIds) ? b.sessionIds.slice() : [],
                deckIds: Array.isArray(b.deckIds) ? b.deckIds.slice() : [],
                ...(['startmux', 'startchat'].includes(type) ? { launchMode: b.launchMode || '' } : {}),
                ...(type === 'startchat' ? { handoffFromId: b.handoffFromId || '' } : {}),
                tabs: Array.isArray(b.tabs) ? b.tabs.map(tab => ({ name: tab.name, generationId: tab.generationId, sessionId: tab.sessionId, tool: tab.tool, alive: tab.alive, identityPending: tab.identityPending, shellOnly: tab.shellOnly })) : [],
                ...(type === 'startchat' ? {
                  checkpointId: startChatFields.checkpointId,
      checkpointRevision: startChatFields.checkpointRevision,
      collectionRevision: startChatFields.collectionRevision,
                  workspaceId: startChatFields.workspaceId,
                  subfolder: startChatFields.subfolder,
                  phrase: startChatFields.phrase,
                  title: startChatFields.title,
                  tool: startChatFields.tool,
                  muxName: startChatFields.muxName,
                  collection: startChatFields.collection,
                  collectionId: startChatFields.collectionId,
                  deckId: startChatFields.deckId,
                } : {}),
                principalAuth: principalAuthEnvelope(b.principalAuth),
                ...(type === 'transcriptfetch' && Number.isInteger(b.before) && b.before > 0 ? { before: b.before } : {}),
                ts: Date.now(), status: 'pending', detail: '', uncertain: false,
                doneAt: 0, leaseOwner: '', leaseToken: '', leaseExpiresAt: 0, attempt: 0 };
  if (COMMAND_REQUIRES_PRINCIPAL_AUTH.has(type) && !cmd.principalAuth) {
    const error = new Error('command type requires a principal auth envelope');
    error.principalAuthRequired = true;
    throw error;
  }
  cmd.fingerprint = commandFingerprint(cmd);
  const existing = _commands.find(command => command.intentId === intentId);
  if (existing) {
    if (existing.fingerprint !== cmd.fingerprint) {
      const error = new Error('intent id is already bound to a different command payload');
      error.intentConflict = true;
      throw error;
    }
    return { command: existing, deduplicated: true };
  }
  const candidate = [..._commands, cmd];
  commitCommands(candidate);
  // Wake long-poll lease waiters now that a fresh pending command exists. Deduplicated returns
  // above don't notify: their command was already visible before this call, so any waiter still
  // parked was parked because someone else holds its lease, and this call changed nothing.
  // setImmediate keeps waiter responses out of the enqueue caller's stack (its own response and
  // error handling come first).
  if (_leaseWaiters.length) setImmediate(notifyLeaseWaiters);
  return { command: cmd, deduplicated: false };
}
function waitForCommandResult(id, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise(resolve => {
    const tick = () => {
      const c = _commands.find(x => x.id === id);
      if (c && c.status === 'done') return resolve({ ok: true, retryable: false, detail: c.detail || '' });
      if (c && c.status === 'failed') return resolve({ ok: false, retryable: false, uncertain: c.uncertain === true, detail: c.detail || '' });
      if (Date.now() >= deadline)
        return resolve({ ok: false, retryable: true, detail: 'timeout waiting for PC bridge ack' });
      setTimeout(tick, 200);
    };
    tick();
  });
}
app.post('/api/app-commands', (req, res) => {     // web (owner) enqueues
  const b = req.body || {};
  if (b.type === 'reclaim') {
    const allowed = new Set(['type', 'intentId', 'sessionId', 'tool', 'expectedRevision', 'confirmed']);
    if (Object.keys(b).some(key => !allowed.has(key))) return res.status(400).json({ error: 'unsupported reclaim field' });
  }
  if (hasForbiddenRemoteField(b)) return res.status(400).json({ error: 'executable commands and local paths are forbidden' });
  if (!COMMAND_REPLAY_POLICY.has(b.type)) return res.status(400).json({ error: 'unsupported command' });
  // An explicitly present launch mode must be one we understand; a bare '' or a non-string is a
  // caller bug, not "no preference", and must not silently fall back to a device default.
  if (Object.prototype.hasOwnProperty.call(b, 'launchMode') && !['native', 'gateway', 'deepseek', 'luna'].includes(b.launchMode))
    return res.status(400).json({ error: 'invalid launch mode' });
  if (b.type === 'startchat') {
    const normalized = normalizeStartChatPayload(b);
    if (normalized.error) return res.status(400).json({ error: normalized.error });
    Object.assign(b, normalized.fields);
  }
  const sessionId = b.sessionId ? opaqueIdentity(b.sessionId) : '';
  const muxName = b.muxName ? strictMuxName(b.muxName) : '';
  const sessionName = b.sessionName ? strictMuxName(b.sessionName) : '';
  const tool = String(b.tool || '').trim().toLowerCase();
  const pid = Number(b.pid) || 0;
  if (b.intentId && !commandIntentId(b.intentId))
    return res.status(400).json({ error: 'invalid intent id' });
  if (b.sessionId && !sessionId) return res.status(400).json({ error: 'invalid session identity' });
  if (b.muxName && !muxName) return res.status(400).json({ error: 'invalid mux session name' });
  if (b.sessionName && !sessionName) return res.status(400).json({ error: 'invalid mux session name' });
  if (tool && !['claude', 'codex'].includes(tool)) return res.status(400).json({ error: 'tool must be claude or codex' });
  b.sessionId = sessionId;
  b.muxName = muxName;
  b.sessionName = sessionName;
  b.tool = tool;
  b.pid = pid;
  b.replayPolicy = COMMAND_REPLAY_POLICY.get(b.type);
  if (b.type === 'kill' && !b.sessionId && !b.pid) return res.status(400).json({ error: 'sessionId or pid required' });
  if (b.type === 'transcript' && !b.sessionId) return res.status(400).json({ error: 'sessionId required' });
  if (b.type === 'transcriptfetch' && !b.sessionId) return res.status(400).json({ error: 'sessionId required' });
  if (b.type === 'transcriptfetch' && Object.prototype.hasOwnProperty.call(b, 'before')
    && (typeof b.before !== 'number' || !Number.isInteger(b.before) || b.before < 0))
    return res.status(400).json({ error: 'before must be a non-negative integer' });
  if (b.type === 'transcriptfetch' && !validTranscriptGrant(b.principalAuth, b.sessionId, req))
    return res.status(403).json({ error: 'valid owner transcript grant required' });
  if (b.type === 'fetchfile' && !b.uploadId) return res.status(400).json({ error: 'uploadId required' });
  if (b.type === 'fetchfile' && b.insert && !['path', 'element'].includes(String(b.insert).toLowerCase()))
    return res.status(400).json({ error: 'fetchfile insert must be path or element' });
  if (b.type === 'fetchfile' && b.insert && !(b.muxName || b.sessionName))
    return res.status(400).json({ error: 'fetchfile insertion requires muxName/sessionName' });
  // A teed local tab has no chat session id - its epoch (generationId) is the entire identity it has, and
  // the PC re-checks both against the live session before typing. The fence: a valid generationId always,
  // plus a valid sessionId whenever the row carries one.
  if (b.type === 'fetchfile' && b.insert && (!commandIntentId(b.generationId) || (b.sessionId && !opaqueIdentity(b.sessionId))))
    return res.status(400).json({ error: 'fetchfile insertion requires an exact generationId (and a valid sessionId when the session has one)' });
  if (b.type === 'fetchfile') {
    const uploadId = String(b.uploadId || '');
    if (!/^u[a-z0-9]+-[a-z0-9]+$/i.test(uploadId))
      return res.status(400).json({ error: 'invalid uploadId' });
    const upload = _uploads.find(item => item.id === uploadId);
    if (!upload) return res.status(404).json({ error: 'upload not found' });
    b.filename = upload.name;
    b.keep = !!upload.keep;
  }
  if (b.type === 'rename' && (!b.sessionId || !String(b.title || '').trim())) return res.status(400).json({ error: 'sessionId and title required' });
  if (b.type === 'setapptitle' && !b.sessionId) return res.status(400).json({ error: 'sessionId required' });   // empty title = clear the app override
  if (['setfavorite', 'setapptitle', 'archive', 'setphrases', 'settag'].includes(b.type)) {
    if (!b.sessionId) return res.status(400).json({ error: 'sessionId required' });
    if (b.type !== 'setfavorite' && !commandIntentId(b.expectedRevision)) return res.status(400).json({ error: 'expectedRevision required' });
    if (b.type === 'setfavorite' && typeof b.favorite !== 'boolean') return res.status(400).json({ error: 'favorite must be a boolean' });
    if (b.type === 'archive' && typeof b.archived !== 'boolean') return res.status(400).json({ error: 'archived must be a boolean' });
    if (b.type === 'setapptitle' && typeof b.title !== 'string') return res.status(400).json({ error: 'title must be a string' });
    if (b.type === 'setphrases' && (!Array.isArray(b.phrases) || b.phrases.some(x => typeof x !== 'string'))) return res.status(400).json({ error: 'phrases must be an array of strings' });
    if (b.type === 'settag' && (typeof b.tag !== 'string' || typeof b.enabled !== 'boolean')) return res.status(400).json({ error: 'tag and enabled are required' });
  }
  if (['addtocollection', 'removefromcollection'].includes(b.type)) {
    if (!b.sessionId || !opaqueIdentity(b.sessionId)) return res.status(400).json({ error: 'sessionId required' });
    if (!b.collectionId || !opaqueIdentity(b.collectionId)) return res.status(400).json({ error: 'opaque collectionId required' });
    if (!commandIntentId(b.expectedCollectionRevision)) return res.status(400).json({ error: 'expectedCollectionRevision required' });
  }
  if (['deckcreate', 'collectioncreate'].includes(b.type) && !String(b.name || '').trim()) return res.status(400).json({ error: 'name required' });
  if (['deckrename', 'collectionrename'].includes(b.type) && (!b.name || !String(b.name).trim())) return res.status(400).json({ error: 'name required' });
  if (['deckrename', 'deckdelete'].includes(b.type) && !b.deckId) return res.status(400).json({ error: 'deckId required' });
  if (['collectionrename', 'collectionmove', 'collectiondelete', 'collectionrecover', 'collectionpurge'].includes(b.type) && !b.collectionId) return res.status(400).json({ error: 'collectionId required' });
  if (['deckrename', 'deckdelete', 'collectionrename', 'collectionmove', 'collectiondelete', 'collectionrecover'].includes(b.type) && !commandIntentId(b.expectedRevision)) return res.status(400).json({ error: 'expectedRevision required' });
  if (['checkpointcreate', 'checkpointrename', 'checkpointdelete', 'checkpointspawn', 'branchcreate'].includes(b.type)) {
    if (!commandIntentId(b.intentId) || !commandIntentId(b.expectedRevision)) return res.status(400).json({ error: 'intentId and expectedRevision required' });
    const source = ['checkpointcreate', 'branchcreate'].includes(b.type);
    if (source) {
      if (!b.sessionId || !opaqueIdentity(b.sessionId)) return res.status(400).json({ error: 'sessionId required' });
      if (!['claude', 'codex'].includes(tool)) return res.status(400).json({ error: 'tool must be claude or codex' });
    } else if (!b.snapshotId || !opaqueIdentity(b.snapshotId)) return res.status(400).json({ error: 'snapshotId required' });
    if (['checkpointcreate', 'checkpointrename'].includes(b.type) && (typeof b.name !== 'string' || !b.name.trim())) return res.status(400).json({ error: 'name required' });
  }
  if (b.type === 'reclaim') {
    if (b.confirmed !== true) return res.status(400).json({ error: 'explicit cleanup confirmation required' });
    if (!commandIntentId(b.intentId) || !commandIntentId(b.expectedRevision)) return res.status(400).json({ error: 'intentId and expectedRevision required' });
    if (!b.sessionId || !opaqueIdentity(b.sessionId) || !['claude', 'codex'].includes(tool)) return res.status(400).json({ error: 'exact sessionId and tool required' });
  }
  if (b.type === 'captureworkspace') {
    if (!b.collectionId || !commandIntentId(b.expectedCollectionRevision) || !Array.isArray(b.tabs) || b.tabs.length === 0 || b.tabs.length > 200) return res.status(400).json({ error: 'collection revision and 1-200 tabs required' });
    if (b.tabs.some(tab => !tab || typeof tab !== 'object' || !strictMuxName(tab.name) || typeof tab.generationId !== 'string' || !tab.generationId || typeof tab.sessionId !== 'string' || typeof tab.tool !== 'string' || tab.alive !== true || typeof tab.identityPending !== 'boolean' || typeof tab.shellOnly !== 'boolean') || new Set(b.tabs.map(tab => tab.name)).size !== b.tabs.length) return res.status(400).json({ error: 'exact unique live tab identities required' });
  }
  if (['collectionsettag', 'collectionreorder'].includes(b.type) && (!b.collectionId || !commandIntentId(b.expectedRevision))) return res.status(400).json({ error: 'collectionId and expectedRevision required' });
  if (b.type === 'collectionsettag' && (typeof b.tag !== 'string' || !b.tag.trim() || typeof b.enabled !== 'boolean')) return res.status(400).json({ error: 'tag and explicit enabled boolean required' });
  if (b.type === 'startmux' && b.launchMode != null && (!['native', 'gateway', 'deepseek', 'luna'].includes(b.launchMode) || (b.launchMode === 'gateway' && b.tool !== 'claude'))) return res.status(400).json({ error: 'supported tool-specific resume mode required' });
  if (b.type === 'deckreorder' && (!commandIntentId(b.expectedRevision) || !Array.isArray(b.deckIds) || b.deckIds.some(id => typeof id !== 'string' || !id) || new Set(b.deckIds).size !== b.deckIds.length)) return res.status(400).json({ error: 'expectedRevision and unique deckIds array required' });
  if (b.type === 'collectionreorder' && (!Array.isArray(b.sessionIds) || b.sessionIds.some(id => typeof id !== 'string' || !id) || new Set(b.sessionIds).size !== b.sessionIds.length)) return res.status(400).json({ error: 'unique sessionIds array required' });
  if (b.type === 'collectionpurge' && !commandIntentId(b.expectedDeletedRevision)) return res.status(400).json({ error: 'expectedDeletedRevision required' });
  if (b.type === 'collectionempty' && !commandIntentId(b.expectedRecentlyDeletedRevision)) return res.status(400).json({ error: 'expectedRecentlyDeletedRevision required' });
  if (['collectionpurge', 'collectionempty'].includes(b.type) && !commandIntentId(b.intentId)) return res.status(400).json({ error: 'intentId required' });
  if (b.type === 'collectionmove' && !b.targetDeckId) return res.status(400).json({ error: 'targetDeckId required' });
  if (b.type === 'collectionrecover' && !b.expectedRevision) return res.status(400).json({ error: 'expectedRevision required' });
  if (b.type === 'startmux' && !(b.muxName || b.sessionName)) return res.status(400).json({ error: 'muxName/sessionName required' });
  if (b.type === 'startmux' && !b.sessionId && !['claude', 'codex'].includes(String(b.tool || '').toLowerCase()))
    return res.status(400).json({ error: 'startmux requires sessionId or tool' });
  if (b.type === 'startmux') {
    // A live local writer is a refusal ONLY while nobody has agreed to replace it. `takeover: true` is
    // the owner saying "stop that copy and start the mux session here" — the PC then stops that exact
    // pid, verifies the transfer, and only then asks muxd to create the replacement. POST
    // /api/sessions/:name/relaunch has always honored it (see queueStartMuxAndWait); without the same
    // guard here the web could never bring a chat that is already open in a PC terminal into the
    // gateway, which is exactly what "Resume as Gateway" is for.
    if (b.takeover !== true) {
      const localOwner = ensureNoLocalOwnerForMuxName(b.muxName || b.sessionName, b.sessionId || '');
      if (!localOwner.ok) return res.status(409).json({ error: 'local copy is already running', detail: localOwner.detail });
    }
  }
  if (b.type === 'mirrorlocal' && !(b.muxName || b.sessionName))
    return res.status(400).json({ error: 'mirrorlocal requires muxName/sessionName' });
  if (b.type === 'mirrorlocal' && (!b.sessionId || !['claude', 'codex'].includes(b.tool) || !Number.isSafeInteger(pid) || pid <= 0))
    return res.status(400).json({ error: 'mirrorlocal requires sessionId, tool, and a positive integer pid' });
  if (b.type === 'mirrorlocal') {
    const target = verifyMirrorTarget(b.muxName || b.sessionName, b.sessionId, pid, b.tool);
    if (!target.ok) return res.status(409).json({ error: 'local mirror target could not be verified', detail: target.detail });
  }
  let queued;
  try {
    queued = enqueueAppCommand(b);
  } catch (error) {
    if (error.intentConflict) return res.status(409).json({ error: error.message });
    if (error.principalAuthRequired) return res.status(400).json({ error: error.message });
    return failPersistence(res, error);
  }
  res.json({
    ok: true,
    id: queued.command.id,
    intentId: queued.command.intentId,
    fingerprint: queued.command.fingerprint,
    status: queued.command.status,
    uncertain: queued.command.uncertain === true,
    detail: queued.command.detail || '',
    deduplicated: queued.deduplicated,
  });
});
// Owner-only recovery path for browser intent journals. Owner authentication is the disclosure
// boundary; an authenticated intent-only request bootstraps the fingerprint when the enqueue response
// was lost before the browser learned it. Once the browser has a fingerprint, it must send it and the
// relay rejects any mismatch. The response intentionally contains no command payload, lease token,
// principal envelope, or desktop result beyond the relay-safe terminal detail.
app.get('/api/app-commands/by-intent/:intentId', (req, res) => {
  const intentId = commandIntentId(req.params.intentId);
  const fingerprint = String((req.query && req.query.fingerprint) || '');
  if (!intentId) return res.status(400).json({ error: 'valid intent id required' });
  if (fingerprint && !/^[a-f0-9]{64}$/.test(fingerprint))
    return res.status(400).json({ error: 'valid intent fingerprint required' });
  const command = _commands.find(item => item.intentId === intentId);
  if (!command) return res.status(404).json({ error: 'intent not found' });
  if (fingerprint && command.fingerprint !== fingerprint)
    return res.status(409).json({ error: 'intent fingerprint does not match command' });
  return res.json({
    id: command.id,
    intentId: command.intentId,
    fingerprint: command.fingerprint,
    status: command.status,
    detail: command.detail || '',
    uncertain: command.uncertain === true,
  });
});
app.post('/api/app-commands/:id/reconcile', (req, res) => {
  const command = _commands.find(item => item.id === req.params.id);
  if (!command) return res.status(404).json({ error: 'command not found' });
  if (!req.body || req.body.fingerprint !== command.fingerprint)
    return res.status(409).json({ error: 'intent fingerprint does not match command' });
  if (command.type !== 'startchat') return res.status(409).json({ error: 'reconciliation unsupported for this command' });
  if (command.reconcileOnly && ['pending', 'leased', 'done'].includes(command.status))
    return res.json({ id: command.id, status: command.status });
  if (command.status !== 'failed' || command.uncertain !== true)
    return res.status(409).json({ error: 'command has no uncertain outcome to reconcile' });
  const updated = { ...command, reconcileOnly: true, status: 'pending', uncertain: false,
    detail: '', doneAt: 0, leaseOwner: '', leaseToken: '', leaseExpiresAt: 0 };
  try { commitCommands(_commands.map(item => item.id === command.id ? updated : item)); }
  catch (error) { return failPersistence(res, error); }
  notifyLeaseWaiters();
  return res.json({ id: updated.id, status: updated.status });
});
// One lease pass over the queue: recover expired leases, then claim up to `limit` pending
// commands for `owner`. Throws whatever commitCommands throws (persistence), so each caller
// decides how to answer its own response.
function leaseAppCommands(owner, limit, leaseMs, commandTypes, reconcileStartChat = false) {
  const now = Date.now();
  const acceptedTypes = commandTypes instanceof Set && commandTypes.size ? commandTypes : null;
  let changed = false;
  const candidate = _commands.map(command => {
    if (command.status !== 'leased' || command.leaseExpiresAt > now) return command;
    changed = true;
    return { ...command, status: 'pending', leaseOwner: '', leaseToken: '', leaseExpiresAt: 0 };
  });
  const leased = [];
  for (let index = 0; index < candidate.length && leased.length < limit; index++) {
    const command = candidate[index];
    if (command.status !== 'pending') continue;
    if (command.reconcileOnly && !reconcileStartChat) continue;
    if (acceptedTypes && !acceptedTypes.has(command.type)) continue;
    const updated = {
      ...command,
      status: 'leased',
      leaseOwner: owner,
      leaseToken: crypto.randomBytes(18).toString('base64url'),
      leaseExpiresAt: now + leaseMs,
      attempt: (Number(command.attempt) || 0) + 1,
    };
    candidate[index] = updated;
    leased.push(updated);
    changed = true;
  }
  if (changed) commitCommands(candidate);
  return leased.map(command => command.type === 'transcriptfetch' ? {
    ...command,
    bridgeToken: transcriptPushToken(command),
    ttlMs: Math.max(0, Math.min(600000, (command.principalAuth?.expiresAt || 0) - Date.now())),
  } : command);
}

// Long-poll waiters: lease requests that found an empty queue and asked (waitMs) to be held open
// until a command arrives. Each poll from the PC costs a full ssh handshake, so holding the answer
// here is what turns "poll every few seconds" into "answer the moment there is work". Waiters are
// woken only by a fresh enqueue; a lease that expires mid-wait is recovered lazily on the next
// lease pass, at worst one waitMs later — with waits capped at 25s against a 120s lease, that
// corner costs seconds on an already-failed consumer, so it stays lazy.
const LEASE_WAIT_MAX_MS = 25000;
const _leaseWaiters = [];

function notifyLeaseWaiters() {
  // FIFO fairness; stop as soon as a pass comes back empty — later waiters would see the same.
  while (_leaseWaiters.length) {
    const waiter = _leaseWaiters[0];
    let leased;
    try {
      leased = leaseAppCommands(waiter.owner, waiter.limit, waiter.leaseMs, waiter.commandTypes, waiter.reconcileStartChat);
    } catch (error) {
      _leaseWaiters.shift();
      clearTimeout(waiter.timer);
      failPersistence(waiter.res, error);
      continue;
    }
    if (!leased.length) return;
    _leaseWaiters.shift();
    clearTimeout(waiter.timer);
    waiter.res.json(leased);
  }
}

function dropLeaseWaiter(waiter) {
  const index = _leaseWaiters.indexOf(waiter);
  if (index >= 0) _leaseWaiters.splice(index, 1);
  clearTimeout(waiter.timer);
}

app.post('/api/app-commands/lease', (req, res) => {
  const refusal = refuseUnlessCommandBridge(req, res);
  if (refusal) return refusal;
  const owner = commandIntentId(req.body && req.body.owner);
  if (!owner) return res.status(400).json({ error: 'valid lease owner required' });
  const limit = Math.max(1, Math.min(16, Number(req.body && req.body.limit) || 8));
  const leaseMs = TEST_MODE && Number(req.body && req.body.leaseMs)
    ? Math.max(50, Math.min(COMMAND_LEASE_MS, Number(req.body.leaseMs)))
    : COMMAND_LEASE_MS;
  // waitMs opts into the long poll; absent/0 keeps the classic answer-now contract for old clients.
  const waitMs = Math.max(0, Math.min(LEASE_WAIT_MAX_MS, Number(req.body && req.body.waitMs) || 0));
  // Optional consumer capability filter: a consumer that understands only some command types
  // (e.g. the recovery-aware browser) declares them so it never steals work it cannot settle.
  let commandTypes = null;
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'commandTypes')) {
    if (!Array.isArray(req.body.commandTypes) || req.body.commandTypes.length === 0 || req.body.commandTypes.length > COMMAND_REPLAY_POLICY.size)
      return res.status(400).json({ error: 'commandTypes must be a non-empty array of supported command types' });
    commandTypes = new Set();
    for (const raw of req.body.commandTypes) {
      const type = String(raw || '').trim().toLowerCase();
      if (!COMMAND_REPLAY_POLICY.has(type))
        return res.status(400).json({ error: 'commandTypes contains an unsupported command type' });
      commandTypes.add(type);
    }
  }
  const reconcileStartChat = req.body && req.body.reconcileStartChat === true;
  let leased;
  try {
    leased = leaseAppCommands(owner, limit, leaseMs, commandTypes, reconcileStartChat);
  } catch (error) {
    return failPersistence(res, error);
  }
  if (leased.length || waitMs === 0) return res.json(leased);

  const waiter = { owner, limit, leaseMs, commandTypes, reconcileStartChat, res, timer: null };
  waiter.timer = setTimeout(() => {
    dropLeaseWaiter(waiter);
    if (!res.writableEnded) res.json([]);
  }, waitMs);
  res.on('close', () => dropLeaseWaiter(waiter));   // client gone: never answer a dead socket
  _leaseWaiters.push(waiter);
});
app.get('/api/app-commands', (req, res) => {
  if (!isTrustedLocal(req)) return res.status(403).json({ error: 'forbidden' });
  return res.status(410).json({ error: 'unleased command pulls are disabled; use POST /api/app-commands/lease' });
});
app.post('/api/app-commands/:id/ack', (req, res) => {   // authenticated local consumer reports a result
  const refusal = refuseUnlessCommandBridge(req, res);
  if (refusal) return refusal;
  const index = _commands.findIndex(x => x.id === req.params.id);
  if (index < 0) return res.status(404).json({ error: 'command not found' });
  const prior = _commands[index];
  const leaseToken = commandIntentId(req.body && req.body.leaseToken);
  const retryable = (prior.type === 'fetchfile' || prior.type === 'startchat') && req.body && req.body.retryable === true;
  const requestedUncertain = req.body && req.body.uncertain === true;
  if (requestedUncertain && COMMAND_REPLAY_POLICY.get(prior.type) !== 'intent-fenced')
    return res.status(400).json({ error: 'uncertain outcomes are valid only for intent-fenced commands' });
  const uncertain = requestedUncertain || (prior.reconcileOnly === true && !retryable && !(req.body && req.body.ok));
  if (retryable && uncertain)
    return res.status(400).json({ error: 'command outcome cannot be both retryable and uncertain' });
  if (uncertain && req.body && req.body.ok)
    return res.status(400).json({ error: 'a successful command outcome cannot be uncertain' });
  const status = (req.body && req.body.ok) ? 'done' : (retryable ? 'pending' : 'failed');
  if (prior.status === 'done' || prior.status === 'failed') {
    if (!leaseToken || leaseToken !== prior.leaseToken || status !== prior.status)
      return res.status(409).json({ error: 'terminal command outcome is immutable' });
    return res.json({ ok: true, status: prior.status, deduplicated: true });
  }
  if (
    prior.status !== 'leased'
    || !leaseToken
    || leaseToken !== prior.leaseToken
    || prior.leaseExpiresAt <= Date.now()
  ) {
    return res.status(409).json({ error: 'lease token is missing, stale, or expired' });
  }
  const updated = {
    ...prior,
    status,
    detail: uncertain
      ? `${prior.type} outcome is uncertain; automatic replay is fenced and authoritative reconciliation is required`
      : (retryable
        ? (prior.type === 'startchat' && req.body.detail === 'startchat launch confirmed; authoritative filing is pending'
          ? 'Chat launched; waiting for its first transcript to finish archive filing. Open the terminal to complete any CLI onboarding.' : '')
        : commandOutcomeDetail(prior.type, status, !!(req.body && req.body.onPc), false,
          req.body && req.body.detail, req.body && (req.body.exitCode !== undefined ? req.body.exitCode : req.body.code))),
    ...(createdContainerId(prior.type, status, req.body && req.body.resultId) ? { resultId: createdContainerId(prior.type, status, req.body.resultId) } : {}),
    doneAt: retryable ? 0 : Date.now(),
    uncertain,
    leaseOwner: retryable ? '' : prior.leaseOwner,
    leaseToken: retryable ? '' : prior.leaseToken,
    leaseExpiresAt: 0,
  };
  if (updated.type === 'fetchfile' && updated.status === 'done' && updated.insert)
    updated.detail = 'downloaded to PC and inserted into the mux prompt';
  try {
    if (updated.type === 'fetchfile' && req.body && req.body.onPc === true && updated.uploadId) {
      const uploadIndex = _uploads.findIndex(x => x.id === updated.uploadId);
      if (uploadIndex >= 0) {
        const uploads = _uploads.slice();
        uploads[uploadIndex] = { ...uploads[uploadIndex], onPc: true };
        commitUploads(uploads);
      }
    }
    const candidate = _commands.slice();
    candidate[index] = updated;
    commitCommands(candidate);
  } catch (error) {
    return failPersistence(res, error);
  }
  if (retryable && _leaseWaiters.length) setImmediate(notifyLeaseWaiters);
  res.json({ ok: true, status: updated.status, deduplicated: false });
});
app.get('/api/app-commands/:id', (req, res) => {  // web (owner) polls a command's outcome
  const c = _commands.find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ error: 'not found' });
  res.json({ id: c.id, status: c.status, detail: c.detail || '', uncertain: c.uncertain === true, ...(c.resultId ? { resultId: c.resultId } : {}) });
});

// --- transcript page store: PC archive -> VPS (briefly) -> the owner's browser -------------------
// A `transcriptfetch` command is the ONLY thing that authorizes parking a chat's archived pages here.
// The app pushes them page-by-page with the scoped bridge credential; we keep exactly the newest fetch
// for that one explicitly requested session id and drop it on a bounded TTL. This is a courier, not a
// mirror: nothing is retained for a session nobody asked for, and the widening from live-screen bytes
// to archived history is deliberately fenced by the request that asked for it.
const TRANSCRIPTS_FILE = STATE_DIR + '/transcripts.json';
const TRANSCRIPT_SCHEMA_VERSION = 1;
const TRANSCRIPT_MAX_PAGES = 32;                                   // matches the app-side pager
const TRANSCRIPT_MAX_PAGE_BYTES = 256 * 1024;                      // app targets <=200KB; this is the fence
const TRANSCRIPT_MAX_SESSION_BYTES = TRANSCRIPT_MAX_PAGES * TRANSCRIPT_MAX_PAGE_BYTES;   // 8 MiB
const TRANSCRIPT_MAX_SESSIONS = 8;
// Floored at a minute in production so a real fetch has time to page in; tests may shorten it to prove
// the window actually closes (same escape hatch shape as the command lease duration).
const TRANSCRIPT_TTL_MS = Math.max(
  TEST_MODE ? 200 : 60000,
  Number(process.env.MUX_TRANSCRIPT_TTL_MS) || 15 * 60 * 1000,
);
const validTranscriptStore = value => (
  Array.isArray(value)
  && value.every(record => (
    record
    && typeof record === 'object'
    && !!opaqueIdentity(record.sessionId)
    && !!opaqueIdentity(record.fetchId)
    && Number.isFinite(Number(record.pages))
    && Number.isFinite(Number(record.expiresAt))
    && Array.isArray(record.pageList)
  ))
);
let _transcripts = [];
{
  const loaded = durableJsonLoad(TRANSCRIPTS_FILE, [], validTranscriptStore);
  if (!Array.isArray(loaded)) throw new Error('persisted transcript store must be an array');
  _transcripts = loaded.map(record => ({
    sessionId: opaqueIdentity(record.sessionId),
    fetchId: opaqueIdentity(record.fetchId),
    pages: Number(record.pages) || 0,
    bytes: Number(record.bytes) || 0,
    updatedAt: Number(record.updatedAt) || 0,
    expiresAt: Number(record.expiresAt) || 0,
    truncated: record.truncated === true,
    before: Number.isFinite(Number(record.before)) ? Math.max(0, Math.trunc(Number(record.before))) : 0,
    requestedBefore: Number.isFinite(Number(record.requestedBefore)) ? Math.max(0, Math.trunc(Number(record.requestedBefore))) : 0,
    commandTs: Number.isFinite(Number(record.commandTs)) ? Math.max(0, Number(record.commandTs)) : 0,
    prefixFingerprint: typeof record.prefixFingerprint === 'string' ? record.prefixFingerprint : '',
    sourcePrefixFingerprint: typeof record.sourcePrefixFingerprint === 'string' ? record.sourcePrefixFingerprint : '',
    totalMessages: Number.isFinite(Number(record.totalMessages)) ? Math.max(0, Math.trunc(Number(record.totalMessages))) : 0,
    pageList: (Array.isArray(record.pageList) ? record.pageList : [])
      .filter(page => page && typeof page === 'object' && Number.isInteger(Number(page.page)))
      .map(page => ({
        page: Number(page.page),
        bytes: Number(page.bytes) || 0,
        messages: normalizeTranscriptMessages(page.messages),
      })),
  })).filter(record => record.sessionId && record.fetchId);
}
function normalizeTranscriptMessages(messages) {
  return (Array.isArray(messages) ? messages : []).map(message => {
    const kept = { role: String(message.role || ''), text: String(message.text || '') };
    if (message.ts !== undefined && message.ts !== null && Number.isFinite(Number(message.ts)))
      kept.ts = Number(message.ts);
    // HAR-56: optional display hints. Older bridges omit them; transcripts stay readable either way.
    if (typeof message.kind === 'string' && /^[a-z0-9_]{1,64}$/.test(message.kind))
      kept.kind = message.kind;
    if (typeof message.ordinal === 'number' && Number.isInteger(message.ordinal) && message.ordinal >= 0)
      kept.ordinal = message.ordinal;
    return kept;
  });
}
function liveTranscripts(now = Date.now()) {
  return _transcripts.filter(record => record.expiresAt > now);
}
function commitTranscripts(candidate) {
  writeJsonState(TRANSCRIPTS_FILE, candidate);
  _transcripts = candidate;
}
function transcriptPageProblem(body, sessionId) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'transcript page must be a JSON object';
  if (Number(body.schemaVersion) !== TRANSCRIPT_SCHEMA_VERSION) return 'unsupported transcript schema version';
  if (opaqueIdentity(body.sessionId) !== sessionId) return 'page session identity does not match the request';
  const pages = Number(body.pages);
  const page = Number(body.page);
  if (!Number.isInteger(pages) || pages < 1 || pages > TRANSCRIPT_MAX_PAGES)
    return 'pages must be an integer in 1..' + TRANSCRIPT_MAX_PAGES;
  if (!Number.isInteger(page) || page < 1 || page > pages) return 'page must be an integer in 1..pages';
  if (body.truncated !== undefined && typeof body.truncated !== 'boolean') return 'truncated must be a boolean';
  if (body.fetchId !== undefined && typeof body.fetchId !== 'string') return 'fetchId must be a string';
  if (body.prefixFingerprint !== undefined
    && (typeof body.prefixFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(body.prefixFingerprint)))
    return 'prefixFingerprint must be a 64-char hex digest';
  if (body.sourcePrefixFingerprint !== undefined
    && (typeof body.sourcePrefixFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(body.sourcePrefixFingerprint)))
    return 'sourcePrefixFingerprint must be a 64-char hex digest';
  if (body.before !== undefined
    && (typeof body.before !== 'number' || !Number.isInteger(body.before) || body.before < 0))
    return 'before must be a non-negative integer';
  if (body.totalMessages !== undefined
    && (typeof body.totalMessages !== 'number' || !Number.isInteger(body.totalMessages) || body.totalMessages < 0))
    return 'totalMessages must be a non-negative integer';
  if (!Array.isArray(body.messages)) return 'messages must be an array';
  for (const message of body.messages) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return 'each message must be an object';
    if (typeof message.role !== 'string' || !message.role) return 'each message needs a role';
    if (typeof message.text !== 'string') return 'each message needs text';
    if (message.ts !== undefined && message.ts !== null && !Number.isFinite(Number(message.ts)))
      return 'message ts must be numeric';
    if (message.kind !== undefined
      && (typeof message.kind !== 'string' || !/^[a-z0-9_]{1,64}$/.test(message.kind)))
      return 'message kind must be a short lowercase identifier';
    if (message.ordinal !== undefined && message.ordinal !== null
      && (typeof message.ordinal !== 'number' || !Number.isInteger(message.ordinal) || message.ordinal < 0))
      return 'message ordinal must be a non-negative integer';
  }
  return '';
}
// The fetch that asked for this session, if it is still inside the retention window. No request, no store.
function authorizingTranscriptFetch(sessionId, now = Date.now(), fetchId = '') {
  return _commands
    .filter(command => command.type === 'transcriptfetch'
      && command.sessionId === sessionId
      && (!fetchId || command.id === fetchId)
      && now - (Number(command.ts) || 0) <= TRANSCRIPT_TTL_MS)
    .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0))[0] || null;
}
function transcriptPushToken(command) {
  return crypto.createHmac('sha256', COMMAND_BRIDGE_TOKEN)
    .update(JSON.stringify(['transcript-push-v1', command.id, command.sessionId, command.leaseToken, command.principalAuth?.expiresAt]))
    .digest('hex');
}
function transcriptPushAuthority(sessionId, token) {
  if (!COMMAND_BRIDGE_TOKEN || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
  // The token is minted per command, so resolve the exact command by token instead of picking the newest
  // transcriptfetch for the session; a stale page upload can never ride a newer command's identity.
  const candidates = _commands
    .filter(command => command.type === 'transcriptfetch'
      && command.sessionId === sessionId
      && Date.now() - (Number(command.ts) || 0) <= TRANSCRIPT_TTL_MS)
    .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
  for (const command of candidates) {
    if (command.status !== 'leased' || command.leaseExpiresAt <= Date.now()
        || !(command.principalAuth?.expiresAt > Date.now())) continue;
    const grant = command.principalAuth;
    if (grant.scheme !== 'mux-owner-read-v1' || grant.intent !== 'archive.read'
        || grant.sessionId !== sessionId || typeof grant.proof !== 'string'
        || !/^[a-f0-9]{64}$/.test(grant.proof)
        || !crypto.timingSafeEqual(Buffer.from(grant.proof), Buffer.from(transcriptGrantProof(grant)))) continue;
    const expected = transcriptPushToken(command);
    if (token.length === expected.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected)))
      return command;
  }
  return null;
}
app.post('/api/transcripts/:sessionId', (req, res) => {
  if (!COMMAND_BRIDGE_TOKEN) return res.status(503).json({ error: 'transcript bridge credential is not configured' });
  const authorized = transcriptPushAuthority(req.params.sessionId, req.headers[TRANSCRIPT_BRIDGE_HEADER]);
  if (!authorized) return res.status(403).json({ error: 'scoped transcript bridge credential required' });
  const sessionId = opaqueIdentity(req.params.sessionId);
  if (!sessionId) return res.status(400).json({ error: 'invalid session identity' });
  const body = req.body;
  let bodyBytes = 0;
  try { bodyBytes = Buffer.byteLength(JSON.stringify(body === undefined ? null : body), 'utf8'); } catch { bodyBytes = Infinity; }
  if (bodyBytes > TRANSCRIPT_MAX_PAGE_BYTES) return res.status(413).json({ error: 'transcript page is too large' });
  const problem = transcriptPageProblem(body, sessionId);
  if (problem) return res.status(400).json({ error: problem });
  const now = Date.now();
  if (body.fetchId !== undefined && body.fetchId !== authorized.id)
    return res.status(409).json({ error: 'fetchId does not match the authorized transcript fetch' });
  const authorizing = authorized;
  const others = liveTranscripts(now).filter(record => record.sessionId !== sessionId);
  const prior = liveTranscripts(now).find(record => record.sessionId === sessionId && record.fetchId === authorizing.id);
  // A different authorizing fetch (or a re-page) means the old capture is stale — keep only the newest.
  const reuse = prior && prior.pages === Number(body.pages);
  const stored = { page: Number(body.page), bytes: 0, messages: normalizeTranscriptMessages(body.messages) };
  stored.bytes = Buffer.byteLength(JSON.stringify(stored), 'utf8');
  const pageList = (reuse ? prior.pageList : []).filter(page => page.page !== stored.page).concat([stored])
    .sort((a, b) => a.page - b.page);
  const bytes = pageList.reduce((sum, page) => sum + (Number(page.bytes) || 0), 0);
  if (bytes > TRANSCRIPT_MAX_SESSION_BYTES)
    return res.status(413).json({ error: 'transcript exceeds the per-session byte budget' });
  const requestedBefore = Number(authorizing.before) || 0;
  const authorizingTs = Number(authorizing.ts) || 0;
  const headPrior = liveTranscripts(now).find(entry =>
    entry.sessionId === sessionId && (Number(entry.requestedBefore) || 0) === 0
    && entry.fetchId !== authorizing.id);
  if (requestedBefore === 0 && headPrior && (Number(headPrior.commandTs) || 0) > authorizingTs)
    return res.status(409).json({ error: 'stale head transcript upload does not supersede a newer capture' });
  const sidePrior = liveTranscripts(now).find(entry =>
    entry.sessionId === sessionId && (Number(entry.requestedBefore) || 0) > 0
    && entry.fetchId !== authorizing.id);
  if (requestedBefore > 0 && sidePrior && (Number(sidePrior.commandTs) || 0) > authorizingTs)
    return res.status(409).json({ error: 'stale older-history upload does not supersede a newer batch' });
  const record = {
    sessionId,
    fetchId: authorizing.id,
    requestedBefore,
    commandTs: authorizingTs,
    pages: Number(body.pages),
    bytes,
    truncated: body.truncated === true,
    before: typeof body.before === 'number' && Number.isFinite(body.before) ? Math.max(0, Math.trunc(body.before)) : 0,
    prefixFingerprint: typeof body.prefixFingerprint === 'string' ? body.prefixFingerprint : '',
    sourcePrefixFingerprint: typeof body.sourcePrefixFingerprint === 'string' ? body.sourcePrefixFingerprint : '',
    totalMessages: Number.isFinite(Number(body.totalMessages)) ? Math.max(0, Math.trunc(Number(body.totalMessages))) : 0,
    // A side batch inherits its head's lifetime/order so inserting it can never evict or outlive its own head.
    updatedAt: requestedBefore > 0 && headPrior ? headPrior.updatedAt : now,
    expiresAt: requestedBefore > 0 && headPrior ? headPrior.expiresAt : now + TRANSCRIPT_TTL_MS,
    pageList,
  };
  // Older-history batches live in a side slot so the latest head capture (requestedBefore===0) is never
  // overwritten; a new head fetch discards all prior captures for the session.
  let sessionRecords;
  if (requestedBefore > 0) {
    const head = liveTranscripts(now).find(entry =>
      entry.sessionId === sessionId && (Number(entry.requestedBefore) || 0) === 0
      && entry.fetchId !== record.fetchId);
    sessionRecords = head ? [head, record] : [record];
  } else {
    sessionRecords = [record];
  }
  const candidate = enforceTranscriptRetention(
    [...others, ...sessionRecords]
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
      .slice(0, TRANSCRIPT_MAX_SESSIONS),
    now,
  );
  try {
    commitTranscripts(candidate);
  } catch (error) {
    return failPersistence(res, error);
  }
  res.json({
    ok: true,
    sessionId,
    page: stored.page,
    pages: record.pages,
    storedPages: record.pageList.map(page => page.page),
    bytes: record.bytes,
    expiresAt: record.expiresAt,
  });
});
app.get('/api/transcripts/:sessionId', (req, res) => {   // owner-gated by the global middleware
  const sessionId = opaqueIdentity(req.params.sessionId);
  if (!sessionId) return res.status(400).json({ error: 'invalid session identity' });
  const now = Date.now();
  const fetchKey = req.query.fetchId === undefined ? '' : opaqueIdentity(String(req.query.fetchId));
  if (req.query.fetchId !== undefined && !fetchKey) return res.status(400).json({ error: 'invalid fetch identity' });
  let record;
  if (fetchKey) record = liveTranscripts(now).find(entry => entry.sessionId === sessionId && entry.fetchId === fetchKey);
  else record = liveTranscripts(now).find(entry => entry.sessionId === sessionId && (Number(entry.requestedBefore) || 0) === 0);
  if (!record) return res.status(404).json({ error: 'no transcript pages for this session' });
  const available = record.pageList.map(page => page.page).sort((a, b) => a - b);
  const requested = req.query.page === undefined ? available[0] : Number(req.query.page);
  if (!Number.isInteger(requested)) return res.status(400).json({ error: 'page must be an integer' });
  const found = record.pageList.find(page => page.page === requested);
  if (!found) return res.status(404).json({ error: 'transcript page is not stored' });
  res.json({
    schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
    sessionId,
    fetchId: record.fetchId,
    requestedBefore: Number(record.requestedBefore) || 0,
    page: found.page,
    pages: record.pages,
    availablePages: available,
    truncated: record.truncated === true,
    before: Number(record.before) || 0,
    prefixFingerprint: record.prefixFingerprint || '',
    sourcePrefixFingerprint: record.sourcePrefixFingerprint || '',
    totalMessages: Number(record.totalMessages) || 0,
    expiresAt: record.expiresAt,
    messages: found.messages,
  });
});

// --- state retention: the global fence over every store above -------------------------------------
// Installed here because it prunes the transcript store and the command journal, so both must already
// exist. Two triggers: a pass at boot and one every 6h, plus inline enforcement on the accept path of
// a transcript push (below) so a burst of pushes can never outrun the timer. Nothing is deleted by
// this module directly — it hands back a candidate set that commits through the same writeJsonState
// discipline as every other mutation, and it stands down entirely while persistence is blocked.
_retention = createRetention({
  stateDir: STATE_DIR,
  transcripts: () => _transcripts,
  commands: () => _commands,
  commitTranscripts: candidate => commitTranscripts(candidate),
  commitCommands: candidate => commitCommands(candidate),
  blocked: () => !!persistenceBlocked,
  onError: (error, store) => { recordPersistenceFailure(error); console.error('[retention] ' + store + ': ' + error.message); },
});
// The push path is bounded by TRANSCRIPT_MAX_SESSIONS per its own leaf; this adds the global caps on
// top so an accepted page can never leave the store over budget even between sweeps.
function enforceTranscriptRetention(candidate, now = Date.now()) {
  if (!_retention) return candidate;
  return pruneTranscriptRetention(candidate, _retention.config, now).kept;
}
_retention.sweep();
_retention.start();

// --- file upload side-channel: phone -> VPS (stored here) -> the desktop app pulls it down to the PC
// (scp, via a `fetchfile` command) and points the model at the local path. Deliberately NOT routed
// through the terminal/tmux. Owner-gated by the global middleware; size-capped; pruned after an hour.
const UPLOADS_DIR = STATE_DIR + '/uploads';
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
const UPLOADS_META = STATE_DIR + '/uploads-meta.json';
const uploadIdPattern = /^u[a-z0-9]+-[a-z0-9]+$/i;
const uploadTombstonePattern = /^(u[a-z0-9]+-[a-z0-9]+)\.deleting-[a-z0-9]+$/i;
const uploadDir = id => UPLOADS_DIR + '/' + String(id).replace(/[^A-Za-z0-9_.-]/g, '');
let uploadRecoveryWarnings = [];
const isSafeUploadName = name => (
  typeof name === 'string'
  && /^[A-Za-z0-9._-]{1,120}$/.test(name)
  && name !== '.'
  && name !== '..'
);
const validUploadMetadata = value => (
  Array.isArray(value)
  && value.every(upload => (
    upload
    && typeof upload === 'object'
    && uploadIdPattern.test(String(upload.id || ''))
    && isSafeUploadName(upload.name)
    && (!upload.session || !!strictMuxName(upload.session))
    && Number.isFinite(Number(upload.ts))
    && Number.isFinite(Number(upload.size))
  ))
);
let _uploads = [];
{
  const loadedUploads = durableJsonLoad(UPLOADS_META, [], validUploadMetadata);
  if (!Array.isArray(loadedUploads)) throw new Error('persisted upload metadata must be an array');
  _uploads = loadedUploads.map(u => ({
    id: String(u.id || ''), name: String(u.name || ''), session: String(u.session || ''),
    ts: Number(u.ts) || 0, size: Number(u.size) || 0, keep: !!u.keep, onPc: !!u.onPc,
  })).filter(u => uploadIdPattern.test(u.id));
}
function saveUploadsMeta(candidate = _uploads) { writeJsonState(UPLOADS_META, candidate); }
function commitUploads(candidate) {
  try {
    saveUploadsMeta(candidate);
  } catch (error) {
    if (error.committed) _uploads = candidate;
    throw error;
  }
  _uploads = candidate;
}
function reconcileUploadStorageOnBoot() {
  const metadataIds = new Set();
  for (const upload of _uploads) {
    if (metadataIds.has(upload.id))
      throw new Error('duplicate persisted upload id: ' + upload.id);
    metadataIds.add(upload.id);
  }

  const tombstones = new Map();
  for (const entry of fs.readdirSync(UPLOADS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const match = uploadTombstonePattern.exec(entry.name);
    if (!match) continue;
    const list = tombstones.get(match[1]) || [];
    list.push(entry.name);
    tombstones.set(match[1], list);
  }

  let changed = false;
  for (const [id, names] of tombstones) {
    names.sort().reverse();
    const original = uploadDir(id);
    if (metadataIds.has(id) && !fs.existsSync(original)) {
      fs.renameSync(UPLOADS_DIR + '/' + names.shift(), original);
      changed = true;
    }
    for (const name of names) {
      fs.rmSync(UPLOADS_DIR + '/' + name, { recursive: true, force: true });
      changed = true;
    }
  }

  for (const entry of fs.readdirSync(UPLOADS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || !uploadIdPattern.test(entry.name)) continue;
    if (!metadataIds.has(entry.name)) {
      fs.rmSync(UPLOADS_DIR + '/' + entry.name, { recursive: true, force: true });
      changed = true;
    }
  }

  const survivors = [];
  for (const upload of _uploads) {
    try {
      const directory = uploadDir(upload.id);
      const directoryStat = fs.lstatSync(directory);
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink())
        throw new Error('storage is not a real directory');
      const file = directory + '/' + upload.name;
      const fileStat = fs.lstatSync(file);
      if (!fileStat.isFile() || fileStat.isSymbolicLink())
        throw new Error('bytes are missing or unsafe');
      survivors.push(upload);
    } catch (error) {
      const warning = `quarantined upload ${upload.id}: ${error.message}`;
      uploadRecoveryWarnings.push(warning);
      console.error('[uploads] ' + warning);
      try { fs.rmSync(uploadDir(upload.id), { recursive: true, force: true }); } catch {}
      changed = true;
    }
  }
  _uploads = survivors;
  if (changed) fsyncDirectory(UPLOADS_DIR);
}
reconcileUploadStorageOnBoot();
saveUploadsMeta(_uploads);
const isImage = n => /\.(png|jpe?g|gif|webp|bmp|svg|heic)$/i.test(n || '');
function dropUpload(u) {
  try { fs.rmSync(uploadDir(u.id), { recursive: true, force: true }); }
  catch (error) { console.error(`[uploads] deferred cleanup failed for ${u.id}: ${error.message}`); }
}
// "leave" (not kept) files are temporary: drop them on restart and after an hour. "keep" files persist.
function pruneUploads(all) {
  const cut = Date.now() - 60 * 60 * 1000;
  const survivors = [];
  const removed = [];
  for (const u of _uploads) {
    if (!u.keep && (all || (u.ts || 0) < cut)) removed.push(u); else survivors.push(u);
  }
  if (survivors.length !== _uploads.length) {
    commitUploads(survivors);
    for (const upload of removed) dropUpload(upload);
  }
}
pruneUploads(true);   // restart sweep: non-kept uploads disappear
let _upSeq = 0;
// Upload a file into the per-session workspace. keep=1 makes it persist; otherwise it's swept on restart.
app.post('/api/upload', express.raw({ type: '*/*', limit: '64mb' }), (req, res) => {
  const raw = req.body;
  if (!raw || !raw.length) return res.status(400).json({ error: 'empty body' });
  const candidateName = String(req.query.name || 'file').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
  const safe = isSafeUploadName(candidateName) ? candidateName : 'file';
  const rawSession = String(req.query.session || '');
  const session = rawSession ? strictMuxName(rawSession) : '';
  if (rawSession && !session) return res.status(400).json({ error: 'invalid session name' });
  const keep = req.query.keep === '1';
  try {
    pruneUploads(false);
  } catch (error) {
    return failPersistence(res, error);
  }
  const id = 'u' + Date.now().toString(36) + '-' + (++_upSeq).toString(36);
  try {
    fs.mkdirSync(uploadDir(id), { recursive: false });
    fsyncDirectory(UPLOADS_DIR);
    writeBytesState(uploadDir(id) + '/' + safe, raw);
  } catch (error) {
    dropUpload({ id });
    return failPersistence(res, error);
  }
  const u = { id, name: safe, session, ts: Date.now(), size: raw.length, keep, onPc: false };
  const candidate = [..._uploads, u];
  try {
    commitUploads(candidate);
  } catch (error) {
    if (!error.committed) dropUpload(u);
    return failPersistence(res, error);
  }
  res.json({ ok: true, uploadId: id, filename: safe, size: raw.length, keep });
});
// The workspace: files uploaded for a session (newest first). Drives the file panel + thumbnails.
app.get('/api/uploads', (req, res) => {
  const rawSession = String(req.query.session || '');
  const session = rawSession ? strictMuxName(rawSession) : '';
  if (rawSession && !session) return res.status(400).json({ error: 'invalid session name' });
  const list = _uploads.filter(u => !session || u.session === session)
    .sort((a, b) => (b.ts || 0) - (a.ts || 0))
    .map(u => ({ id: u.id, name: u.name, size: u.size, keep: !!u.keep, ts: u.ts, image: isImage(u.name), onPc: !!u.onPc }));
  res.json(list);
});
app.get('/api/uploads/:id/raw', (req, res) => {
  const u = _uploads.find(x => x.id === req.params.id);
  if (!u) return res.status(404).end();
  res.sendFile(uploadDir(u.id) + '/' + u.name, {}, e => { if (e && !res.headersSent) res.status(404).end(); });
});
// Gated raw pull for the PC: same credential as POST /api/app-commands/lease (enforced by the gate above
// AND re-checked here). The bytes come from the relay's own upload store, never a caller-named path.
app.get('/api/app-commands/uploads/:id/:name', (req, res) => {
  const refusal = refuseUnlessCommandBridge(req, res);
  if (refusal) return refusal;
  const id = String(req.params.id || '');
  const name = String(req.params.name || '');
  if (!uploadIdPattern.test(id) || !isSafeUploadName(name)) return res.status(400).json({ error: 'invalid upload reference' });
  const root = path.resolve(UPLOADS_DIR);
  const file = path.resolve(uploadDir(id), name);
  if (path.dirname(path.dirname(file)) !== root || path.basename(path.dirname(file)) !== id) return res.status(400).json({ error: 'invalid upload reference' });
  let stat;
  try { stat = fs.statSync(file); } catch { return res.status(404).json({ error: 'upload not found' }); }
  if (!stat.isFile()) return res.status(404).json({ error: 'upload not found' });
  res.set({ 'Content-Type': 'application/octet-stream', 'Content-Length': String(stat.size) });
  const stream = fs.createReadStream(file);
  stream.on('error', () => { if (!res.headersSent) res.status(404).end(); else res.destroy(); });
  stream.pipe(res);
});
app.patch('/api/uploads/:id', withMutationIntent('upload.keep', req => ({
  id: String(req.params.id),
  keep: req.body && typeof req.body.keep === 'boolean' ? req.body.keep : null,
}), (req, res) => {
  const index = _uploads.findIndex(x => x.id === req.params.id);
  if (index < 0) return res.status(404).json({ error: 'not found' });
  if (req.body && typeof req.body.keep === 'boolean') {
    const candidate = _uploads.slice();
    candidate[index] = { ...candidate[index], keep: req.body.keep };
    try {
      commitUploads(candidate);
    } catch (error) {
      return failPersistence(res, error);
    }
  }
  res.json({ ok: true, keep: _uploads[index].keep });
}));
app.delete('/api/uploads/:id', withMutationIntent('upload.delete', req => ({
  id: String(req.params.id),
}), (req, res) => {
  const i = _uploads.findIndex(x => x.id === req.params.id);
  if (i >= 0) {
    const removed = _uploads[i];
    const candidate = _uploads.filter((_, index) => index !== i);
    const originalDir = uploadDir(removed.id);
    const tombstoneDir = originalDir + '.deleting-' + Date.now().toString(36);
    let staged = false;
    try {
      if (fs.existsSync(originalDir)) {
        fs.renameSync(originalDir, tombstoneDir);
        fsyncDirectory(UPLOADS_DIR);
        staged = true;
      }
      commitUploads(candidate);
    } catch (error) {
      if (error.committed) {
        if (staged) {
          try { fs.rmSync(tombstoneDir, { recursive: true, force: true }); } catch {}
        }
        return failPersistence(res, error);
      }
      if (staged) {
        try { fs.renameSync(tombstoneDir, originalDir); } catch (rollbackError) {
          console.error(`[uploads] delete rollback failed for ${removed.id}: ${rollbackError.message}`);
        }
      }
      return failPersistence(res, error);
    }
    if (staged) {
      try { fs.rmSync(tombstoneDir, { recursive: true, force: true }); }
      catch (error) { console.error(`[uploads] tombstone cleanup failed for ${removed.id}: ${error.message}`); }
    }
  }
  res.json({ ok: true });
}));

const server = http.createServer(app);
// noServer + manual routing: two path-bound WebSocketServers on one http server BOTH grab 'upgrade'
// and the non-matching one aborts the handshake with a 400 before the right one sees it.
const wss = new WebSocketServer({ noServer: true });
const wssHost = new WebSocketServer({ noServer: true });
let draining = false;              // set by the SIGTERM restart drain at the bottom of this file
server.on('upgrade', (req, socket, head) => {
  if (draining) { try { socket.destroy(); } catch {} return; }   // a restarting relay accepts no new links
  const p = (req.url || '').split('?')[0];
  if (p === '/ws') {
    // Reject cross-site WebSocket hijacking BEFORE the handshake — a foreign/absent-in-prod Origin
    // never gets a 101, so a hostile page in the owner's browser can't open a credentialed terminal socket.
    // Two ways onto the viewer socket, one gate: a native client presents the scoped viewer
    // credential as `Authorization: Bearer <token>` (no browser Origin, no owner cookie); a browser
    // must satisfy the CSWSH Origin allowlist as before. A presented-but-WRONG Bearer is refused
    // WITHOUT a 101 and never falls back to the browser branch, so a bad token cannot ride an
    // allowlisted Origin.
    const viewerBearer = bearerViewerToken(req);
    if (viewerBearer !== null) {
      if (!nativeViewerTokenOk(viewerBearer)) { try { socket.destroy(); } catch {} return; }
    } else if (!wsOriginOk(req)) { try { socket.destroy(); } catch {} return; }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  }
  else if (p === '/host') {
    // reject a bad /host token BEFORE completing the handshake (constant-time) â€” no 101, no 'open'
    let ok = false; try { ok = hostTokenOk(new URL(req.url, 'http://x').searchParams.get('token')); } catch {}
    if (!ok) { try { socket.destroy(); } catch {} return; }
    wssHost.handleUpgrade(req, socket, head, ws => wssHost.emit('connection', ws, req));
  } else socket.destroy();
});

// ---- the PC session host's inbound link (muxd dials US â€” no inbound port on the PC) ---------------
wssHost.on('connection', (ws, req) => {
  const u = new URL(req.url, 'http://x');
  if (!hostTokenOk(u.searchParams.get('token'))) { try { ws.close(1008, 'bad token'); } catch {} return; }
  try { req.socket.setNoDelay(true); } catch {}                       // low-latency: no Nagle on the host link
  let helloAccepted = false;
  console.log('[host] PC session host candidate connected');
  ws.on('message', (raw, isBinary) => {
    // The opcode is the discriminator: a text frame is always JSON and a binary frame is always the
    // Lever-4 fast path. A binary frame is only honoured once THIS socket completed a validated hello
    // AND that hello advertised binaryFrames; before that (and for a host without the capability) the
    // slot table is null and the frame is refused outright rather than parsed as JSON, which would only
    // fail anyway.
    if (isBinary) {
      if (!helloAccepted || hostWs !== ws || !hostBinarySlots) return;
      const decoded = decodeHostBinary(raw, hostBinarySlots.at.length, hostBinarySlots.at);
      if (!decoded) return;
      if (decoded.kind === 'o') deliverHostOutput(decoded.name, decoded.payload);
      return;
    }
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    // "exe" is a forbidden remote key, and agentTruth legitimately carries one — scanning the raw frame
    // would close the link on every hello a truth-capable muxd sends. See withoutAgentTruth().
    if (containsForbiddenRemoteKey(withoutAgentTruth(m))) {
      console.log('[host] rejected path/command-bearing protocol frame');
      try { ws.close(1008, 'host frame violated protocol'); } catch {}
      return;
    }
    if (m.t === 'hello') {
      const announced = announcedHostProtocol(m);
      const incoming = normalizeHostSessionList(m.sessions);
      if (!announced || !incoming) {
        console.log('[host] rejected incompatible or malformed hello');
        try { ws.close(1008, 'host hello violated protocol'); } catch {}
        return;
      }
      const prior = hostWs;
      if (prior && prior !== ws) {
        // Requests already sent on the replaced link cannot be answered by the new socket; settle them
        // now instead of hanging until the 5s timeout (the prior close handler no longer owns hostWs).
        for (const [rid, finish] of pendingLiveChats) {
          pendingLiveChats.delete(rid);
          finish({ ok: false, code: 'host-offline' });
        }
        liveChatFlights.clear();
      }
      hostWs = ws;
      helloAccepted = true;
      hostLabel = opaqueIdentity(m.host) || 'pc';
      hostProtocol = announced;
      // The hello carries a full session list, so it is the first heartbeat: without this stamp the age
      // would be measured from the process start until the first 5s pump, and a host that had just
      // connected would read as stale.
      hostFrame = { helloAt: Date.now(), sessionsAt: Date.now() };
      const priorSessions = new Map(hostSessions);
      hostSessions.clear();
      for (const [name, value] of incoming) hostSessions.set(name, value);
      // The slot table is only meaningful when muxd advertised binaryFrames; the index must agree with
      // the `sessions` array muxd built it from, so it is derived from the same incoming set.
      hostBinarySlots = hostSupportsCap('binaryFrames') ? hostBinaryIndex([...incoming.keys()]) : null;
      // A replaced link is a new byte stream for every session. A hello on the SAME link is a
      // heartbeat unless this name's identity changed, so only a changed (sessionId, generationId),
      // a new name, a vanished name or `prior !== ws` starts the stripper fresh - otherwise a body
      // split across a heartbeat would be painted as text.
      const linkReplaced = prior !== ws;
      const boundaryNames = new Set();
      for (const name of new Set([...priorSessions.keys(), ...hostSessions.keys()])) {
        const before = priorSessions.get(name);
        const after = hostSessions.get(name);
        if (linkReplaced || !before || !after
          || before.sessionId !== after.sessionId || before.generationId !== after.generationId) {
          boundaryNames.add(name);
          const st = sessions.get(name);
          if (st) resetSessionBoundary(name, st);
        }
      }
      // A replaced link, a new name, or a changed identity restarts that session's byte stream, so the
      // received-bytes coordinate restarts with it. A same-identity heartbeat must NOT re-anchor: the
      // bytes it already reports may still be in flight to us, and counting them twice would make a
      // normal positional cut look "ahead" and drop real output.
      for (const name of boundaryNames) {
        if (hostSessions.has(name)) anchorHostRecv(name, hostSessions.get(name));
      }
      for (const name of [...hostRecv.keys()]) if (!hostSessions.has(name)) hostRecv.delete(name);
      resyncAllWatches();   // §7.2: a new muxd link means every live stream owner must be re-watched
      console.log(`[host] hello from ${hostLabel} (${hostSessions.size} session(s), protocol ${hostProtocol.protocol})`);
      if (prior && prior !== ws) {
        try { prior.close(1000, 'replaced by validated host connection'); } catch {}
      }
      // Only a BOUNDARY invalidates the in-flight request, the relay's resize and the model. A 5 s
      // same-identity heartbeat reaches this handler too, and clearing here would orphan a seed that is
      // mid-parse (the sb reply would be dropped on its rid) and undo a resize that is still in force.
      for (const [name, st] of sessions) {
        if (!boundaryNames.has(name)) continue;
        st.cur = null;
        clearScrollbackRequest(st);
        // A pending grid request belonged to the OLD link: its epoch was minted against the previous
        // host's gridEpoch, so no reply on the new link can ever match it. Left in place it is a
        // permanent "a request is in flight" marker - the viewport re-pin (handleClientMsg 'v') and the
        // gridAck retry both require it to be gone - so one take that crossed the reconnect silently
        // disabled every later viewport re-pin for that session. Live: "taking the grid sometimes does
        // not work". A boundary means nobody is owed a reply, so the record goes.
        st.gridReq = null;
        // A viewer still waiting for the old stream's ring is owed a paint from the NEW stream's ring, so
        // the request must be re-issued. Re-armed from the clients themselves, not only from sbWaiters:
        // sbWait is the authoritative "still waiting" flag, and the boundary must not depend on the set
        // having been kept in step by the reply handler. Every other hosted sbWait client is put back so
        // the next paintAll finds it too.
        //
        // A viewer already ON THE BANNER is owed the same paint, and it used to be skipped here - the
        // single defect behind "it loads but never gives it to me". The PC link flaps (live: repeated
        // `PC session host disconnected` / `hello from CRACKERBARREL` minutes apart), and every viewer
        // that attached during a gap spent its HOST_SB_WAIT_MS and took State L, which is the DEFINED
        // state for a host that never answers. But State L was only ever repaired by a reply, and this
        // loop was the only place a reply gets asked for after a reconnect - and it only asked when
        // somebody was still in sbWait. So the banner outlived the outage that caused it: the host came
        // back, the ring held the whole screen, and the viewer was never painted again until a reload.
        // `stateL` means "no trustworthy screen", exactly the condition a fresh boundary removes, so it
        // is re-armed as a repair rather than left as a permanent verdict.
        let waiter = null;
        for (const c of st.clients.values()) {
          if (!c.hosted || c.ws.readyState !== 1) continue;
          if (c.sbWait) st.sbWaiters.add(c.id);
          // A banner viewer is NOT re-armed as waiting here: it is already live on the defined banner and
          // must keep receiving live output while the repair is in flight. It needs no flag change -
          // paintAll already repaints every `stateL` client from a snapshot that lands - so the only thing
          // missing was the REQUEST, and the waiter below is what issues it.
          else if (!c.stateL) continue;
          if (!waiter) waiter = c;
        }
        // The request goes out on the strength of ANY viewer owed a paint - including one that only
        // reached the banner - because the ring reply is what repairs a banner and there is no other.
        if (waiter && hostSessions.has(name)) requestSessionScrollback(name, st, waiter);
      }
      for (const name of hostSessions.keys()) recompute(name);
      reconcileRenameIntentsFromHost();
      sweepAttentionEpisodes();
      const legacy = new Set(legacyTmuxNames());
      const twins = [...hostSessions.keys()].filter(name => legacy.has(name));
      if (twins.length) console.log(`[legacy] hosted/legacy name conflict(s): ${twins.join(', ')} - relay will refuse web attach/manage until cleaned manually`);
      return;
    }
    if (!helloAccepted || hostWs !== ws) {
      console.log('[host] rejected frame before validated hello');
      try { ws.close(1008, 'validated hello required'); } catch {}
      return;
    }
    if (m.t === 'sessions') {
      const incoming = normalizeHostSessionList(m.list);
      if (!incoming) {
        console.log('[host] rejected malformed session list');
        try { ws.close(1008, 'host session list violated protocol'); } catch {}
        return;
      }
      // Stamped AFTER validation, on the one branch that accepted the frame. A rejected frame closes the
      // link instead, so counting it as liveness would let a malformed loop keep the age fresh while the
      // relay refuses every update.
      hostFrame.sessionsAt = Date.now();
      // A stream owner's geometry is authoritative (§7.1) and changes every time the user resizes the
      // local window, but this list used to be read for identity only: viewers kept rendering - and the
      // pan chip kept naming - the size the tab had when its link first registered. Recompute exactly
      // the sessions whose reported geometry moved.
      const resized = [];
      for (const [n, v] of incoming) {
        const prev = hostSessions.get(n);
        // Ownership and its epoch republish even when the geometry does not move: a release back to the
        // pane at the same size still has to reach every viewer, or the chip keeps showing the old owner.
        if (!prev
          || (prev.cols | 0) !== (v.cols | 0) || (prev.rows | 0) !== (v.rows | 0)
          || prev.gridOwner !== v.gridOwner || (prev.gridEpoch | 0) !== (v.gridEpoch | 0)) resized.push(n);
      }
      hostSessions.clear();
      for (const [n, v] of incoming) hostSessions.set(n, v);
      // A committed grid is also an acknowledgement. muxd reports a refusal over its gridAck channel,
      // but a success used to be visible only here, so a pending request never resolved and every
      // later request for that session was mistaken for one still in flight.
      for (const [n, v] of incoming) {
        const st = sessions.get(n);
        const req = st && st.gridReq;
        if (!req) continue;
        const committed = (v.gridEpoch | 0) === (req.epoch | 0)
          && (req.owner === 'local' ? v.gridOwner !== 'pin' : v.gridOwner === 'pin');
        if (committed) {
          if (MUX_INSTRUMENT && req.instrSentAt) {
            const committedAt = performance.now();
            instr({ path: 'grid', epoch: req.epoch, relayRequestMs: req.instrSentAt,
              relayCommitMs: committedAt, relayRequestToCommitMs: committedAt - req.instrSentAt });
          }
          st.gridReq = null;
        }
      }
      // A commit that belongs to a take the relay already timed out (a slow tee or a stalled PC loop
      // answered after the relay's grid timer): adopt the pin back so the committed grid has an owner.
      for (const [n, v] of incoming) {
        const st = sessions.get(n);
        if (!st || st.gridReq || (v.gridOwner || '') !== 'pin') continue;
        if (reconcileLateGridCommit(n, st, v.gridEpoch, v.cols, v.rows)) recompute(n);
      }
      // Anchor a new session, or one whose generation restarted, and forget vanished names. A
      // same-generation session keeps its running count: o frames for it may still be in flight.
      for (const [n, v] of incoming) {
        const anchor = hostRecv.get(n);
        if (!anchor || anchor.gen !== String(v.generationId || '')) anchorHostRecv(n, v);
      }
      for (const n of [...hostRecv.keys()]) if (!hostSessions.has(n)) hostRecv.delete(n);
      for (const [n, st] of sessions) {
        const pending = st.unpinnedLocalSize;
        const hosted = hostSessions.get(n);
        if (pending && hosted && (hosted.cols | 0) === pending.cols && (hosted.rows | 0) === pending.rows) {
          st.unpinnedLocalSize = null;
        }
      }
      reconcileRenameIntentsFromHost();
      sweepAttentionEpisodes();
      for (const n of resized) recompute(n);
    } else if (m.t === 'createResult') {
      const rid = String(m.rid || '');
      const pending = pendingHostCreates.get(rid);
      if (!pending) return;
      pendingHostCreates.delete(rid);
      const responseName = strictMuxName(m.s);
      if (responseName !== pending.expectedName) {
        pending.finish({ ok: false, created: false, detail: 'muxd acknowledgement identity did not match the request', session: null });
        return;
      }
      let session = null;
      if (m.ok && m.session) session = normalizeHostSession(m.session);
      if (m.ok && (!session || responseName !== strictMuxName(m.session && m.session.name))) {
        pending.finish({ ok: false, created: false, detail: 'muxd acknowledgement omitted a valid matching session', session: null });
        return;
      }
      if (session) hostSessions.set(responseName, session);
      pending.finish({
        ok: !!m.ok,
        created: !!m.created,
        status: m.ok ? 200 : (m.retryable ? 503 : 409),
        error: m.ok ? '' : (m.retryable ? 'muxd create outcome is uncertain' : 'muxd refused the create request'),
        retryable: !!m.retryable,
        detail: m.ok ? '' : String(m.detail || 'muxd refused the create request'),
        session,
      });
    } else if (m.t === 'principalResult') {
      const rid = String(m.rid || '');
      const pending = pendingHostPrincipals.get(rid);
      if (!pending) return;
      pendingHostPrincipals.delete(rid);
      if (strictMuxName(m.s) !== pending.expectedSession) {
        pending.finish({ ok: false, status: 502, error: 'muxd acknowledgement identity did not match the request', detail: 'the registration result named a different session' });
        return;
      }
      if (!m.ok) {
        pending.finish({
          ok: false, status: 409,
          error: String(m.detail || 'muxd refused the principal registration'),
          detail: String(m.detail || ''),
          code: String(m.code || ''),
        });
        return;
      }
      // muxd is the authority; the relay only carries the granted tuple back unchanged.
      pending.finish({
        ok: true, status: 200,
        principalId: String(m.principalId || ''),
        keyId: String(m.keyId || ''),
        sessionUuid: String(m.sessionUuid || ''),
        roles: Array.isArray(m.roles) ? m.roles.map(String) : [],
        aclRevision: Math.max(0, Number(m.aclRevision) || 0),
        leaseEpoch: Math.max(0, Number(m.leaseEpoch) || 0),
        leaseHolder: String(m.leaseHolder || ''),
      });
    } else if (m.t === 'o') {
      deliverHostOutput(strictMuxName(m.s), Buffer.from(m.d || '', 'base64'));
    } else if (m.t === 'gridAck') {
      // A grid request muxd refused (or a stale epoch it declined). A pin record survives a relay
      // restart while muxd's epoch moves on, so re-issue exactly one retry at the CURRENT epoch + 1;
      // without it a surviving pin silently does nothing forever.
      const n = strictMuxName(m.s); const st = sessions.get(n); if (!st) return;
      const req = st.gridReq;
      if (!req) {
        // muxd explicitly refused this epoch: the take it answers did not commit, so there is nothing
        // to adopt later (HAR-77 review R1).
        if (m.ok === false && st.gridFailReq && Number(m.epoch) === Number(st.gridFailReq.epoch)) {
          st.gridFailReq = null;
          return;
        }
        // A success for a take the relay already timed out: the commit is real, so put the pin back.
        if (m.ok === true && reconcileLateGridCommit(n, st, m.epoch, m.cols, m.rows)) {
          // The ack carries the committed geometry, so publish it now instead of leaving recompute
          // on the pre-commit session-list record (which still says the pane owns the grid).
          const host = hostSessions.get(n);
          if (host) {
            const rec = pins.get(n);
            hostSessions.set(n, {
              ...host,
              cols: Number(m.cols) > 0 ? Number(m.cols) : host.cols,
              rows: Number(m.rows) > 0 ? Number(m.rows) : host.rows,
              gridOwner: 'pin',
              gridEpoch: Math.max(Number(host.gridEpoch) || 0, Number(m.epoch) || 0),
              gridOwnerLabel: (rec && rec.label) || host.gridOwnerLabel || '',
            });
          }
          recompute(n);
        }
        return;
      }
      if (Number(m.epoch) !== req.epoch) return;
      st.gridReq = null;
      // A request the local terminal superseded (the user typed at the PC while a device take or
      // viewport re-measure was in flight) is terminal: retrying it would fight the person at the PC,
      // who has already won. It is answered so the pending record resolves; no retry, drop the pin.
      const superseded = /^superseded/.test(String(m.reason || ''));
      if (m.ok === false && !req.retried && !superseded) {
        const host = hostSessions.get(n);
        // muxd reports its current epoch with the refusal; the session list may be older than that.
        const hostEpoch = Number.isSafeInteger(Number(m.gridEpoch)) ? Number(m.gridEpoch) : 0;
        const epoch = Math.max(hostEpoch, Number(st.gridEpochSeq) || 0, Number(host && host.gridEpoch) || 0) + 1;
        st.gridEpochSeq = epoch;
        const retry = { ...req, epoch, retried: true };
        st.gridReq = retry;
        armGridAckTimeout(n, st, retry);
        if (retry.owner === 'local') sendHost({ t: 'resize', s: n, epoch, owner: 'local' });
        else sendHost({ t: 'resize', s: n, cols: retry.cols, rows: retry.rows, epoch, owner: retry.owner, label: retry.label });
      } else if (m.ok === false) {
        // The retry was refused as well: this tab's tee cannot apply a grid (a muxtee that predates the
        // handover ignores the resize and never acks, so every request times out). Drop the pin so the
        // chip stops advertising a handover that will not happen and nothing keeps re-targeting a size
        // the terminal cannot reach. The grid itself never moved - a refusal is not a commit.
        if (req.owner !== 'local') {
          const candidate = new Map(pins);
          candidate.delete(n);
          commitBestEffortPinCleanup(candidate, 'grid request refused');
          st.gridFail = { text: 'The PC refused the grid - it was not taken', at: Date.now() };
        }
        recompute(n);
      }
    } else if (m.t === 'sb') {
      const n = strictMuxName(m.s); const st = sessions.get(n); if (!st) return;
      if (!st.sbInFlight || String(m.rid || '') !== st.sbRid) return;
      // This path bypasses deliverHostOutput, so the element map is stripped here too. The replay is
      // an independent stream, not a continuation of the live one: a fresh state, no carry forward.
      // A replay that begins mid-body has no introducer, so the fragment passes through as text
      // (contract 2a) - the fix for that is at the ring, not here.
      const clean = elementMap.stripElementMap(Buffer.from(m.d || '', 'base64'), elementMap.createStripState());
      const buf = clean.text;
      // P2-B positional cut. `pos` present and an integer is the host's promise that the replay body
      // represents every raw byte below it, so this reply can split the buffers on the RAW coordinate.
      // `pos: null` is a dirty stream and is a refusal, exactly like an old host that sends no field.
      // A cut from another epoch or generation, behind bytes we already received (stale), or more than
      // 512_000 bytes ahead routes to the unchanged P2-C time cut - never positional against a zero.
      let positional = false, cutPos = 0, truthSnapshot = false;
      if (Object.prototype.hasOwnProperty.call(m, 'pos')) {
        const pos = Number(m.pos);
        const start = Number(m.start);
        const gen = String(m.generationId || '');
        const curGen = String((hostSessions.get(n) || {}).generationId || '');
        if (m.pos !== null && Number.isSafeInteger(pos) && Number.isSafeInteger(start)
          && pos >= 0 && start >= 0 && start <= pos
          && gen && curGen && gen === curGen
          && boundaryEpochOf(n) === st.sbReqEpoch) {
          const reqPos = Number.isSafeInteger(st.sbReqPos) ? st.sbReqPos : null;
          // A resync reply is self-describing: `resync:true` with pos === start === 0 says "this body
          // replaces the whole stream", so it does NOT need the announcement frame to have arrived first.
          // Requiring st.resyncPending made a correct reply look stale whenever muxd's direct ws.send
          // overtook the queued `{"t":"resync"}` frame - which is the normal case, since the announcement
          // travels the async outq and the reply does not. The relay then bannered a healthy tab and
          // asked for a redraw in a loop (live, 2026-11-11: `resync=True pos=0 pending_before=False`
          // repeating, ring never painted). The pending flag is still cleared when a resync IS announced.
          truthSnapshot = m.resync === true && pos === 0 && start === 0;
          if (truthSnapshot) {
            // The resync reply is a truth snapshot: pos = start = base, painted whole, flush nothing
            // that it represents. Bytes forwarded after the resync still flush from the new base.
            positional = true; cutPos = pos;
          } else if (reqPos == null) {
            positional = false;
          } else if (pos < reqPos) {
            // STALE: the ring ends behind bytes already received, so the reply cannot position the
            // viewer. Discard the body, show the defined banner (a stale wait must never be a silent
            // blank) and ask again; a second stale in a row is State L permanently, not a retry loop.
            st.strikes = (st.strikes || 0) + 1;
            console.log(`[p2-b] ${n}: stale reply pos=${pos} reqPos=${reqPos} strike=${st.strikes}`);
            clearScrollbackRequest(st);
            for (const c of st.clients.values()) {
              if (!c.hosted || c.ws.readyState !== 1 || c.stateL) continue;
              if (c.sbWait || c.repairPending) paintStateL(n, st, c);
            }
            if (st.strikes >= 2) return;
            const again = [...st.clients.values()].find(c => c.hosted && c.ws.readyState === 1);
            if (again) requestSessionScrollback(n, st, again);
            return;
          } else if (pos - reqPos > 512000) {
            // The pending cap, not 512*1024: under the forwarded invariant the ring's tail can never
            // be more than `pending_len` (<= 512_000) past what the relay received, so a larger gap is
            // an impossible position and degrades to the time cut (no banner, no drop window).
            positional = false;
          } else {
            positional = true; cutPos = pos;
          }
        }
      }
      // Shape (i): a positional reply is history up to `pos`, so a map frame inside it is not live and
      // is not published (the live stream publishes the current generation). A time-cut replay keeps
      // the old behaviour - it is the only map a cold attach can see before live publishes one, it is
      // gen-deduped, and it never replaces a live map.
      if (clean.frames.length && !positional) publishElementMap(n, st, clean.frames[clean.frames.length - 1], true);
      // The reply is the answer to the pending request: whatever it said about `resync`, the truth
      // snapshot it might have carried has now been consumed.
      st.resyncPending = false;
      // AN EMPTY TRUTH SNAPSHOT IS NOT AN ANSWER. The tee clears its ring on every resize - a remote take
      // AND a local restore - because its bytes are at the old width and cannot be honestly replayed
      // (TeeEngine.TryResize / RestorePaneLocal both send an empty replace_history). It then expects the
      // app to repaint itself at the new grid, which lands a few hundred ms later as a SECOND resync.
      //
      // Live (tab-26f4, 2026-11-12): the relay received exactly that pair -
      //     resync=true pos=0 dlen=0        <- ring cleared by the take
      //     resync=true pos=0 dlen=65428    <- the app's repaint, ~300 ms later
      // - and it settled on the FIRST one. An empty body produces no snapshot, so every viewer was left
      // unpainted while the watchdog counted down, and the banner was painted 325 ms AFTER a successful
      // ack. That is the "taking the grid glitches into scrollback unavailable" report.
      //
      // So an empty resync reply is the START of the transition, not the end of it: keep the viewers
      // waiting (their existing watchdog still bounds the wait) and let the repaint paint them. A ring that
      // is cleared and never refilled therefore still reaches the defined banner - the watchdog, not this
      // branch, is what guarantees an end.
      if (m.resync === true && String(m.d || '').length === 0) {
        // The repaint's own resync frame issues the next fetch - but the tee only repaints when the app
        // reacts, and an idle app may not react at all. Asking for the redraw NOW is what makes the pair
        // (empty ring, then a real one) complete inside the watchdog instead of after it: without this the
        // 900 ms sbTimer fired first, the viewer was bannered, and the banner's own redraw is what finally
        // produced the screen - which is exactly the "glitches into scrollback unavailable, then slowly
        // fixes itself" the report describes. One nudge per empty reply, never a loop: the redraw either
        // produces a real ring or the watchdog ends the wait on the banner.
        sendHostInputRedraw(n);
        return;
      }
      // The replay is the ONE stream that may still enter the model: it is the only one that begins at
      // the session's start. It is never sent to a viewer. A viewer gets a serialized screen (State S/R)
      // or a defined banner (State L) - never a byte log, whose tail can begin mid-escape-sequence.
      const waiters = [...st.sbWaiters];
      // NOT cleared here. Every painting path (paintSnapshot / paintStateL) and the live fan-out
      // (deliverHostOutput) removes a viewer from this set when it is no longer waiting, so membership is
      // exactly "still owed a first paint". Clearing it here used to empty it while the viewers were still
      // sbWait, and a boundary or a failed seed then had no waiter to re-request the ring for - the viewer
      // was left buffering with its watchdog cancelled. Keeping the set populated is what lets
      // resetSessionBoundary's caller find a waiter and ask muxd for the new ring.
      clearScrollbackRequest(st);
      // Hold live bytes out of the model for the duration of the seed (see the reply cut above).
      // paintAll() releases it after every waiting viewer has been painted and flushed.
      st.seedHold = [];
      // The reply is the cut between "in muxd's ring" and "live", and it is the cut for every flush:
      //   - bytes already buffered arrived before the reply, so the ring contains them; the snapshot
      //     shows them, and qMark keeps them out of the post-snapshot flush.
      //   - bytes arriving after this point are held out of the model (st.seedHold) while the ring
      //     parses, so the snapshot is exactly the ring and every one of them is flushed verbatim after
      //     it. Holding them out keeps a screen both faithful and complete: a byte fed to the model is
      //     absorbed into cells (a client-addressed XTVERSION/DA1 query produces none), so the snapshot
      //     could not reproduce it - while flushing it too would paint it twice.
      // A viewer on the banner is re-armed as repairPending so bytes that arrive while the ring parses
      // are buffered the same way instead of being painted and then wiped by the repair's CLEAR. Its
      // watchdog is cancelled: the reply this client waited for has arrived.

      for (const id of waiters) {
        const c = st.clients.get(id);
        if (!c) continue;
        c.qMark = (c.q || []).length;
        if (c.sbTimer) { clearTimeout(c.sbTimer); c.sbTimer = null; }
      }
      for (const c of st.clients.values()) {
        if (!c.hosted || c.ws.readyState !== 1 || !c.stateL) continue;
        c.repairPending = true; c.qMark = (c.q || []).length;
        if (c.sbTimer) { clearTimeout(c.sbTimer); c.sbTimer = null; }
      }
      const paintAll = () => {
        const g = modelGeom(st, n);
        const model = g ? screenModel.snapshotWithReason(n, g.cols, g.rows) : { snap: null, reason: 'unknown' };
        const snap = model.snap;
        // A SEEDED model whose screen came out empty is a real state (the app has drawn nothing yet), so
        // the viewer is painted blank and live rather than accused of an unavailable scrollback. The ring
        // itself answered; only the cells are absent.
        const blank = !snap && model.reason === 'blank';
        // Only a reply that actually yields a screen ends a stale run: a reply with no snapshot leaves
        // every viewer on the banner, so the next stale must still count toward the permanent State L
        // rather than resetting the strikes against a cold model.
        if (snap) st.strikes = 0;
        // The held bytes are the continuation the snapshot cannot carry (it shows cells, not the
        // sequences that made them). Every viewer painted from this snapshot was buffering across the
        // reply, so every one of them gets the hold verbatim right after CLEAR + snapshot - including a
        // viewer that attached while the seed parsed, whose own buffer is therefore empty.
        const held = st.seedHold || [];
        const flushText = (c, entries) => {
          for (const e of entries) {
            if (e.text.length && !sendViewer(n, st, c, e.text, true)) return false;
          }
          return true;
        };
        const flushHeld = c => flushText(c, held);
        // A positional cut is only meaningful against a snapshot: without one the viewer is on a banner
        // and every buffered byte is live output it is owed.
        const cut = (positional && snap) ? cutPos : null;
        // The positional tail. Every buffered raw byte at/after `cut` is new to this viewer and flushes
        // exactly once; bytes below it are represented by the snapshot. The split is on RAW offsets -
        // `text` is a stripped projection and is not offset-aligned when a chunk carried an element-map
        // OSC - and the straddler is re-stripped from a fresh state, which is exact because `pos` is a
        // ground-state boundary.
        const flushFrom = (c, entries) => {
          for (const e of entries) {
            const rawEnd = e.rawStart + e.raw.length;
            if (rawEnd <= cut) continue;
            const off = Math.max(0, cut - e.rawStart);
            const data = off > 0
              ? elementMap.stripElementMap(e.raw.subarray(off), elementMap.createStripState()).text
              : e.text;
            if (data.length && !sendViewer(n, st, c, data, true)) return false;
            c.painted = rawEnd;
          }
          c.painted = Math.max(c.painted || 0, cut);
          return true;
        };
        let rewound = false;
        // A positional reply defines the covered range even when there is no snapshot to paint: every
        // arriving byte below `pos` is already represented, so it is dropped on arrival. The window is
        // bounded when the relay has not yet received [recv,pos).
        const armCut = c => {
          if (!positional) return;
          c.dropUntil = cutPos;
          if (cutPos > (hostRecvOf(n) ?? 0)) armDropTimer(n, st, c);
        };
        const paint = c => {
          const queued = (c.q || []).slice();
          if (blank) {
            // The screen is genuinely empty. CLEAR defines it and everything buffered is live output that
            // belongs after the CLEAR - the same rule as a snapshot paint, with no cells to write.
            if (!paintBlankScreen(n, st, c)) return;
            flushText(c, queued);
            c.q = []; c.qBytes = 0; c.qMark = 0;
            armCut(c);
            return;
          }
          if (!snap) {
            // No trustworthy screen: the banner is the defined state, and what was buffered is a live
            // suffix that belongs after it, flushed as text - never a replay. `cut` is null here by
            // construction, because a positional cut has nothing to cover [start,pos) without a snapshot.
            paintStateL(n, st, c);
            flushText(c, queued);
            c.q = []; c.qBytes = 0; c.qMark = 0;
            armCut(c);
            return;
          }
          if (cut != null && c.painted != null && cut < c.painted) {
            // REWIND hazard, not an information gap: bytes past the ring tail were already handed to
            // this viewer, so an older snapshot would duplicate or reorder them. Skip the paint and
            // keep the banner; hand back what was buffered (all of it at/after `painted`), one strike.
            c.repairPending = false;
            flushFrom(c, queued);
            c.q = []; c.qBytes = 0; c.qMark = 0;
            st.strikes = (st.strikes || 0) + 1;
            rewound = true;
            return;
          }
          if (!paintSnapshot(n, st, c, snap)) return;
          if (cut != null) flushFrom(c, queued);
          else flushHeld(c);
          armCut(c);
        };
        // A viewer that attached while the seed parsed joined sbWaiters after the reply; it is painted
        // from this same snapshot rather than being left to its own watchdog.
        const ids = new Set(waiters.concat([...st.sbWaiters]));
        for (const id of ids) {
          const c = st.clients.get(id);
          // A client already painted or gone is left alone. The sbWait guard is also what stops a seed
          // callback that arrived after the sbWait watchdog already took the client to State L.
          if (!c || !c.hosted || !c.sbWait || c.wentLive) continue;
          paint(c);
        }
        // A viewer that timed out into State L is showing a banner, not a screen. When this reply finally
        // gives the model a trustworthy screen, repaint it too - the snapshot covers the ring, and the
        // hold covers every byte sent since the banner, so the replacement loses nothing.
        // Nothing is sent while the model is cold: the banner stays, which is the defined state, and the
        // bytes held for the repair are live output that belongs after the banner.
        for (const c of st.clients.values()) {
          if (!c.hosted || c.ws.readyState !== 1) continue;
          if (snap && (c.repairPending || c.stateL)) { paint(c); continue; }
          if (!snap && c.repairPending) {
            c.repairPending = false;
            flushText(c, (c.q || []).slice(c.qMark || 0));
            c.q = []; c.qBytes = 0; c.qMark = 0;
          }
        }
        // The hold is over: from here on live bytes go to the model and to the viewers in arrival order.
        // The held bytes are fed once, after the snapshot that deliberately excluded them, so the model
        // ends up holding the same stream the viewers have seen.
        st.seedHold = null;
        const after = held.length ? modelGeom(st, n) : null;
        if (after && screenModel.available()) {
          for (const e of held) screenModel.feed(n, after.cols, after.rows, e.text);
        }
        // The hold is empty now, so a re-request can go out. A rewind viewer keeps its banner and asks
        // for the ring once more; a second strike in the same watch (here or a stale reply) is State L.
        if (rewound && (st.strikes || 0) < 2 && sessions.get(n) === st) {
          const waiter = [...st.clients.values()].find(c => c.hosted && c.ws.readyState === 1);
          if (waiter && hostSessions.has(n)) requestSessionScrollback(n, st, waiter);
        }
      };
      const seedAndPaint = (gz, retry) => {
        // The ring below belongs to the stream the session had when this reply arrived. It is captured
        // with that instant's epoch so the callback can tell whether it is still the same stream: a
        // hello boundary, a resync, or the state object being replaced all bump the epoch, and a seed
        // that started before the bump must abandon its ring rather than paint a screen for a stream
        // that has ended.
        const epoch = boundaryEpochOf(n);
        const seq = ++st.seedSeq;   // only the newest seed for this state may paint or retry
        clearSeedTimer(st);
        // Watchdog: HOST_SB_WAIT_MS also bounds a viewer's first paint, and the two are the same wait.
        // If the ring never finishes parsing, live bytes stay out of the model for ever and sbWaiters
        // never drains. Take the defined banner state, drop the model (its bytes are a suffix of a
        // stream nobody will finish reading) and ask for the ring again, so the retry path can recover.
        st.seedTimer = setTimeout(() => {
          if (sessions.get(n) !== st || st.seedSeq !== seq || boundaryEpochOf(n) !== epoch) return;
          st.seedSeq++;
          st.seedTimer = null;
          st.seedHold = null;              // the held bytes belong to a ring that will not be painted
          clearScrollbackRequest(st);      // a stalled seed is a stalled request; let a new one go out
          screenModel.dispose(n);
          for (const c of st.clients.values()) {
            if (!c.hosted || c.ws.readyState !== 1 || !c.sbWait) continue;
            paintStateL(n, st, c);
          }
          const waiter = [...st.clients.values()].find(c => c.hosted && c.ws.readyState === 1);
          if (waiter && hostSessions.has(n)) requestSessionScrollback(n, st, waiter);
        }, HOST_SB_WAIT_MS);
        // Settle exactly once: the first of {seed callback, drain callback, watchdog} to run owns this
        // seed, and every later one is a stale report about a ring that is no longer current.
        const settle = () => {
          if (st.seedSeq !== seq) return false;
          st.seedSeq++;
          clearSeedTimer(st);
          return true;
        };
        const after = () => {
          if (!settle()) return false;
          if (boundaryEpochOf(n) !== epoch) {
            // ABANDONED. The stream this ring was read from ended while it parsed. Painting it would be
            // a screen from the old stream; retrying would re-read the old ring; feeding the hold would
            // append the old stream's continuation to a model that no longer belongs to it. Do none of
            // the three, and leave the hold empty for the new stream's own seed to fill.
            st.seedHold = null;
            return false;
          }
          return true;
        };
        // done() runs after the ring has parsed, and live bytes are held out of the model until then,
        // so the snapshot it triggers is exactly the ring; the held bytes are flushed verbatim after it.
        const status = screenModel.seed(n, gz.cols, gz.rows, buf, ok => {
          if (!after()) return;
          if (ok) { observeThreadsSoon(n, gz.cols); paintAll(); return; }
          // One retry from the same ring: a geometry change may have replaced the model between the
          // request and this reply. A second failure is State L, not a third try.
          if (retry) {
            const g2 = modelGeom(st, n);
            if (g2) { seedAndPaint(g2, false); return; }
          }
          paintAll();
        });
        // 'seeding' paints from the callback. 'warm' already holds this ring, but writes may still be
        // queued, so the snapshot must wait for them the way a seed's does. 'failed' has no model.
        if (status === 'warm') screenModel.drain(n, () => { if (after()) paintAll(); });
        else if (status !== 'seeding') { if (after()) paintAll(); }
      };
      const geom = modelGeom(st, n);
      if (geom) seedAndPaint(geom, true); else paintAll();
    } else if (m.t === 'lease') {
      // muxd decided; the relay only mirrors. The frame is cached and fanned out verbatim so every
      // viewer re-verifies muxd's signature itself — a relay that edits this string just breaks it.
      const n = strictMuxName(m.s);
      const raw = leaseConduit.cacheLeaseNotice(n, typeof m.f === 'string' ? m.f : '');
      if (raw) broadcastLeaseNotice(n, raw);
    } else if (m.t === 'err' && String(m.code || '').startsWith('principal-')) {
      const n = strictMuxName(m.s); const st = sessions.get(n); if (!st) return;
      const originKey = n + ':' + String(m.intentId || '');
      const origin = hostInputOrigins.get(originKey);
      const source = (origin && origin.clientId) || String(m.channelId || '');
      if (origin) clearTimeout(origin.timer);
      hostInputOrigins.delete(originKey);
      for (const c of st.clients.values()) {
        if (!c.hosted || c.ws.readyState !== 1) continue;
        if (source && c.id !== source) continue;
        try { c.ws.close(1008, String(m.code) + ': ' + String(m.m || 'input refused').slice(0, 90)); } catch {}
      }
    } else if (m.t === 'watchAck') {
      // The tee answered a `watch`: did that watch produce a fresh ring snapshot? The attach path holds its
      // scrollback request while it waits for this, because a snapshot makes the request redundant AND the
      // reply would be taken from a ring the snapshot is about to replace. `snapshot:false` means the tee
      // was already watching (muxd re-stated its interest), so nothing is coming and the request must go.
      const n = strictMuxName(m.s); const st = sessions.get(n);
      if (!st) return;
      const waiters = st.watchWaiters;
      if (!waiters || !waiters.size) return;
      st.watchWaiters = new Map();
      if (m.snapshot) {
        // A resync follows and will paint these viewers. Drop the fallback timers; the sbTimer watchdog
        // stays, so a snapshot that never arrives still ends on the defined banner.
        for (const id of waiters.keys()) {
          const c = st.clients.get(id);
          if (c && c.watchAckTimer) { clearTimeout(c.watchAckTimer); c.watchAckTimer = null; }
        }
        return;
      }
      for (const id of waiters.keys()) {
        const c = st.clients.get(id);
        if (!c || st.clients.get(id) !== c) continue;
        if (c.watchAckTimer) { clearTimeout(c.watchAckTimer); c.watchAckTimer = null; }
        if (!c.sbWait) continue;
        requestSessionScrollback(n, st, c);
        // Same rule as the timeout path: the bounded State L watchdog starts when THIS viewer's request
        // goes out, so State V never spends its fallback budget on the wait that preceded the ask.
        if (c.sbTimer) clearTimeout(c.sbTimer);
        c.sbTimer = setTimeout(() => { if (c.sbWait) paintStateL(n, st, c); }, HOST_SB_WAIT_MS);
      }
    } else if (m.t === 'resync') {

      // muxd blew THIS session's ~1MiB egress budget and dropped its own backlog at a frame
      // boundary. The gap is unrecoverable from the stream, so repaint from truth: CLEAR +
      // scrollback replay for this session's viewers only — no other session lost a byte.
      const n = strictMuxName(m.s); const st = sessions.get(n); if (!st) return;
      // The resync is a new stream at H2 (muxd replaced its ring and starts a fresh stripper), so the
      // live stripper starts fresh AND the screen model is dropped - a screen built from the old ring
      // must not answer an attach - before any post-gap output is delivered.
      // P2-B: the resync frame re-bases the received-bytes coordinate in the same queue slot as muxd's
      // own `streamBytes = 0`, so it happens here, before any post-resync `o` frame can be counted.
      // The reply to the request below is then a truth snapshot (pos = start = base).
      anchorHostRecv(n, { streamBytes: 0, generationId: (hostSessions.get(n) || {}).generationId });
      resetSessionBoundary(n, st);
      st.resyncPending = true;
      clearScrollbackRequest(st);                 // supersede any in-flight (pre-gap) request
      // A resync IS the answer to a watch wait: this is the tee's ring snapshot arriving. Settle those
      // waiters here rather than letting their fallback timers fire a second, redundant scrollback request
      // for a screen this loop is about to paint them from.
      if (st.watchWaiters && st.watchWaiters.size) {
        for (const id of st.watchWaiters.keys()) {
          const c = st.clients.get(id);
          if (c && c.watchAckTimer) { clearTimeout(c.watchAckTimer); c.watchAckTimer = null; }
        }
        st.watchWaiters.clear();
      }
      let asked = false;
      for (const c of st.clients.values()) {
        if (!c.hosted || c.ws.readyState !== 1) continue;
        c.sbWait = true; c.wentLive = false; c.stateL = false; c.repairPending = false;
        c.q = []; c.qBytes = 0; c.qMark = 0;
        asked = requestSessionScrollback(n, st, c) || asked;
        // Watchdog for the reply above: if the seed or the reply never lands, the viewer still reaches
        // a defined state instead of buffering forever.
        if (asked) {
          if (c.sbTimer) clearTimeout(c.sbTimer);
          c.sbTimer = setTimeout(() => { if (c.sbWait) paintStateL(n, st, c); }, HOST_SB_WAIT_MS);
        }
      }
      // Host unreachable: never strand viewers buffering forever - State L now, not a stale screen
      // with live bytes appended.
      if (!asked) for (const c of st.clients.values()) { if (c.hosted && c.ws.readyState === 1) paintStateL(n, st, c); }
    } else if (m.t === 'tailr') { const f = pendingTails.get(m.rid); if (f) { pendingTails.delete(m.rid); f(String(m.text || ''), String(m.sig || '')); }
    } else if (m.t === 'livechatr') {
      const f = pendingLiveChats.get(m.rid);
      if (f) { pendingLiveChats.delete(m.rid); f(m); }
    } else if (m.t === 'fencer') {
      const n = strictMuxName(m.s); const st = sessions.get(n); if (!st) return;
      const c = st.clients.get(String(m.channelId || '')); if (!c || c.ws.readyState !== 1) return;
      try {
        c.ws.send('F' + JSON.stringify({
          t: 'fencer', s: n, rid: String(m.rid || ''), ok: !!m.ok,
          code: String(m.code || ''), detail: String(m.detail || ''),
          key: String(m.key || ''), leaf: String(m.leaf || ''),
        }));
      } catch {}
    } else if (m.t === 'killed' || m.t === 'killResult') {
      const n = strictMuxName(m.s);
      const pending = pendingHostKills.get(String(m.rid || ''));
      const matches = pending && pending.name === n && pending.sessionId === m.sessionId
        && pending.generationId === m.generationId;
      if (pending && !matches) {
        pending.finish({ ok: false, status: 504, detail: 'muxd stop acknowledgement identity mismatch; outcome unconfirmed' });
        return;
      }
      if (m.t === 'killed') {
        const current = hostSessions.get(n);
        if (current && current.sessionId === m.sessionId && current.generationId === m.generationId) {
          hostSessions.delete(n);
          leaseConduit.forgetSession(n);
          deleteSessionViewerState(n, 'session ended');
        }
      }
      if (matches) pending.finish(m.t === 'killed' ? { ok: true }
        : { ok: false, status: m.uncertain ? 504 : 409, detail: String(m.detail || 'muxd refused stop') });
    }
  });
  const ka = setInterval(() => { if (ws.readyState === 1) { try { ws.ping(); } catch {} } }, 20000);
  ws.on('close', () => {
    clearInterval(ka);
    if (hostWs === ws) {
      hostWs = null; hostProtocol = { protocol: 0, caps: [] };
      hostBinarySlots = null;      // the slot table belonged to that socket; the next hello rebuilds it
      // Zeroed, not left at its last value. A down link is already reported by host.connected, and a
      // frozen age from the previous host would describe a socket that no longer exists - the field has
      // to read "nothing to measure" rather than "the last one was 3 days old".
      hostFrame = { helloAt: 0, sessionsAt: 0 };
      for (const pending of pendingHostKills.values())
        pending.finish({ ok: false, status: 503, detail: 'host disconnected; stop outcome unconfirmed' });
      for (const st of sessions.values()) {
        clearScrollbackRequest(st);
      }
      for (const [rid, pending] of pendingHostCreates) {
        pendingHostCreates.delete(rid);
        pending.finish({ ok: false, created: false, detail: 'PC mux host disconnected before acknowledgement', session: null });
      }
      for (const [rid, finish] of pendingLiveChats) {
        pendingLiveChats.delete(rid);
        finish({ ok: false, code: 'host-offline' });
      }
      liveChatFlights.clear();
      console.log('[host] PC session host disconnected');
    }
  });
});

// ---- shared window sizing + DEVICE-IDENTITY PINNING (multi-client mirror, ONE stable size) --------
// One shared size per session (tmux can't per-client-size a shared window; we hold every viewer at the
// server-chosen size and each PANs if it's bigger than their screen). PIN = "prefer THIS device": the
// pinned device's viewport drives the size for EVERYONE â€” last-pinner-wins â€” and it's keyed to a
// persistent deviceId (localStorage), so a Wi-Fi blip / reconnect / relay restart does NOT lose the pin
// (the old code pinned a connection id â†’ gone on every reconnect). No pin = auto over the RECENTLY-ACTIVE
// viewers only, so a backgrounded desktop tab in another room can't force your phone to pan forever.
const PINS_FILE = STATE_DIR + '/pins.json';
let pins = new Map();   // session -> { deviceId, label, cols, rows, at }
{
  const loadedPins = durableJsonLoad(
    PINS_FILE,
    [],
    value => Array.isArray(value) && value.every(entry => Array.isArray(entry) && entry.length === 2),
  );
  if (!Array.isArray(loadedPins)) throw new Error('persisted pin state must be an entry array');
  pins = new Map(loadedPins);
}
let _pinsDirty = false;
function savePins(candidate = pins) {
  try {
    writeJsonState(PINS_FILE, [...candidate]);
  } catch (error) {
    if (error.committed) {
      pins = candidate;
      _pinsDirty = false;
    }
    throw error;
  }
  pins = candidate;
  _pinsDirty = false;
}
const RENAME_INTENTS_FILE = STATE_DIR + '/rename-intents.json';
let renameIntents = durableJsonLoad(
  RENAME_INTENTS_FILE,
  [],
  value => Array.isArray(value) && value.every(intent => (
    intent
    && typeof intent === 'object'
    && /^[A-Za-z0-9._-]{1,128}$/.test(String(intent.id || ''))
    && !!strictMuxName(intent.from)
    && !!strictMuxName(intent.to)
    && intent.from !== intent.to
    && typeof intent.fromHadPin === 'boolean'
    && typeof intent.toHadPin === 'boolean'
  )),
);
function saveRenameIntents(candidate = renameIntents) {
  try {
    writeJsonState(RENAME_INTENTS_FILE, candidate);
  } catch (error) {
    if (error.committed) renameIntents = candidate;
    throw error;
  }
  renameIntents = candidate;
}
function beginRenameIntent(from, to) {
  if (renameIntents.some(intent => (
    intent.from === from || intent.to === from || intent.from === to || intent.to === to
  ))) return null;
  const intent = {
    id: 'r' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10),
    from,
    to,
    fromHadPin: pins.has(from),
    fromPin: pins.has(from) ? pins.get(from) : null,
    toHadPin: pins.has(to),
    toPin: pins.has(to) ? pins.get(to) : null,
    createdAt: Date.now(),
  };
  saveRenameIntents([...renameIntents, intent]);
  return intent;
}
function applyRenameIntentPins(intent, renamed) {
  if (!intent.fromHadPin && !intent.toHadPin) return;
  const candidate = new Map(pins);
  candidate.delete(intent.from);
  candidate.delete(intent.to);
  if (renamed) {
    if (intent.fromHadPin) candidate.set(intent.to, intent.fromPin);
    else if (intent.toHadPin) candidate.set(intent.to, intent.toPin);
  } else {
    if (intent.fromHadPin) candidate.set(intent.from, intent.fromPin);
    if (intent.toHadPin) candidate.set(intent.to, intent.toPin);
  }
  savePins(candidate);
}
function completeRenameIntent(id) {
  const candidate = renameIntents.filter(intent => intent.id !== id);
  if (candidate.length === renameIntents.length) return;
  saveRenameIntents(candidate);
}
function reconcileRenameIntents() {
  for (const intent of [...renameIntents]) {
    const oldExists = hostSessions.has(intent.from);
    const newExists = hostSessions.has(intent.to);
    if (oldExists === newExists) continue;
    applyRenameIntentPins(intent, newExists);
    completeRenameIntent(intent.id);
  }
}
function reconcileRenameIntentsFromHost() {
  try {
    reconcileRenameIntents();
  } catch (error) {
    persistenceFailure = String(error && error.message || error);
    if (!error.committed) persistenceBlocked = persistenceFailure;
    console.error('[persistence] rename-intent reconciliation failed: ' + persistenceFailure);
  }
}
savePins(pins);
saveRenameIntents(renameIntents);
const _pinRetryTimer = setInterval(() => {
  if (!_pinsDirty) return;
  try { savePins(new Map(pins)); }
  catch (error) {
    persistenceFailure = String(error && error.message || error);
    console.error('[persistence] pin retry failed: ' + persistenceFailure);
  }
}, 20000);
const ACTIVE_MS = +process.env.MUX_ACTIVE_MS || 180000;   // "recently active" window that auto-size considers (3 min; env-overridable for tests)
const PIN_HOST_SYNC_GRACE_MS = +process.env.MUX_PIN_HOST_SYNC_GRACE_MS || 5000;
const VIEWER_HIGH_WATER_BYTES = Math.max(1024, +process.env.MUX_VIEWER_HIGH_WATER_BYTES || 4 * 1024 * 1024);
const VIEWER_REPLAY_BURST_BYTES = HOST_SB_BYTES + 2000000 + CLEAR_SCREEN.length;

const sessions = new Map(); // name -> { clients: Map<id,Client>, cur, unpinnedLocalSize, sbInFlight, sbRid, sbWaiters, sbRequestTimer }
let _cid = 0;
let _scrollbackRequestSeq = 0;
function sessionState(name) {
  let st = sessions.get(name);
  if (!st) {
    st = {
      clients: new Map(), cur: null, unpinnedLocalSize: null, sbInFlight: false, sbRid: '',
      sbWaiters: new Set(), sbRequestTimer: null, seedHold: null,
      // The seed watchdog: a ring whose parse never reports back must not hold live bytes out of the
      // model for ever, and a seed that belongs to a stream which has already ended must not paint.
      seedTimer: null, seedSeq: 0,
      // One element-map state per session, never per viewer: the strip is applied once, before
      // fan-out, so the screen model and every viewer see the same text.
      emap: { strip: elementMap.createStripState(), map: null, gen: null },
    };
    sessions.set(name, st);
  }
  return st;
}
// A seed parses the ring asynchronously, so its callback can land after the stream it was reading has
// ended. The session state object cannot carry that fact: deleteEmptySessionState removes `st` from the
// map, and a later attach builds a NEW object for the same name while the old seed closure still holds
// the old one - so a version counter on `st` would be replaced along with it and the stale callback would
// look current. The epoch is keyed by session NAME and lives outside the state, so every event that
// replaces the stream or the state object can invalidate seeds that started before it. It is bumped at
// every place the screen model is dropped or the state object is replaced: resetSessionBoundary (hello
// boundary and resync), deleteEmptySessionState, and the rename disposal.
const boundaryEpochs = new Map();   // name -> integer, monotonic for the process
function bumpBoundaryEpoch(name) { boundaryEpochs.set(name, (boundaryEpochs.get(name) || 0) + 1); }
function boundaryEpochOf(name) { return boundaryEpochs.get(name) || 0; }
// P2-B coordinate: the relay's count of forwarded raw bytes it has received for a session, anchored
// on the host's `streamBytes` at hello and at every stream the host restarts (a new link, a new
// session, a new generation, a resync). It is maintained for every hosted session, not only watched
// ones: a state object exists only while someone is attached, but the coordinate must not lose the
// bytes a later attach will ask about. `recv` is advanced by the PRE-strip length, in
// deliverHostOutput, so it counts the same bytes the host counted.
const hostRecv = new Map();   // name -> { recv, gen }
function anchorHostRecv(name, session) {
  hostRecv.set(name, {
    recv: session && Number.isSafeInteger(session.streamBytes) ? session.streamBytes : 0,
    gen: String((session && session.generationId) || ''),
  });
}
function hostRecvOf(name) {
  const anchor = hostRecv.get(name);
  return anchor ? anchor.recv : null;
}
function clearSeedTimer(st) {
  if (!st || !st.seedTimer) return;
  clearTimeout(st.seedTimer);
  st.seedTimer = null;
}
function deleteEmptySessionState(name, st) {
  if (st.clients.size === 0 && sessions.get(name) === st) {
    bumpBoundaryEpoch(name);   // a seed still holding this state must not paint a dead session's screen
    clearSeedTimer(st);
    clearScrollbackRequest(st);
    screenModel.forget(name);   // the session is gone; its screen model and kitty-name memory can go too
    sessions.delete(name);
  }
}
// Returns TRUE when it asked muxd to release the grid, so the caller's empty-session backstop does not
// send a second release for the same departure.
function clearPinForDisconnectedDevice(name, st, client) {
  const deviceId = client.deviceId || ('sock-' + client.id);
  let pin = pins.get(name);
  if (!pin || pin.deviceId !== deviceId) return false;
  const stillConnected = [...st.clients.values()].some(
    other => (other.deviceId || ('sock-' + other.id)) === deviceId,
  );
  if (stillConnected) return false;
  // The last viewer on the pinning device is gone: release the grid now. muxd's TTL is only the
  // backstop for a relay that never got to say this (contract section 5, "last owner viewer gone").
  // This runs from removeViewer BEFORE deleteEmptySessionState, so `st` still talks to the host.
  const host = hostSessions.get(name);
  // Teed tab, and this device held the pin record. The muxd side may still be committing the take, so
  // the condition is not "committed as pin": a release is harmless while the grid is still local and
  // necessary the moment it is not.
  if (host && host.owner) requestTabGrid(name, st, client, false);
  const candidate = new Map(pins);
  candidate.delete(name);
  commitBestEffortPinCleanup(candidate, 'disconnected pin cleanup');
  return true;
}
function commitBestEffortPinCleanup(candidate, context) {
  try {
    savePins(candidate);
  } catch (error) {
    pins = candidate;
    _pinsDirty = true;
    persistenceFailure = String(error && error.message || error);
    console.error(`[persistence] ${context} retry scheduled: ${persistenceFailure}`);
  }
}
function removeViewer(name, st, client) {
  if (client.removed) return;
  client.removed = true;
  if (client.ka) clearInterval(client.ka);
  if (client.sbTimer) clearTimeout(client.sbTimer);
  if (client.dropTimer) clearTimeout(client.dropTimer);
  if (client.watchAckTimer) clearTimeout(client.watchAckTimer);
  st.clients.delete(client.id);
  st.sbWaiters.delete(client.id);
  if (st.watchWaiters) st.watchWaiters.delete(client.id);
  const releasedOnId = clearPinForDisconnectedDevice(name, st, client);
  // NOBODY WATCHING MEANS NOBODY OWNS IT. The id path above is exact, and exact is the problem when the
  // pin record is older than the viewer list: pins are PERSISTED, so a relay restart (or a viewer that
  // closes while its take is still in flight) can leave a pin whose device is no longer among the clients.
  // The matching viewer then closes, the id path returns early, and the pane stays committed to a device
  // that is gone - seen once on the deployed page as a tab held at a viewer's 130x43 for minutes. This is
  // the backstop for that case only: it fires when the session has NO viewers left and the tab is still
  // committed as pinned, which no longer has an owner by definition.
  if (!releasedOnId && st.clients.size === 0) {
    const host = hostSessions.get(name);
    if (host && host.owner && host.gridOwner === 'pin') requestTabGrid(name, st, null, false);
  }
  syncWatch(name, st, st.clients.size > 0);   // §7.2 last viewer leaving stops the feed
  deleteEmptySessionState(name, st);
}
function deleteSessionViewerState(name, reason) {
  const st = sessions.get(name);
  forgetObserver(name);
  if (!st) return;
  for (const client of [...st.clients.values()]) {
    removeViewer(name, st, client);
    try { client.ws.close(1013, reason); } catch {}
  }
  // removeViewer disposes through deleteEmptySessionState when it removes the last one; state with no
  // clients at entry (a session that ended with nobody watching) would otherwise never reach it, and
  // that path is a state replacement too - a seed still parsing the old ring must not paint here.
  bumpBoundaryEpoch(name);
  clearSeedTimer(st);
  st.seedHold = null;
  screenModel.forget(name);
  sessions.delete(name);
}
function viewerBytes(data) {
  return Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data));
}
function sendViewer(name, st, client, data, replayBurst = false) {
  if (client.removed || client.ws.readyState !== 1) return false;
  if (MUX_INSTRUMENT && client.instrInput) {
    const now = performance.now(), sample = client.instrInput;
    client.instrInput = null;
    instr({ path: 'input-echo', rid: sample.rid, relayDispatchToFirstOutputMs: now - sample.forwardedAt });
  }
  if (MUX_INSTRUMENT && client.instrAttach) {
    const now = performance.now(), sample = client.instrAttach;
    client.instrAttach = null;
    instr({ path: 'attach', rid: sample.rid, relayRequestMs: sample.sentAt, relayFirstOutputMs: now,
      relayRequestToFirstOutputMs: now - sample.sentAt });
  }
  if (client.removed || client.ws.readyState !== 1) return false;
  const limit = VIEWER_HIGH_WATER_BYTES + (replayBurst ? VIEWER_REPLAY_BURST_BYTES : 0);
  if (client.ws.bufferedAmount + viewerBytes(data) > limit) {
    removeViewer(name, st, client);
    try { client.ws.terminate(); } catch {}
    return false;
  }
  try {
    client.ws.send(data);
    return true;
  } catch {
    removeViewer(name, st, client);
    try { client.ws.terminate(); } catch {}
    return false;
  }
}
// State S/R: one CLEAR followed by the serialized screen. The snapshot contains every byte the client
// buffered before the reply (muxd's ring holds them), so that part of the buffer is dropped rather than
// replayed. Bytes that arrived after the reply are held out of the model, so the caller flushes them
// verbatim immediately after this paint.
// Kitty keyboard state is nonvisual: the serialized screen carries cells, not terminal modes. The model
// tracked the pane's kitty stack from the raw stream (seed + live feed), so paint it onto the viewer
// right after the CLEAR; without it a fresh attach would leave the client at flags 0 and send a lone
// 0x1b for Escape on a pane that expects CSI 27 u (HAR-54).
function sendKittyState(name, st, client) {
  if (typeof screenModel.kittySequence !== 'function') return true;
  const kitty = screenModel.kittySequence(name);
  if (!kitty) return true;
  // Terminal output frames are BINARY. A JS string here would be sent as a TEXT frame, which the
  // browser routes to onControl and drops because its first byte is not 'd' (HAR-54).
  return sendViewer(name, st, client, Buffer.from(kitty, 'utf8'), true);
}
function paintSnapshot(name, st, client, snap) {
  // sbWait selects a first paint; stateL/repairPending select a repair of a viewer on the banner.
  if (!client || client.removed || client.ws.readyState !== 1) return false;
  if (!client.sbWait && !client.stateL && !client.repairPending) return false;
  if (!sendViewer(name, st, client, CLEAR_SCREEN, true)) return false;
  if (!sendKittyState(name, st, client)) return false;
  if (!sendViewer(name, st, client, Buffer.from(snap, 'utf8'), true)) return false;
  client.sbWait = false; client.wentLive = true; client.stateL = false; client.repairPending = false;
  if (client.sbTimer) { clearTimeout(client.sbTimer); client.sbTimer = null; }
  st.sbWaiters.delete(client.id);
  client.q = []; client.qBytes = 0; client.qMark = 0;
  return true;
}
// State L: no trustworthy screen (no model, a cold model that could not be seeded, an sb timeout, or a
// host that never answers). CLEAR returns any half-read sequence in the viewer to ground, then one
// banner defines the state. Anything buffered while waiting is a suffix that can begin mid-sequence, so
// it is dropped; the live stream that follows is the viewer's content. The redraw is best effort - for
// an inline app without focus reporting it produces no bytes at all - so it is never relied on.
function paintStateL(name, st, client) {
  if (!client || client.removed || client.ws.readyState !== 1) return false;
  // NOTE: this is the "no trustworthy screen" state, and its banner says so. It is NOT what a session
  // whose screen is genuinely blank gets - that is paintBlankScreen below, precisely so the two causes are
  // never confused in front of the user.
  client.sbWait = false; client.wentLive = true; client.stateL = true; client.repairPending = false;
  st.sbWaiters.delete(client.id);
  const ok = sendViewer(name, st, client, CLEAR_SCREEN, true)
    && sendViewer(name, st, client, STATE_BANNER, true)
    && sendKittyState(name, st, client);
  sendHostInputRedraw(name);
  client.q = []; client.qBytes = 0; client.qMark = 0;
  return ok;
}
// State B: the model parsed this session's stream from its start and its screen is EMPTY. That is a real
// app state - a tab whose output so far is nothing but window-title escapes - and it must not be described
// with the "scrollback unavailable" banner, which blames a transport that answered perfectly. CLEAR defines
// the screen (xterm is re-based so no half-read sequence survives) and the viewer goes live: the next byte
// the app writes lands on a screen the user can trust, and until then it is blank, which is the truth.
function paintBlankScreen(name, st, client) {
  if (!client || client.removed || client.ws.readyState !== 1) return false;
  client.sbWait = false; client.wentLive = true; client.stateL = false; client.repairPending = false;
  if (client.sbTimer) { clearTimeout(client.sbTimer); client.sbTimer = null; }
  if (client.watchAckTimer) { clearTimeout(client.watchAckTimer); client.watchAckTimer = null; }
  st.sbWaiters.delete(client.id);
  if (st.watchWaiters) st.watchWaiters.delete(client.id);
  // CLEAR re-bases the screen, then whatever was buffered while waiting is live output this viewer is owed
  // and is delivered verbatim, in order - it is not a replay, so nothing can begin mid-escape-sequence in
  // it (muxd starts each frame at a boundary).
  if (!sendViewer(name, st, client, CLEAR_SCREEN, true)) return false;
  if (!sendKittyState(name, st, client)) return false;
  const queued = (client.q || []).slice();
  for (const e of queued) {
    if (e.text && e.text.length && !sendViewer(name, st, client, e.text, true)) return false;
  }
  client.q = []; client.qBytes = 0; client.qMark = 0;
  return true;
}
// The ahead case: the snapshot represents [start,pos) but the relay has not yet received the bytes in
// [recv,pos), so they must be dropped as they arrive (`dropUntil`). The wait is bounded like a first
// paint - a window that never fills leaves the viewer on the defined banner and asks for the ring
// again, rather than letting it stall on a coordinate that will never arrive.
function armDropTimer(name, st, client) {
  if (client.dropTimer) clearTimeout(client.dropTimer);
  client.dropTimer = setTimeout(() => {
    client.dropTimer = null;
    if (client.removed || !client.hosted || sessions.get(name) !== st) return;
    client.dropUntil = null;
    // The viewer may already be on the banner (an empty/never-arriving window paints State L at
    // once); the banner is never sent twice, but the ring is asked for again either way.
    if (!client.stateL) paintStateL(name, st, client);
    if (hostSessions.has(name)) requestSessionScrollback(name, st, client);
  }, HOST_SB_WAIT_MS);
  if (typeof client.dropTimer.unref === 'function') client.dropTimer.unref();
}
// The element map is a control frame, not terminal output: it goes straight to each viewer, never
// through sendViewer (which may coalesce or drop it into a burst queue). Dedupe is on `gen` alone,
// exactly as the contract says, so the 10 s heartbeat costs nothing after the first copy. A frame
// from a scrollback replay is only used when no live map has been published yet, because the replay
// is older than anything already on the wire.
function publishElementMap(name, st, frame, fromReplay) {
  if (!st.emap) return;
  const current = elementMap.clipFrame(frame);
  if (!current) return;
  if (st.emap.map && (fromReplay || current.gen === st.emap.gen)) return;
  st.emap.map = current;
  st.emap.gen = current.gen;
  const msg = elementMap.encodeViewerFrame(current);
  for (const c of st.clients.values()) {
    if (!c || !c.ws || c.ws.readyState !== 1) continue;
    try { c.ws.send(msg); } catch {}
  }
}
// Every stream boundary - a resync replay, or a hello that replaces the muxd link or changes a
// session's (sessionId, generationId) - replaces that session's byte stream.
// A partial OSC carried from before the boundary can never be completed by bytes that arrive after it
// (muxd starts a fresh stripper at its own boundary), so the live state starts fresh too, and the
// cached element map belongs to the screen that is gone. Leaving either in place is what let a
// 342-byte carry swallow the head of the next stream (I-2) and re-sent a stale map (I-10).
function resetElementMapBoundary(st) {
  if (!st || !st.emap) return;
  // A handoff notice belongs to the stream that just ended. The cached map is
  // dropped here (a stale map is never re-published), so tell each attached
  // viewer the notice is gone instead of leaving the release banner up until
  // the next stream happens to publish a map. A plain map (no handoff) needs
  // nothing said: no viewer ever drew anything from it.
  const prev = st.emap.map;
  if (prev && prev.handoff) {
    const cleared = { v: prev.v, gen: prev.gen + 1, cols: prev.cols, rows: prev.rows, els: [] };
    const msg = elementMap.encodeViewerFrame(cleared);
    for (const c of st.clients.values()) {
      if (!c || !c.ws || c.ws.readyState !== 1) continue;
      try { c.ws.send(msg); } catch {}
    }
  }
  st.emap.strip = elementMap.createStripState();
  st.emap.map = null;
  st.emap.gen = null;
}
// A stream boundary is more than the stripper: the screen model is a cache of one stream, so a new
// stream (resync / link replacement / identity change) must make it cold rather than let a screen from
// the old stream answer an attach. It is rebuilt - and reseeded from the new ring - on demand.
function resetSessionBoundary(name, st) {
  resetElementMapBoundary(st);
  // The epoch is what makes an in-flight seed abandon its ring rather than paint it into a stream that
  // has ended: bumping here reaches a seed whose callback holds a state object this function may not
  // even be looking at (deleteEmptySessionState + reattach), which a counter on `st` cannot.
  bumpBoundaryEpoch(name);
  if (st) {
    st.seedHold = null;   // held bytes belong to the stream that just ended, not the new one
    st.seedSeq++;         // any seed started before this boundary is stale, timer included
    clearSeedTimer(st);
    // P2-B state: strikes are per (session, generation) and a boundary is a new generation, so they
    // clear here. `resyncPending` is armed only by the resync frame that follows. The coordinate
    // restarts at the new stream's base, so a viewer's painted offset and any drop window - both of
    // which described the old stream - are dropped too.
    st.strikes = 0;
    st.resyncPending = false;
    for (const c of st.clients.values()) {
      c.painted = 0;
      c.dropUntil = null;
      if (c.dropTimer) { clearTimeout(c.dropTimer); c.dropTimer = null; }
    }
  }
  screenModel.dispose(name);
}
// The geometry the session's byte stream was drawn at - not the geometry of whichever viewer happens
// to ask. After a relay-initiated resize that is st.cur (recompute, 4368); otherwise it is the PTY's own
// size from the hello, which for a tab-owned session is the PC tab's physical screen. A stream owner is
// never resized by the relay, so its hello geometry is the only correct one.
function modelGeom(st, name) {
  if (st && st.cur && (st.cur.cols | 0) > 1 && (st.cur.rows | 0) > 1) {
    return { cols: st.cur.cols | 0, rows: st.cur.rows | 0 };
  }
  const h = hostSessions.get(name);
  if (h && (h.cols | 0) > 1 && (h.rows | 0) > 1) return { cols: h.cols | 0, rows: h.rows | 0 };
  return null;
}
// The single output fan-out. Both the JSON `o` frame and the binary one land here with the raw bytes
// already in hand, so the buffering, the go-live clear and the per-viewer send live in exactly one place
// and the two transports cannot drift apart.
function deliverHostOutput(name, buf) {
  const h = hostSessions.get(name); if (h) h.lastOut = Date.now();
  const st = sessions.get(name);
  // The coordinate advances for every session the host reports, watched or not: a state object only
  // exists while someone is attached, but the bytes must be counted anyway so a later attach is in
  // step. This is the pre-strip length, exactly the unit the host counts at `pending +=`.
  const raw = buf;
  const rc = hostRecv.get(name);
  const rawStart = rc ? rc.recv : 0;
  if (rc) rc.recv += raw.length;
  if (!st) {
    // Nobody is attached, but the session is still talking. Keep the screen model and the durable
    // conversation current all the same: a viewer that attaches later must not begin after the turns it
    // opens the conversation to read. The strip state lives in observeStrip, not in a viewer's state.
    const spoken = elementMap.stripElementMap(raw, observeStripFor(name)).text;
    const geom = modelGeom(null, name);
    if (geom && screenModel.available()) {
      screenModel.feed(name, geom.cols, geom.rows, spoken);
      observeThreadsSoon(name, geom.cols);
    }
    return;
  }
  // Remove the element map before anything else touches these bytes: a viewer must never receive the
  // sequence, and the screen model must feed on the same text the viewers get.
  const stripped = elementMap.stripElementMap(raw, st.emap.strip);
  buf = stripped.text;
  if (stripped.frames.length) publishElementMap(name, st, stripped.frames[stripped.frames.length - 1], false);
  // `raw`, `rawStart` and the stripped text travel together so a positional flush can split on the RAW
  // offset (the text is not offset-aligned when the chunk carried an OSC 21338).
  const entry = { raw, rawStart, text: buf };
  // Keep the screen model current with the same bytes the viewers get, at the geometry the stream was
  // drawn at. Off-geometry feeds are refused inside the model, so a resize simply makes the model cold
  // until it is rebuilt rather than letting it drift out of step with the stream.
  const geom = modelGeom(st, name);
  if (st.seedHold) {
    // A seed is parsing this session's ring right now. A byte fed now would land inside the snapshot the
    // seed is about to take, and a snapshot reproduces cells, not control sequences - a client-addressed
    // query in this chunk would never reach a viewer. Hold it: paintAll flushes it verbatim after the
    // snapshot, then feeds it to the model once.
    st.seedHold.push(entry);
  } else if (geom && screenModel.available()) {
    screenModel.feed(name, geom.cols, geom.rows, buf);
    observeThreadsSoon(name, geom.cols);
  }
  for (const c of st.clients.values()) {
    if (!c.hosted || c.ws.readyState !== 1) continue;
    if (c.sbWait || c.repairPending) {
      (c.q = c.q || []).push(entry); c.qBytes = (c.qBytes || 0) + raw.length;
      // Flood while still waiting for scrollback: relieve memory as a defined state. What was buffered
      // is a suffix, not a screen, so it is dropped; the banner says so and the live stream paints.
      // A viewer already on the banner (repairPending) keeps it - a flood is not a reason to say it twice.
      if (c.qBytes > 2000000 || c.q.length > 4000) {
        if (c.repairPending) { c.repairPending = false; c.q = []; c.qBytes = 0; c.qMark = 0; }
        else paintStateL(name, st, c);
        if (sendViewer(name, st, c, buf)) c.painted = rawStart + raw.length;   // first live byte, not the suffix
      }
      continue;
    }
    // The per-viewer drop window gates ONLY this viewer: bytes below `pos` are already represented by
    // the snapshot it was just painted from, while a viewer that was live all along has already been
    // sent them. A session-wide drop would corrupt the live viewer.
    if (c.dropUntil != null) {
      const rawEnd = rawStart + raw.length;
      if (rawEnd <= c.dropUntil) { c.painted = Math.max(c.painted || 0, rawEnd); continue; }
      // The chunk begins at or after the cut once the window has passed, so the offset clamps to zero
      // (a negative subarray index would mean "from the end" and send the wrong bytes).
      const covered = Math.max(0, c.dropUntil - rawStart);
      c.dropUntil = null;
      if (c.dropTimer) { clearTimeout(c.dropTimer); c.dropTimer = null; }
      // A chunk that begins at or after the cut has nothing to drop, and it may start INSIDE an
      // element-map sequence whose introducer was in a dropped chunk - re-stripping it from a fresh
      // state would hand the viewer the sequence body as text, so use the carried strip the whole
      // chunk already went through. Only a genuine straddler is re-stripped, from a fresh state,
      // which is exact because `pos` is a ground-state boundary.
      const tail = covered > 0
        ? elementMap.stripElementMap(raw.subarray(covered), elementMap.createStripState()).text
        : buf;
      c.wentLive = true; st.sbWaiters.delete(c.id);
      if (tail.length && !sendViewer(name, st, c, tail)) continue;
      c.painted = rawEnd;
      continue;
    }
    c.wentLive = true;
    st.sbWaiters.delete(c.id);
    if (sendViewer(name, st, c, buf)) c.painted = rawStart + raw.length;
  }
}
function clearScrollbackRequest(st) {
  if (st.sbRequestTimer) clearTimeout(st.sbRequestTimer);
  st.sbRequestTimer = null;
  st.sbInFlight = false;
  st.sbRid = '';
}
function requestSessionScrollback(name, st, client) {
  st.sbWaiters.add(client.id);
  // A seed already parsing the ring is a request in flight: this viewer joins it and is painted from the
  // same snapshot, with the held bytes flushed after it. Asking muxd again would race two seeds.
  if (st.sbInFlight || st.seedHold) return true;
  st.sbInFlight = true;
  // The positional cut is judged against the coordinate and the stream as they stood at the request:
  // a reply from a different epoch, a different generation, or behind the bytes already received is
  // not a valid cut and falls back to the P2-C time cut.
  st.sbReqPos = hostRecvOf(name);
  st.sbReqEpoch = boundaryEpochOf(name);
  st.sbRid = 'sb' + Date.now().toString(36) + '-' + (++_scrollbackRequestSeq).toString(36);
  const rid = st.sbRid;
  if (sendHost({ t: 'sb', s: name, rid, max: HOST_SB_BYTES })) {
    if (MUX_INSTRUMENT) client.instrAttach = { rid, sentAt: performance.now() };
    st.sbRequestTimer = setTimeout(() => {
      if (sessions.get(name) !== st || !st.sbInFlight || st.sbRid !== rid) return;
      clearScrollbackRequest(st);
      // A viewer that timed out into State L has left sbWaiters, but the ring is still the only way to
      // give the session a trustworthy screen (and to repair that viewer), so retry while anyone is
      // hosted rather than only while a first-paint waiter remains.
      const waiter = [...st.sbWaiters].map(id => st.clients.get(id)).find(Boolean)
        || [...st.clients.values()].find(c => c.hosted && c.ws.readyState === 1);
      if (waiter && hostSessions.has(name)) requestSessionScrollback(name, st, waiter);
    }, HOST_SB_REQUEST_TIMEOUT_MS);
    return true;
  }
  clearScrollbackRequest(st);
  st.sbWaiters.delete(client.id);
  return false;
}
function isActive(c) { return c.visible !== false || (Date.now() - (c.lastActive || c.connAt || 0) < ACTIVE_MS); }
function widest(list) { let b = list[0]; for (const c of list) if (c.vcols > b.vcols || (c.vcols === b.vcols && c.vrows > b.vrows)) b = c; return b; }
function commonFit(list) {
  let cols = list[0].vcols, rows = list[0].vrows;
  for (const c of list) {
    cols = Math.min(cols, c.vcols);
    rows = Math.min(rows, c.vrows);
  }
  return { vcols: cols, vrows: rows };
}
function targetSize(st, name) {
  const all = [...st.clients.values()].filter(c => c.vcols > 1 && c.vrows > 1);
  // §7.1: a stream owner (a teed PC tab) owns its own size. The pin branch below would let a browser
  // device pin outrank the tab, but the tab's PTY is the physical screen the user is sitting at, so the
  // pin is skipped and the hosted size is returned unchanged - exactly like the localOwned branch, only
  // checked first so a lingering pin cannot resize a tab out from under its user.
  const owned = hostSessions.get(name);
  if (owned && owned.owner && (owned.cols | 0) > 1 && (owned.rows | 0) > 1) {
    // Grid ownership: a teed tab's committed geometry is the ONLY thing painted. A pin does not move
    // this; it asks muxd, and muxd publishes the new committed size once the tee has applied it (G2).
    // `grid` carries the authority so recompute can label the owner and gate on the epoch.
    return {
      cols: owned.cols | 0, rows: owned.rows | 0, pin: null, hostedSize: true,
      // tabOwned is the "you cannot pin this" lock, and only while LOCAL ownership holds (contract §4).
      tabOwned: owned.gridOwner !== 'pin', grid: owned,
    };
  }
  let pin = pins.get(name);
  if (pin) {
    const onDev = all.filter(c => (c.deviceId || ('sock-' + c.id)) === pin.deviceId);
    if (onDev.length) {
      const c = widest(onDev);
      if (c.vcols !== pin.cols || c.vrows !== pin.rows) {
        pin = { ...pin, cols: c.vcols, rows: c.vrows };
        pins.set(name, pin);
        _pinsDirty = true;
      }
      return { cols: c.vcols, rows: c.vrows, pin };
    }
    const candidate = new Map(pins);
    candidate.delete(name);
    commitBestEffortPinCleanup(candidate, 'stale pin cleanup');
  }
  const hosted = hostSessions.get(name);
  const localOwned = hosted && hosted.alive !== false
    && ((hosted.localViewers | 0) > 0 || !!hosted.owner);
  if (localOwned && (hosted.cols | 0) > 1 && (hosted.rows | 0) > 1) {
    const pending = st.unpinnedLocalSize;
    if (pending && pending.until > Date.now()) {
      return { cols: pending.cols, rows: pending.rows, pin: null, hostedSize: true };
    }
    st.unpinnedLocalSize = null;
    // Without an explicit pin, an attached PC terminal owns the PTY size. A deliberate pin
    // outranks it so every connected viewer, including the PC terminal, follows the chosen device.
    return { cols: hosted.cols | 0, rows: hosted.rows | 0, pin: null, hostedSize: true };
  }
  if (!all.length) return null;
  const active = all.filter(isActive);
  // One PTY can paint only one grid. Use the per-axis minimum across active viewers so every
  // active screen can show the complete frame; larger viewports letterbox on either axis.
  const c = commonFit(active.length ? active : all);
  return { cols: c.vcols, rows: c.vrows, pin: null };
}
function recompute(name) {
  const st = sessions.get(name); if (!st) return;
  const sz = targetSize(st, name); if (!sz) return;
  const cols = clampTermDimension(sz.cols, 2, MAX_TERM_COLS);
  const rows = clampTermDimension(sz.rows, 2, MAX_TERM_ROWS);
  for (const c of st.clients.values()) { if (c.term) try { c.term.resize(cols, rows); } catch {} }
  // Hosted sessions follow the attached PC terminal unless a human explicitly pins a device.
  // A pin (or a headless hosted session) is forwarded to muxd so the one shared PTY really resizes.
  if ([...st.clients.values()].some(c => c.hosted) && !sz.hostedSize) {
    if (!st.cur || st.cur.cols !== cols || st.cur.rows !== rows) { st.cur = { cols, rows }; sendHost({ t: 'resize', s: name, cols, rows }); }
  }
  const clients = [...st.clients.values()].map(c => ({ id: c.id, w: c.vcols, h: c.vrows, label: c.label || '', dev: c.deviceId || '', active: isActive(c) }));
  const pinned = !!sz.pin, pinLabel = pinned ? (sz.pin.label || 'a device') : '';
  // attachedLocal: a PC terminal is attached to the app's PTY right now. This is NOT the size decision -
  // a pin can win the size while a local terminal is still attached, and then `local` (hostedSize) is
  // false even though a report-forwarding terminal is present. It is emitted on EVERY 'd' (never omitted)
  // so a client can tell "no local terminal" from "this relay is too old to say"; absence is the only
  // unknown.
  const hostedNow = hostSessions.get(name);
  const attachedLocal = !!(hostedNow && hostedNow.alive !== false
    && (((hostedNow.localViewers | 0) > 0) || !!hostedNow.owner));
  const grid = sz.grid || null;
  for (const c of st.clients.values()) {
    if (c.ws.readyState !== 1) continue;
    const mine = pinned && sz.pin.deviceId === (c.deviceId || ('sock-' + c.id));
    const mode = pinned ? 'pinned' : 'auto';
    const modeLabel = pinned ? `ðŸ“Œ ${mine ? 'this device' : pinLabel} Â· ${cols}Ã—${rows}` : `auto Â· ${cols}Ã—${rows}`;
    // tabOwned: the size is the teed PC tab's PHYSICAL screen (§7.1/§7.3). The client renders a distinct
    // label and disables pinning, because a pin would resize the tab out from under the user sitting there.
    const tabOwned = !!sz.tabOwned;
    // Committed grid ownership, relative to this viewer. `mine`/`other` is decided from the relay's own
    // pin record (muxd publishes a label, not a device id), while the geometry above is always the
    // committed one from muxd - a request that has not been acked paints nothing.
    let gridOwner = 'local', gridEpoch = 0, gridOwnerLabel = '';
    if (!grid && pinned && hostedNow) {
      // A hosted session muxd resizes directly (no tee) has no committed-grid record, so the relay's own
      // pin is the only ownership fact there is. Without it the pinning device never saw 'mine' and its
      // take spinner could not resolve (HAR-48).
      gridOwner = mine ? 'mine' : 'other';
      gridOwnerLabel = pinLabel;
    }
    if (grid) {
      gridEpoch = grid.gridEpoch | 0;
      if (grid.gridOwner === 'pin') {
        const rec = pins.get(name);
        const dev = rec ? rec.deviceId : '';
        gridOwner = dev && dev === (c.deviceId || ('sock-' + c.id)) ? 'mine' : 'other';
        gridOwnerLabel = grid.gridOwnerLabel || (rec && rec.label) || '';
      }
    }
    const gridFail = st.gridFail && Date.now() - st.gridFail.at < 15000 ? st.gridFail.text : undefined;
    sendViewer(name, st, c, 'd' + JSON.stringify({ cols, rows, mode, local: !!sz.hostedSize, tabOwned, attachedLocal, pinLabel, mine, modeLabel, me: c.id, clients, gridOwner, gridEpoch, gridOwnerLabel, ...(gridFail ? { gridFail } : {}) }));
  }
}
// A teed tab's grid is not the relay's to paint: a pin is a REQUEST to muxd, which asks the tee and
// publishes the committed geometry only after the tee's ack. Until then every viewer keeps the old grid.
// Epochs are strictly increasing per session (not re-derived from the last committed one): a timed-out
// request's late ack carries its own epoch and must be attributable to that exact request, never to a
// later device's take that happened to reuse the same number (HAR-77 review R2).
function nextGridEpoch(st, host) {
  const committed = Number(host && host.gridEpoch) || 0;
  const epoch = Math.max(committed, Number(st && st.gridEpochSeq) || 0) + 1;
  if (st) st.gridEpochSeq = epoch;
  return epoch;
}
function requestTabGrid(name, st, client, on) {
  const host = hostSessions.get(name);
  if (!st || !host || !host.owner) return false;
  // A new take/release intent supersedes any earlier take the relay already reported as failed: its
  // late commit must not be adopted over this one (HAR-77 review R1).
  st.gridFailReq = null;
  const epoch = nextGridEpoch(st, host);
  const frame = on
    ? { t: 'resize', s: name, epoch, owner: client.deviceId || ('sock-' + client.id), label: String(client.label || '').slice(0, 64),
        cols: clampTermDimension(client.vcols, st.cur ? st.cur.cols : 2, MAX_TERM_COLS),
        rows: clampTermDimension(client.vrows, st.cur ? st.cur.rows : 2, MAX_TERM_ROWS) }
    // Release carries no geometry: the tee reads the pane (contract section 4).
    : { t: 'resize', s: name, epoch, owner: 'local' };
  // The pending record means "a request is in flight", so it is written only after the frame actually
  // went out: a take that finds no socket has nothing in flight, and recording it anyway would leave a
  // marker that gates this session's viewport re-pins until a commit that is never coming. The record is
  // also dropped at every host boundary (see the reconnect hello), which is the same rule for a request
  // that was sent and then stranded by the link.
  if (!sendHost(frame)) {
    // Nothing went out, so nothing will ever ack: say so now instead of leaving the take spinning.
    // The pin record is KEPT (take-host-down contract): the device is still pinned, so its re-pin works
    // when the link returns.
    if (on) failGridTake(name, st, 'The PC link is down - the grid was not taken', false);
    return true;
  }
  st.gridFail = null;
  st.gridFailReq = null;
  st.gridReq = { epoch, cols: frame.cols | 0, rows: frame.rows | 0, owner: frame.owner, label: frame.label || '',
    gen: String(host.generationId || ''), retried: false,
    ...(MUX_INSTRUMENT ? { instrSentAt: performance.now() } : {}) };
  // Bounded wait: a tee that predates the handover (or a lost frame) never acks. The request must fail
  // visibly rather than leave the page on "taking the grid" (HAR-48).
  armGridAckTimeout(name, st, st.gridReq);
  return true;
}
const GRID_ACK_MS = Math.max(50, Number(process.env.MUX_GRID_ACK_MS) || 6000);
// Armed for the first request AND the one permitted retry, so no request can leave a take spinning.
function armGridAckTimeout(name, st, sent) {
  const timer = setTimeout(() => {
    if (st.gridReq !== sent) return;
    st.gridReq = null;
    if (sent.owner !== 'local') {
      // Remember what was asked for. The timer firing does not prove the tee refused: a slow PC link
      // or a stalled muxd loop can land the commit seconds later, and then muxd reports gridOwner
      // 'pin' at THIS epoch. Without the record the pin map has no owner for that commit and the
      // device that succeeded would see 'other' instead of 'mine' (HAR-48/HAR-77).
      st.gridFailReq = { epoch: sent.epoch, owner: sent.owner, label: sent.label || '', cols: sent.cols | 0, rows: sent.rows | 0,
        gen: sent.gen || '', at: Date.now() };
      failGridTake(name, st, 'The PC did not confirm the grid - it was not taken');
    } else recompute(name);
  }, GRID_ACK_MS);
  if (timer.unref) timer.unref();
}
// A take the relay already reported as failed, whose commit arrives late (the tee answered after the
// grid timer, or muxd's loop was stalled). The grid really is the asking device's now, so adopt the
// pin back from the failed request whose epoch the commit carries: muxd's committed grid is what
// viewers paint, and an owner the relay cannot attribute leaves the pinning device stuck at 'other'.
function reconcileLateGridCommit(name, st, epoch, cols, rows) {
  const failed = st && st.gridFailReq;
  if (!failed || Number(epoch) !== Number(failed.epoch) || failed.owner === 'local') return false;
  // Bounded: an epoch from a restarting muxd can eventually be reused, so adoption only follows the
  // failed request itself, not any later commit that happens to carry the same number.
  if (Date.now() - (failed.at || 0) > 120000) { st.gridFailReq = null; return false; }
  // A newer take/release intent already holds the pin: overwriting it would hand the grid to an
  // expired request's device (HAR-77 review R1).
  if (pins.has(name)) { st.gridFailReq = null; return false; }
  const host = hostSessions.get(name);
  // A commit with no live host record cannot be adopted; a restarted session (new generation), or an
  // epoch already past the failed request, cannot be the commit of THIS take even when the number repeats.
  if (!host
    || String(host.generationId || '') !== String(failed.gen || '')
    || (Number(host.gridEpoch) || 0) > Number(epoch)) {
    st.gridFailReq = null;
    return false;
  }
  const candidate = new Map(pins);
  candidate.set(name, {
    deviceId: failed.owner, label: failed.label || 'this device',
    cols: Number(cols) > 0 ? Number(cols) : (failed.cols | 0),
    rows: Number(rows) > 0 ? Number(rows) : (failed.rows | 0),
    at: Date.now(),
  });
  commitBestEffortPinCleanup(candidate, 'late grid commit');
  st.gridFailReq = null;
  st.gridFail = null;
  return true;
}
// A take that cannot complete: drop the pin the tee never applied and tell every viewer why.
function failGridTake(name, st, text, dropPin = true) {
  if (dropPin) {
    const candidate = new Map(pins);
    candidate.delete(name);
    commitBestEffortPinCleanup(candidate, 'grid request unacked');
  }
  st.gridFail = { text, at: Date.now() };
  recompute(name);
}
function pinToDevice(name, client, on) {
  const candidate = new Map(pins);
  const previous = pins.get(name);
  if (on) candidate.set(name, { deviceId: client.deviceId || ('sock-' + client.id), label: client.label || 'this device', cols: client.vcols, rows: client.vrows, at: Date.now() });
  else candidate.delete(name);
  try {
    savePins(candidate);
  } catch (error) {
    persistenceFailure = String(error && error.message || error);
    if (!error.committed) persistenceBlocked = persistenceFailure;
    console.error('[persistence] pin change failed: ' + persistenceFailure);
    if (!error.committed) {
      recompute(name);
      return false;
    }
  }
  const st = sessions.get(name);
  if (st) {
    const gridHost = hostSessions.get(name);
    if (gridHost && gridHost.owner) {
      // The committed geometry comes back through the session list; nothing repaints on the request.
      requestTabGrid(name, st, client, on);
    } else {
      // An explicit take is its own request to muxd even when the relay already believes that size is
      // current: st.cur is a belief, and the pin must not depend on it (HAR-48).
      if (on) st.cur = null;
      st.gridFail = null;
      st.gridFailReq = null;      // a new intent supersedes an earlier timed-out take (HAR-77 review R1)
      st.unpinnedLocalSize = !on && previous
        ? { cols: previous.cols | 0, rows: previous.rows | 0, until: Date.now() + PIN_HOST_SYNC_GRACE_MS }
        : null;
    }
  }
  recompute(name);
  return true;
}
function pinToDeviceId(name, deviceId) {   // long-press: pin to ANY listed device
  const st = sessions.get(name); if (!st) return;
  const c = [...st.clients.values()].find(x => (x.deviceId || ('sock-' + x.id)) === deviceId);
  if (c) pinToDevice(name, c, true);
}
function cycleMode(name, client) {   // the size chip / legacy 's': toggle pin-to-ME â†” auto (last-pinner-wins)
  const pin = pins.get(name);
  const mine = pin && client && pin.deviceId === (client.deviceId || ('sock-' + client.id));
  pinToDevice(name, client, !mine);
}
function applyActivity(client, o) {
  if (o && typeof o.vis === 'boolean') client.visible = o.vis;
  if (o && o.act) client.lastActive = Date.now();
}
// Fan a muxd lease notice to every viewer of a session, unmodified. Deliberately NOT routed through
// sendViewer: that path is byte-stream backpressure for terminal output, and a control frame the
// client must verify may not be coalesced, truncated, or dropped into a burst queue.
function broadcastLeaseNotice(name, raw) {
  const st = sessions.get(name);
  if (!st) return;
  for (const c of st.clients.values()) {
    if (!c || !c.ws || c.ws.readyState !== 1) continue;
    try { c.ws.send('L' + raw); } catch {}
  }
}
// Shared sizing/pin/activity message handler for BOTH paths ('i' input stays with each caller).
function handleClientMsg(name, client, s) {
  const t = s[0];
  if (t === 'v' || t === 'r') {
    try {
      const o = JSON.parse(s.slice(1));
      if (o.cols != null) client.vcols = clampTermDimension(o.cols, client.vcols, MAX_TERM_COLS);
      if (o.rows != null) client.vrows = clampTermDimension(o.rows, client.vrows, MAX_TERM_ROWS);
      applyActivity(client, o);
    } catch {}
    // The device that owns a teed tab's grid re-pins when its viewport changes (contract section 6):
    // it cannot scale, so a new viewport is a new request. Only while its pin is committed and the
    // request's own viewport differs from the committed grid.
    const st = sessions.get(name), host = hostSessions.get(name);
    if (st && host && host.owner && host.gridOwner === 'pin') {
      const rec = pins.get(name);
      const dev = client.deviceId || ('sock-' + client.id);
      const wantReq = (client.vcols !== (host.cols | 0) || client.vrows !== (host.rows | 0));
      if (process.env.MUX_GRID_DEBUG) {
        console.log(`[grid] v ${name} dev=${dev} rec=${rec && rec.deviceId} req=${st.gridReq ? st.gridReq.epoch : '-'} `
          + `v=${client.vcols}x${client.vrows} host=${host.cols | 0}x${host.rows | 0} want=${wantReq}`);
      }
      if (rec && rec.deviceId === dev && !st.gridReq && wantReq) {
        requestTabGrid(name, st, client, true);
      }
    }
    recompute(name);
    return true;
  }
  if (t === 'h') { try { applyActivity(client, JSON.parse(s.slice(1))); } catch {} return true; }
  if (s === 'R' && client.hosted) {
    // Per VIEWER, not per session: a repaint is session-wide, but a viewer that needs one must not be
    // starved for up to 10s because ANOTHER viewer spent the budget - that is the black-until-something
    // -happens symptom, and it is the damaged viewer, not the healthy one, that waits. The cost to the app
    // stays bounded without the shared budget: muxd rate-limits the actual redraw (the size wiggle or the
    // FOCUS_IN) to 1/s per session, so a burst of viewers coalesces there, not here.
    const now = Date.now();
    if (!client.lastRedrawAt || now - client.lastRedrawAt >= 10000) {
      if (sendHostInputRedraw(name)) client.lastRedrawAt = now;
    }
    return true;
  }
  if (t === 'P') { const arg = s.slice(1); if (arg && arg[0] === '#') pinToDeviceId(name, arg.slice(1)); else pinToDevice(name, client, arg !== '0'); return true; }
  if (t === 's') { cycleMode(name, client); return true; }
  return false;
}

wss.on('connection', async (ws, req) => {
  // Terminal attach is owner-only; loopback is NOT a credential. testModeLocalTrust() is the same
  // TEST_MODE+loopback exemption the HTTP gate uses and is false in any deploy — see its definition.
  // A native client presents the scoped viewer credential as an Authorization Bearer, re-verified here
  // (as /host re-checks its token); it is never a weaker viewer - it passes the same post-handshake
  // principal/lease checks below. testModeLocalTrust() and the owner cookie are unchanged, so the
  // browser path is bit-identical.
  const nativeBearer = bearerViewerToken(req);
  const nativeViewer = nativeBearer !== null && nativeViewerTokenOk(nativeBearer);
  if (!nativeViewer && !testModeLocalTrust(req) && !(await isOwner(cookieVal(req, HL_COOKIE), req))) { try { ws.close(1008, 'unauthorized'); } catch {} return; }
  try { req.socket.setNoDelay(true); } catch {}                       // low-latency keystrokes: no Nagle on the viewer link
  const u = new URL(req.url, 'http://x');
  const name = strictMuxName(u.searchParams.get('session'));
  if (!name) return ws.close();
  const vcols = clampTermDimension(u.searchParams.get('cols'), 100, MAX_TERM_COLS);
  const vrows = clampTermDimension(u.searchParams.get('rows'), 30, MAX_TERM_ROWS);
  const deviceId = (u.searchParams.get('dev') || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);   // persistent device identity for pinning
  const label = (u.searchParams.get('label') || '').replace(/[^\w .Â·/+-]/g, '').slice(0, 32) || 'device';

  // ---- PC-HOSTED attach: bridge this viewer to muxd (no tmux, no ssh â€” the session lives on the PC).
  // Unknown web tabs create an empty PC-local muxd shell. That preserves the old pleasant multiplex flow
  // while keeping ownership local to the PC instead of the VPS.
  const legacyBlocked = tmuxHas(name);
  if (legacyBlocked) {
    try { ws.close(1013, legacyDetail(name)); } catch {}
    return;
  }
  if (hostUp() && (hostSessions.has(name) || !legacyBlocked)) {
    let known = hostSessions.get(name);
    if (known && !hostProtocolOk()) {
      try { ws.close(1013, hostProtocolDetail()); } catch {}
      return;
    }
    if (known && known.alive === false) {
      try { ws.close(1013, 'Dormant mux session: relaunch it from Projects or run mux ' + name + ' locally.'); } catch {}
      return;
    }
    if (!known) {
      try { ws.close(1013, 'Mux session does not exist. Create it explicitly before attaching.'); } catch {}
      return;
    }
    const id = 'c' + (++_cid);
    const st = sessionState(name);
    // `painted` is the raw coordinate of the last byte handed to this viewer (snapshot or live), which
    // is what makes the positional cut per-viewer: a reply whose `pos` is behind it is a rewind hazard,
    // not an information gap. A fresh viewer has been handed nothing, so it starts at 0 and advances
    // only on an actual send. Crediting it with the relay's received-bytes offset made a reply that
    // covers [pos,recv) look like a rewind for a viewer that never saw those bytes - exactly the case
    // where `recv` has outrun `pos` inside an open escape sequence - and left it on the banner.
    const client = { id, ws, term: null, hosted: true, vcols, vrows, sbWait: true, wentLive: false, sbTok: ++_cid, q: [], qBytes: 0, qMark: 0, repairPending: false, painted: 0, dropUntil: null, dropTimer: null, deviceId, label, visible: true, lastActive: Date.now(), connAt: Date.now() };
    st.clients.set(id, client);
    // If THIS attach is what starts the feed for a stream owner, the tee answers the watch by pushing its
    // whole ring as a resync. Asking muxd for scrollback on the same attach sends the same history a
    // second time (and the reply is taken from a ring the resync is about to replace), which is what made
    // a new viewer's first keystroke wait behind two replays. Wait for the resync instead: it is a fresh
    // screen by construction, and the bounded State L fallback below still covers a tee that never sends.
    //
    // BUT a watch is not a promise of a snapshot. muxd re-states its interest whenever its own state was
    // reset while the tee never stopped watching, and then there is no snapshot to wait for. That is what
    // put the deployed page on the scrollback banner on 2026-11-11: a relay that assumed a snapshot was
    // always coming sat in the waiting state forever.
    //
    // So the wait is BOUNDED, and that bound is what makes it safe: a resync, a watchAck, or
    // WATCH_ACK_WAIT_MS, whichever comes first, decides. A tee that snapshots gets the fix - no scrollback
    // request at all, so the same history never crosses the wire twice. A tee that is already watching (a
    // relay restart re-states interest to an muxd whose own flag never cleared) sends nothing, so the
    // bounded wait expires and the ordinary request goes out shortly after. That is the 2026-11-11 banner
    // case, and it is precisely why this must NOT be an unbounded wait: a missing snapshot has to resolve
    // to a request, never to silence.
    //
    // The wait is armed only for a tab whose OWN TEE said it answers `watch` (row field watchAck, carried
    // from the tee's hello). That gate is load-bearing and deliberately per-session, not host-wide: an old
    // tee in the same muxd never sends the ack, and because muxd's set_watched is idempotent it will not
    // even forward a `watch` once its own flag is set - so nothing would arrive to settle the wait and that
    // tab would pay the full timeout on every attach for no gain. Per-session means the user's existing
    // tabs keep exactly their pre-watch-flip path (zero added latency) while a new tee gets the double
    // replay removed from its first attach. The ack is a latency refinement over the timer, never the
    // safety mechanism - the timer is what makes the wait bounded.
    // `teeAcksWatch` is read from the session row THIS attach is for, never from the host-wide caps: the
    // capability belongs to the owner binary, and a per-host answer would tax every old tab in the fleet.
    const teeAcksWatch = !!((hostSessions.get(name) || {}).watchAck);
    const watchFlip = syncWatch(name, st, true) && teeAcksWatch;   // §7.2 first viewer starts the feed
    // A9 stays a refusal even when a warm model could answer the attach: a warm model proves the link
    // was live at the last hello, not that it is live now, so a viewer must never be shown a frozen
    // screen it cannot type into. That refusal is the `hostUp()` gate above this branch (with the
    // missing-session and dormant checks inside it); the snapshot below is only taken on a live link.
    // Size first: the `d` frame sizes the viewer's xterm, and the snapshot is serialized at exactly
    // that grid, so the screen must be defined before the cells are written into it.
    recompute(name);
    const geom = modelGeom(st, name);
    // While a seed is parsing, the model is missing the bytes held for the viewers already waiting, so it
    // cannot answer this attach: the viewer joins that seed instead (requestSessionScrollback below) and
    // is painted from the same snapshot with the hold flushed after it.
    const warm = (geom && !st.seedHold) ? screenModel.snapshotWithReason(name, geom.cols, geom.rows)
      : { snap: null, reason: 'held' };
    const warmSnap = warm.snap;
    if (warmSnap) {
      // State S: the model already holds the whole stream; no scrollback request is sent at all.
      if (!paintSnapshot(name, st, client, warmSnap)) return;
    } else if (warm.reason === 'blank') {
      // State B: the model has parsed this session's stream from its start and the app's screen is EMPTY -
      // a tab that emits only window-title escapes (measured: tab-7a38's whole 151 KB ring, 0 newlines, 0
      // cursor addresses). Painting the "scrollback unavailable" banner here is a false accusation: nothing
      // was unavailable, the screen really is blank, and the next byte will paint. CLEAR defines the state
      // and the viewer goes live, so what the user sees is the truth.
      if (!paintBlankScreen(name, st, client)) return;
    } else if (watchFlip) {
      // State V: this attach started the feed, so a resync carrying the tee's whole ring is on its way and
      // asking for scrollback too would duplicate it. Stay in the waiting state (live bytes are buffered,
      // not appended to a stale screen) and let the resync paint: it bumps the boundary, drops this
      // viewer's buffer and requests one reply from the NEW ring, which is a truth snapshot.
      //
      // A watch is not a promise of a snapshot, though: the tee only snapshots on a REAL flip, and it says
      // so in its watchAck. Wait for that ack, and if it reports no snapshot, take the ordinary scrollback
      // path at once rather than idling into the banner.
      (st.watchWaiters || (st.watchWaiters = new Map())).set(client.id, Date.now());
      // The State L watchdog is armed when a request is actually ISSUED, not here. Arming it at attach made
      // this state self-defeating: the 400 ms ack wait spent most of the 900 ms budget, so the banner fired
      // before the request it was supposed to be a fallback for could answer (live, 2026-11-11: a healthy
      // teed tab bannered at 908 ms with a resync in flight). A resync arms it from the resync path and an
      // ask arms it from watchdogRequest below, so every path still has a defined end and each one gets the
      // full window from the moment its own question goes out.
      const ask = () => {
        if (!client.sbWait || st.clients.get(client.id) !== client) return;
        (st.watchWaiters || new Map()).delete(client.id);
        if (client.sbWait) {
          requestSessionScrollback(name, st, client);
          if (client.sbTimer) clearTimeout(client.sbTimer);
          client.sbTimer = setTimeout(() => { if (client.sbWait) paintStateL(name, st, client); }, HOST_SB_WAIT_MS);
        }
      };
      client.watchAckTimer = setTimeout(ask, WATCH_ACK_WAIT_MS);
    } else if (!requestSessionScrollback(name, st, client)) {             // one snapshot shared by every concurrent waiter
      removeViewer(name, st, client);
      try { ws.close(1013, 'PC mux host offline'); } catch {}
      return;
    } else {
      // State R pending. If neither the reply nor the seed lands, the watchdog takes this viewer to
      // State L - a banner, never a blank terminal and never a stale screen with live bytes appended.
      client.sbTimer = setTimeout(() => {
        if (!client.sbWait) return;
        paintStateL(name, st, client);
      }, HOST_SB_WAIT_MS);
    }
    // After the size frame, give a newly attached viewer the map that is already current, so widgets
    // paint now instead of waiting up to one heartbeat. Nothing held means nothing is said.
    if (st.emap && st.emap.map) { try { ws.send(elementMap.encodeViewerFrame(st.emap.map)); } catch {} }
    // A viewer that attaches mid-lease must not be told "you may type" by silence. Replay muxd's
    // last notice verbatim; if the relay has none, it says nothing rather than inventing a state.
    {
      const pending = leaseConduit.cachedNotice(name);
      if (pending) { try { ws.send('L' + pending); } catch {} }
    }
    ws.on('message', m => {
      const s = m.toString();
      if (s[0] === 'x') {
        // Instrument correlation only: consumed here, never forwarded, so the input data plane is untouched.
        // Harmless when this relay is not instrumented; it simply drops the frame.
        if (MUX_INSTRUMENT) client.pendingInstrRid = s.slice(1);
        return;
      }
      if (s[0] === 'f') {
        // Composer leaf fence: not authority by itself, just the leaf the page believes it is sending
        // into. It rides to the PC host immediately before the next input so muxd verifies at dispatch.
        try {
          const f = JSON.parse(s.slice(1));
          if (f && f.cancel === true) { client.liveChatFence = null; return; }
          if (f && typeof f.rid === 'string' && f.rid.length > 0 && f.rid.length <= 80
              && typeof f.key === 'string' && f.key.length > 0 && f.key.length <= 512
              && typeof f.leaf === 'string' && f.leaf.length > 0 && f.leaf.length <= 128) {
            client.liveChatFence = { rid: f.rid, key: f.key, leaf: f.leaf };
          }
        } catch {}
        return;
      }
      if (s[0] === 'i') {
        const receivedAt = MUX_INSTRUMENT ? performance.now() : 0;
        const rid = MUX_INSTRUMENT ? String(client.pendingInstrRid || '') : '';
        if (MUX_INSTRUMENT) client.pendingInstrRid = null;
        if (!sendHostLiveChatFence(name, client)) {
          try { ws.close(1013, 'PC mux host offline'); } catch {}
          return;
        }
        // The origin key must stay `name + ':'`: a plain-input refusal carries no intentId, so the
        // reply router looks up exactly that key. The rid is measurement-only and must not key it.
        rememberHostInputOrigin(name + ':', client.id);
        if (!sendHostInput(name, client.id, Buffer.from(s.slice(1), 'utf8'), rid)) {
          try { ws.close(1013, 'PC mux host offline'); } catch {}
          return;
        }
        if (MUX_INSTRUMENT) {
          const forwardedAt = performance.now();
          // Same relay clock. A plain deployed `i` has no join key, so transport stays byte-identical.
          client.instrInput = { rid, receivedAt, forwardedAt };
          instr({ path: 'input', rid, relayReceiveToDispatchMs: forwardedAt - receivedAt });
        }
        client.lastActive = Date.now(); return;
      }
      // 'I' signed input, 'L' signed lease op. The relay forwards the client's exact bytes: it has
      // no key to re-sign with, so any edit here would invalidate the proof rather than forge it.
      if (s[0] === 'I' || s[0] === 'L') {
        const receivedAt = MUX_INSTRUMENT ? performance.now() : 0;
        const raw = s.slice(1);
        const out = s[0] === 'I'
          ? (leaseConduit.forwardSignedInput(name, raw) || leaseConduit.forwardDeliberateSend(name, raw))
          : leaseConduit.forwardSignedLeaseOp(name, raw);
        if (!out) return;                                   // unproven frame: dropped, never repaired
        const instrumentRid = out.t === 'i' ? String(out.auth && out.auth.intentId || out.rid || '') : '';
        if (out.t === 'i') {
          const intentId = instrumentRid;
          rememberHostInputOrigin(name + ':' + intentId, client.id);
        }
        if (out.t === 'i' && !hostSupportsCap('inputDurable')) {
          const bodyB64 = out.auth && out.auth.bodyB64;
          if (!bodyB64) return;
          delete out.auth;
          out.d = bodyB64;
        }
        if (out.t === 'i' && !sendHostLiveChatFence(name, client)) {
          try { ws.close(1013, 'PC mux host offline'); } catch {}
          return;
        }
        if (!sendHost(out)) { try { ws.close(1013, 'PC mux host offline'); } catch {} return; }
        if (MUX_INSTRUMENT && out.t === 'i') {
          const forwardedAt = performance.now();
          // Per-process monotonic duration only; never subtract another host's clock.
          instr({ path: 'input', rid: instrumentRid, relayReceiveToDispatchMs: forwardedAt - receivedAt });
        }
        client.lastActive = Date.now(); return;
      }
      handleClientMsg(name, client, s);
    });
    client.ka = setInterval(() => { if (ws.readyState === 1) { try { ws.ping(); } catch {} } }, 25000);
    ws.on('close', () => { removeViewer(name, st, client); recompute(name); });
    return;
  }

  try { ws.close(1013, 'PC mux host offline'); } catch {}
});

const PORT = +process.env.PORT || 7682;
const BIND_HOST = String(process.env.MUX_BIND_HOST || '0.0.0.0').trim() || '0.0.0.0';
// Production defaults to LAN reachability for the token-gated PC host connection. Isolated fixtures
// explicitly set MUX_BIND_HOST=127.0.0.1 and assert the emitted bind address.
server.listen(PORT, BIND_HOST, () => console.log('multiplex-app on ' + BIND_HOST + ':' + PORT));

// --- ops alerts: push on degraded-health edge transitions (r.1.17) ---
// Secret (ntfy topic URL) lives in /etc/multiplex-app.env as MUX_ALERT_NTFY_URL.
// The topic IS the credential — never committed, never logged.
//
// The lane starts EITHER WAY. Gating it on the secret meant a missing key produced total silence, and
// total silence is what a healthy fleet also produces — so a dark lane read exactly like a quiet one
// and stayed dark. Without the key the notifier is the journal sink: same conditions, same dedupe, same
// edges, printed to the journal instead of pushed. Configure the key and the pushes come back; nothing
// else changes. The selected mode is logged once so the current posture is never a guess.
const opsAlertNotifier = process.env.MUX_ALERT_NTFY_URL
  ? createNotifier({ url: process.env.MUX_ALERT_NTFY_URL })
  : createJournalNotifier({ label: 'ops-alert' });
console.log('ops alerts: ' + (opsAlertNotifier.enabled
  ? 'ntfy'
  : 'journal only (MUX_ALERT_NTFY_URL unset) — alerts are logged, not pushed'));
startHealthAlerts({
  notifier: opsAlertNotifier,
  getHealth: healthSnapshot,
});

// ---- RESTART DRAIN: a deploy must be invisible, not a black hole --------------------------------
// A deploy sends SIGTERM. With no handler node dies mid-frame: every socket is reset, the browser sees
// an abnormal 1006 and walks its exponential backoff, and a live terminal looks dead for ~10s. Instead
// we drain: refuse new upgrades, flush the only in-memory-dirty durable state, close every viewer with
// 1012 "restarting" (index.html maps that to a 500ms reconnect fuse + a toast), and close the muxd host
// link LAST so the PC never learns the viewers are gone before they actually are. Everything is torn
// down so the loop empties on its own; the 5s timer is an unref'd backstop, not the expected path.
function flushDurableStateForRestart() {
  // Every acknowledged mutation already committed through durable-state.js before it was published in
  // memory — pins are the one value allowed to lag behind (coalesced by a 20s retry timer), so they are
  // the only thing a restart can actually lose.
  if (!_pinsDirty) return;
  try { savePins(new Map(pins)); }
  catch (error) { console.error('[drain] pin flush failed: ' + String(error && error.message || error)); }
}
function drainForRestart(signal) {
  if (draining) return;
  draining = true;
  setTimeout(() => process.exit(0), 5000).unref();   // unref'd: never hold the loop open just to die
  console.log(`[drain] ${signal}: refusing upgrades, closing viewers with 1012 restarting`);

  try { server.close(); } catch {}                   // stop listening; already-upgraded sockets survive
  try { server.closeIdleConnections(); } catch {}    // idle keep-alive HTTP would otherwise pin the loop
  flushDurableStateForRestart();
  clearInterval(_pinRetryTimer);
  if (_probeBootTimer) clearTimeout(_probeBootTimer);
  if (_probeTimer) clearInterval(_probeTimer);
  if (_archiveProbeBootTimer) clearTimeout(_archiveProbeBootTimer);
  if (_archiveProbeTimer) clearInterval(_archiveProbeTimer);

  const viewers = new Set(wss.clients);
  for (const st of sessions.values()) {
    if (st.sbRequestTimer) { clearTimeout(st.sbRequestTimer); st.sbRequestTimer = null; }
    for (const client of st.clients.values()) {
      if (client.ka) { clearInterval(client.ka); client.ka = null; }
      viewers.add(client.ws);
    }
  }
  for (const ws of viewers) { try { ws.close(1012, 'restarting'); } catch {} }

  const host = hostWs;
  for (const ws of wssHost.clients) if (ws !== host) { try { ws.close(1012, 'restarting'); } catch {} }
  if (host) { try { host.close(1012, 'restarting'); } catch {} }   // host link closed last, always

  // grace for those close frames to reach the wire, then force the rest down so the loop can empty
  setTimeout(() => {
    for (const ws of viewers) { try { ws.terminate(); } catch {} }
    for (const ws of wssHost.clients) { try { ws.terminate(); } catch {} }
    try { wss.close(); } catch {}
    try { wssHost.close(); } catch {}
  }, 750).unref();
}
process.on('SIGTERM', () => drainForRestart('SIGTERM'));
// Windows cannot deliver SIGTERM to a running process at all — libuv turns kill('SIGTERM') into
// TerminateProcess, so the handler above provably never runs there (even self-signalling just dies).
// Production is Linux, but the dev machine is not, and a drain nobody can test is a drain that rots.
// So: a second door, opened only under MUX_TEST_MODE and only over an IPC channel the parent had to
// create at spawn time — in a deploy there is no channel and no test mode, so it cannot be reached.
if (TEST_MODE && process.send) {
  process.on('message', m => {
    if (!m || m.t !== 'drain') return;
    try { process.channel.unref(); } catch {}   // else the IPC handle alone keeps the loop alive forever
    drainForRestart('SIGTERM');
  });
}
