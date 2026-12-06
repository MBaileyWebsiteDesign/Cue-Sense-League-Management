// Run with: node --test test/   (from the server folder).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import {
  registerSocialLoginRoutes, safeReturnTo, identityFromClaims, verifyIdToken, providerConfigs, unpackFlow, MS_CONSUMER_TENANT,
} from '../src/routes/socialLogin.js';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function makeToken(claims, { kid = 'k1', key = privateKey } = {}) {
  const head = `${b64({ alg: 'RS256', kid, typ: 'JWT' })}.${b64(claims)}`;
  return `${head}.${crypto.sign('RSA-SHA256', Buffer.from(head), key).toString('base64url')}`;
}
const ENV = { GOOGLE_CLIENT_ID: 'gid', GOOGLE_CLIENT_SECRET: 'gsec', MICROSOFT_CLIENT_ID: 'mid', MICROSOFT_CLIENT_SECRET: 'msec' };
const google = providerConfigs(ENV).google;
const now = Math.floor(Date.now() / 1000);

test('only providers with both keys are offered', () => {
  const h = harness({ env: { GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y' } });
  assert.deepEqual(h.call('GET /api/auth/providers').out.providers, [{ id: 'google', label: 'Google' }]);
  const none = harness({ env: {} });
  assert.deepEqual(none.call('GET /api/auth/providers').out.providers, []);
  assert.equal(none.call('GET /api/auth/social/:provider/start', { params: { provider: 'google' } }).redirectTo, '/login?social_error=not_configured');
});

test('returnTo only allows same-site paths', () => {
  assert.equal(safeReturnTo('/checkin/abc'), '/checkin/abc');
  assert.equal(safeReturnTo('/divisions/1?tab=2'), '/divisions/1?tab=2');
  for (const bad of ['//evil.com', 'https://evil.com', '/\\evil.com', 'javascript:alert(1)', '/login', '/api/auth/x', '', null, undefined, 5]) assert.equal(safeReturnTo(bad), '');
});

test('identity: Google needs email_verified; Microsoft only trusts personal accounts or xms_edov', () => {
  assert.equal(identityFromClaims('google', { sub: '1', email: 'a@b.co', email_verified: true, given_name: 'Ann', family_name: 'Lee' }).emailVerified, true);
  assert.equal(identityFromClaims('google', { sub: '1', email: 'a@b.co', email_verified: false }).emailVerified, false);
  const personal = identityFromClaims('microsoft', { sub: '2', preferred_username: 'p@live.com', name: 'Pat Q Smith', tid: MS_CONSUMER_TENANT });
  assert.deepEqual([personal.emailVerified, personal.firstName, personal.lastName], [true, 'Pat', 'Q Smith']);
  assert.equal(identityFromClaims('microsoft', { sub: '3', email: 'w@corp.com', tid: 'some-tenant' }).emailVerified, false);
  assert.equal(identityFromClaims('microsoft', { sub: '3', email: 'w@corp.com', tid: 'some-tenant', xms_edov: true }).emailVerified, true);
  assert.equal(identityFromClaims('microsoft', { sub: '4', tid: MS_CONSUMER_TENANT }).email, '');
  assert.equal(identityFromClaims('google', { sub: '5', email: 'solo@x.co', email_verified: true }).firstName, 'solo');
});

test('id token: good token passes; wrong signature, audience, issuer, nonce, expiry are refused', async () => {
  const fetchImpl = async () => ({ ok: true, json: async () => ({ keys: [jwk] }) });
  const base = { iss: 'https://accounts.google.com', aud: 'gid', sub: '1', exp: now + 600, nonce: 'n1' };
  const ok = await verifyIdToken(makeToken(base), google, { nonce: 'n1', fetchImpl });
  assert.equal(ok.sub, '1');
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  await assert.rejects(verifyIdToken(makeToken(base, { key: other }), google, { nonce: 'n1', fetchImpl }), /signature/);
  await assert.rejects(verifyIdToken(makeToken({ ...base, aud: 'someone-else' }), google, { nonce: 'n1', fetchImpl }), /audience/);
  await assert.rejects(verifyIdToken(makeToken({ ...base, iss: 'https://evil.example' }), google, { nonce: 'n1', fetchImpl }), /issuer/);
  await assert.rejects(verifyIdToken(makeToken(base), google, { nonce: 'other', fetchImpl }), /nonce/);
  await assert.rejects(verifyIdToken(makeToken({ ...base, exp: now - 3600 }), google, { nonce: 'n1', fetchImpl }), /expired/);
  await assert.rejects(verifyIdToken(makeToken(base, { kid: 'nope' }), google, { nonce: 'n1', fetchImpl }), /unknown signing key/);
  const alg = `${b64({ alg: 'none', kid: 'k1' })}.${b64(base)}.`;
  await assert.rejects(verifyIdToken(alg, google, { nonce: 'n1', fetchImpl }), /algorithm/);
});

// ---------- full flow against a fake provider ----------
function harness({ env = ENV, users = [], claims = null } = {}) {
  const handlers = {};
  const reg = (m) => (p, ...fns) => { handlers[`${m} ${p}`] = fns[fns.length - 1]; };
  const db = { users, players: [], audit: [] };
  let n = 0;
  const fetchImpl = async (url, opts) => {
    if (String(url).includes('certs') || String(url).includes('keys')) return { ok: true, json: async () => ({ keys: [jwk] }) };
    const form = new URLSearchParams(opts.body);
    fetchImpl.lastForm = form;
    if (!claims) return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) };
    const c = typeof claims === 'function' ? claims(form) : claims;
    return { ok: true, status: 200, json: async () => ({ id_token: makeToken({ exp: now + 600, ...c, nonce: fetchImpl.nonce }) }) };
  };
  class ApiError extends Error { constructor(s, m) { super(m); this.status = s; } }
  registerSocialLoginRoutes({ get: reg('GET'), post: reg('POST') }, {
    asyncRoute: (fn) => (req, res, next) => { try { fn(req, res); } catch (e) { next(e); } },
    ApiError, env, fetchImpl,
    readDb: () => db, writeDb: () => {},
    requireAuth: () => {},
    createUserAccount: (d, f) => { const u = { id: `u${++n}`, status: 'active', ...f }; d.users.push(u); return u; },
    hashPassword: (p) => `hash:${p.length}`,
    createSessionToken: (id) => ({ token: `tok-${id}`, expiresAt: 123 }),
    publicUser: (u) => { const { passwordHash, socialIdentities, ...r } = u; return r; },
    recordAudit: (d, e) => d.audit.push(e),
    userDisplayName: (u) => `${u.firstName} ${u.lastName}`.trim(),
    applyProfileFields: (d, u, f) => Object.assign(u, f),
    baseUrlFor: () => 'https://app.test',
  });
  const call = (key, req = {}) => {
    const r = { redirectTo: null, headers: {}, out: undefined, error: undefined, status: 200 };
    const res = { setHeader: (k, v) => { r.headers[k] = v; }, redirect: (c, u) => { r.redirectTo = u; }, status(s) { r.status = s; return this; }, json(b) { r.out = b; } };
    const fnReturn = handlers[key]({ query: {}, params: {}, body: {}, headers: {}, ip: '1.1.1.1', get: () => 'app.test', auth: { userId: 'u1' }, ...req }, res, (e) => { r.error = e; });
    r.done = Promise.resolve(fnReturn);
    return r;
  };
  // Runs start -> provider -> callback and resolves with the callback result.
  const signIn = async (provider = 'google', returnTo = '') => {
    const s = call('GET /api/auth/social/:provider/start', { params: { provider }, query: { returnTo } });
    const authUrl = new URL(s.redirectTo);
    const cookie = decodeURIComponent(/cs_social=([^;]+)/.exec(s.headers['Set-Cookie'])[1]);
    fetchImpl.nonce = authUrl.searchParams.get('nonce');
    const cb = call('GET /api/auth/social/:provider/callback', { params: { provider }, query: { code: 'abc', state: authUrl.searchParams.get('state') }, headers: { cookie: `cs_social=${encodeURIComponent(cookie)}` } });
    await cb.done;
    return { s, authUrl, cb, cookie };
  };
  const exchange = (code) => call('POST /api/auth/social/exchange', { body: { code } });
  const codeOf = (cb) => new URL(cb.redirectTo, 'https://app.test').searchParams.get('code');
  return { db, call, signIn, exchange, codeOf, fetchImpl };
}
const G = (extra = {}) => ({ iss: 'https://accounts.google.com', aud: 'gid', sub: 'g-1', email: 'new@x.co', email_verified: true, given_name: 'Nia', family_name: 'North', ...extra });

test('start sends PKCE + state + nonce, a Secure HttpOnly cookie, and the right redirect address', async () => {
  const h = harness({ claims: G() });
  const { s, authUrl } = await h.signIn();
  assert.equal(authUrl.origin + authUrl.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(authUrl.searchParams.get('redirect_uri'), 'https://app.test/api/auth/social/google/callback');
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(authUrl.searchParams.get('state') && authUrl.searchParams.get('nonce'));
  assert.match(s.headers['Set-Cookie'], /HttpOnly/);
  assert.match(s.headers['Set-Cookie'], /Secure/);
  assert.match(s.headers['Set-Cookie'], /SameSite=Lax/);
});

test('the token request carries the PKCE verifier that matches the challenge', async () => {
  const h = harness({ claims: G() });
  const { authUrl } = await h.signIn();
  const verifier = h.fetchImpl.lastForm.get('code_verifier');
  assert.equal(crypto.createHash('sha256').update(verifier).digest('base64url'), authUrl.searchParams.get('code_challenge'));
  assert.equal(h.fetchImpl.lastForm.get('client_secret'), 'gsec');
});

test('a brand-new person gets an account flagged for the team-name step; the one-time code works once', async () => {
  const h = harness({ claims: G() });
  const { cb } = await h.signIn('google', '/checkin/abc');
  assert.match(cb.redirectTo, /^\/login\/social\?code=/);
  const code = h.codeOf(cb);
  assert.equal(h.db.users.length, 1);
  const u = h.db.users[0];
  assert.deepEqual([u.email, u.firstName, u.lastName, u.isAdmin, u.profileIncomplete], ['new@x.co', 'Nia', 'North', false, true]);
  assert.deepEqual(u.socialIdentities.map((i) => [i.provider, i.subject]), [['google', 'g-1']]);
  assert.ok(h.db.audit.some((a) => a.action === 'user.socialSignup'));
  const ex = h.exchange(code);
  assert.equal(ex.out.token, `tok-${u.id}`);
  assert.equal(ex.out.returnTo, '/checkin/abc');
  assert.equal(ex.out.isNew, true);
  assert.equal(ex.out.user.socialIdentities, undefined);
  assert.equal(h.exchange(code).error.status, 400, 'a code cannot be used twice');
});

test('a verified email matching an existing account links to it and keeps its roles', async () => {
  const existing = { id: 'old', firstName: 'Ola', lastName: 'Old', email: 'New@X.co', status: 'active', isAdmin: true };
  const h = harness({ users: [existing], claims: G() });
  const { cb } = await h.signIn();
  assert.equal(h.db.users.length, 1, 'no second account');
  assert.equal(existing.socialIdentities[0].subject, 'g-1');
  assert.equal(existing.profileIncomplete, undefined);
  assert.ok(h.db.audit.some((a) => a.action === 'user.socialLinked'));
  const ex = h.exchange(h.codeOf(cb));
  assert.equal(ex.out.token, 'tok-old');
  assert.equal(ex.out.isNew, false);
});

test('next time the linked identity is enough, even if the email on the account has changed', async () => {
  const existing = { id: 'old', firstName: 'O', lastName: 'O', email: 'changed@x.co', status: 'active', socialIdentities: [{ provider: 'google', subject: 'g-1', email: 'new@x.co' }] };
  const h = harness({ users: [existing], claims: G() });
  const { cb } = await h.signIn();
  assert.equal(h.db.users.length, 1);
  assert.equal(h.exchange(h.codeOf(cb)).out.token, 'tok-old');
});

test('an unverified email never links or creates', async () => {
  const existing = { id: 'old', firstName: 'O', lastName: 'O', email: 'new@x.co', status: 'active' };
  const h = harness({ users: [existing], claims: G({ email_verified: false }) });
  const { cb } = await h.signIn();
  assert.equal(cb.redirectTo, '/login?social_error=unverified');
  assert.equal(existing.socialIdentities, undefined);
  const w = harness({ claims: { iss: 'https://login.microsoftonline.com/corp/v2.0', tid: 'corp', aud: 'mid', sub: 'm1', email: 'w@corp.com' } });
  assert.equal((await w.signIn('microsoft')).cb.redirectTo, '/login?social_error=unverified');
  assert.equal(w.db.users.length, 0);
});

test('Microsoft personal account signs in and creates an account', async () => {
  const h = harness({ claims: { iss: `https://login.microsoftonline.com/${MS_CONSUMER_TENANT}/v2.0`, tid: MS_CONSUMER_TENANT, aud: 'mid', sub: 'm1', preferred_username: 'pat@outlook.com', name: 'Pat Smith' } });
  const { authUrl, cb } = await h.signIn('microsoft');
  assert.match(authUrl.href, /login\.microsoftonline\.com\/common\/oauth2\/v2\.0\/authorize/);
  assert.match(cb.redirectTo, /^\/login\/social\?code=/);
  assert.deepEqual([h.db.users[0].email, h.db.users[0].firstName, h.db.users[0].lastName], ['pat@outlook.com', 'Pat', 'Smith']);
});

test('suspended accounts are refused (linked or matched by email)', async () => {
  const byEmail = { id: 's', firstName: 'S', lastName: 'S', email: 'new@x.co', status: 'suspended' };
  const h = harness({ users: [byEmail], claims: G() });
  assert.equal((await h.signIn()).cb.redirectTo, '/login?social_error=suspended');
  assert.equal(byEmail.socialIdentities, undefined);
  const linked = { id: 's2', firstName: 'S', lastName: 'S', email: 'z@x.co', status: 'suspended', socialIdentities: [{ provider: 'google', subject: 'g-1' }] };
  const h2 = harness({ users: [linked], claims: G() });
  assert.equal((await h2.signIn()).cb.redirectTo, '/login?social_error=suspended');
});

test('tampered cookie, wrong state, cancelled consent and a provider error are all refused cleanly', async () => {
  const h = harness({ claims: G() });
  const s = h.call('GET /api/auth/social/:provider/start', { params: { provider: 'google' } });
  const authUrl = new URL(s.redirectTo);
  const cookie = decodeURIComponent(/cs_social=([^;]+)/.exec(s.headers['Set-Cookie'])[1]);
  const run = async (query, cookieVal = cookie) => { const r = h.call('GET /api/auth/social/:provider/callback', { params: { provider: 'google' }, query, headers: { cookie: `cs_social=${encodeURIComponent(cookieVal)}` } }); await r.done; return r.redirectTo; };
  const state = authUrl.searchParams.get('state');
  assert.equal(await run({ code: 'c', state: 'wrong' }), '/login?social_error=expired');
  assert.equal(await run({ code: 'c', state }, cookie.slice(0, -3) + 'abc'), '/login?social_error=expired');
  assert.equal(await run({ error: 'access_denied', state }), '/login?social_error=cancelled');
  assert.equal(await run({ error: 'server_error', state }), '/login?social_error=failed');
  const noCookie = h.call('GET /api/auth/social/:provider/callback', { params: { provider: 'google' }, query: { code: 'c', state } });
  await noCookie.done;
  assert.equal(noCookie.redirectTo, '/login?social_error=expired');
  assert.equal(h.db.users.length, 0);
});

test('a cookie started for Google cannot be replayed on the Microsoft callback', async () => {
  const h = harness({ claims: G() });
  const s = h.call('GET /api/auth/social/:provider/start', { params: { provider: 'google' } });
  const cookie = decodeURIComponent(/cs_social=([^;]+)/.exec(s.headers['Set-Cookie'])[1]);
  const flow = unpackFlow(cookie);
  const r = h.call('GET /api/auth/social/:provider/callback', { params: { provider: 'microsoft' }, query: { code: 'c', state: flow.state }, headers: { cookie: `cs_social=${encodeURIComponent(cookie)}` } });
  await r.done;
  assert.equal(r.redirectTo, '/login?social_error=expired');
});

test('a failed token exchange shows a friendly failure and creates nothing', async () => {
  const h = harness({ claims: null });
  const { cb } = await h.signIn();
  assert.equal(cb.redirectTo, '/login?social_error=failed');
  assert.equal(h.db.users.length, 0);
});

test('complete-profile saves the team name and clears the flag; skipping just clears it', () => {
  const u = { id: 'u1', firstName: 'Nia', lastName: 'North', profileIncomplete: true };
  const h = harness({ users: [u] });
  const r = h.call('POST /api/users/me/complete-profile', { body: { teamName: ' The Rack Pack ', classification: 'B' } });
  assert.deepEqual([u.teamName, u.classification, u.profileIncomplete], ['The Rack Pack', 'B', false]);
  assert.equal(r.out.profileIncomplete, false);
  const u2 = { id: 'u1', firstName: 'A', lastName: 'B', profileIncomplete: true };
  const h2 = harness({ users: [u2] });
  h2.call('POST /api/users/me/complete-profile', { body: {} });
  assert.equal(u2.profileIncomplete, false);
  assert.equal(u2.teamName, undefined);
});
