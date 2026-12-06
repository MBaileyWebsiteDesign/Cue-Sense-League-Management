// Run with: node --test test/   (from the server folder).
// Everything here talks to a FAKE planner server on 127.0.0.1. Nothing reaches the real planner API,
// and the key below is made up.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

// Real sign-in and venue checks, on a throw-away data folder.
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'social-posts-'));
const { readDb, writeDb } = await import('../src/db.js');
const { createSessionToken, requireVenueManager, assertVenueAccess } = await import('../src/userAuth.js');
const { recordAudit } = await import('../src/services/auditLog.js');
const { ApiError } = await import('../src/errors.js');
const { registerSocialPostsRoutes, cleanItem, plannerConfig } = await import('../src/routes/socialPosts.js');

const KEY = 'pk_FAKE_test_key_9f8e7d6c5b4a';
const NOW = Date.parse('2026-12-06T12:00:00Z'); // UK date 2026-12-06
const BASE = '/api/venue-manager/social-posts';
const PHOTO = 'md_0123456789.jpg';

// ---------- fake planner ----------
const planner = { mode: 'ok', requests: [], server: null, url: '', bounce: { hits: 0, server: null, url: '' } };
const sampleItem = (id = 'mk_aaa111') => ({
  id, state: 'Needs your OK', tab: 'pending', ready: true, date: '2026-12-08', time: '18:00', postNow: false,
  channels: ['facebook', 'instagram'], captions: { facebook: 'Quiz night <b>Tuesday</b>', instagram: 'Quiz night Tuesday' },
  hashtags: ['quiz', 'topspin'], link: 'javascript:alert(1)', cta: 'Book', subject: '', timing: '',
  image: { url: `/marketing-media/${PHOTO}`, name: 'quiz.jpg', template: 'none', headline: '' },
  postUrl: 'https://www.facebook.com/topspin/posts/1', publish: { facebook: { status: 'posted', url: 'https://www.facebook.com/x' }, instagram: { status: 'posted', url: 'data:text/html,hi' } },
  newVersionRequested: false, changesRequested: false, declinedReason: '', deleteRequested: false, updated: '2026-12-05T10:00:00Z',
});
function plannerHandler(req, res) {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
    planner.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    const send = (status, obj, type = 'application/json') => { res.writeHead(status, { 'Content-Type': type }); res.end(typeof obj === 'string' || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj)); };
    if (req.url.startsWith('/marketing-media/')) {
      if (req.url.endsWith('md_aaaaaaaaaa.png')) { res.writeHead(302, { Location: `${planner.bounce.url}/steal` }); return res.end(); }
      if (req.url.endsWith('md_bbbbbbbbbb.png')) return send(200, '<html>not an image</html>', 'text/html');
      if (req.url.endsWith('md_cccccccccc.png')) return send(404, 'no');
      return send(200, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), 'image/jpeg');
    }
    const m = planner.mode;
    if (m === 'hang') return; // never answers
    if (m === '401') return send(401, { ok: false, error: `Missing or invalid API key ${KEY}` });
    if (m === '403') return send(403, { ok: false, error: 'The Social planner is switched off for this site' });
    if (m === '422') return send(422, { ok: false, error: 'That date has passed. Pick a new date or post it now.' });
    if (m === '429') return send(429, { ok: false, error: 'Too many requests.' });
    if (m === '500') return send(500, { ok: false, error: 'boom' });
    if (m === 'badjson') return send(200, 'not json at all');
    if (req.method === 'GET' && req.url === '/api/v1/marketing/client/planner') {
      return send(200, { ok: true, site: { id: 's1', name: 'Top Spin', company: 'x', url: 'https://x' }, counts: { pending: 1, upcoming: 0, posted: 0, closed: 0, ready: 1 }, items: [sampleItem()], limits: { facebook: 2200, instagram: 2200 } });
    }
    if (req.method === 'PATCH' && req.url.startsWith('/api/v1/marketing/client/items/')) return send(200, { ok: true, item: sampleItem(req.url.split('/').pop()) });
    if (req.method === 'POST' && req.url === '/api/v1/marketing/client/items-bulk') return send(200, { ok: true, updated: 2, skipped: ['mk_old'] });
    return send(404, { ok: false, error: 'Unknown planner endpoint.' });
  });
}
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));

// ---------- our app ----------
const env = {};
const logs = [];
const seen = []; // everything we ever sent back to a browser
let appServer; let appUrl; let tokens; const realConsole = { log: console.log, error: console.error, warn: console.warn };

before(async () => {
  for (const k of ['log', 'error', 'warn']) console[k] = (...a) => { logs.push(a.map(String).join(' ')); };
  planner.server = http.createServer(plannerHandler); planner.url = await listen(planner.server);
  planner.bounce.server = http.createServer((req, res) => { planner.bounce.hits += 1; res.end('x'); }); planner.bounce.url = await listen(planner.bounce.server);

  const db = readDb();
  const mk = (id, first, last, flags) => ({ id, firstName: first, lastName: last, email: `${id}@example.com`, status: 'active', ...flags });
  db.users.push(
    mk('u-admin', 'Ada', 'Admin', { isAdmin: true }),
    mk('u-ts', 'Terry', 'Top', { isVenueManager: true }),
    mk('u-other', 'Olive', 'Other', { isVenueManager: true }),
    mk('u-player', 'Pat', 'Player', {}),
    mk('u-bar', 'Bob', 'Bar', { isBarStaff: true, venueMemberships: [{ venueId: 'v-ts' }] }),
  );
  db.venues.push(
    { id: 'v-ts', name: 'Top Spin Pool And Sports Bar', managerUserIds: ['u-ts'] },
    { id: 'v-other', name: 'Other Venue', managerUserIds: ['u-other'] },
  );
  writeDb(db);
  tokens = Object.fromEntries(['u-admin', 'u-ts', 'u-other', 'u-player', 'u-bar'].map((id) => [id, createSessionToken(id).token]));

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { if (req.headers['x-test-bar-staff-mode']) req.barStaffMode = true; next(); });
  registerSocialPostsRoutes(app, { requireVenueManager, assertVenueAccess, readDb, writeDb, recordAudit, env, timeoutMs: 400, now: () => NOW });
  app.use((err, req, res, next) => { res.status(err instanceof ApiError ? err.status : 500).json({ error: err.message || 'Internal server error' }); }); // same as index.js
  appServer = http.createServer(app); appUrl = await listen(appServer);
});

after(() => {
  Object.assign(console, realConsole);
  for (const s of [planner.server, planner.bounce.server, appServer]) { s.closeAllConnections(); s.close(); }
});

beforeEach(() => {
  Object.assign(env, { PLANNER_API_KEY: KEY, PLANNER_BASE_URL: planner.url, PLANNER_WRITES: 'on' });
  planner.mode = 'ok'; planner.requests.length = 0; planner.bounce.hits = 0;
});

async function call(who, method, route, body, headers = {}) {
  const r = await fetch(`${appUrl}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = Buffer.from(await r.arrayBuffer());
  seen.push(raw.toString('latin1'), JSON.stringify([...r.headers]));
  let json = null;
  try { json = JSON.parse(raw.toString('utf8')); } catch { /* not json */ }
  return { status: r.status, json, raw, headers: r.headers };
}
const plannerCalls = () => planner.requests.filter((r) => !r.url.startsWith('/marketing-media/'));
const ROUTES = [
  ['GET', BASE], ['GET', `${BASE}/access`], ['GET', `${BASE}/photo/${PHOTO}`],
  ['PATCH', `${BASE}/mk_aaa111`, { action: 'confirm' }], ['POST', `${BASE}/approve-all`, { ids: ['mk_aaa111'] }],
];

// ---------- who gets in ----------
test('signed-out users are refused on every route and the planner is never called', async () => {
  for (const [m, p, b] of ROUTES) assert.equal((await call(null, m, p, b)).status, 401, `${m} ${p}`);
  assert.equal(planner.requests.length, 0);
});

test('players, Bar Staff and other venues\' managers are refused; the planner is never called', async () => {
  for (const who of ['u-player', 'u-bar', 'u-other']) {
    for (const [m, p, b] of ROUTES.filter((r) => !r[1].endsWith('/access'))) assert.equal((await call(who, m, p, b)).status, 403, `${who} ${m} ${p}`);
  }
  assert.equal(planner.requests.length, 0);
  // Another venue's manager is told the section isn't theirs, so the portal hides it.
  assert.deepEqual((await call('u-other', 'GET', `${BASE}/access`)).json, { available: false, writes: false });
  assert.equal((await call('u-player', 'GET', `${BASE}/access`)).status, 403);
});

test('a Top Spin manager and an Overall Admin get in', async () => {
  for (const who of ['u-ts', 'u-admin']) {
    assert.deepEqual((await call(who, 'GET', `${BASE}/access`)).json, { available: true, writes: true });
    assert.equal((await call(who, 'GET', BASE)).status, 200);
  }
});

test('the Bar Staff path is refused even for an admin', async () => {
  for (const [m, p, b] of ROUTES.filter((r) => !r[1].endsWith('/access'))) assert.equal((await call('u-admin', m, p, b, { 'x-test-bar-staff-mode': '1' })).status, 403);
  assert.equal(planner.requests.length, 0);
});

test('with no Top Spin venue at all the section is unavailable', async () => {
  const db = readDb(); const saved = db.venues.find((v) => v.id === 'v-ts').name;
  db.venues.find((v) => v.id === 'v-ts').name = 'Spin Top'; writeDb(db);
  try {
    assert.equal((await call('u-admin', 'GET', BASE)).status, 404);
    assert.deepEqual((await call('u-admin', 'GET', `${BASE}/access`)).json, { available: false, writes: false });
  } finally { const d2 = readDb(); d2.venues.find((v) => v.id === 'v-ts').name = saved; writeDb(d2); }
});

// ---------- secrets missing ----------
test('missing or unusable secrets hide the section without crashing', async () => {
  for (const patch of [{ PLANNER_API_KEY: '' }, { PLANNER_BASE_URL: '' }, { PLANNER_BASE_URL: 'http://planner.example.com' }, { PLANNER_BASE_URL: 'not a url' }]) {
    Object.assign(env, patch);
    assert.deepEqual((await call('u-ts', 'GET', `${BASE}/access`)).json, { available: false, writes: false });
    const list = await call('u-ts', 'GET', BASE);
    assert.equal(list.status, 404);
    assert.match(list.json.error, /isn't available right now/);
    assert.equal((await call('u-ts', 'PATCH', `${BASE}/mk_aaa111`, { action: 'confirm' })).status, 404);
    assert.equal((await call('u-ts', 'GET', `${BASE}/photo/${PHOTO}`)).status, 404);
    Object.assign(env, { PLANNER_API_KEY: KEY, PLANNER_BASE_URL: planner.url });
  }
  assert.equal(planner.requests.length, 0);
  assert.equal(plannerConfig({ PLANNER_API_KEY: 'k', PLANNER_BASE_URL: 'https://planner.example.com/' }).base, 'https://planner.example.com');
});

// ---------- writes switch ----------
test('changes are refused unless PLANNER_WRITES is exactly "on"; reading still works', async () => {
  for (const value of [undefined, '', 'ON', 'On', 'true', '1', 'yes', 'off']) {
    if (value === undefined) delete env.PLANNER_WRITES; else env.PLANNER_WRITES = value;
    planner.requests.length = 0;
    const patch = await call('u-ts', 'PATCH', `${BASE}/mk_aaa111`, { action: 'confirm' });
    const bulk = await call('u-ts', 'POST', `${BASE}/approve-all`, { ids: ['mk_aaa111'] });
    assert.equal(patch.status, 403, `PATCH with ${value}`);
    assert.equal(patch.json.code, 'view_only');
    assert.equal(bulk.status, 403, `bulk with ${value}`);
    assert.equal(planner.requests.length, 0, `planner was called with ${value}`);
    const list = await call('u-ts', 'GET', BASE);
    assert.equal(list.status, 200);
    assert.equal(list.json.writes, false);
    assert.equal((await call('u-ts', 'GET', `${BASE}/access`)).json.writes, false);
  }
  env.PLANNER_WRITES = 'on';
  assert.equal((await call('u-ts', 'PATCH', `${BASE}/mk_aaa111`, { action: 'confirm' })).status, 200);
});

// ---------- what we send ----------
test('each action sends the right request, and a forged actor or extra field is ignored', async () => {
  const forged = { actor: 'Mallory', by: 'Mallory', evil: 1 };
  const cases = [
    [{ action: 'confirm' }, { action: 'confirm' }],
    [{ action: 'confirm', now: true }, { action: 'confirm', now: true }],
    [{ action: 'edit', captions: { facebook: 'New words', instagram: 'Other words' }, hashtags: ['a', 'b'], date: '2026-12-09', time: '19:30' },
      { action: 'edit', captions: { facebook: 'New words', instagram: 'Other words' }, hashtags: ['a', 'b'], date: '2026-12-09', time: '19:30' }],
    [{ action: 'edit', date: '2026-12-06', time: '' }, { action: 'edit', date: '2026-12-06', time: null }],
    [{ action: 'regenerate', instruction: ' Shorter please ' }, { action: 'regenerate', instruction: 'Shorter please' }],
    [{ action: 'regenerate' }, { action: 'regenerate' }],
    [{ action: 'reject', reason: 'Wrong night' }, { action: 'reject', reason: 'Wrong night' }],
    [{ action: 'delete', reason: 'Event cancelled' }, { action: 'delete', reason: 'Event cancelled' }],
    [{ action: 'cancel-delete' }, { action: 'cancel-delete' }],
  ];
  for (const [sent, expected] of cases) {
    planner.requests.length = 0;
    const r = await call('u-ts', 'PATCH', `${BASE}/mk_aaa111`, { ...sent, ...forged }, { 'x-actor': 'Mallory' });
    assert.equal(r.status, 200, JSON.stringify(sent));
    const reqs = plannerCalls();
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0].method, 'PATCH');
    assert.equal(reqs[0].url, '/api/v1/marketing/client/items/mk_aaa111');
    assert.equal(reqs[0].headers.authorization, `Bearer ${KEY}`);
    assert.deepEqual(reqs[0].body, { ...expected, actor: 'Terry Top' });
    assert.equal(r.json.item.id, 'mk_aaa111');
  }
  // The admin's name is used when an admin acts.
  planner.requests.length = 0;
  await call('u-admin', 'PATCH', `${BASE}/mk_aaa111`, { action: 'confirm', actor: 'Mallory' });
  assert.equal(plannerCalls()[0].body.actor, 'Ada Admin');
});

test('bulk approve sends the ids and the signed-in name only', async () => {
  const r = await call('u-ts', 'POST', `${BASE}/approve-all`, { ids: ['mk_aaa111', 'mk_bbb222', 'mk_aaa111'], actor: 'Mallory', all: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { updated: 2, skipped: ['mk_old'] });
  const reqs = plannerCalls();
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].method, 'POST');
  assert.equal(reqs[0].url, '/api/v1/marketing/client/items-bulk');
  assert.deepEqual(reqs[0].body, { ids: ['mk_aaa111', 'mk_bbb222'], actor: 'Terry Top' });
});

test('the list asks the planner for the right thing', async () => {
  await call('u-ts', 'GET', BASE);
  const reqs = plannerCalls();
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].method, 'GET');
  assert.equal(reqs[0].url, '/api/v1/marketing/client/planner');
  assert.equal(reqs[0].headers.authorization, `Bearer ${KEY}`);
});

test('bad requests are refused here and never reach the planner', async () => {
  const bads = [
    { action: 'purge' }, { action: 'edit' }, { action: 'edit', captions: { facebook: '   ' } }, { action: 'edit', captions: { facebook: 'x'.repeat(5001) } },
    { action: 'edit', captions: 'words' }, { action: 'edit', captions: { 'Facebook!': 'x' } },
    { action: 'edit', date: '2026-12-05' }, { action: 'edit', date: '2026-02-30' }, { action: 'edit', date: 'tomorrow' },
    { action: 'edit', time: '25:00' }, { action: 'edit', time: '7pm' },
    { action: 'edit', hashtags: 'quiz' }, { action: 'edit', hashtags: ['has space'] },
    { action: 'confirm', now: 'yes' }, { action: 'reject', reason: { a: 1 } }, {}, { action: ['confirm'] },
  ];
  for (const b of bads) assert.equal((await call('u-ts', 'PATCH', `${BASE}/mk_aaa111`, b)).status, 400, JSON.stringify(b));
  for (const ids of [undefined, [], 'mk_a', [1], ['mk_a/../x'], ['mk a'], Array.from({ length: 101 }, (_, i) => `mk_${i}`)]) {
    assert.equal((await call('u-ts', 'POST', `${BASE}/approve-all`, { ids })).status, 400, JSON.stringify(ids));
  }
  assert.equal((await call('u-ts', 'PATCH', `${BASE}/${encodeURIComponent('mk_a/../../x')}`, { action: 'confirm' })).status, 400);
  assert.equal(planner.requests.length, 0);
  assert.equal((await call('u-ts', 'POST', `${BASE}/approve-all`, { ids: Array.from({ length: 100 }, (_, i) => `mk_${i}`) })).status, 200);
});

// ---------- things going wrong ----------
test('planner 401 and 403 become 502, never a sign-out; the message is ours', async () => {
  for (const mode of ['401', '403']) {
    planner.mode = mode;
    for (const [m, p, b] of [['GET', BASE], ['PATCH', `${BASE}/mk_aaa111`, { action: 'confirm' }], ['POST', `${BASE}/approve-all`, { ids: ['mk_aaa111'] }]]) {
      const r = await call('u-ts', m, p, b);
      assert.equal(r.status, 502, `${mode} ${m}`);
      assert.equal(r.json.error, "Social posts isn't available right now.");
      assert.ok(!r.raw.toString().includes('switched off'), 'planner wording must not leak');
    }
  }
});

test('planner 422 messages are passed on; 429, 500 and rubbish answers are handled', async () => {
  planner.mode = '422';
  const r = await call('u-ts', 'PATCH', `${BASE}/mk_aaa111`, { action: 'confirm' });
  assert.equal(r.status, 422);
  assert.equal(r.json.error, 'That date has passed. Pick a new date or post it now.');
  planner.mode = '429';
  assert.equal((await call('u-ts', 'GET', BASE)).status, 429);
  for (const mode of ['500', 'badjson']) { planner.mode = mode; assert.equal((await call('u-ts', 'GET', BASE)).status, 502, mode); }
});

test('a slow planner times out (504) and a change is never retried', async () => {
  planner.mode = 'hang';
  const t0 = Date.now();
  const r = await call('u-ts', 'PATCH', `${BASE}/mk_aaa111`, { action: 'confirm' });
  assert.equal(r.status, 504);
  assert.ok(Date.now() - t0 < 3000);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(plannerCalls().length, 1, 'a change must be sent once only');
  planner.requests.length = 0;
  assert.equal((await call('u-ts', 'GET', BASE)).status, 504);
  planner.mode = '500'; planner.requests.length = 0;
  assert.equal((await call('u-ts', 'PATCH', `${BASE}/mk_aaa111`, { action: 'confirm' })).status, 502);
  assert.equal(plannerCalls().length, 1, 'no retry after a 500 either');
});

test('a planner that is switched off or down is a 502, and the server carries on', async () => {
  const saved = env.PLANNER_BASE_URL;
  env.PLANNER_BASE_URL = 'http://127.0.0.1:1'; // nothing listening
  assert.equal((await call('u-ts', 'GET', BASE)).status, 502);
  env.PLANNER_BASE_URL = saved;
  assert.equal((await call('u-ts', 'GET', BASE)).status, 200);
});

// ---------- what the browser gets ----------
test('the list is shaped for the browser: photos go through us, unsafe links are dropped, the planner address stays hidden', async () => {
  const r = await call('u-ts', 'GET', BASE);
  assert.equal(r.status, 200);
  const it = r.json.items[0];
  assert.equal(it.image.photo, `/venue-manager/social-posts/photo/${PHOTO}`);
  assert.equal('url' in it.image, false);
  assert.equal(it.link, '');
  assert.equal(it.postUrl, 'https://www.facebook.com/topspin/posts/1');
  assert.equal(it.publish.facebook.url, 'https://www.facebook.com/x');
  assert.equal(it.publish.instagram.url, '');
  assert.equal(it.captions.facebook, 'Quiz night <b>Tuesday</b>'); // text is sent as text; the screen shows it as plain text
  assert.deepEqual(r.json.counts, { pending: 1, upcoming: 0, posted: 0, closed: 0, ready: 1 });
  assert.deepEqual(r.json.limits, { facebook: 2200, instagram: 2200 });
  assert.equal(r.json.writes, true);
  assert.ok(!r.raw.toString().includes(planner.url), 'planner address must not reach the browser');
  assert.equal(cleanItem({ id: 'x', image: { url: 'https://evil.example/marketing-media/../../etc.jpg' } }).image, null);
});

// ---------- photos ----------
test('bad photo names are refused before anything is fetched', async () => {
  const names = ['..%2F..%2Fapi%2Fv1%2Fmarketing%2Fclient%2Fplanner', 'md_0123456789.jpg%00', 'MD_0123456789.jpg', 'md_0123456789.JPG', 'md_012345678.jpg',
    'md_01234567890.jpg', 'md_0123456789.gif', 'md_0123456789.jpg.html', 'md_012345678g.jpg', 'x.jpg', 'md_0123456789.svg', 'md_0123456789'];
  for (const n of names) {
    const r = await call('u-ts', 'GET', `${BASE}/photo/${n}`);
    assert.ok(r.status === 400 || r.status === 404, `${n} -> ${r.status}`);
  }
  assert.equal(planner.requests.length, 0);
});

test('a good photo comes from /marketing-media/ on the planner, without the key, as an image only', async () => {
  const r = await call('u-ts', 'GET', `${BASE}/photo/${PHOTO}`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/jpeg');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.raw.length, 7);
  assert.equal(planner.requests.length, 1);
  assert.equal(planner.requests[0].url, `/marketing-media/${PHOTO}`);
  assert.equal(planner.requests[0].headers.authorization, undefined, 'the key is not needed for public photos');
});

test('photo redirects are not followed; non-images and missing photos are handled', async () => {
  const redirected = await call('u-ts', 'GET', `${BASE}/photo/md_aaaaaaaaaa.png`);
  assert.equal(redirected.status, 502);
  assert.equal(planner.bounce.hits, 0, 'the redirect target must never be contacted');
  assert.equal((await call('u-ts', 'GET', `${BASE}/photo/md_bbbbbbbbbb.png`)).status, 502);
  assert.equal((await call('u-ts', 'GET', `${BASE}/photo/md_cccccccccc.png`)).status, 404);
});

// ---------- the key stays secret ----------
test('the key never appears in a response or a log', async () => {
  planner.mode = '401'; await call('u-ts', 'GET', BASE); await call('u-ts', 'PATCH', `${BASE}/mk_aaa111`, { action: 'confirm' });
  planner.mode = '422'; await call('u-ts', 'PATCH', `${BASE}/mk_aaa111`, { action: 'confirm' });
  planner.mode = '500'; await call('u-ts', 'GET', BASE);
  planner.mode = 'ok'; await call('u-ts', 'GET', BASE); await call('u-ts', 'GET', `${BASE}/access`); await call('u-admin', 'GET', BASE);
  await call('u-ts', 'PATCH', `${BASE}/mk_aaa111`, { action: 'confirm' });
  assert.ok(seen.length > 20);
  assert.ok(!seen.some((s) => s.includes(KEY)), 'key found in a response');
  assert.ok(!seen.some((s) => s.includes('9f8e7d6c5b4a')), 'part of the key found in a response');
  assert.ok(logs.length > 0, 'expected some server log lines about refused requests');
  assert.ok(!logs.some((l) => l.includes(KEY) || l.includes('9f8e7d6c5b4a')), 'key found in a log');
});

test('a change leaves an audit entry with no post words or key in it', async () => {
  await call('u-ts', 'PATCH', `${BASE}/mk_aaa111`, { action: 'reject', reason: 'private words here' });
  const dump = JSON.stringify(readDb());
  assert.ok(dump.includes('social.reject'));
  assert.ok(!dump.includes('private words here'));
  assert.ok(!dump.includes(KEY));
});

// ---------- deployment settings ----------
test('PLANNER_WRITES is on in fly.toml (live) and nowhere in fly.staging.toml', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const live = path.join(here, '..', '..', 'fly.toml');
  const staging = path.join(here, '..', '..', 'fly.staging.toml');
  if (!existsSync(live) || !existsSync(staging)) return; // not in a full checkout
  assert.match(readFileSync(live, 'utf8'), /^\s*PLANNER_WRITES\s*=\s*['"]on['"]/m);
  assert.ok(!/PLANNER/i.test(readFileSync(staging, 'utf8')), 'staging config must not mention the planner');
  assert.ok(!/PLANNER_API_KEY\s*=|PLANNER_BASE_URL\s*=/.test(readFileSync(live, 'utf8')), 'the key and address must never be in fly.toml');
});
