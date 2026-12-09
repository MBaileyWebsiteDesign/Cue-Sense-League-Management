// Daily jobs pop-up (Matt, 2026-12-09). Each venue has a short list of jobs the Venue
// Manager Portal shows in a pop-up from 11:00 (UK time), e.g. "Approve social media".
// Venue Managers and Overall Admins manage the list; these routes are deliberately NOT in
// BAR_STAFF_ROUTES (index.js), so Bar Staff can't reach them.
//
//   GET  /api/venue-manager/daily-jobs?venueId=              the venue's jobs + what is done today
//   POST /api/venue-manager/daily-jobs/jobs                  add a job
//   POST /api/venue-manager/daily-jobs/jobs/:id              change a job (title, note, icon, link, enabled)
//   POST /api/venue-manager/daily-jobs/jobs/:id/delete       delete a custom job (the built-in one can only be switched off)
//   POST /api/venue-manager/daily-jobs/order                 { venueId, ids } new order
//   POST /api/venue-manager/daily-jobs/done                  { venueId, jobId, done } tick a job for today
//
// Data: db.venueDailyJobs = { [venueId]: { jobs: [], done: { 'YYYY-MM-DD': { [jobId]: { by, at } } }, updatedAt } }
// A venue with no saved list gets the defaults: Top Spin starts with "Approve social media"
// (the Social posts page) and the monthly "Check prices and menu items"; every other venue starts empty.
// Daily ticks are kept per UK day for a week. A weekly job shows from Monday (monthly: from the 1st) until it is ticked, and
// its tick (db.venueDailyJobs[venueId].weekDone = { 'YYYY-MM-DD of the Monday': {...} } or .monthDone = { 'YYYY-MM': { [jobId]: { by, at, day } } })
// hides it from the next day until the next Monday (monthly: the 1st of the next month).
import { ApiError } from '../errors.js';
import { TOP_SPIN_NAME } from './socialPosts.js';

export const SOCIAL_JOB_ID = 'social-approve';
export const MENU_JOB_ID = 'menu-prices-check';
export const JOB_FREQUENCIES = ['daily', 'weekly', 'monthly'];
// The Monday (UK) of the week a UK day falls in, and the key a job's tick is filed under for its period.
export function mondayOf(day) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}
const periodKey = (frequency, day) => (frequency === 'weekly' ? mondayOf(day) : day.slice(0, 7));
const periodStore = (frequency) => (frequency === 'weekly' ? 'weekDone' : 'monthDone');
const menuLink = (venue) => `/venue-manager/summary?venueId=${encodeURIComponent(venue.id)}#venue-menu`;
export const JOB_ICONS = ['social', 'megaphone', 'clipboard', 'glass', 'broom', 'table', 'cash', 'stock', 'calendar', 'star', 'phone', 'shield'];
export const JOB_LIMITS = { jobs: 30, title: 60, note: 200, link: 200, keepDays: 7 };

const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
export const ukDate = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

// A link is either a path inside the app ("/venue-manager/social") or a full https:// address.
export function readLink(v) {
  const raw = str(v, JOB_LIMITS.link + 1);
  if (!raw) return '';
  if (raw.length > JOB_LIMITS.link) throw new ApiError(400, `The link must be ${JOB_LIMITS.link} characters or fewer.`);
  if (raw.startsWith('/')) {
    if (raw.startsWith('//') || !/^\/[A-Za-z0-9\-._~/?=&%#:+,@]*$/.test(raw)) throw new ApiError(400, 'That link is not valid. Use a page in this app (starting with /) or a full https:// address.');
    return raw;
  }
  let url;
  try { url = new URL(raw); } catch { url = null; }
  if (!url || url.protocol !== 'https:') throw new ApiError(400, 'That link is not valid. Use a page in this app (starting with /) or a full https:// address.');
  return url.toString();
}

export function defaultJobs(venue) {
  if (!TOP_SPIN_NAME.test(venue.name || '')) return [];
  return [{
    id: SOCIAL_JOB_ID,
    builtIn: true,
    frequency: 'daily',
    title: 'Approve social media',
    note: 'Check today\'s Facebook and Instagram posts and approve them.',
    icon: 'social',
    link: '/venue-manager/social',
    enabled: true,
  }, {
    id: MENU_JOB_ID,
    builtIn: true,
    frequency: 'monthly',
    title: 'Check prices and menu items',
    note: 'Once a month, make sure the prices and menu items are up to date.',
    icon: 'cash',
    link: '/venue-manager/summary#venue-menu',
    enabled: true,
  }];
}

function readJob(input, existing) {
  // A change that only sends some fields (e.g. just enabled) keeps the rest as they are.
  const body = existing ? { title: existing.title, note: existing.note, link: existing.link, ...input } : input;
  const title = str(body.title, JOB_LIMITS.title);
  if (!title) throw new ApiError(400, 'Please give the job a name.');
  const icon = body.icon === undefined ? (existing ? existing.icon : 'clipboard') : String(body.icon);
  if (!JOB_ICONS.includes(icon)) throw new ApiError(400, 'Pick one of the pictures.');
  // The built-in jobs keep their frequency; others are daily unless set to monthly.
  const frequency = existing && existing.builtIn ? (existing.frequency || 'daily')
    : body.frequency === undefined ? ((existing && existing.frequency) || 'daily') : String(body.frequency);
  if (!JOB_FREQUENCIES.includes(frequency)) throw new ApiError(400, 'Pick daily or monthly.');
  const out = {
    title,
    note: str(body.note, JOB_LIMITS.note),
    icon,
    frequency,
    // The built-in jobs always go to their own page.
    link: existing && existing.builtIn ? existing.link : readLink(body.link),
  };
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new ApiError(400, 'enabled must be true or false');
    out.enabled = body.enabled;
  }
  return out;
}

export function registerDailyJobsRoutes(app, {
  requireVenueManager, assertVenueAccess, readDb, writeDb, asyncRoute, uuid, recordAudit, now: clock = () => Date.now(),
}) {
  function load(req, venueId) {
    if (req.barStaffMode) throw new ApiError(403, 'Only a Venue Manager or an admin can use this');
    const db = readDb();
    const venue = db.venues.find((v) => v.id === venueId);
    if (!venue) throw new ApiError(404, 'Venue not found');
    assertVenueAccess(req, venue);
    const saved = db.venueDailyJobs && db.venueDailyJobs[venue.id];
    const rec = saved ? { ...saved, jobs: saved.jobs.map((j) => ({ ...j })) } : { jobs: defaultJobs(venue), done: {}, updatedAt: null };
    // A built-in job added after this venue's list was first saved is appended to it.
    if (saved) for (const d of defaultJobs(venue)) if (!rec.jobs.some((j) => j.id === d.id)) rec.jobs.push({ ...d });
    return { db, venue, rec, today: ukDate(clock()) };
  }

  function view({ venue, rec, today }) {
    const periodDone = (j) => (rec[periodStore(j.frequency)] || {})[periodKey(j.frequency, today)] || {};
    const jobs = rec.jobs.map((j) => ({
      ...j,
      frequency: j.frequency === 'weekly' || j.frequency === 'monthly' ? j.frequency : 'daily',
      ...(j.builtIn && j.id === MENU_JOB_ID ? { link: menuLink(venue) } : {}),
    }));
    const doneToday = { ...((rec.done && rec.done[today]) || {}) };
    const periodHidden = []; // weekly / monthly jobs already ticked on an earlier day of their week / month
    for (const j of jobs) {
      if (j.frequency === 'daily') continue;
      delete doneToday[j.id];
      const m = periodDone(j)[j.id];
      if (!m) continue;
      if (m.day === today) doneToday[j.id] = { by: m.by, at: m.at };
      else periodHidden.push(j.id);
    }
    return {
      venueId: venue.id,
      venueName: venue.name,
      today,
      topSpin: TOP_SPIN_NAME.test(venue.name || ''),
      jobs,
      doneToday,
      periodHidden,
      updatedAt: rec.updatedAt,
    };
  }

  function save(req, res, ctx, audit) {
    const { db, venue, rec, today } = ctx;
    rec.updatedAt = new Date(clock()).toISOString();
    const keep = {};
    for (const day of Object.keys(rec.done || {})) {
      if (day >= ukDate(clock() - JOB_LIMITS.keepDays * 86400000)) keep[day] = rec.done[day];
    }
    rec.done = keep;
    const keepMonth = ukDate(clock() - 100 * 86400000).slice(0, 7);
    const months = {};
    for (const m of Object.keys(rec.monthDone || {})) if (m >= keepMonth) months[m] = rec.monthDone[m];
    rec.monthDone = months;
    const keepWeek = mondayOf(ukDate(clock() - 60 * 86400000));
    const weeks = {};
    for (const w of Object.keys(rec.weekDone || {})) if (w >= keepWeek) weeks[w] = rec.weekDone[w];
    rec.weekDone = weeks;
    if (!db.venueDailyJobs) db.venueDailyJobs = {};
    db.venueDailyJobs[venue.id] = rec;
    if (audit) {
      recordAudit(db, { actor: req.adminSession.label, action: audit[0], targetType: 'venue', targetId: venue.id, details: `${venue.name}: ${audit[1]}` });
    }
    writeDb(db);
    res.json(view({ venue, rec, today }));
  }

  const find = (rec, id) => {
    const j = rec.jobs.find((x) => x.id === id);
    if (!j) throw new ApiError(404, 'That job was not found - it may have been deleted.');
    return j;
  };
  const route = (method, path, handler) => app[method](path, requireVenueManager, asyncRoute((req, res) => {
    const ctx = load(req, method === 'get' ? req.query.venueId : (req.body || {}).venueId);
    handler(req, res, ctx, req.body || {});
  }));

  route('get', '/api/venue-manager/daily-jobs', (req, res, ctx) => res.json(view(ctx)));

  route('post', '/api/venue-manager/daily-jobs/jobs', (req, res, ctx, body) => {
    if (ctx.rec.jobs.length >= JOB_LIMITS.jobs) throw new ApiError(400, `A venue can have up to ${JOB_LIMITS.jobs} jobs.`);
    const job = { id: uuid(), enabled: true, ...readJob(body, null) };
    ctx.rec.jobs.push(job);
    save(req, res, ctx, ['venue.dailyJobAdd', `added the daily job "${job.title}"`]);
  });

  route('post', '/api/venue-manager/daily-jobs/jobs/:id', (req, res, ctx, body) => {
    const job = find(ctx.rec, req.params.id);
    const next = readJob(body, job);
    const wasEnabled = job.enabled !== false;
    Object.assign(job, next);
    const switched = next.enabled !== undefined && next.enabled !== wasEnabled;
    save(req, res, ctx, ['venue.dailyJobEdit', switched ? `switched the daily job "${job.title}" ${job.enabled ? 'on' : 'off'}` : `changed the daily job "${job.title}"`]);
  });

  route('post', '/api/venue-manager/daily-jobs/jobs/:id/delete', (req, res, ctx) => {
    const job = find(ctx.rec, req.params.id);
    if (job.builtIn) throw new ApiError(400, 'This job can be switched off but not deleted.');
    ctx.rec.jobs = ctx.rec.jobs.filter((j) => j.id !== job.id);
    for (const day of Object.keys(ctx.rec.done || {})) delete ctx.rec.done[day][job.id];
    for (const m of Object.keys(ctx.rec.monthDone || {})) delete ctx.rec.monthDone[m][job.id];
    for (const w of Object.keys(ctx.rec.weekDone || {})) delete ctx.rec.weekDone[w][job.id];
    save(req, res, ctx, ['venue.dailyJobDelete', `deleted the daily job "${job.title}"`]);
  });

  route('post', '/api/venue-manager/daily-jobs/order', (req, res, ctx, body) => {
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : null;
    const have = ctx.rec.jobs.map((j) => j.id);
    if (!ids || ids.length !== have.length || new Set(ids).size !== ids.length || !ids.every((i) => have.includes(i))) {
      throw new ApiError(400, 'The list changed - please refresh and try again.');
    }
    ctx.rec.jobs = ids.map((i) => ctx.rec.jobs.find((j) => j.id === i));
    save(req, res, ctx, null);
  });

  route('post', '/api/venue-manager/daily-jobs/done', (req, res, ctx, body) => {
    if (typeof body.done !== 'boolean') throw new ApiError(400, 'done must be true or false');
    const job = find(ctx.rec, String(body.jobId || ''));
    const tick = { by: req.adminSession.label, at: new Date(clock()).toISOString() };
    if (job.frequency === 'weekly' || job.frequency === 'monthly') {
      const store = periodStore(job.frequency);
      const key = periodKey(job.frequency, ctx.today);
      if (!ctx.rec[store]) ctx.rec[store] = {};
      const cur = { ...(ctx.rec[store][key] || {}) };
      if (body.done) cur[job.id] = { ...tick, day: ctx.today };
      else delete cur[job.id];
      ctx.rec[store][key] = cur;
    } else {
      if (!ctx.rec.done) ctx.rec.done = {};
      const day = { ...(ctx.rec.done[ctx.today] || {}) };
      if (body.done) day[job.id] = tick;
      else delete day[job.id];
      ctx.rec.done[ctx.today] = day;
    }
    save(req, res, ctx, null);
  });
}
