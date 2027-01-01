// The staff "Table bookings" card for a venue moved off Wix (routes/cueBookingsCard.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { registerTableBookingRoutes } from '../src/routes/tableBookings.js';
import { registerCueBookingsCardRoutes } from '../src/routes/cueBookingsCard.js';
import { ApiError } from '../src/errors.js';

const SITE = 'https://topspin.example.co.uk';
const TYPES = [{ key: 'english', label: 'English pool' }, { key: 'chinese8', label: 'Chinese 8 ball' }, { key: 'bar', label: 'Bar table' }];
const local = (date) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00`;
};
// January: UK time = UTC.
const parse = (s) => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s) ? new Date(`${s}:00Z`) : null);
const hours = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [d, { open: '11:00', close: d === 0 ? '22:00' : '24:00' }]));

async function harness(t, { wix = false, enabled = true } = {}) {
  let clock = Date.parse('2027-01-04T12:10:00Z'); // a Monday
  const db = {
    venues: [{
      id: 'v1', name: 'Top Spin', tableCounts: { english: 3, chinese8: 1, bar: 1 }, ...(wix ? {} : { wixBooking: false }),
      tableBooking: {
        enabled, hours, maxMinutes: 120, maxDaysAhead: 14, maxActive: 2, bufferMinutes: 5,
        tables: [
          { type: 'english', number: 3, label: 'Table 13' }, { type: 'english', number: 1, label: 'Match Table 1' },
          { type: 'chinese8', number: 1, label: 'Chinese 8 Ball' }, { type: 'bar', number: 1, label: 'Bar Table 1' },
        ],
        guest: { enabled: true, origins: [SITE], manageUrl: `${SITE}/book.html` },
      },
    }, { id: 'v2', name: 'Elsewhere', wixBooking: false }],
    users: [
      { id: 'u1', firstName: 'Sam', lastName: 'Cue', email: 'sam@example.com', phone: '07700 900001', venueMemberships: [{ venueId: 'v1', renewalDate: '2027-06-01' }] },
      { id: 'u2', firstName: 'Ex', lastName: 'Member', email: 'ex@example.com', venueMemberships: [{ venueId: 'v1', renewalDate: '2026-10-31' }] },
    ],
    tableBookings: [], auditLog: [],
  };
  const mails = []; const players = [];
  let n = 0; let api;
  const app = express();
  app.use(express.json());
  const membershipAt = (u, v) => (u.venueMemberships || []).find((m) => m.venueId === v) || null;
  const shared = {
    requireVenueManager: (req, res, next) => { req.adminSession = { label: 'Bar Manager' }; req.auth = { user: db.users[0] }; next(); },
    assertVenueAccess: (req, v) => { if (v.id !== 'v1') throw new ApiError(403, 'No access'); },
    readDb: () => db, writeDb: () => {}, uuid: () => `id${++n}`, membershipAt, parseLondonLocal: parse, londonLocalString: local,
    venueTableCounts: (v) => ({ english: 0, chinese8: 0, bar: 0, ...(v.tableCounts || {}) }), VENUE_TABLE_TYPES: TYPES, now: () => clock,
  };
  const card = registerCueBookingsCardRoutes(app, {
    ...shared,
    membershipStatusAt: (u, v) => { const m = membershipAt(u, v); return !m ? 'not-member' : !m.renewalDate ? 'no-dates' : m.renewalDate >= local(new Date(clock)).slice(0, 10) ? 'active' : 'expired'; },
    walkinPlayerRequest: (b) => ({ firstName: b.firstName || '', lastName: b.lastName || '', email: b.email || '', membership: b.membership || '' }),
    applyWalkinPlayer: (d, req, v, p) => { players.push(p); return p.membership ? { membership: p.membership } : null; },
    tableBooking: () => api,
  });
  app.use('/api/venue-manager', (req, res, next) => { if (/^\/(bookings|walkin|blocks|table-availability)/.test(req.path)) { res.json({ wixHandler: true }); return; } next(); });
  api = registerTableBookingRoutes(app, {
    ...shared, onChange: card.notify, requireAuth: shared.requireVenueManager,
    asyncRoute: (fn) => (req, res, next) => { try { fn(req, res); } catch (e) { next(e); } },
    wixSiteIdForVenue: (v) => (v.wixBooking === false ? null : 'wix'),
    sendMail: (m) => { mails.push(m); return Promise.resolve(); },
  });
  app.use((err, req, res, next) => { res.status(err.status || 500).json({ error: err.message }); void next; });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const go = async (method, path, body, headers = {}) => {
    const r = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  const vm = (method, path, body) => go(method, `/venue-manager${path}`, body && { venueId: 'v1', ...body });
  const guest = (o = {}) => go('POST', '/public/table-booking/bookings', { table: 'english-3', start: '2027-01-04T18:00', minutes: 60, name: 'Jo Guest', email: 'jo@example.com', phone: '07700 900123', ...o }, { origin: SITE });
  return { db, mails, players, vm, guest, base, list: async () => (await vm('GET', '/bookings?venueId=v1')).body };
}

test('a venue still on Wix goes to the Wix handlers, whatever the request', async (t) => {
  const h = await harness(t, { wix: true });
  for (const [m, p, b] of [['GET', '/bookings?venueId=v1'], ['GET', '/bookings/stream?venueId=v1'], ['GET', '/walkin-tables?venueId=v1'], ['GET', '/table-availability?venueId=v1&day=2027-01-04'], ['POST', '/walkins', {}], ['POST', '/walkins/book-all-tables', {}], ['POST', '/bookings/x/paid', {}], ['POST', '/bookings/x/cancel', {}], ['POST', '/walkins/x/cancel', {}], ['POST', '/blocks/x/cancel', {}]]) {
    assert.deepEqual((await h.vm(m, p, b)).body, { wixHandler: true }, p);
  }
});

test('no access to another venue', async (t) => {
  const h = await harness(t);
  assert.equal((await h.vm('GET', '/bookings?venueId=v2')).status, 403);
});

test('payment labels follow membership, and Paid can be set and undone', async (t) => {
  const h = await harness(t);
  await h.guest();
  await h.guest({ start: '2027-01-04T20:00', email: 'SAM@example.com', name: 'Sam Cue' });
  await h.guest({ start: '2027-01-05T18:00', email: 'ex@example.com', name: 'Ex Member' });
  let l = await h.list();
  assert.equal(l.linked, true);
  assert.deepEqual(l.bookings.map((b) => b.membershipStatus), ['not-member', 'active', 'expired']);
  assert.equal(l.bookings[0].table, 'Table 13');
  assert.equal(l.bookings[0].phone, '07700 900123');
  const { id } = l.bookings[0];
  assert.equal((await h.vm('POST', `/bookings/${id}/paid`, { paid: true })).body.markedPaid, true);
  l = await h.list();
  assert.equal(l.bookings[0].markedPaid, true);
  assert.equal(h.db.tableBookings[0].paidBy, 'Bar Manager');
  await h.vm('POST', `/bookings/${id}/paid`, { paid: false });
  assert.equal((await h.list()).bookings[0].markedPaid, false);
});

test('walk-in: books any table, sells a membership, refuses clashes and bad times', async (t) => {
  const h = await harness(t);
  const tables = (await h.vm('GET', '/walkin-tables?venueId=v1')).body;
  assert.deepEqual(tables.tables.map((x) => [x.name, x.bookable]), [['Match Table 1', true], ['Table 13', true], ['Chinese 8 Ball', true], ['Bar Table 1', true], ['English pool 2', false]]);
  assert.deepEqual(tables.openingHours[1], { open: 660, close: 1440 });
  const w = { tableId: 'english-2', start: '2027-01-04T12:00', minutes: 120, firstName: 'Al', lastName: 'Bo', email: 'al@example.com', membership: '1m' };
  const r = await h.vm('POST', '/walkins', w);
  assert.equal(r.status, 200);
  assert.equal(r.body.player.membership, '1m');
  assert.equal((await h.vm('POST', '/walkins', { ...w, start: '2027-01-04T13:30', minutes: 60 })).status, 409);
  assert.equal(h.players.length, 1, 'a refused walk-in must not sell a membership');
  assert.equal((await h.vm('POST', '/walkins', { ...w, start: '2027-01-04T14:00', minutes: 60 })).status, 200);
  assert.equal((await h.vm('POST', '/walkins', { ...w, start: '2027-01-04T23:00', minutes: 60 })).status, 200);
  assert.equal((await h.vm('POST', '/walkins', { ...w, start: '2027-01-04T23:30', minutes: 60 })).status, 400);
  assert.equal((await h.vm('POST', '/walkins', { ...w, start: '2027-01-04T11:30', minutes: 60 })).status, 400);
  const row = (await h.list()).bookings[0];
  assert.equal(row.walkIn, true);
  assert.equal(row.customerName, 'Al Bo');
  assert.equal(row.paymentStatus, undefined);
});

test('blocks: whole day skips nothing already booked, timed refuses a clash, both stop online booking', async (t) => {
  const h = await harness(t);
  await h.guest();
  const clash = await h.vm('POST', '/walkins/book-all-tables', { day: '2027-01-04', tableIds: ['english-3'], startTime: '17:00', endTime: '19:00' });
  assert.equal(clash.status, 409);
  const timed = await h.vm('POST', '/walkins/book-all-tables', { day: '2027-01-05', tableIds: ['english-1', 'chinese8-1'], startTime: '22:00', endTime: '24:00' });
  assert.equal(timed.status, 200);
  assert.equal(timed.body.results[0].end, '2027-01-06T00:00:00.000Z');
  assert.equal((await h.guest({ table: 'english-1', start: '2027-01-05T22:00' })).status, 409);
  const day = await h.vm('POST', '/walkins/book-all-tables', { day: '2027-01-04' });
  assert.deepEqual(day.body.results.map((r) => r.table), ['Match Table 1', 'Table 13']);
  assert.equal(day.body.results[0].start, '2027-01-04T12:00:00.000Z');
  assert.equal(h.db.tableBookings[0].status, 'active', 'the customer booking stays');
  const again = await h.vm('POST', '/walkins/book-all-tables', { day: '2027-01-04' });
  assert.ok(again.body.results.every((r) => !r.ok));
  const busy = (await h.vm('GET', '/table-availability?venueId=v1&day=2027-01-04')).body.busy;
  assert.equal(busy.length, 3);
  const block = (await h.list()).bookings.find((b) => b.blocked);
  assert.equal(block.customerName, 'Blocked by Bar Manager');
  assert.equal((await h.vm('POST', `/blocks/${block.id}/cancel`, {})).status, 200);
});

test('cancel emails the customer, a block or walk-in stays silent, and unblock cannot cancel a booking', async (t) => {
  const h = await harness(t);
  await h.guest();
  h.mails.length = 0;
  const { id } = h.db.tableBookings[0];
  assert.equal((await h.vm('POST', `/blocks/${id}/cancel`, {})).status, 400);
  const r = await h.vm('POST', `/bookings/${id}/cancel`, {});
  assert.equal(r.body.notified, true);
  assert.equal(h.mails.length, 1);
  assert.match(h.mails[0].subject, /cancelled by the venue/);
  assert.equal((await h.list()).bookings.length, 0);
  await h.vm('POST', '/walkins', { tableId: 'english-2', start: '2027-01-04T15:00', minutes: 60 });
  const w = h.db.tableBookings[1];
  assert.equal((await h.vm('POST', `/walkins/${w.id}/cancel`, {})).body.notified, false);
  assert.equal(h.mails.length, 1);
});

test('live updates: a website booking pings the open card', async (t) => {
  const h = await harness(t);
  const ctrl = new AbortController();
  const res = await fetch(`${h.base}/api/venue-manager/bookings/stream?venueId=v1`, { signal: ctrl.signal });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  assert.match(dec.decode((await reader.read()).value), /connected/);
  await h.guest();
  assert.match(dec.decode((await reader.read()).value), /event: bookings/);
  ctrl.abort();
});

test('booking switched off: the card shows but staff cannot add walk-ins', async (t) => {
  const h = await harness(t, { enabled: false });
  const l = await h.list();
  assert.equal(l.enabled, false);
  assert.equal(l.walkIns, false);
  assert.equal((await h.vm('POST', '/walkins', { tableId: 'english-2', start: '2027-01-04T15:00', minutes: 60 })).status, 400);
});
