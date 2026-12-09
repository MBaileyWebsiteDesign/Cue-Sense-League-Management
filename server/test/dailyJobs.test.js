// Run with: node --test test/   (from the server folder).
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerDailyJobsRoutes, defaultJobs, readLink, SOCIAL_JOB_ID, MENU_JOB_ID } from '../src/routes/dailyJobs.js';

function harness(nowIso = '2026-12-09T11:05:00Z') {
  const handlers = {};
  const reg = (m) => (p, ...fns) => { handlers[`${m} ${p}`] = fns[fns.length - 1]; };
  const db = { venues: [{ id: 'v1', name: 'Top Spin Pool & Sports Bar' }, { id: 'v2', name: 'Other Club' }, { id: 'v3', name: 'Not Mine' }] };
  const audit = [];
  let n = 0;
  let clockNow = Date.parse(nowIso);
  registerDailyJobsRoutes({ get: reg('get'), post: reg('post') }, {
    requireVenueManager: () => {},
    assertVenueAccess: (req, v) => { if (v.id === 'v3') { const e = new Error('no'); e.status = 403; throw e; } },
    readDb: () => db, writeDb: () => {}, uuid: () => `j${++n}`, recordAudit: (d, a) => audit.push(a),
    asyncRoute: (fn) => (req, res, next) => { try { fn(req, res); } catch (e) { next(e); } },
    now: () => clockNow,
  });
  const call = (method, path, { body = {}, query = {}, params = {}, venueId = 'v1', barStaffMode = false } = {}) => {
    let out; let error;
    handlers[`${method} ${path}`]({ body: { venueId, ...body }, query: { venueId, ...query }, params, barStaffMode, adminSession: { label: 'Boss' } }, { json(b) { out = b; } }, (e) => { error = e; });
    return { out, error };
  };
  const setNow = (iso) => { clockNow = Date.parse(iso); };
  return { db, audit, call, setNow };
}
const GET = '/api/venue-manager/daily-jobs';

test('Top Spin starts with the social job, every other venue starts empty', () => {
  const h = harness();
  const ts = h.call('get', GET).out;
  assert.equal(ts.topSpin, true);
  assert.equal(ts.jobs.length, 2);
  assert.equal(ts.jobs[0].id, SOCIAL_JOB_ID);
  assert.equal(ts.jobs[0].link, '/venue-manager/social');
  assert.equal(ts.today, '2026-12-09');
  assert.equal(h.call('get', GET, { venueId: 'v2' }).out.jobs.length, 0);
  assert.equal(defaultJobs({ name: 'Bar Top Spin' }).length, 0);
});

test('reading never saves anything', () => {
  const h = harness();
  h.call('get', GET);
  assert.equal(h.db.venueDailyJobs, undefined);
});

test('add, edit, switch off and delete a custom job', () => {
  const h = harness();
  const a = h.call('post', `${GET}/jobs`, { venueId: 'v2', body: { title: '  Check cellar  ', note: 'Temperature', icon: 'glass', link: '/venue-manager/summary' } });
  assert.equal(a.error, undefined);
  const job = a.out.jobs[0];
  assert.equal(job.title, 'Check cellar');
  assert.equal(job.enabled, true);
  // Switching off only sends "enabled" - the note and link must survive.
  const off = h.call('post', `${GET}/jobs/:id`, { venueId: 'v2', params: { id: job.id }, body: { enabled: false } }).out.jobs[0];
  assert.equal(off.enabled, false);
  assert.equal(off.note, 'Temperature');
  assert.equal(off.link, '/venue-manager/summary');
  const del = h.call('post', `${GET}/jobs/:id/delete`, { venueId: 'v2', params: { id: job.id } });
  assert.equal(del.out.jobs.length, 0);
  assert.ok(h.audit.length >= 3);
});

test('a job needs a name, a known picture and a safe link', () => {
  const h = harness();
  const add = (body) => h.call('post', `${GET}/jobs`, { venueId: 'v2', body }).error;
  assert.equal(add({ title: '   ' }).status, 400);
  assert.equal(add({ title: 'x', icon: 'bomb' }).status, 400);
  assert.equal(add({ title: 'x', link: 'javascript:alert(1)' }).status, 400);
  assert.equal(add({ title: 'x', link: '//evil.example/x' }).status, 400);
  assert.equal(add({ title: 'x', link: 'http://plain.example' }).status, 400);
  assert.equal(add({ title: 'x', link: 'https://ok.example/page' }), undefined);
  assert.equal(readLink(''), '');
  assert.equal(readLink('/venue-manager/social'), '/venue-manager/social');
});

test('the built-in social job can be switched off but not deleted or re-pointed', () => {
  const h = harness();
  const del = h.call('post', `${GET}/jobs/:id/delete`, { params: { id: SOCIAL_JOB_ID } });
  assert.equal(del.error.status, 400);
  const edit = h.call('post', `${GET}/jobs/:id`, { params: { id: SOCIAL_JOB_ID }, body: { title: 'Approve posts', link: 'https://evil.example' } }).out.jobs[0];
  assert.equal(edit.title, 'Approve posts');
  assert.equal(edit.link, '/venue-manager/social');
  const off = h.call('post', `${GET}/jobs/:id`, { params: { id: SOCIAL_JOB_ID }, body: { enabled: false } }).out.jobs[0];
  assert.equal(off.enabled, false);
});

test('reordering needs exactly the venue\'s jobs', () => {
  const h = harness();
  const a = h.call('post', `${GET}/jobs`, { body: { title: 'A' } }).out.jobs;
  const ids = a.map((j) => j.id);
  const swapped = h.call('post', `${GET}/order`, { body: { ids: [...ids].reverse() } }).out.jobs.map((j) => j.id);
  assert.deepEqual(swapped, [...ids].reverse());
  assert.equal(h.call('post', `${GET}/order`, { body: { ids: [ids[0]] } }).error.status, 400);
  assert.equal(h.call('post', `${GET}/order`, { body: { ids: [ids[0], ids[0]] } }).error.status, 400);
  assert.equal(h.call('post', `${GET}/order`, { body: { ids: [ids[0], 'nope'] } }).error.status, 400);
});

test('ticks are per day, say who did them, and old days are dropped', () => {
  const h = harness();
  const r = h.call('post', `${GET}/done`, { body: { jobId: SOCIAL_JOB_ID, done: true } }).out;
  assert.equal(r.doneToday[SOCIAL_JOB_ID].by, 'Boss');
  assert.equal(h.call('post', `${GET}/done`, { body: { jobId: SOCIAL_JOB_ID, done: false } }).out.doneToday[SOCIAL_JOB_ID], undefined);
  h.call('post', `${GET}/done`, { body: { jobId: SOCIAL_JOB_ID, done: true } });
  h.setNow('2026-12-10T11:01:00Z');
  assert.deepEqual(h.call('get', GET).out.doneToday, {});
  h.setNow('2026-12-20T11:01:00Z');
  h.call('post', `${GET}/done`, { body: { jobId: SOCIAL_JOB_ID, done: true } });
  assert.deepEqual(Object.keys(h.db.venueDailyJobs.v1.done), ['2026-12-20']);
  assert.equal(h.call('post', `${GET}/done`, { body: { jobId: SOCIAL_JOB_ID, done: 'yes' } }).error.status, 400);
  assert.equal(h.call('post', `${GET}/done`, { body: { jobId: 'nope', done: true } }).error.status, 404);
});

test('the UK day is used, not UTC (just after midnight in summer is still the next UK day)', () => {
  const h = harness('2026-07-01T23:30:00Z');
  assert.equal(h.call('get', GET).out.today, '2026-07-02');
});

test('Bar Staff and managers of other venues are refused', () => {
  const h = harness();
  assert.equal(h.call('get', GET, { barStaffMode: true }).error.status, 403);
  assert.equal(h.call('post', `${GET}/jobs`, { body: { title: 'x' }, barStaffMode: true }).error.status, 403);
  assert.equal(h.call('get', GET, { venueId: 'v3' }).error.status, 403);
  assert.equal(h.call('get', GET, { venueId: 'nope' }).error.status, 404);
});

test('the monthly menu job: built in for Top Spin, links to the menu, hidden after it is ticked until next month', () => {
  const h = harness('2026-12-02T11:05:00Z');
  const first = h.call('get', GET).out;
  const menu = first.jobs.find((j) => j.id === MENU_JOB_ID);
  assert.equal(menu.frequency, 'monthly');
  assert.equal(menu.link, '/venue-manager/summary?venueId=v1#venue-menu');
  assert.deepEqual(first.periodHidden, []);
  assert.equal(h.call('get', GET, { venueId: 'v2' }).out.jobs.length, 0);
  const t = h.call('post', `${GET}/done`, { body: { jobId: MENU_JOB_ID, done: true } }).out;
  assert.equal(t.doneToday[MENU_JOB_ID].by, 'Boss');
  assert.deepEqual(t.periodHidden, []);
  h.setNow('2026-12-20T11:05:00Z');
  const later = h.call('get', GET).out;
  assert.deepEqual(later.periodHidden, [MENU_JOB_ID]);
  assert.equal(later.doneToday[MENU_JOB_ID], undefined);
  h.setNow('2027-01-01T11:05:00Z');
  const next = h.call('get', GET).out;
  assert.deepEqual(next.periodHidden, []);
  assert.equal(next.doneToday[MENU_JOB_ID], undefined);
  const edit = h.call('post', `${GET}/jobs/:id`, { params: { id: MENU_JOB_ID }, body: { frequency: 'daily', link: 'https://evil.example' } }).out.jobs.find((j) => j.id === MENU_JOB_ID);
  assert.equal(edit.frequency, 'monthly');
  assert.equal(edit.link, '/venue-manager/summary?venueId=v1#venue-menu');
  assert.equal(h.call('post', `${GET}/jobs/:id/delete`, { params: { id: MENU_JOB_ID } }).error.status, 400);
});

test('a venue whose list was saved before the menu job existed gets it added; custom jobs can be monthly', () => {
  const h = harness();
  h.db.venueDailyJobs = { v1: { jobs: [{ id: SOCIAL_JOB_ID, builtIn: true, title: 'Approve social media', note: '', icon: 'social', link: '/venue-manager/social', enabled: true }], done: {}, updatedAt: 'x' } };
  assert.deepEqual(h.call('get', GET).out.jobs.map((j) => j.id), [SOCIAL_JOB_ID, MENU_JOB_ID]);
  const m = h.call('post', `${GET}/jobs`, { venueId: 'v2', body: { title: 'Deep clean', frequency: 'monthly' } }).out.jobs[0];
  assert.equal(m.frequency, 'monthly');
  assert.equal(h.call('post', `${GET}/jobs`, { venueId: 'v2', body: { title: 'x', frequency: 'yearly' } }).error.status, 400);
  assert.equal(h.call('post', `${GET}/jobs`, { venueId: 'v2', body: { title: 'plain' } }).out.jobs[1].frequency, 'daily');
});

test('a weekly job shows from Monday until ticked, then hides until the next Monday; ticks of other weeks are dropped', () => {
  const h = harness('2026-12-09T11:05:00Z'); // a Wednesday; its Monday is 2026-12-07
  const w = h.call('post', `${GET}/jobs`, { venueId: 'v2', body: { title: 'Count the till float', frequency: 'weekly' } }).out.jobs[0];
  assert.equal(w.frequency, 'weekly');
  const ticked = h.call('post', `${GET}/done`, { venueId: 'v2', body: { jobId: w.id, done: true } }).out;
  assert.equal(ticked.doneToday[w.id].by, 'Boss');
  assert.deepEqual(ticked.periodHidden, []);
  h.setNow('2026-12-10T11:05:00Z');
  assert.deepEqual(h.call('get', GET, { venueId: 'v2' }).out.periodHidden, [w.id]);
  h.setNow('2026-12-13T11:05:00Z'); // Sunday, same week
  assert.deepEqual(h.call('get', GET, { venueId: 'v2' }).out.periodHidden, [w.id]);
  h.setNow('2026-12-14T11:05:00Z'); // next Monday
  const due = h.call('get', GET, { venueId: 'v2' }).out;
  assert.deepEqual(due.periodHidden, []);
  assert.equal(due.doneToday[w.id], undefined);
  h.setNow('2027-03-01T11:05:00Z');
  h.call('post', `${GET}/done`, { venueId: 'v2', body: { jobId: w.id, done: true } });
  assert.deepEqual(Object.keys(h.db.venueDailyJobs.v2.weekDone), ['2027-03-01']);
});
