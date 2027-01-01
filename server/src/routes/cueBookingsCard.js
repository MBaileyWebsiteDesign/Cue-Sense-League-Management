// Venue Manager / Bar Staff "Table bookings" card for a venue that has moved
// off Wix onto Cue Sense table booking (Matt, 2027-01-01).
//
// The card (BookingsCard in VenueManagerPortal.jsx and BarStaffPortal.jsx)
// calls the same addresses whichever system the venue uses. These handlers are
// registered BEFORE the Wix ones in index.js: for a moved venue
// (venue.wixBooking === false) they answer from db.tableBookings in the same
// shape the Wix handlers return; for every other venue they call next() and the
// Wix handler runs exactly as before.
//
// - Payment labels come from the customer's Cue Sense membership, checked when
//   the list is read. A staff "Paid" mark is stored on the booking itself
//   (paidAt / paidBy).
// - Staff walk-ins and blocks may use any table and ignore the changeover gap,
//   like the Day view on the Table booking card. They can never overlap an
//   existing booking, except a whole-day block: as on Wix, that leaves bookings
//   already made in place and stops new ones.
// - Live updates: notify() is called after every table booking change.
import { ApiError } from '../errors.js';
import { recordAudit } from '../services/auditLog.js';

const WALKIN_LENGTHS = [60, 120, 180];
const HALF_HOUR = 30 * 60 * 1000;
const BLOCK_MAX_DAYS = 14;
const WALKIN_MIN_DAYS = 7;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const EXCLUDE_RE = /\b(8[\s-]?ball|chinese)\b/i;

const toMin = (hm) => { const [h, m] = String(hm).split(':').map(Number); return h * 60 + m; };
const hmOf = (mins) => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
const dowOf = (day) => new Date(`${day}T12:00:00Z`).getUTCDay();
const addDays = (day, n) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const parseHm = (v) => {
  const m = /^(\d{2}):(00|30)$/.exec(String(v || ''));
  const mins = m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
  return mins <= 1440 ? mins : null;
};

export function registerCueBookingsCardRoutes(app, {
  requireVenueManager,
  assertVenueAccess,
  readDb,
  writeDb,
  uuid,
  membershipAt,
  membershipStatusAt,
  parseLondonLocal,
  londonLocalString,
  venueTableCounts,
  VENUE_TABLE_TYPES,
  walkinPlayerRequest,
  applyWalkinPlayer,
  tableBooking, // () => what registerTableBookingRoutes returned (registered later)
  now: clock = () => Date.now(),
}) {
  const streams = new Map(); // venueId -> Set<res>
  function notify() {
    const msg = `event: bookings\ndata: ${JSON.stringify({ syncedAt: new Date(clock()).toISOString() })}\n\n`;
    for (const set of streams.values()) {
      for (const res of set) {
        try {
          res.write(msg);
          if (typeof res.flush === 'function') res.flush();
        } catch { set.delete(res); }
      }
    }
  }

  // Runs fn for a moved venue; hands anything else on to the Wix handler.
  const forCueSense = (fn) => (req, res, next) => {
    try {
      const venueId = (req.method === 'GET' ? req.query : req.body || {}).venueId;
      const db = readDb();
      const venue = venueId ? db.venues.find((v) => v.id === venueId) : null;
      if (!venue || venue.wixBooking !== false) { next(); return; }
      assertVenueAccess(req, venue);
      fn(req, res, { db, venue, s: tableBooking().settingsOf(venue), by: (req.adminSession && req.adminSession.label) || null });
    } catch (err) { next(err); }
  };

  const localDay = (ms) => londonLocalString(new Date(ms)).slice(0, 10);
  const localHM = (ms) => londonLocalString(new Date(ms)).slice(11, 16);
  // A UK wall-clock minute of a day as epoch ms (1440 = the next midnight).
  const at = (day, mins) => parseLondonLocal(mins >= 1440 ? `${addDays(day, 1)}T00:00` : `${day}T${hmOf(mins)}`).getTime();
  const activeFor = (db, venue) => (db.tableBookings || []).filter((b) => b.venueId === venue.id && b.status === 'active');
  const overlaps = (b, t, startMs, endMs) => b.type === t.type && b.tableNumber === t.number && Date.parse(b.start) < endMs && Date.parse(b.end) > startMs;

  // Every table at the venue, the ones customers can book first. bookable =
  // customers can book it online, so it is worth offering to block.
  function tablesOf(venue, s) {
    const counts = venueTableCounts(venue);
    const all = [];
    for (const type of VENUE_TABLE_TYPES) {
      for (let n = 1; n <= (counts[type.key] || 0); n++) {
        const entry = s.tables.find((t) => t.type === type.key && t.number === n);
        all.push({
          id: `${type.key}-${n}`, type: type.key, number: n,
          name: tableBooking().labelFor(s, type.key, n),
          bookable: s.tables.length === 0 || !!entry,
        });
      }
    }
    return [...all.filter((t) => t.bookable), ...all.filter((t) => !t.bookable)];
  }
  const hoursOf = (s) => Array.from({ length: 7 }, (_, d) => (s.hours[d] ? { open: toMin(s.hours[d].open), close: toMin(s.hours[d].close) } : { open: 0, close: 0 }));
  function assertOn(s) {
    if (!s.enabled) throw new ApiError(400, 'Table booking is switched off for this venue. Switch it on in Venue Summary first.');
  }
  function ownBooking(db, venue, id) {
    const b = (db.tableBookings || []).find((x) => x.id === id && x.venueId === venue.id);
    if (!b) throw new ApiError(404, 'That booking was not found - refresh the list and try again.');
    return b;
  }

  app.get('/api/venue-manager/bookings', requireVenueManager, forCueSense((req, res, { db, venue, s }) => {
    const from = at(localDay(clock()), 0);
    const byEmail = new Map();
    for (const u of db.users) if (u.email && membershipAt(u, venue.id)) byEmail.set(String(u.email).trim().toLowerCase(), u);
    const bookings = activeFor(db, venue)
      .filter((b) => Date.parse(b.start) >= from)
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || a.type.localeCompare(b.type) || a.tableNumber - b.tableNumber)
      .map((b) => {
        const out = { id: b.id, table: tableBooking().labelFor(s, b.type, b.tableNumber), start: b.start, end: b.end, status: 'CONFIRMED' };
        if (b.kind === 'block') return { ...out, blocked: true, customerName: b.note || (b.createdBy ? `Blocked by ${b.createdBy}` : 'Blocked') };
        if (b.kind === 'walkin') return { ...out, walkIn: true, customerName: b.name || 'Walk-in' };
        const user = b.kind === 'player' ? db.users.find((u) => u.id === b.userId) : null;
        const guest = b.guest || {};
        const email = String((user ? user.email : guest.email) || '').trim().toLowerCase();
        const member = user || byEmail.get(email);
        return {
          ...out,
          customerName: user ? `${user.firstName || ''} ${user.lastName || ''}`.trim() : guest.name || '',
          email: email || null,
          phone: (user ? user.phone : guest.phone) || null,
          paymentStatus: 'NOT_PAID',
          membershipStatus: member ? membershipStatusAt(member, venue.id) : 'not-member',
          markedPaid: !!b.paidAt,
        };
      });
    res.json({
      linked: true, configured: true, system: 'cuesense', enabled: s.enabled, walkIns: s.enabled,
      syncedAt: new Date(clock()).toISOString(), error: null, warning: null, bookings,
    });
  }));

  app.get('/api/venue-manager/bookings/stream', requireVenueManager, forCueSense((req, res, { venue }) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 5000\n: connected\n\n');
    if (typeof res.flush === 'function') res.flush();
    if (!streams.has(venue.id)) streams.set(venue.id, new Set());
    const set = streams.get(venue.id);
    set.add(res);
    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
        if (typeof res.flush === 'function') res.flush();
      } catch { /* closed - cleaned up below */ }
    }, 25 * 1000);
    if (ping.unref) ping.unref();
    req.on('close', () => { clearInterval(ping); set.delete(res); });
  }));

  app.post('/api/venue-manager/bookings/:id/paid', requireVenueManager, forCueSense((req, res, { db, venue, by }) => {
    const b = ownBooking(db, venue, req.params.id);
    if (b.status !== 'active') throw new ApiError(400, 'That booking was cancelled.');
    if (b.kind !== 'player' && b.kind !== 'guest') throw new ApiError(400, 'Only customer bookings can be marked as paid.');
    const paid = req.body.paid !== false;
    if (paid) { b.paidAt = new Date(clock()).toISOString(); b.paidBy = by; } else { delete b.paidAt; delete b.paidBy; }
    writeDb(db);
    notify();
    res.json({ ok: true, markedPaid: paid });
  }));

  app.get('/api/venue-manager/walkin-tables', requireVenueManager, forCueSense((req, res, { venue, s }) => {
    res.json({
      system: 'cuesense',
      tables: tablesOf(venue, s).map(({ id, name, type, bookable }) => ({ id, name, type, bookable })),
      lengths: WALKIN_LENGTHS, openingHours: hoursOf(s),
    });
  }));

  app.post('/api/venue-manager/walkins', requireVenueManager, forCueSense((req, res, { db, venue, s, by }) => {
    assertOn(s);
    const { tableId, start, minutes } = req.body;
    const player = walkinPlayerRequest(req.body);
    const mins = Number(minutes);
    if (!WALKIN_LENGTHS.includes(mins)) throw new ApiError(400, 'Length must be 1, 2 or 3 hours.');
    const startAt = parseLondonLocal(start);
    if (!startAt || ![0, 30].includes(startAt.getUTCMinutes())) throw new ApiError(400, 'Start time must be on the hour or half past (UK time).');
    const startMs = startAt.getTime();
    const endMs = startMs + mins * 60 * 1000;
    const now = clock();
    if (startMs + HALF_HOUR <= now) throw new ApiError(400, 'That start time has already passed.');
    const day = String(start).slice(0, 10);
    const ahead = Math.max(WALKIN_MIN_DAYS, s.maxDaysAhead);
    if (day > addDays(localDay(now), ahead)) throw new ApiError(400, `Walk-ins can be booked up to ${ahead} days ahead.`);
    const hours = hoursOf(s)[dowOf(day)];
    const startMin = toMin(String(start).slice(11, 16));
    if (startMin < hours.open || startMin + mins > hours.close) throw new ApiError(400, 'That time is outside the venue’s booking hours.');
    const table = tablesOf(venue, s).find((t) => t.id === tableId);
    if (!table) throw new ApiError(400, 'Choose a table.');
    if (activeFor(db, venue).some((b) => overlaps(b, table, startMs, endMs))) throw new ApiError(409, `${table.name} is already booked for part of that time.`);

    if (!Array.isArray(db.tableBookings)) db.tableBookings = [];
    const name = [player.firstName, player.lastName].filter(Boolean).join(' ');
    const booking = {
      id: uuid(), venueId: venue.id, type: table.type, tableNumber: table.number, kind: 'walkin', name: name.slice(0, 80),
      start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString(), status: 'active',
      createdAt: new Date(now).toISOString(), createdBy: by,
    };
    db.tableBookings.push(booking);
    recordAudit(db, {
      actor: by, action: 'venue.table_walkin', targetType: 'venue', targetId: venue.id,
      details: `Booked walk-in on ${table.name} at ${venue.name}: ${day} ${localHM(startMs)}-${localHM(endMs)}${name ? ` for ${name}` : ''}`,
    });
    const playerResult = applyWalkinPlayer(db, req, venue, player, by);
    writeDb(db);
    notify();
    res.json({ ok: true, table: table.name, start: booking.start, end: booking.end, bookingIds: [booking.id], player: playerResult });
  }));

  app.get('/api/venue-manager/table-availability', requireVenueManager, forCueSense((req, res, { db, venue }) => {
    const day = String(req.query.day || '');
    if (!DAY_RE.test(day) || !parseLondonLocal(`${day}T00:00`)) throw new ApiError(400, 'Choose a day.');
    const from = at(day, 0);
    const to = at(day, 1440);
    res.json({
      busy: activeFor(db, venue)
        .filter((b) => Date.parse(b.start) < to && Date.parse(b.end) > from)
        .map((b) => ({ tableId: `${b.type}-${b.tableNumber}`, start: b.start, end: b.end })),
    });
  }));

  app.post('/api/venue-manager/walkins/book-all-tables', requireVenueManager, forCueSense((req, res, { db, venue, s, by }) => {
    assertOn(s);
    const { tableId, startTime, endTime } = req.body;
    const day = String(req.body.day || '');
    if (!DAY_RE.test(day) || !parseLondonLocal(`${day}T00:00`)) throw new ApiError(400, 'Choose a day.');
    const now = clock();
    if (day > addDays(localDay(now), BLOCK_MAX_DAYS)) throw new ApiError(400, `Tables can be blocked up to ${BLOCK_MAX_DAYS} days ahead.`);
    const hours = hoursOf(s)[dowOf(day)];
    if (hours.close <= hours.open) throw new ApiError(400, 'The venue is closed for booking that day.');
    const thisHalfHour = Math.floor(now / HALF_HOUR) * HALF_HOUR;
    const timed = startTime != null || endTime != null;
    let startMs;
    let endMs = at(day, hours.close);
    if (timed) {
      const a = parseHm(startTime);
      const z = parseHm(endTime);
      if (a == null || z == null) throw new ApiError(400, 'Choose a start and finish time on the hour or half hour.');
      if (a < hours.open || z > hours.close) throw new ApiError(400, 'Those times are outside opening hours.');
      if (z <= a) throw new ApiError(400, 'The finish time must be after the start time.');
      startMs = at(day, a);
      endMs = at(day, z);
      if (startMs < thisHalfHour) throw new ApiError(400, 'That start time has already passed.');
    } else {
      startMs = Math.max(thisHalfHour, at(day, hours.open));
      if (startMs >= endMs) throw new ApiError(400, 'That day has already finished.');
    }

    const tables = tablesOf(venue, s);
    const wanted = Array.isArray(req.body.tableIds) ? [...new Set(req.body.tableIds.map(String))] : tableId ? [String(tableId)] : null;
    const chosen = wanted
      ? tables.filter((t) => wanted.includes(t.id))
      : tables.filter((t) => t.bookable && t.type !== 'bar' && !EXCLUDE_RE.test(t.name));
    if (!chosen.length || (wanted && chosen.length !== wanted.length)) throw new ApiError(400, 'Choose at least one table.');

    const list = activeFor(db, venue);
    if (timed) {
      for (const t of chosen) {
        const hit = list.find((b) => overlaps(b, t, startMs, endMs));
        if (hit) throw new ApiError(409, `${t.name} is already booked or blocked ${localHM(Date.parse(hit.start))}-${localHM(Date.parse(hit.end))}, which overlaps ${localHM(startMs)}-${localHM(endMs)}. Pick a different time.`);
      }
    }
    if (!Array.isArray(db.tableBookings)) db.tableBookings = [];
    const start = new Date(startMs).toISOString();
    const end = new Date(endMs).toISOString();
    const results = chosen.map((t) => {
      const covered = list.some((b) => b.kind === 'block' && overlaps(b, t, startMs, endMs) && Date.parse(b.start) <= startMs && Date.parse(b.end) >= endMs);
      if (covered) return { table: t.name, ok: false, error: 'already blocked for that time.' };
      db.tableBookings.push({
        id: uuid(), venueId: venue.id, type: t.type, tableNumber: t.number, kind: 'block', note: by ? `Blocked by ${by}`.slice(0, 120) : undefined,
        start, end, status: 'active', createdAt: new Date(now).toISOString(), createdBy: by,
      });
      return { table: t.name, ok: true, start, end };
    });
    recordAudit(db, {
      actor: by, action: 'venue.bookAllTables', targetType: 'venue', targetId: venue.id,
      details: `Blocked at ${venue.name} on ${day} ${localHM(startMs)}-${localHM(endMs)}: ${results.map((r) => `${r.table} ${r.ok ? 'OK' : `- ${r.error}`}`).join('; ')}`,
    });
    writeDb(db);
    notify();
    res.json({ ok: true, day, excluded: [], results });
  }));

  const cancel = (blocksOnly) => forCueSense((req, res, { db, venue, s, by }) => {
    const b = ownBooking(db, venue, req.params.id);
    if (blocksOnly && b.kind !== 'block') throw new ApiError(400, 'That is a booking, not a block.');
    if (b.status !== 'active') throw new ApiError(400, 'That booking was already cancelled.');
    b.status = 'cancelled';
    b.cancelledAt = new Date(clock()).toISOString();
    b.cancelledBy = by;
    recordAudit(db, {
      actor: by, action: 'venue.table_booking_cancel', targetType: 'venue', targetId: venue.id,
      details: `Cancelled ${b.kind} ${tableBooking().labelFor(s, b.type, b.tableNumber)} at ${venue.name}: ${localDay(Date.parse(b.start))} ${localHM(Date.parse(b.start))}`,
    });
    writeDb(db);
    notify();
    const user = b.kind === 'player' ? db.users.find((u) => u.id === b.userId) : null;
    const email = b.kind === 'guest' ? b.guest && b.guest.email : user && user.email;
    const notified = !!email && Date.parse(b.start) > clock();
    if (notified) tableBooking().emailCustomer(db, 'venueCancelled', venue, b, req);
    res.json({ ok: true, notified });
  });
  app.post('/api/venue-manager/bookings/:id/cancel', requireVenueManager, cancel(false));
  app.post('/api/venue-manager/walkins/:id/cancel', requireVenueManager, cancel(false));
  app.post('/api/venue-manager/blocks/:id/cancel', requireVenueManager, cancel(true));

  return { notify, streams };
}
