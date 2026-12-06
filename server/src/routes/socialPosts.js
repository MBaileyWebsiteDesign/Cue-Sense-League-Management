// Social posts (Matt, 2026-12-06). Top Spin's Venue Managers review and approve their
// social media posts here. The posts live in the MBailey Website Design admin centre; this
// file is the only thing that talks to its planner API.
//
//   GET    /api/venue-manager/social-posts/access        { available, writes }
//   GET    /api/venue-manager/social-posts               the posts, in the portal's four groups
//   PATCH  /api/venue-manager/social-posts/:id           one action: confirm, edit, regenerate,
//                                                        reject, delete or cancel-delete
//   POST   /api/venue-manager/social-posts/approve-all   { ids } ("All N look good")
//   GET    /api/venue-manager/social-posts/photo/:file   a post's photo, fetched by this server
//
// Safety rules (see the tests in test/socialPosts.test.js):
// - The key (PLANNER_API_KEY) and address (PLANNER_BASE_URL) are only ever read here, on the
//   server. The key is never logged, returned, or sent to the browser.
// - The key covers Top Spin only, so EVERY request checks the user is signed in and manages a
//   venue whose name starts "Top Spin" (an Overall Admin also passes). Top Spin is matched by
//   name, the same way wixSiteIdForVenue / topSpinVenueForTagToken do in index.js.
// - Staging uses real posts. Every change is refused unless PLANNER_WRITES is exactly "on"
//   (set in fly.toml for the live app only, never fly.staging.toml).
// - "actor" is always the signed-in user's name. Nothing from the browser is used for it.
// - Changes are never retried. Reads and changes time out after about 10 seconds.
// - These routes are deliberately NOT in BAR_STAFF_ROUTES (index.js), so Bar Staff can't reach them.
import { ApiError } from '../errors.js';

export const TOP_SPIN_NAME = /^\s*top\s*spin\b/i;
export const PHOTO_NAME = /^md_[a-f0-9]{10}\.(jpg|png|webp)$/;
export const UNAVAILABLE = "Social posts isn't available right now.";
export const PHOTO_ROUTE = '/venue-manager/social-posts/photo/';

const BASE = '/api/venue-manager/social-posts';
const TIMEOUT_MS = 10000;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CHANNEL_RE = /^[a-z0-9_]{1,30}$/;
const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const TABS = ['pending', 'upcoming', 'posted', 'closed'];
export const ACTIONS = ['confirm', 'edit', 'regenerate', 'reject', 'delete', 'cancel-delete'];

export class SocialError extends ApiError {
  constructor(status, message, code) {
    super(status, message);
    this.code = code;
  }
}

const bad = (message) => new SocialError(400, message, 'bad_request');

// ---------- configuration (read on every request, so a missing secret never crashes) ----------
export function plannerConfig(env) {
  const key = String((env && env.PLANNER_API_KEY) || '').trim();
  const raw = String((env && env.PLANNER_BASE_URL) || '').trim();
  if (!key || !raw) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null;
  url.hash = '';
  url.search = '';
  return { key, base: url.toString().replace(/\/+$/, ''), writes: env.PLANNER_WRITES === 'on' };
}

// ---------- talking to the planner ----------
async function readBody(res, max) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) throw new SocialError(502, UNAVAILABLE, 'unavailable');
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > max) throw new SocialError(502, UNAVAILABLE, 'unavailable');
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) { try { await reader.cancel(); } catch { /* ignore */ } throw new SocialError(502, UNAVAILABLE, 'unavailable'); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

// One request, never followed through a redirect, never retried. The timeout covers the body too.
async function callUpstream(ctx, { url, method = 'GET', headers = {}, body, maxBytes }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ctx.timeoutMs);
  try {
    const res = await ctx.fetch(url, { method, headers, body, redirect: 'manual', signal: ctrl.signal });
    const buf = await readBody(res, maxBytes);
    return { status: res.status, type: res.headers.get('content-type') || '', buf };
  } catch (err) {
    if (err instanceof SocialError) throw err;
    if (err && err.name === 'AbortError') throw new SocialError(504, 'Social posts took too long to answer. Please try again.', 'timeout');
    throw new SocialError(502, UNAVAILABLE, 'unavailable');
  } finally {
    clearTimeout(timer);
  }
}

async function plannerJson(ctx, method, path, payload) {
  const r = await callUpstream(ctx, {
    url: ctx.cfg.base + path,
    method,
    headers: {
      Authorization: `Bearer ${ctx.cfg.key}`,
      Accept: 'application/json',
      ...(payload ? { 'Content-Type': 'application/json' } : {}),
    },
    body: payload ? JSON.stringify(payload) : undefined,
    maxBytes: MAX_JSON_BYTES,
  });
  let data = null;
  try { data = JSON.parse(r.buf.toString('utf8')); } catch { /* not JSON */ }
  if (r.status >= 200 && r.status < 300 && data && data.ok !== false) return data;
  // The planner refusing our key must NOT come back as a 401/403, or the browser could treat it as
  // "you are signed out of Cue Sense". It is our problem, not the user's: 502.
  if (r.status === 401 || r.status === 403) {
    console.error(`Social posts: the planner refused the request (HTTP ${r.status}). Check the planner key.`);
    throw new SocialError(502, UNAVAILABLE, 'unavailable');
  }
  if (r.status === 400 || r.status === 422) {
    const msg = data && typeof data.error === 'string' ? data.error.trim().slice(0, 300) : '';
    throw new SocialError(422, msg || 'That change was not accepted.', 'rejected');
  }
  if (r.status === 404) throw new SocialError(404, 'That post could not be found.', 'not_found');
  if (r.status === 429) throw new SocialError(429, 'Too many requests to the social planner. Please wait a few minutes and try again.', 'rate_limited');
  console.error(`Social posts: unexpected answer from the planner (HTTP ${r.status}).`);
  throw new SocialError(502, UNAVAILABLE, 'unavailable');
}

// ---------- shaping what the browser gets ----------
const text = (v, max = 5000) => (typeof v === 'string' ? v.slice(0, max) : '');
function safeUrl(v) {
  if (typeof v !== 'string') return '';
  try {
    const u = new URL(v.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : '';
  } catch { return ''; }
}
function photoFile(url) {
  if (typeof url !== 'string') return null;
  const name = url.split(/[?#]/)[0].split('/').pop();
  return PHOTO_NAME.test(name) ? name : null;
}

export function cleanItem(raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  const channels = (Array.isArray(v.channels) ? v.channels : []).filter((c) => typeof c === 'string' && CHANNEL_RE.test(c)).slice(0, 6);
  const captions = {};
  if (v.captions && typeof v.captions === 'object') {
    for (const c of Object.keys(v.captions).slice(0, 12)) if (CHANNEL_RE.test(c)) captions[c] = text(v.captions[c]);
  }
  const publish = {};
  if (v.publish && typeof v.publish === 'object') {
    for (const c of Object.keys(v.publish).slice(0, 12)) {
      const p = v.publish[c];
      if (CHANNEL_RE.test(c) && p && typeof p === 'object') publish[c] = { status: text(p.status, 40), url: safeUrl(p.url) };
    }
  }
  const file = v.image && typeof v.image === 'object' ? photoFile(v.image.url) : null;
  return {
    id: text(v.id, 64),
    state: text(v.state, 60),
    tab: TABS.includes(v.tab) ? v.tab : 'closed',
    ready: v.ready === true,
    date: typeof v.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.date) ? v.date : null,
    time: typeof v.time === 'string' && /^\d{2}:\d{2}$/.test(v.time) ? v.time : null,
    postNow: v.postNow === true,
    channels,
    captions,
    hashtags: (Array.isArray(v.hashtags) ? v.hashtags : []).filter((t) => typeof t === 'string').map((t) => t.slice(0, 100)).slice(0, 60),
    link: safeUrl(v.link),
    cta: text(v.cta, 200),
    subject: text(v.subject, 200),
    timing: text(v.timing, 100),
    image: file
      ? { photo: PHOTO_ROUTE + file, name: text(v.image.name, 120), template: text(v.image.template, 40), headline: text(v.image.headline, 200) }
      : null,
    postUrl: safeUrl(v.postUrl),
    publish,
    newVersionRequested: v.newVersionRequested === true,
    changesRequested: v.changesRequested === true,
    declinedReason: text(v.declinedReason, 500),
    deleteRequested: v.deleteRequested === true,
    updated: typeof v.updated === 'string' ? v.updated.slice(0, 40) : null,
  };
}

// ---------- checking what the browser asks for ----------
const ukToday = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

function validDate(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

// Accepts only the actions and fields in the planner's list; anything else is dropped or refused.
export function cleanChange(body, today) {
  const b = body && typeof body === 'object' ? body : {};
  const action = typeof b.action === 'string' ? b.action : '';
  if (!ACTIONS.includes(action)) throw bad('That action is not allowed.');
  const out = { action };
  if (action === 'confirm') {
    if (b.now !== undefined && typeof b.now !== 'boolean') throw bad('"now" must be true or false.');
    if (b.now === true) out.now = true;
  } else if (action === 'edit') {
    if (b.captions !== undefined) {
      const caps = b.captions;
      if (!caps || typeof caps !== 'object' || Array.isArray(caps)) throw bad('Words must be given for each channel.');
      const keys = Object.keys(caps);
      if (!keys.length || keys.length > 6) throw bad('Words must be given for each channel.');
      out.captions = {};
      for (const k of keys) {
        if (!CHANNEL_RE.test(k)) throw bad('Unknown channel.');
        if (typeof caps[k] !== 'string' || !caps[k].trim()) throw bad('Every channel needs some words.');
        if (caps[k].length > 5000) throw bad('Those words are too long.');
        out.captions[k] = caps[k];
      }
    }
    if (b.hashtags !== undefined) {
      if (!Array.isArray(b.hashtags) || b.hashtags.length > 60) throw bad('Hashtags must be a list.');
      out.hashtags = b.hashtags.map((t) => {
        if (typeof t !== 'string') throw bad('Hashtags must be text.');
        return t.trim();
      }).filter(Boolean);
      if (out.hashtags.some((t) => t.length > 100 || /\s/.test(t))) throw bad('A hashtag is not valid.');
    }
    if (b.date !== undefined) {
      if (b.date === null || b.date === '') out.date = null;
      else {
        if (typeof b.date !== 'string' || !validDate(b.date)) throw bad('The date must be YYYY-MM-DD.');
        if (b.date < today) throw bad('Pick today or a later date.');
        out.date = b.date;
      }
    }
    if (b.time !== undefined) {
      if (b.time === null || b.time === '') out.time = null;
      else {
        if (typeof b.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.time)) throw bad('The time must be HH:MM.');
        out.time = b.time;
      }
    }
    if (!['captions', 'hashtags', 'date', 'time'].some((k) => k in out)) throw bad('There is nothing to change.');
  } else if (action === 'regenerate' || action === 'reject' || action === 'delete') {
    const field = action === 'regenerate' ? 'instruction' : 'reason';
    if (b[field] !== undefined && b[field] !== null) {
      if (typeof b[field] !== 'string') throw bad('That note must be text.');
      const t = b[field].trim().slice(0, 1000);
      if (t) out[field] = t;
    }
  }
  return out;
}

function cleanIds(ids) {
  if (!Array.isArray(ids) || !ids.length) throw bad('Choose at least one post.');
  if (ids.length > 100) throw bad('You can approve up to 100 posts at a time.');
  const seen = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw bad('A post id is not valid.');
    seen.add(id);
  }
  return [...seen];
}

// ---------- the routes ----------
export function registerSocialPostsRoutes(app, deps) {
  const { requireVenueManager, assertVenueAccess, readDb, writeDb, recordAudit } = deps;
  const env = () => deps.env || process.env;
  const ctxFor = (cfg) => ({
    cfg,
    fetch: deps.fetch || ((...a) => globalThis.fetch(...a)),
    timeoutMs: deps.timeoutMs || TIMEOUT_MS,
  });
  const nowMs = () => (deps.now ? deps.now() : Date.now());

  const wrap = (fn) => (req, res, next) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .catch((err) => {
        if (err instanceof SocialError) return res.status(err.status).json({ error: err.message, code: err.code });
        return next(err);
      });
  };

  // Signed in (requireVenueManager already ran) AND manages a Top Spin venue, or is an Overall Admin.
  function gate(req) {
    const user = req.auth && req.auth.user;
    if (!user) throw new ApiError(401, 'Login required for this action');
    if (req.barStaffMode) throw new ApiError(403, 'Social posts is for Venue Managers');
    const venues = (readDb().venues || []).filter((v) => TOP_SPIN_NAME.test(String(v.name || '')));
    if (!venues.length) throw new SocialError(404, UNAVAILABLE, 'unavailable');
    let denied = null;
    for (const venue of venues) {
      try { assertVenueAccess(req, venue); return user; } catch (err) { denied = denied || err; }
    }
    throw denied || new ApiError(403, "You don't have manager access to this venue");
  }

  // Gate plus "is the planner set up?". Returns what a handler needs.
  function open(req) {
    const user = gate(req);
    const cfg = plannerConfig(env());
    if (!cfg) throw new SocialError(404, UNAVAILABLE, 'unavailable');
    return { user, cfg, ctx: ctxFor(cfg) };
  }
  function openForChange(req) {
    const o = open(req);
    if (!o.cfg.writes) throw new SocialError(403, 'View only: changes are switched off on this version of Cue Sense.', 'view_only');
    const first = String(o.user.firstName || '').trim();
    const last = String(o.user.lastName || '').trim();
    o.actor = `${first} ${last}`.trim().slice(0, 60) || 'Venue Manager';
    return o;
  }

  function audit(actor, action, targetId, details) {
    try {
      const db = readDb();
      recordAudit(db, { actor, action: `social.${action}`, targetType: 'social_post', targetId, details });
      writeDb(db);
    } catch {
      console.error('Social posts: could not write the audit entry');
    }
  }

  app.get(`${BASE}/access`, requireVenueManager, wrap((req, res) => {
    let available = false;
    let writes = false;
    try {
      gate(req);
      const cfg = plannerConfig(env());
      available = !!cfg;
      writes = !!(cfg && cfg.writes);
    } catch { /* not for this user */ }
    res.json({ available, writes: available && writes });
  }));

  app.get(BASE, requireVenueManager, wrap(async (req, res) => {
    const { cfg, ctx } = open(req);
    const data = await plannerJson(ctx, 'GET', '/api/v1/marketing/client/planner');
    const counts = {};
    for (const k of [...TABS, 'ready']) counts[k] = Number.isFinite(Number(data.counts && data.counts[k])) ? Number(data.counts[k]) : 0;
    const limits = {};
    if (data.limits && typeof data.limits === 'object') {
      for (const c of Object.keys(data.limits).slice(0, 12)) if (CHANNEL_RE.test(c) && Number.isFinite(Number(data.limits[c]))) limits[c] = Number(data.limits[c]);
    }
    res.json({
      site: { name: text(data.site && data.site.name, 120) },
      counts,
      limits,
      writes: cfg.writes,
      items: (Array.isArray(data.items) ? data.items : []).slice(0, 300).map(cleanItem),
    });
  }));

  // "All N look good". Registered before /:id so it is never read as a post id.
  app.post(`${BASE}/approve-all`, requireVenueManager, wrap(async (req, res) => {
    const { ctx, actor } = openForChange(req);
    const ids = cleanIds(req.body && req.body.ids);
    const data = await plannerJson(ctx, 'POST', '/api/v1/marketing/client/items-bulk', { ids, actor });
    audit(actor, 'approve_all', 'bulk', `Approved ${Number(data.updated) || 0} social posts with All look good`);
    res.json({
      updated: Number.isFinite(Number(data.updated)) ? Number(data.updated) : 0,
      skipped: (Array.isArray(data.skipped) ? data.skipped : []).filter((x) => typeof x === 'string').slice(0, 100),
    });
  }));

  app.get(`${BASE}/photo/:file`, requireVenueManager, wrap(async (req, res) => {
    const { cfg, ctx } = open(req);
    const file = String(req.params.file || '');
    if (!PHOTO_NAME.test(file)) throw bad('That is not a photo name.');
    // Always from the planner's /marketing-media/ folder, no redirects. The planner site stops other
    // websites showing its photos, so we fetch them here. The key is not needed (the photos are public).
    const r = await callUpstream(ctx, { url: `${cfg.base}/marketing-media/${file}`, headers: { Accept: 'image/*' }, maxBytes: MAX_PHOTO_BYTES });
    if (r.status === 404) throw new SocialError(404, 'That photo could not be found.', 'not_found');
    if (r.status !== 200 || !/^image\//i.test(r.type)) throw new SocialError(502, UNAVAILABLE, 'unavailable');
    res.set({
      'Content-Type': MIME[file.split('.').pop()],
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'",
    });
    res.send(r.buf);
  }));

  app.patch(`${BASE}/:id`, requireVenueManager, wrap(async (req, res) => {
    const { ctx, actor } = openForChange(req);
    const id = String(req.params.id || '');
    if (!ID_RE.test(id)) throw bad('That is not a post id.');
    const change = cleanChange(req.body, ukToday(nowMs()));
    // actor is set here from the signed-in user. A browser-sent "actor" was never copied into `change`.
    const data = await plannerJson(ctx, 'PATCH', `/api/v1/marketing/client/items/${encodeURIComponent(id)}`, { ...change, actor });
    audit(actor, change.action.replace('-', '_'), id, `Social post ${id}: ${change.action}`);
    res.json({ item: cleanItem(data.item) });
  }));
}
