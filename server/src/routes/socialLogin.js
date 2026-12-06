// Sign in with Google / Microsoft (Matt, 2026-12-06).
//
// A standard OpenID Connect "authorization code + PKCE" flow, run entirely on the server with Node's
// built-in crypto and fetch (no new dependencies):
//   GET  /api/auth/providers                   which buttons to show (only providers with keys set)
//   GET  /api/auth/social/:provider/start      redirects to Google / Microsoft
//   GET  /api/auth/social/:provider/callback   where they send the player back to
//   POST /api/auth/social/exchange             the app swaps a one-time code for the normal session token
//   POST /api/users/me/complete-profile        the "team name" step shown after a brand-new social sign-up
//
// Accounts stay in db.users (one account model for every CueSense app). A social identity is just an entry
// in user.socialIdentities = [{ provider, subject, email, linkedAt }]; the session token is the same one a
// password login gives. Matching rules (Matt's choices, 2026-12-06):
//   1. Already linked identity -> that account.
//   2. Otherwise a VERIFIED email that matches an existing account -> link it and sign in.
//   3. Otherwise create a new account (player, no roles) flagged profileIncomplete so the app asks for a team name.
// An unverified email is never used to link or create (Microsoft work/school accounts need the xms_edov claim).
//
// Settings (Fly secrets): GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET, MICROSOFT_CLIENT_ID / MICROSOFT_CLIENT_SECRET,
// optional MICROSOFT_TENANT (default 'common'; 'consumers' = personal accounts only). A provider with no keys
// is simply not offered. Redirect URI to register with each provider: <app address>/api/auth/social/<provider>/callback
import crypto from 'crypto';

export const MS_CONSUMER_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
const COOKIE = 'cs_social';
const FLOW_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 2 * 60 * 1000;
const SECRET = () => `${process.env.SESSION_SECRET || 'dev-only-secret-change-me'}:social-login`;

export function providerConfigs(env = process.env) {
  const tenant = env.MICROSOFT_TENANT || 'common';
  return {
    google: {
      id: 'google',
      label: 'Google',
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      jwksUrl: 'https://www.googleapis.com/oauth2/v3/certs',
      scope: 'openid email profile',
      extraAuthParams: { prompt: 'select_account' },
      issuerOk: (iss) => iss === 'https://accounts.google.com' || iss === 'accounts.google.com',
    },
    microsoft: {
      id: 'microsoft',
      label: 'Microsoft',
      clientId: env.MICROSOFT_CLIENT_ID,
      clientSecret: env.MICROSOFT_CLIENT_SECRET,
      authUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
      tokenUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
      jwksUrl: 'https://login.microsoftonline.com/common/discovery/v2.0/keys',
      scope: 'openid email profile',
      extraAuthParams: { prompt: 'select_account', response_mode: 'query' },
      // Multi-tenant issuer is https://login.microsoftonline.com/<tid>/v2.0 and must agree with the tid claim.
      issuerOk: (iss, claims) => !!claims.tid && iss === `https://login.microsoftonline.com/${claims.tid}/v2.0`,
    },
  };
}

const configured = (p) => !!(p && p.clientId && p.clientSecret);

// ---------- small helpers ----------
const b64urlJson = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
const sha256b64url = (s) => crypto.createHash('sha256').update(s).digest('base64url');
const sign = (s) => crypto.createHmac('sha256', SECRET()).update(s).digest('base64url');
function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Only same-site paths may be returned to (never //evil.com, never a full URL, never the login pages themselves).
export function safeReturnTo(value) {
  if (typeof value !== 'string') return '';
  const v = value.trim();
  if (!v || v.length > 300 || !v.startsWith('/') || v.startsWith('//') || v.includes('\\')) return '';
  if (/[\u0000-\u001f]/.test(v)) return '';
  if (/^\/(login|api|complete-profile)(\/|\?|#|$)/.test(v)) return '';
  return v;
}

function readCookie(req, name) {
  const raw = (req.headers && req.headers.cookie) || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

function packFlow(flow) {
  const body = Buffer.from(JSON.stringify(flow)).toString('base64url');
  return `${body}.${sign(body)}`;
}
export function unpackFlow(value, now = Date.now()) {
  if (!value || !value.includes('.')) return null;
  const [body, sig] = value.split('.');
  if (!safeEqual(sig, sign(body))) return null;
  try {
    const flow = b64urlJson(body);
    return flow && flow.exp > now ? flow : null;
  } catch { return null; }
}

// ---------- ID token verification ----------
const jwksCache = new Map(); // url -> { keys, at }
async function loadJwks(url, fetchImpl, force) {
  const hit = jwksCache.get(url);
  if (hit && !force && Date.now() - hit.at < 60 * 60 * 1000) return hit.keys;
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`jwks ${res.status}`);
  const { keys } = await res.json();
  jwksCache.set(url, { keys: keys || [], at: Date.now() });
  return keys || [];
}

// Verifies an RS256 ID token's signature against the provider's published keys, then the standard claims.
export async function verifyIdToken(idToken, provider, { nonce, fetchImpl = fetch, now = Date.now() } = {}) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new Error('malformed id_token');
  const header = b64urlJson(parts[0]);
  if (header.alg !== 'RS256' || !header.kid) throw new Error('unsupported id_token algorithm');
  let keys = await loadJwks(provider.jwksUrl, fetchImpl, false);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) { keys = await loadJwks(provider.jwksUrl, fetchImpl, true); jwk = keys.find((k) => k.kid === header.kid); }
  if (!jwk) throw new Error('unknown signing key');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('bad id_token signature');
  const claims = b64urlJson(parts[1]);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(provider.clientId)) throw new Error('id_token audience mismatch');
  if (!provider.issuerOk(claims.iss, claims)) throw new Error('id_token issuer mismatch');
  if (!claims.exp || claims.exp * 1000 < now - 60 * 1000) throw new Error('id_token expired');
  if (!claims.sub) throw new Error('id_token has no subject');
  if (nonce && !safeEqual(claims.nonce || '', nonce)) throw new Error('id_token nonce mismatch');
  return claims;
}

// ---------- claims -> who is this person ----------
const truthy = (v) => v === true || v === 'true' || v === 1 || v === '1';
const looksLikeEmail = (s) => typeof s === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim());

export function identityFromClaims(providerId, claims) {
  let email = '';
  let emailVerified = false;
  if (providerId === 'google') {
    email = looksLikeEmail(claims.email) ? claims.email.trim() : '';
    emailVerified = truthy(claims.email_verified);
  } else {
    // Microsoft does not send email_verified. Personal Microsoft accounts verify their address; for work/school
    // accounts the address is only trustworthy when the app registration adds the optional xms_edov claim.
    const raw = looksLikeEmail(claims.email) ? claims.email : (looksLikeEmail(claims.preferred_username) ? claims.preferred_username : '');
    email = raw.trim();
    emailVerified = !!email && (claims.tid === MS_CONSUMER_TENANT || truthy(claims.xms_edov));
  }
  let firstName = String(claims.given_name || '').trim();
  let lastName = String(claims.family_name || '').trim();
  if (!firstName) {
    const full = String(claims.name || '').trim().replace(/\s+/g, ' ');
    const sp = full.indexOf(' ');
    firstName = sp > 0 ? full.slice(0, sp) : full;
    if (!lastName && sp > 0) lastName = full.slice(sp + 1);
  }
  if (!firstName && email) firstName = email.split('@')[0];
  return { provider: providerId, subject: String(claims.sub), email, emailVerified, firstName, lastName };
}

// ---------- routes ----------
export function registerSocialLoginRoutes(app, deps) {
  const {
    asyncRoute, ApiError, readDb, writeDb, requireAuth, createUserAccount, hashPassword, createSessionToken, publicUser,
    recordAudit, userDisplayName, applyProfileFields, baseUrlFor, env = process.env, fetchImpl = fetch,
  } = deps;
  const providers = () => providerConfigs(env);
  const codes = new Map(); // one-time code -> { userId, returnTo, isNew, at }
  const hits = new Map();  // ip -> [timestamps]

  const limited = (req) => {
    const ip = (req.headers && req.headers['fly-client-ip']) || req.ip || 'x';
    const now = Date.now();
    const list = (hits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
    list.push(now); hits.set(ip, list);
    if (hits.size > 5000) hits.clear();
    return list.length > 60;
  };
  const isLocal = (req) => /^(localhost|127\.|\[::1\])/.test((req.get && req.get('host')) || '');
  const redirectUri = (req, id) => `${baseUrlFor(req)}/api/auth/social/${id}/callback`;
  const fail = (res, code) => res.redirect(302, `/login?social_error=${encodeURIComponent(code)}`);
  const clearCookie = (res) => res.setHeader('Set-Cookie', `${COOKIE}=; Path=/api/auth/social; HttpOnly; SameSite=Lax; Max-Age=0`);

  app.get('/api/auth/providers', asyncRoute((req, res) => {
    res.json({ providers: Object.values(providers()).filter(configured).map((p) => ({ id: p.id, label: p.label })) });
  }));

  app.get('/api/auth/social/:provider/start', asyncRoute((req, res) => {
    const p = providers()[req.params.provider];
    if (!configured(p)) return fail(res, 'not_configured');
    if (limited(req)) return fail(res, 'failed');
    const flow = {
      p: p.id,
      state: crypto.randomBytes(16).toString('base64url'),
      nonce: crypto.randomBytes(16).toString('base64url'),
      verifier: crypto.randomBytes(32).toString('base64url'),
      returnTo: safeReturnTo(req.query.returnTo),
      exp: Date.now() + FLOW_TTL_MS,
    };
    const params = new URLSearchParams({
      client_id: p.clientId,
      redirect_uri: redirectUri(req, p.id),
      response_type: 'code',
      scope: p.scope,
      state: flow.state,
      nonce: flow.nonce,
      code_challenge: sha256b64url(flow.verifier),
      code_challenge_method: 'S256',
      ...p.extraAuthParams,
    });
    res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(packFlow(flow))}; Path=/api/auth/social; HttpOnly; SameSite=Lax; Max-Age=${FLOW_TTL_MS / 1000}${isLocal(req) ? '' : '; Secure'}`);
    res.redirect(302, `${p.authUrl}?${params}`);
  }));

  app.get('/api/auth/social/:provider/callback', async (req, res, next) => {
    try {
      const p = providers()[req.params.provider];
      if (!configured(p)) return fail(res, 'not_configured');
      if (limited(req)) return fail(res, 'failed');
      const flow = unpackFlow(readCookie(req, COOKIE));
      clearCookie(res);
      if (req.query.error) return fail(res, req.query.error === 'access_denied' ? 'cancelled' : 'failed');
      if (!flow || flow.p !== p.id || !req.query.state || !safeEqual(req.query.state, flow.state) || !req.query.code) return fail(res, 'expired');

      let claims;
      try {
        const tokenRes = await fetchImpl(p.tokenUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code: String(req.query.code),
            redirect_uri: redirectUri(req, p.id),
            client_id: p.clientId,
            client_secret: p.clientSecret,
            code_verifier: flow.verifier,
          }).toString(),
        });
        const tokens = await tokenRes.json().catch(() => ({}));
        if (!tokenRes.ok || !tokens.id_token) throw new Error(tokens.error_description || tokens.error || `token endpoint ${tokenRes.status}`);
        claims = await verifyIdToken(tokens.id_token, p, { nonce: flow.nonce, fetchImpl });
      } catch (err) {
        console.error(`[social-login] ${p.id} sign-in failed:`, err.message);
        return fail(res, 'failed');
      }

      const who = identityFromClaims(p.id, claims);
      const db = readDb();
      let user = db.users.find((u) => Array.isArray(u.socialIdentities) && u.socialIdentities.some((i) => i.provider === who.provider && i.subject === who.subject));
      let isNew = false;
      if (!user) {
        if (!who.email) return fail(res, 'no_email');
        if (!who.emailVerified) return fail(res, 'unverified');
        const lower = who.email.toLowerCase();
        user = db.users.find((u) => String(u.email || '').toLowerCase() === lower);
        if (user) {
          if (user.status === 'suspended') return fail(res, 'suspended');
          if (!Array.isArray(user.socialIdentities)) user.socialIdentities = [];
          user.socialIdentities.push({ provider: who.provider, subject: who.subject, email: who.email, linkedAt: new Date().toISOString() });
          recordAudit(db, { actor: userDisplayName(user), action: 'user.socialLinked', targetType: 'user', targetId: user.id, details: `${userDisplayName(user)} signed in with ${p.label} and it was linked to their existing account (matching verified email)` });
        } else {
          isNew = true;
          user = createUserAccount(db, {
            firstName: who.firstName, lastName: who.lastName, email: who.email,
            // Nobody knows this password; "Forgot your password?" lets them set one if they ever want it.
            passwordHash: hashPassword(crypto.randomBytes(32).toString('hex')),
            phone: '', teamName: '', classification: null, isAdmin: false, isCaptain: false, venueId: null,
          });
          user.socialIdentities = [{ provider: who.provider, subject: who.subject, email: who.email, linkedAt: new Date().toISOString() }];
          user.profileIncomplete = true;
          recordAudit(db, { actor: userDisplayName(user), action: 'user.socialSignup', targetType: 'user', targetId: user.id, details: `${userDisplayName(user)} created an account with ${p.label}` });
        }
        writeDb(db);
      }
      if (user.status === 'suspended') return fail(res, 'suspended');

      const now = Date.now();
      for (const [k, v] of codes) if (now - v.at > CODE_TTL_MS) codes.delete(k);
      const code = crypto.randomBytes(24).toString('base64url');
      codes.set(code, { userId: user.id, returnTo: flow.returnTo || '', isNew, at: now });
      res.redirect(302, `/login/social?code=${encodeURIComponent(code)}`);
    } catch (err) { next(err); }
  });

  app.post('/api/auth/social/exchange', asyncRoute((req, res) => {
    if (limited(req)) throw new ApiError(429, 'Too many attempts - please wait a few minutes');
    const code = req.body && req.body.code;
    const entry = typeof code === 'string' ? codes.get(code) : null;
    if (!entry) throw new ApiError(400, 'This sign-in link has expired - please try again');
    codes.delete(code);
    if (Date.now() - entry.at > CODE_TTL_MS) throw new ApiError(400, 'This sign-in link has expired - please try again');
    const db = readDb();
    const user = db.users.find((u) => u.id === entry.userId);
    if (!user) throw new ApiError(400, 'This sign-in link has expired - please try again');
    if (user.status === 'suspended') throw new ApiError(403, 'This account has been suspended');
    const { token, expiresAt } = createSessionToken(user.id);
    res.json({ token, expiresAt, user: publicUser(user), returnTo: entry.returnTo, isNew: entry.isNew });
  }));

  // Step shown once after a brand-new social sign-up. Everything is optional ("Skip" sends nothing).
  app.post('/api/users/me/complete-profile', requireAuth, asyncRoute((req, res) => {
    const body = req.body || {};
    const fields = {};
    for (const k of ['firstName', 'lastName', 'teamName']) {
      if (typeof body[k] === 'string' && body[k].trim()) fields[k] = body[k].trim();
    }
    if (body.classification) fields.classification = body.classification;
    const db = readDb();
    const user = db.users.find((u) => u.id === req.auth.userId);
    if (!user) throw new ApiError(404, 'Account not found');
    applyProfileFields(db, user, fields);
    user.profileIncomplete = false;
    writeDb(db);
    res.json(publicUser(user));
  }));
}
