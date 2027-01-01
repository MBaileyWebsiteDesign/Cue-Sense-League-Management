import { getStoredToken } from './AuthContext.jsx';
import { demoApi } from './demo/demoApi.js';

// Static demo build (see vite.config.js / README "Deployment note"): with no
// server to talk to on GitHub Pages, every method below is swapped for an
// in-memory equivalent that runs the same logic against the bundled seed
// data instead of making a real request - see client/src/demo/demoApi.js.
// `VITE_DEMO_MODE` is only ever 'true' for the `npm run build:demo` build;
// a normal `npm run build`/`npm run dev` always uses the real network api.
const DEMO_MODE = import.meta.env.VITE_DEMO_MODE === 'true';

const BASE = '/api';

async function request(path, options = {}) {
  const token = getStoredToken();
  let res;
  try {
    res = await fetch(`${BASE}${path}`, {
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...options,
    });
  } catch (err) {
    // fetch() itself throws for network-level failures (offline, DNS,
    // dropped connection, CORS) - the request never reached the server at
    // all. Tagged so callers like the scoring retry queue (scoringQueue.js)
    // can tell "definitely didn't get through" apart from a definite
    // rejection the server sent back (see the status tag below).
    const networkErr = new Error('Network error - request did not reach the server');
    networkErr.isNetworkError = true;
    networkErr.cause = err;
    throw networkErr;
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error || `Request failed: ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

// Server-Sent Events reader for the Today's check-ins live updates (same idea as
// streamVenueBookings below). base is '/venue-manager' or '/bar-staff'. Calls onOpen
// once connected and onUpdate on each "checkins" event; resolves when the stream ends.
async function streamCheckins(base, venueId, { onUpdate, onOpen, signal } = {}) {
  const token = getStoredToken();
  const res = await fetch(`${BASE}${base}/checkins/stream?venueId=${encodeURIComponent(venueId)}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`Live updates unavailable (${res.status})`);
  if (onOpen) onOpen();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut;
    while ((cut = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      if (/^event: checkins$/m.test(chunk) && onUpdate) {
        // data carries { kind: 'checkin' | 'registered', userId } when a player
        // checked in or signed up (empty for clear/delete) - see notifyCheckinStreams.
        let info = {};
        const line = /^data: (.*)$/m.exec(chunk);
        if (line) { try { info = JSON.parse(line[1]) || {}; } catch { info = {}; } }
        onUpdate(info);
      }
    }
  }
}

const networkApi = {
  // Single unified login for every account (admin, player, captain - any
  // combination of flags on the same account).
  login: (email, password) =>
    request('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  register: (data) =>
    request('/users/register', { method: 'POST', body: JSON.stringify(data) }),
  // Top Spin Singles League sign-up link (/registerTopSpinSingleLeague): new or existing account.
  registerTopSpinSingleLeague: (data) =>
    request('/users/register-top-spin-singles', { method: 'POST', body: JSON.stringify(data) }),
  // Public - consumes an admin-generated password reset link (see
  // adminSendResetLink below).
  // Public - asks for a reset link to be emailed to the given address. The
  // server always answers the same generic message (no account enumeration).
  forgotPassword: (email) =>
    request('/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) }),
  resetPassword: (token, newPassword) =>
    request(`/auth/reset-password/${token}`, { method: 'POST', body: JSON.stringify({ newPassword }) }),
  // Sign in with Google / Microsoft (routes/socialLogin.js): which buttons to show, the one-time code swap, and the
  // optional team-name step after a brand-new social sign-up.
  socialProviders: () => request('/auth/providers'),
  socialExchange: (code) => request('/auth/social/exchange', { method: 'POST', body: JSON.stringify({ code }) }),
  completeProfile: (data) => request('/users/me/complete-profile', { method: 'POST', body: JSON.stringify(data) }),
  getMe: () => request('/users/me'),
  getMyVirtualTraining: () => request('/users/me/virtual-training'),
  adminListVirtualTraining: () => request('/admin/virtual-training/users'),
  adminSetVirtualTrainingAccess: (id, paid) =>
    request(`/admin/users/${id}/virtual-training-access`, { method: 'POST', body: JSON.stringify({ paid }) }),
  getMyAcademy: () => request('/users/me/academy'),
  adminListAcademy: () => request('/admin/academy/users'),
  adminSetAcademyAccess: (id, paid) =>
    request(`/admin/users/${id}/academy-access`, { method: 'POST', body: JSON.stringify({ paid }) }),
  updateMe: (data) => request('/users/me', { method: 'PATCH', body: JSON.stringify(data) }),
  changePassword: (currentPassword, newPassword) =>
    request('/users/me/change-password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) }),
  getMyFixtures: () => request('/users/me/fixtures'),
  getMyPendingConfirmations: () => request('/users/me/pending-confirmations'),
  getMyLeagueMembership: () => request('/users/me/leagues'),
  // Player Portal "My Bookings" card: this account's own table bookings
  // across every venue linked to Wix, matched by account email - see
  // GET /api/users/me/bookings in server/src/index.js.
  getMyBookings: () => request('/users/me/bookings'),
  cancelMyBooking: (venueId, bookingId) =>
    request(`/users/me/bookings/${encodeURIComponent(bookingId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ venueId }),
    }),
  // Book a table (My Bookings card, Matt, 2026-09-30): venues this account
  // can book at right now (active membership + table booking set up), the
  // tables/lengths/opening hours for one of them, and making the booking -
  // same rules and same Wix data as the Venue Manager's walk-in booking.
  getMyBookingVenues: () => request('/users/me/booking-venues'),
  // In-app table booking (2026-10-26) - venues not on the Wix booking system.
  getTableBookingVenues: () => request('/users/me/table-booking/venues'),
  // `pick` is a table type key, or { table: '<type>-<number>' } for a venue with named tables;
  // `ignore` is the caller's own booking id when moving it.
  getTableBookingAvailability: (venueId, pick, day, ignore) =>
    request(`/users/me/table-booking/availability?venueId=${encodeURIComponent(venueId)}${pick && typeof pick === 'object' ? `&table=${encodeURIComponent(pick.table)}` : `&type=${encodeURIComponent(pick)}`}&day=${encodeURIComponent(day)}${ignore ? `&ignore=${encodeURIComponent(ignore)}` : ''}`),
  getMyTableBookings: () => request('/users/me/table-bookings'),
  bookMyTable: (body) => request('/users/me/table-bookings', { method: 'POST', body: JSON.stringify(body) }),
  cancelMyTableBooking: (id) => request(`/users/me/table-bookings/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  moveMyTableBooking: (id, body) => request(`/users/me/table-bookings/${encodeURIComponent(id)}/move`, { method: 'POST', body: JSON.stringify(body) }),
  getAskTheRef: () => request('/users/me/ask-the-ref'),
  askTheRef: (body) => request('/users/me/ask-the-ref', { method: 'POST', body: JSON.stringify(body) }),
  getVenueTableBooking: (venueId) => request(`/venue-manager/table-booking?venueId=${encodeURIComponent(venueId)}`),
  saveVenueTableBooking: (venueId, body) =>
    request(`/venue-manager/venues/${encodeURIComponent(venueId)}/table-booking`, { method: 'POST', body: JSON.stringify(body) }),
  getVenueTableDay: (venueId, day) =>
    request(`/venue-manager/table-booking/day?venueId=${encodeURIComponent(venueId)}&day=${encodeURIComponent(day)}`),
  getVenueUpcomingTableBookings: (venueId) => request(`/venue-manager/table-bookings?venueId=${encodeURIComponent(venueId)}`),
  addVenueTableBooking: (body) => request('/venue-manager/table-bookings', { method: 'POST', body: JSON.stringify(body) }),
  cancelVenueTableBooking: (id) => request(`/venue-manager/table-bookings/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  // Venue food, drink, stock and offers - server/src/routes/venueMenu.js
  getVenueMenu: (venueId) => request(`/venue-manager/menu?venueId=${encodeURIComponent(venueId)}`),
  setVenueMenuPublished: (venueId, published) => request('/venue-manager/menu/settings', { method: 'POST', body: JSON.stringify({ venueId, published }) }),
  addVenueMenuItem: (venueId, item) => request('/venue-manager/menu/items', { method: 'POST', body: JSON.stringify({ ...item, venueId }) }),
  updateVenueMenuItem: (venueId, id, item) => request(`/venue-manager/menu/items/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ ...item, venueId }) }),
  setVenueMenuStock: (venueId, id, change) => request(`/venue-manager/menu/items/${encodeURIComponent(id)}/stock`, { method: 'POST', body: JSON.stringify({ ...change, venueId }) }),
  deleteVenueMenuItem: (venueId, id) => request(`/venue-manager/menu/items/${encodeURIComponent(id)}/delete`, { method: 'POST', body: JSON.stringify({ venueId }) }),
  addVenueMenuOffer: (venueId, offer) => request('/venue-manager/menu/offers', { method: 'POST', body: JSON.stringify({ ...offer, venueId }) }),
  updateVenueMenuOffer: (venueId, id, offer) => request(`/venue-manager/menu/offers/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ ...offer, venueId }) }),
  deleteVenueMenuOffer: (venueId, id) => request(`/venue-manager/menu/offers/${encodeURIComponent(id)}/delete`, { method: 'POST', body: JSON.stringify({ venueId }) }),
  getDailyJobs: (venueId) => request(`/venue-manager/daily-jobs?venueId=${encodeURIComponent(venueId)}`),
  addDailyJob: (venueId, job) => request('/venue-manager/daily-jobs/jobs', { method: 'POST', body: JSON.stringify({ ...job, venueId }) }),
  updateDailyJob: (venueId, id, job) => request(`/venue-manager/daily-jobs/jobs/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ ...job, venueId }) }),
  deleteDailyJob: (venueId, id) => request(`/venue-manager/daily-jobs/jobs/${encodeURIComponent(id)}/delete`, { method: 'POST', body: JSON.stringify({ venueId }) }),
  orderDailyJobs: (venueId, ids) => request('/venue-manager/daily-jobs/order', { method: 'POST', body: JSON.stringify({ venueId, ids }) }),
  setDailyJobDone: (venueId, jobId, done) => request('/venue-manager/daily-jobs/done', { method: 'POST', body: JSON.stringify({ venueId, jobId, done }) }),
  getPublicVenueMenu: (venueId) => request(`/website/venues/${encodeURIComponent(venueId)}/menu`),
  // Venue website forms (enquiry / newsletter / cue care) - server/src/routes/venueForms.js
  getVenueWebsiteMessages: (venueId) => request(`/venue-manager/venue-forms?venueId=${encodeURIComponent(venueId)}`),
  setVenueWebsiteMessageStatus: (id, status) =>
    request(`/venue-manager/venue-forms/${encodeURIComponent(id)}/status`, { method: 'POST', body: JSON.stringify({ status }) }),
  deleteVenueWebsiteMessage: (id) => request(`/venue-manager/venue-forms/${encodeURIComponent(id)}/delete`, { method: 'POST' }),
  // Overall Admin: move a Wix-linked venue (Top Spin) to the in-app booking, or back.
  setVenueBookingSystem: (venueId, system) =>
    request(`/venue-manager/venues/${encodeURIComponent(venueId)}/booking-system`, { method: 'POST', body: JSON.stringify({ system }) }),
  getMyBookingTables: (venueId) =>
    request(`/users/me/booking-tables?venueId=${encodeURIComponent(venueId)}`),
  getMyBookingBusy: (venueId, tableId) =>
    request(`/users/me/booking-busy?venueId=${encodeURIComponent(venueId)}&tableId=${encodeURIComponent(tableId)}`),
  bookMyTable: (venueId, tableId, start, minutes) =>
    request('/users/me/bookings', {
      method: 'POST',
      body: JSON.stringify({ venueId, tableId, start, minutes }),
    }),

  // Admin: user management
  adminListUsers: (q = '') => request(`/admin/users${q ? `?q=${encodeURIComponent(q)}` : ''}`),
  adminGetUser: (id) => request(`/admin/users/${id}`),
  adminUpdateUser: (id, data) => request(`/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  adminSetPermissions: (id, permissions) =>
    request(`/admin/users/${id}/permissions`, { method: 'POST', body: JSON.stringify(permissions) }),
  adminSetStatus: (id, status) => request(`/admin/users/${id}/status`, { method: 'POST', body: JSON.stringify({ status }) }),
  adminResetPassword: (id, newPassword) =>
    request(`/admin/users/${id}/reset-password`, { method: 'POST', body: JSON.stringify({ newPassword }) }),
  adminSendResetLink: (id) => request(`/admin/users/${id}/send-reset-link`, { method: 'POST' }),
  // Accounts with any league/match history are skipped server-side rather
  // than deleted - see userInUse in server/src/index.js. Response is
  // { deleted: [...], blocked: [...] } so the UI can report both.
  adminBulkDeleteUsers: (userIds) => request('/admin/users/bulk-delete', { method: 'POST', body: JSON.stringify({ userIds }) }),
  adminGetUserByPlayer: (playerId) => request(`/admin/users/by-player/${playerId}`),
  adminImportUsers: (rows) => request('/admin/users/import', { method: 'POST', body: JSON.stringify({ rows }) }),
  adminGetAuditLog: () => request('/admin/audit-log'),
  adminGetAskTheRef: () => request('/admin/ask-the-ref'),
  // Venue memberships (a player can belong to several venues, each with
  // optional start/end dates) - admin side.
  adminSetVenueMembership: (id, { venueId, startDate = null, renewalDate = null }) =>
    request(`/admin/users/${id}/venue-memberships`, {
      method: 'POST',
      body: JSON.stringify({ venueId, startDate, renewalDate }),
    }),
  adminRemoveVenueMembership: (id, venueId) =>
    request(`/admin/users/${id}/venue-memberships/${encodeURIComponent(venueId)}`, { method: 'DELETE' }),
  // Player self-service: venue names, join a venue, leave a venue.
  listVenuesPublic: () => request('/venues/list'),
  joinMyVenue: (venueId) => request('/users/me/venues', { method: 'POST', body: JSON.stringify({ venueId }) }),
  leaveMyVenue: (venueId) => request(`/users/me/venues/${encodeURIComponent(venueId)}`, { method: 'DELETE' }),
  // Venues that need approval: send / withdraw a join request.
  requestMyVenue: (venueId) => request('/users/me/venue-requests', { method: 'POST', body: JSON.stringify({ venueId }) }),
  cancelMyVenueRequest: (venueId) => request(`/users/me/venue-requests/${encodeURIComponent(venueId)}`, { method: 'DELETE' }),
  // Venue Manager side: open/approval policy and the pending requests.
  setVenueJoinPolicy: (venueId, joinPolicy) =>
    request(`/venue-manager/venues/${encodeURIComponent(venueId)}/join-policy`, { method: 'POST', body: JSON.stringify({ joinPolicy }) }),
  setVenueExpiryEmails: (venueId, enabled) =>
    request(`/venue-manager/venues/${encodeURIComponent(venueId)}/expiry-emails`, { method: 'POST', body: JSON.stringify({ enabled }) }),
  setVenueExpiredEmails: (venueId, enabled) =>
    request(`/venue-manager/venues/${encodeURIComponent(venueId)}/expired-emails`, { method: 'POST', body: JSON.stringify({ enabled }) }),
  setVenueFixtureReminders: (venueId, enabled) =>
    request(`/venue-manager/venues/${encodeURIComponent(venueId)}/fixture-reminders`, { method: 'POST', body: JSON.stringify({ enabled }) }),
  setVenueMembership: (venueId, enabled) =>
    request(`/venue-manager/venues/${encodeURIComponent(venueId)}/membership`, { method: 'POST', body: JSON.stringify({ enabled }) }),
  setVenueTableCounts: (venueId, tableCounts) =>
    request(`/venue-manager/venues/${encodeURIComponent(venueId)}/tables`, { method: 'POST', body: JSON.stringify({ tableCounts }) }),
  getVenueJoinRequests: (venueId) => request(`/venue-manager/join-requests?venueId=${encodeURIComponent(venueId)}`),
  decideVenueJoinRequest: (id, decision) =>
    request(`/venue-manager/join-requests/${encodeURIComponent(id)}/${decision === 'approve' ? 'approve' : 'decline'}`, { method: 'POST' }),

  // Membership Management: Venues (client/src/pages/MembershipManagement.jsx)
  // - Overall-Admin-only to create/rename/delete a venue and to grant/revoke
  // Venue Manager access, same shape as League Managers on a League.
  getVenues: () => request('/venues'),
  createVenue: (name) => request('/venues', { method: 'POST', body: JSON.stringify({ name }) }),
  renameVenue: (id, name) => request(`/venues/${id}`, { method: 'PATCH', body: JSON.stringify({ name }) }),
  deleteVenue: (id) => request(`/venues/${id}`, { method: 'DELETE' }),
  setVenuePaid: (id, paid) => request(`/venues/${id}/paid`, { method: 'POST', body: JSON.stringify({ paid }) }),
  addVenueManager: (venueId, userId) =>
    request(`/venues/${venueId}/managers`, { method: 'POST', body: JSON.stringify({ userId }) }),
  removeVenueManager: (venueId, userId) =>
    request(`/venues/${venueId}/managers/${userId}`, { method: 'DELETE' }),

  // Venue Manager Portal (client/src/pages/VenueManagerPortal.jsx).
  getMyManagedVenues: () => request('/venue-manager/venues'),
  // Social posts for Top Spin (Venue Manager only - not in the Bar Staff api below). The server holds the
  // planner key; the browser only ever talks to these routes. getSocialPhoto fetches with the sign-in token
  // because an <img> tag can't send it - the page turns the result into a local picture address.
  getSocialPostsAccess: () => request('/venue-manager/social-posts/access'),
  getSocialPosts: () => request('/venue-manager/social-posts'),
  changeSocialPost: (id, change) =>
    request(`/venue-manager/social-posts/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(change) }),
  approveAllSocialPosts: (ids) =>
    request('/venue-manager/social-posts/approve-all', { method: 'POST', body: JSON.stringify({ ids }) }),
  getSocialPhoto: async (photoPath) => {
    const token = getStoredToken();
    const res = await fetch(`${BASE}${photoPath}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) throw new Error(`Photo unavailable (${res.status})`);
    return res.blob();
  },
  streamVenueCheckins: (venueId, opts) => streamCheckins('/venue-manager', venueId, opts),
  getVenueManagerStatus: (venueId) => request(`/venue-manager/status?venueId=${encodeURIComponent(venueId)}`),
  // Today's and future table bookings from the venue's Wix site (read-only;
  // the server syncs from Wix at 09:00, 11:00 and 17:00 UK time).
  // refresh=true asks for an immediate sync (Refresh button; max once a minute).
  getVenueBookings: (venueId, refresh = false) =>
    request(`/venue-manager/bookings?venueId=${encodeURIComponent(venueId)}${refresh ? '&refresh=1' : ''}`),
  // Mark a "Not paid" table booking as paid (or undo it). Saved in this app only, not in Wix.
  setVenueBookingPaid: (venueId, bookingId, paid) =>
    request(`/venue-manager/bookings/${encodeURIComponent(bookingId)}/paid`, { method: 'POST', body: JSON.stringify({ venueId, paid }) }),
  // Live updates for the Table bookings card: a Server-Sent Events stream
  // read with fetch (so the login token can go in the Authorization header,
  // which EventSource can't send). Calls onOpen once connected and onUpdate
  // each time the server says the saved bookings changed; resolves when the
  // stream ends and rejects on a network error - the caller reconnects.
  streamVenueBookings: async (venueId, { onUpdate, onOpen, signal } = {}) => {
    const token = getStoredToken();
    const res = await fetch(`${BASE}/venue-manager/bookings/stream?venueId=${encodeURIComponent(venueId)}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`Live updates unavailable (${res.status})`);
    if (onOpen) onOpen();
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut;
      while ((cut = buffer.indexOf('\n\n')) >= 0) {
        const chunk = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        if (/^event: bookings$/m.test(chunk) && onUpdate) onUpdate();
      }
    }
  },
  // Walk-in bookings (Table bookings card): the venue's bookable Wix tables,
  // book one (start = "YYYY-MM-DDTHH:MM" UK time on :00/:30, minutes 60/120/180),
  // and cancel a walk-in made here. Creates/cancels real bookings on Wix.
  getWalkinTables: (venueId) =>
    request(`/venue-manager/walkin-tables?venueId=${encodeURIComponent(venueId)}`),
  // player (optional): { firstName, lastName, email, signUp, membership: '' | '1m' | '12m' }
  bookWalkin: (venueId, tableId, start, minutes, player = {}) =>
    request('/venue-manager/walkins', {
      method: 'POST',
      body: JSON.stringify({ venueId, tableId, start, minutes, ...player }),
    }),
  // Cancels any booking on the venue's Wix site (walk-ins silently; online
  // bookings with Wix's customer cancellation email/SMS).
  cancelWalkin: (venueId, bookingId) =>
    request(`/venue-manager/bookings/${encodeURIComponent(bookingId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ venueId }),
    }),
  // Reverses a "Book all tables for a day" block - id is a Calendar Events
  // id, not a Bookings id, so this is a separate endpoint from cancelWalkin.
  cancelBlock: (venueId, eventId) =>
    request(`/venue-manager/blocks/${encodeURIComponent(eventId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ venueId }),
    }),
  // "Book table(s) for a day" / "Block book table(s) for a day" (Table
  // bookings card). day = "YYYY-MM-DD" (UK date). opts: { tableIds: [...] }
  // blocks those tables for the whole day; add startTime/endTime ("HH:MM" UK
  // time, on :00/:30) to block just that window instead.
  bookAllTables: (venueId, day, opts = {}) =>
    request('/venue-manager/walkins/book-all-tables', {
      method: 'POST',
      body: JSON.stringify({ venueId, day, ...opts }),
    }),
  // Booked/blocked windows on each table for one UK day, read fresh from
  // Wix - lets "Block book table(s)" offer only the free times.
  getTableAvailability: (venueId, day) =>
    request(`/venue-manager/table-availability?venueId=${encodeURIComponent(venueId)}&day=${encodeURIComponent(day)}`),
  // Backs the clickable "Due in N months" stat tiles - months must be 2, 4, or 6.
  getVenueManagerDuePlayers: (venueId, months) =>
    request(`/venue-manager/status/players?venueId=${encodeURIComponent(venueId)}&months=${months}`),
  searchVenuePlayers: (venueId, q = '') =>
    request(`/venue-manager/players?venueId=${encodeURIComponent(venueId)}&q=${encodeURIComponent(q)}`),
  // Quick-renew buttons on Search players' results - months must be 1, 6, or 12.
  renewVenuePlayer: (venueId, playerId, months) =>
    request(`/venue-manager/players/${playerId}/renew`, {
      method: 'POST',
      body: JSON.stringify({ venueId, months }),
    }),
  // Member page "Edit dates": sets a player's membership start and end (ISO yyyy-mm-dd) by hand.
  setVenuePlayerDates: (venueId, playerId, startDate, endDate) =>
    request(`/venue-manager/players/${encodeURIComponent(playerId)}/membership-dates`, {
      method: 'POST',
      body: JSON.stringify({ venueId, startDate, endDate }),
    }),
  // Removes a player from this venue's Registered players (their membership entry here only).
  removeVenuePlayer: (venueId, playerId) =>
    request(`/venue-manager/players/${encodeURIComponent(playerId)}?venueId=${encodeURIComponent(venueId)}`, { method: 'DELETE' }),
  // NFC cards and bar check-in (Venue Manager Portal "Tap to check in").
  // uid is the card's serial number as read by Web NFC or typed/scanned.
  venueCheckin: (venueId, uid) =>
    request('/venue-manager/checkins', { method: 'POST', body: JSON.stringify({ venueId, uid }) }),
  // Member page (from Today's check-ins): membership here, visits, cards.
  getVenueMember: (venueId, userId) =>
    request(`/venue-manager/players/${encodeURIComponent(userId)}/membership?venueId=${encodeURIComponent(venueId)}`),
  // Member page "Add to <venue>": joins a checked-in player to the venue (no dates).
  addPlayerToVenue: (venueId, userId) =>
    request(`/venue-manager/players/${encodeURIComponent(userId)}/venue`, { method: 'POST', body: JSON.stringify({ venueId }) }),
  getVenueCheckinsToday: (venueId, all = false) =>
    request(`/venue-manager/checkins?venueId=${encodeURIComponent(venueId)}${all ? '&all=1' : ''}`),
  // Today's check-ins: hide everything so far (visits kept) / delete one visit.
  clearVenueCheckins: (venueId) =>
    request('/venue-manager/checkins/clear', { method: 'POST', body: JSON.stringify({ venueId }) }),
  deleteVenueCheckin: (venueId, id) =>
    request(`/venue-manager/checkins/${encodeURIComponent(id)}?venueId=${encodeURIComponent(venueId)}`, { method: 'DELETE' }),
  linkVenueCard: (venueId, playerId, uid, label = '') =>
    request(`/venue-manager/players/${playerId}/cards`, { method: 'POST', body: JSON.stringify({ venueId, uid, label }) }),
  unlinkVenueCard: (venueId, playerId, uid) =>
    request(`/venue-manager/players/${playerId}/cards/${encodeURIComponent(uid)}?venueId=${encodeURIComponent(venueId)}`, { method: 'DELETE' }),
  getCheckinTag: (venueId, rotate = false) =>
    request('/venue-manager/checkin-tag', { method: 'POST', body: JSON.stringify({ venueId, rotate }) }),
  // Player's phone opened the bar tag's link (/checkin/:token).
  selfCheckin: (token) =>
    request(`/checkin/${encodeURIComponent(token)}`, { method: 'POST' }),
  // Sign-up page, when the player came from a tag: the venue it registers them at (Top Spin tags only).
  checkinSignupVenue: (token) =>
    request(`/checkin/${encodeURIComponent(token)}/signup-venue`),
  // /RegisterTopSpin (the Top Spin poster's QR link): Top Spin's current check-in tag token, or null.
  topSpinCheckinLink: () => request('/checkin/topspin-link'),

  // Issues / Bugs / Features page (client/src/pages/IssuesBugsFeatures.jsx)
  // - visible to every logged-in account, not just admins.
  getGithubIssues: () => request('/github-issues'),
  getFeatureRequests: () => request('/feature-requests'),
  submitFeatureRequest: (title, description) =>
    request('/feature-requests', { method: 'POST', body: JSON.stringify({ title, description }) }),
  adminDeleteFeatureRequest: (id) => request(`/feature-requests/${id}`, { method: 'DELETE' }),

  // Guides page (client/src/pages/Guides.jsx) - visible to every logged-in
  // account (filtered server-side to what applies to them); only an
  // Overall Admin can upload, edit, or remove one. Upload and download
  // bypass the JSON-only `request()` helper the same way downloadBackup
  // does below - one sends a real file (multipart/form-data, no
  // Content-Type set so the browser adds its own boundary), the other
  // reads back a binary blob instead of parsed JSON.
  getGuides: () => request('/guides'),
  uploadGuide: async ({ title, description, visibility, file }) => {
    const token = getStoredToken();
    const formData = new FormData();
    formData.append('title', title);
    formData.append('description', description || '');
    formData.append('visibility', JSON.stringify(visibility));
    formData.append('file', file);
    const res = await fetch(`${BASE}/guides`, {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: formData,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body.error || `Request failed: ${res.status}`);
    }
    return body;
  },
  updateGuide: (id, data) => request(`/guides/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteGuide: (id) => request(`/guides/${id}`, { method: 'DELETE' }),
  // Fetches a guide (with the auth header, which a plain <video src> can't send)
  // and returns an object URL the caller plays and later revokes.
  getGuideBlobUrl: async (id) => {
    const token = getStoredToken();
    const res = await fetch(`${BASE}/guides/${id}/download`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Request failed: ${res.status}`);
    }
    return URL.createObjectURL(await res.blob());
  },
  downloadGuide: async (id, fallbackFileName) => {
    const token = getStoredToken();
    const res = await fetch(`${BASE}/guides/${id}/download`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Request failed: ${res.status}`);
    }
    const disposition = res.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="([^"]+)"/);
    const filename = match ? match[1] : (fallbackFileName || 'guide');
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },

  // Admin: Game Adjustments
  adminGetPlayerFixtures: (playerId) => request(`/admin/players/${playerId}/fixtures`),
  adminGetFixturesNeedingAttention: () => request('/admin/fixtures/needs-attention'),
  // Results waiting on a player's acceptance (Admin / League Manager card). Not in demoApi - callers check it exists.
  adminGetFixturesAwaitingAcceptance: () => request('/admin/fixtures/awaiting-acceptance'),
  adminReopenFixture: (fixtureId) => request(`/fixtures/${fixtureId}/reopen`, { method: 'POST' }),
  adminReopenLeg: (fixtureId, legNumber) => request(`/fixtures/${fixtureId}/legs/${legNumber}/reopen`, { method: 'POST' }),

  // Admin: season setup wizard
  adminCreateSeason: (data) => request('/admin/seasons', { method: 'POST', body: JSON.stringify(data) }),
  adminImportSeasonPlayers: (leagueId, rows) =>
    request(`/admin/seasons/${leagueId}/import-players`, { method: 'POST', body: JSON.stringify({ rows }) }),
  adminGenerateSeason: (leagueId, data) =>
    request(`/admin/seasons/${leagueId}/generate`, { method: 'POST', body: JSON.stringify(data) }),

  // Admin: score override
  overrideFixture: (fixtureId, homeScore, awayScore) =>
    request(`/fixtures/${fixtureId}/override`, { method: 'POST', body: JSON.stringify({ homeScore, awayScore }) }),

  // Admin: select bracket winner directly, without recording a score
  selectFixtureWinner: (fixtureId, winnerId) =>
    request(`/fixtures/${fixtureId}/select-winner`, { method: 'POST', body: JSON.stringify({ winnerId }) }),

  getRollOfHonour: () => request('/roll-of-honour'),

  getTours: () => request('/tours'),
  createTour: (data) => request('/tours', { method: 'POST', body: JSON.stringify(data) }),
  getTour: (id) => request(`/tours/${id}`),
  deleteTour: (id) => request(`/tours/${id}`, { method: 'DELETE' }),
  addTourDivision: (tourId, divisionId) =>
    request(`/tours/${tourId}/divisions`, { method: 'POST', body: JSON.stringify({ divisionId }) }),
  removeTourDivision: (tourId, divisionId) =>
    request(`/tours/${tourId}/divisions/${divisionId}`, { method: 'DELETE' }),

  getLeagues: () => request('/leagues'),
  createLeague: (data) => request('/leagues', { method: 'POST', body: JSON.stringify(data) }),
  getLeague: (id) => request(`/leagues/${id}`),
  updateLeague: (id, data) => request(`/leagues/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  getLeaguePayments: (leagueId) => request(`/leagues/${leagueId}/payments`),
  setLeaguePaymentStatus: (leagueId, playerId, status, notes) =>
    request(`/leagues/${leagueId}/payments/${playerId}`, { method: 'POST', body: JSON.stringify({ status, notes }) }),
  // Overall-Admin-only: assign/remove a League Manager's scoped access to
  // this specific league. See server/src/index.js's POST/DELETE
  // /api/leagues/:id/managers.
  addLeagueManager: (leagueId, userId) =>
    request(`/leagues/${leagueId}/managers`, { method: 'POST', body: JSON.stringify({ userId }) }),
  removeLeagueManager: (leagueId, userId) =>
    request(`/leagues/${leagueId}/managers/${userId}`, { method: 'DELETE' }),

  createDivision: (leagueId, data) =>
    request(`/leagues/${leagueId}/divisions`, { method: 'POST', body: JSON.stringify(data) }),
  // Player-initiated one-off game (client/src/pages/AdHocGame.jsx) - same
  // shape as createDivision's data, but with no leagueId: the server creates
  // it under the shared, hidden "Ad Hoc Games" league. See
  // server/src/index.js's POST /api/adhoc-games.
  createAdHocGame: (data) => request('/adhoc-games', { method: 'POST', body: JSON.stringify(data) }),
  getDivision: (id) => request(`/divisions/${id}`),
  // NQT: open divisions browse + join requests.
  getOpenDivisions: () => request('/open-divisions'),
  requestToJoinDivision: (divisionId) =>
    request(`/divisions/${divisionId}/join-requests`, { method: 'POST' }),
  getLeagueJoinRequests: (leagueId) => request(`/leagues/${leagueId}/join-requests`),
  approveJoinRequest: (requestId) =>
    request(`/join-requests/${requestId}/approve`, { method: 'POST' }),
  rejectJoinRequest: (requestId) =>
    request(`/join-requests/${requestId}/reject`, { method: 'POST' }),
  // "Change Game Type" (DivisionDetail.jsx's GenerateFixturesButton): only
  // works while the division has no fixtures yet - see server/src/index.js's
  // PATCH /api/divisions/:id for the full validation/gating.
  renameDivision: (id, name) => request(`/divisions/${id}/name`, { method: 'PATCH', body: JSON.stringify({ name }) }),
  updateDivision: (id, data) => request(`/divisions/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  // Toggle "Is Open" on an existing division from Admin: Manage this League
  // - see server/src/index.js's POST /api/divisions/:id/set-open.
  setDivisionOpen: (id, isOpen) =>
    request(`/divisions/${id}/set-open`, { method: 'POST', body: JSON.stringify({ isOpen }) }),
  // League-level "Open For Registration": browse + interest registration +
  // bulk assignment into divisions. See server/src/index.js's
  // "---------- Open leagues ----------" block.
  getOpenLeagues: () => request('/open-leagues'),
  requestToJoinLeague: (leagueId) =>
    request(`/leagues/${leagueId}/interests`, { method: 'POST' }),
  getLeagueInterests: (leagueId) => request(`/leagues/${leagueId}/league-interests`),
  declineLeagueInterest: (id) =>
    request(`/league-interests/${id}/decline`, { method: 'POST' }),
  bulkAssignLeagueInterests: (interestIds, divisionId) =>
    request('/league-interests/bulk-assign', { method: 'POST', body: JSON.stringify({ interestIds, divisionId }) }),
  // Staging only (dev-app): adds made-up players with pending interests for testing the auto draw.
  seedTestLeagueInterests: (leagueId, count = 30) =>
    request(`/leagues/${leagueId}/seed-test-interests`, { method: 'POST', body: JSON.stringify({ count }) }),
  // League entry-fee payment request email (bank details, test, email unpaid players).
  getLeaguePaymentEmail: (leagueId) => request(`/leagues/${leagueId}/payment-email`),
  saveLeaguePaymentEmail: (leagueId, data) =>
    request(`/leagues/${leagueId}/payment-email`, { method: 'PUT', body: JSON.stringify(data) }),
  testLeaguePaymentEmail: (leagueId, reminder) =>
    request(`/leagues/${leagueId}/payment-email/test`, { method: 'POST', body: JSON.stringify({ reminder: !!reminder }) }),
  sendLeaguePaymentEmails: (leagueId) =>
    request(`/leagues/${leagueId}/payment-email/send`, { method: 'POST', body: JSON.stringify({ confirm: true }) }),
  // Reminder email to unpaid players already emailed: { interestIds: [...] } or { all: true }.
  chaseLeaguePaymentEmails: (leagueId, data) =>
    request(`/leagues/${leagueId}/payment-email/chase`, { method: 'POST', body: JSON.stringify({ confirm: true, ...data }) }),
  setLeagueOpen: (id, isOpenForRegistration) =>
    request(`/leagues/${id}/set-open`, { method: 'POST', body: JSON.stringify({ isOpenForRegistration }) }),
  // Admin-only: force-completes every outstanding fixture in a division (or,
  // for the league version, every division in the league) at 0-0 with no
  // winner - no player confirmation needed. See server/src/index.js's
  // closeOutstandingFixtures for the full behaviour.
  closeDivisionEarly: (divisionId) => request(`/divisions/${divisionId}/close-early`, { method: 'POST' }),
  closeLeagueEarly: (leagueId) => request(`/leagues/${leagueId}/close-early`, { method: 'POST' }),
  // Admin-only, irreversible: permanently deletes a league and every
  // division/fixture/team/pairing scoped to it. See server/src/index.js's
  // DELETE /api/leagues/:id.
  deleteLeague: (leagueId) => request(`/leagues/${leagueId}`, { method: 'DELETE' }),
  // Overall-Admin-or-assigned-League-Manager, irreversible: permanently
  // deletes a division and everything scoped to it (fixtures, teams/
  // pairings, roll-of-honour history), leaving the rest of the league
  // untouched. See server/src/index.js's DELETE /api/divisions/:id.
  deleteDivision: (divisionId) => request(`/divisions/${divisionId}`, { method: 'DELETE' }),
  getRegisteredPlayers: () => request('/registered-players'),
  addPlayer: (divisionId, playerId) =>
    request(`/divisions/${divisionId}/players`, { method: 'POST', body: JSON.stringify({ playerId }) }),
  removePlayer: (divisionId, playerId) =>
    request(`/divisions/${divisionId}/players/${playerId}`, { method: 'DELETE' }),
  quickAddPlayer: (divisionId, firstName, lastName) =>
    request(`/divisions/${divisionId}/quick-add-player`, { method: 'POST', body: JSON.stringify({ firstName, lastName }) }),
  closeLateEntry: (divisionId) =>
    request(`/divisions/${divisionId}/close-late-entry`, { method: 'POST' }),
  // Pre-tournament late entry for a double-elim knockout (see POST
  // /api/divisions/:id/late-entrants) - unlocks the roster and rebuilds the
  // bracket around the new player(s), rather than relying on a reserved
  // slot. Only succeeds while nothing in the bracket has been played yet.
  addLateEntrants: (divisionId, playerIds) =>
    request(`/divisions/${divisionId}/late-entrants`, { method: 'POST', body: JSON.stringify({ playerIds }) }),
  generateFixtures: (divisionId, data = {}) =>
    request(`/divisions/${divisionId}/generate-fixtures`, { method: 'POST', body: JSON.stringify(data) }),
  // Killer Classic / Cards Killer - see server/src/services/killer.js.
  // These divisions never generate fixtures; startKiller is their
  // equivalent of generateFixtures.
  startKiller: (divisionId) => request(`/divisions/${divisionId}/killer/start`, { method: 'POST' }),
  recordKillerShot: (divisionId, outcome, lastBall = false) =>
    request(`/divisions/${divisionId}/killer/shot`, { method: 'POST', body: JSON.stringify({ outcome, lastBall }) }),
  undoKillerShot: (divisionId) => request(`/divisions/${divisionId}/killer/undo`, { method: 'POST' }),
  resetKiller: (divisionId) => request(`/divisions/${divisionId}/killer/reset`, { method: 'POST' }),
  seedFromGroups: (divisionId, sources) =>
    request(`/divisions/${divisionId}/seed-from-groups`, { method: 'POST', body: JSON.stringify({ sources }) }),
  reorderEntrants: (divisionId, order) =>
    request(`/divisions/${divisionId}/reorder-entrants`, { method: 'POST', body: JSON.stringify({ order }) }),
  setRoundVisibility: (divisionId, round, visible) =>
    request(`/divisions/${divisionId}/rounds/${round}/visibility`, { method: 'POST', body: JSON.stringify({ visible }) }),
  hideAllRounds: (divisionId) =>
    request(`/divisions/${divisionId}/hide-all-rounds`, { method: 'POST' }),
  substitutePlayer: (divisionId, outgoingPlayerId, incomingPlayerId, reason = 'substitution') =>
    request(`/divisions/${divisionId}/substitute-player`, {
      method: 'POST',
      body: JSON.stringify({ outgoingPlayerId, incomingPlayerId, reason }),
    }),

  getFixture: (id) => request(`/fixtures/${id}`),
  // Public, unauthenticated summary for the OBS stream overlay page - no
  // Authorization header required (and none sent, even if one happens to be
  // in localStorage), since OBS Browser Source loads this URL cold.
  getOverlayFixture: (id) => request(`/overlay/fixtures/${id}`),
  // Public, unauthenticated Arena big-display board for a league - same
  // reasoning as the overlay above, but for a venue TV rather than OBS.
  getArena: (leagueId) => request(`/overlay/leagues/${leagueId}/arena`),
  // Public, unauthenticated League Table / League Fixtures - meant to be
  // embedded (e.g. an <iframe>) on another site. Same "no login available"
  // reasoning as overlay/arena above.
  getPublicLeagueTable: (leagueId) => request(`/public/leagues/${leagueId}/table`),
  getPublicLeagueFixtures: (leagueId) => request(`/public/leagues/${leagueId}/fixtures`),
  getPublicLeagueInterests: (leagueId) => request(`/public/leagues/${leagueId}/interests`),
  getPublicDivisionBracket: (divisionId) => request(`/public/divisions/${divisionId}/bracket`),
  getPublicDivisionTable: (divisionId) => request(`/public/divisions/${divisionId}/table`),
  getPublicDivisionFixtures: (divisionId) => request(`/public/divisions/${divisionId}/fixtures`),

  addTable: (leagueId, name) => request(`/leagues/${leagueId}/tables`, { method: 'POST', body: JSON.stringify({ name }) }),
  removeTable: (leagueId, tableId) => request(`/leagues/${leagueId}/tables/${tableId}`, { method: 'DELETE' }),
  scheduleFixture: (fixtureId, data) =>
    request(`/fixtures/${fixtureId}/schedule`, { method: 'POST', body: JSON.stringify(data) }),

  startTimer: (fixtureId) => request(`/fixtures/${fixtureId}/timer/start`, { method: 'POST' }),
  pauseTimer: (fixtureId) => request(`/fixtures/${fixtureId}/timer/pause`, { method: 'POST' }),
  resetTimer: (fixtureId) => request(`/fixtures/${fixtureId}/timer/reset`, { method: 'POST' }),
  startShotClock: (fixtureId, durationSeconds) =>
    request(`/fixtures/${fixtureId}/shot-clock/start`, { method: 'POST', body: JSON.stringify({ durationSeconds }) }),
  stopShotClock: (fixtureId) => request(`/fixtures/${fixtureId}/shot-clock/stop`, { method: 'POST' }),
  setFixtureTableInfo: (fixtureId, table, venue) =>
    request(`/fixtures/${fixtureId}/table-info`, { method: 'POST', body: JSON.stringify({ table, venue }) }),

  getApiKeys: () => request('/api-keys'),
  createApiKey: (label) => request('/api-keys', { method: 'POST', body: JSON.stringify({ label }) }),
  deleteApiKey: (id) => request(`/api-keys/${id}`, { method: 'DELETE' }),

  // Backup, restore & wipe (Overall-Admin-only) - see server/src/index.js's
  // GET/POST /api/admin/backup|restore|wipe.
  //
  // Bypasses the JSON-only `request()` helper: the response is the raw
  // db.json body with a Content-Disposition filename, not a parsed API
  // result, so this reads it as a blob and triggers a real browser download
  // instead of returning data to the caller.
  downloadBackup: async () => {
    const token = getStoredToken();
    const res = await fetch(`${BASE}/admin/backup`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Request failed: ${res.status}`);
    }
    const disposition = res.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="([^"]+)"/);
    const filename = match ? match[1] : 'cuesense-backup.json';
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },
  restoreBackup: (data) => request('/admin/restore', { method: 'POST', body: JSON.stringify(data) }),
  wipeAllData: () => request('/admin/wipe', { method: 'POST' }),
  setAlternativeBreaking: (fixtureId, enabled) =>
    request(`/fixtures/${fixtureId}/alternative-breaking`, { method: 'POST', body: JSON.stringify({ enabled }) }),
  // clientRequestId is an optional client-generated id (see scoringQueue.js)
  // that lets a retried call after a dropped connection be recognised as a
  // no-op replay by the server instead of double-recording the frame.
  recordFrame: (fixtureId, winnerPlayerId, method, breaker, clientRequestId) =>
    request(`/fixtures/${fixtureId}/frames`, { method: 'POST', body: JSON.stringify({ winnerPlayerId, method, breaker, clientRequestId }) }),
  undoLastFrame: (fixtureId) => request(`/fixtures/${fixtureId}/frames/last`, { method: 'DELETE' }),
  submitResult: (fixtureId) => request(`/fixtures/${fixtureId}/submit-result`, { method: 'POST' }),
  // Scan a paper score card (see server/src/index.js "Scan a paper score card").
  // scanScoreCard sends the photo (multipart, so it bypasses the JSON-only
  // request() helper like uploadGuide does) and returns the transcribed boxes
  // without recording anything; applyScoreCard records the reviewed frames.
  scanScoreCard: async (fixtureId, photo, homeName, awayName) => {
    const token = getStoredToken();
    const formData = new FormData();
    formData.append('homeName', homeName || '');
    formData.append('awayName', awayName || '');
    formData.append('photo', photo, 'scorecard.jpg');
    let res;
    try {
      res = await fetch(`${BASE}/fixtures/${fixtureId}/scan-score-card`, {
        method: 'POST',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: formData,
      });
    } catch (err) {
      throw new Error('Network error - the photo did not reach the server');
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(body.error || `Request failed: ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return body;
  },
  applyScoreCard: (fixtureId, frames) =>
    request(`/fixtures/${fixtureId}/apply-score-card`, { method: 'POST', body: JSON.stringify({ frames }) }),
  confirmResult: (fixtureId) => request(`/fixtures/${fixtureId}/confirm-result`, { method: 'POST' }),
  disputeResult: (fixtureId, reason) =>
    request(`/fixtures/${fixtureId}/dispute-result`, { method: 'POST', body: JSON.stringify({ reason }) }),
  addFixtureReferee: (fixtureId, email) =>
    request(`/fixtures/${fixtureId}/referee`, { method: 'POST', body: JSON.stringify({ email }) }),
  getRefereeCandidates: (fixtureId) => request(`/fixtures/${fixtureId}/referee-candidates`),
  addFixtureRefereeById: (fixtureId, userId) =>
    request(`/fixtures/${fixtureId}/referee`, { method: 'POST', body: JSON.stringify({ userId }) }),
  removeFixtureReferee: (fixtureId, userId) =>
    request(`/fixtures/${fixtureId}/referee/${userId}`, { method: 'DELETE' }),
  claimNoShow: (fixtureId, legNumber) =>
    request(`/fixtures/${fixtureId}/no-show`, { method: 'POST', body: JSON.stringify({ legNumber: legNumber ?? undefined }) }),
  authorizeNoShow: (fixtureId, legNumber) =>
    request(`/fixtures/${fixtureId}/no-show/authorize`, { method: 'POST', body: JSON.stringify({ legNumber: legNumber ?? undefined }) }),

  // Teams (team divisions only)
  createTeam: (divisionId, name) =>
    request(`/divisions/${divisionId}/teams`, { method: 'POST', body: JSON.stringify({ name }) }),
  removeTeam: (divisionId, teamId) =>
    request(`/divisions/${divisionId}/teams/${teamId}`, { method: 'DELETE' }),
  addTeamPlayer: (teamId, playerId) =>
    request(`/teams/${teamId}/players`, { method: 'POST', body: JSON.stringify({ playerId }) }),
  removeTeamPlayer: (teamId, playerId) =>
    request(`/teams/${teamId}/players/${playerId}`, { method: 'DELETE' }),

  // Pairings (doubles/triples divisions only)
  createPairing: (divisionId, name) =>
    request(`/divisions/${divisionId}/pairings`, { method: 'POST', body: JSON.stringify({ name }) }),
  removePairing: (divisionId, pairingId) =>
    request(`/divisions/${divisionId}/pairings/${pairingId}`, { method: 'DELETE' }),
  addPairingPlayer: (pairingId, playerId) =>
    request(`/pairings/${pairingId}/players`, { method: 'POST', body: JSON.stringify({ playerId }) }),
  removePairingPlayer: (pairingId, playerId) =>
    request(`/pairings/${pairingId}/players/${playerId}`, { method: 'DELETE' }),

  // Leg scoring (team fixtures only)
  nominateLeg: (fixtureId, legNumber, homePlayerId, awayPlayerId) =>
    request(`/fixtures/${fixtureId}/legs/${legNumber}/nominate`, {
      method: 'POST',
      body: JSON.stringify({ homePlayerId, awayPlayerId }),
    }),
  setLegAlternativeBreaking: (fixtureId, legNumber, enabled) =>
    request(`/fixtures/${fixtureId}/legs/${legNumber}/alternative-breaking`, { method: 'POST', body: JSON.stringify({ enabled }) }),
  // See recordFrame above for what clientRequestId does.
  recordLegFrame: (fixtureId, legNumber, winnerPlayerId, method, breaker, clientRequestId) =>
    request(`/fixtures/${fixtureId}/legs/${legNumber}/frames`, {
      method: 'POST',
      body: JSON.stringify({ winnerPlayerId, method, breaker, clientRequestId }),
    }),
  undoLastLegFrame: (fixtureId, legNumber) =>
    request(`/fixtures/${fixtureId}/legs/${legNumber}/frames/last`, { method: 'DELETE' }),
  submitLegResult: (fixtureId, legNumber) =>
    request(`/fixtures/${fixtureId}/legs/${legNumber}/submit-result`, { method: 'POST' }),
  confirmLegResult: (fixtureId, legNumber) =>
    request(`/fixtures/${fixtureId}/legs/${legNumber}/confirm-result`, { method: 'POST' }),
  disputeLegResult: (fixtureId, legNumber, reason) =>
    request(`/fixtures/${fixtureId}/legs/${legNumber}/dispute-result`, { method: 'POST', body: JSON.stringify({ reason }) }),

  getPlayerProfile: (playerId) => request(`/players/${playerId}`),
  // Venue Visits + Memberships cards on the player profile (own profile,
  // admins and Venue Managers only - 403 for anyone else).
  getPlayerVenues: (playerId) => request(`/players/${playerId}/venues`),

  // Player messaging (1-to-1 chat, blocking, abuse reports) - see the
  // "Player messaging" section of server/src/index.js. Not mirrored in the
  // static demo build (demoApi), so callers use optional chaining on
  // api.getMessageSummary where the demo build must not break.
  getMessageSummary: () => request('/messages/summary'),
  // Fortnightly game reminders (not in demoApi - callers check they exist).
  getMyDueGames: () => request('/players/me/due-games'),
  getFixtureReminders: (leagueId) => request(`/leagues/${leagueId}/fixture-reminders`),
  setFixtureReminders: (leagueId, enabled) => request(`/leagues/${leagueId}/fixture-reminders`, { method: 'PUT', body: JSON.stringify({ enabled }) }),
  testFixtureReminder: (leagueId) => request(`/leagues/${leagueId}/fixture-reminders/test`, { method: 'POST', body: JSON.stringify({}) }),
  // Push notifications + app-icon badge (not in demoApi - callers check they exist).
  getNotificationSummary: () => request('/notifications/summary'),
  getPushConfig: () => request('/push/config'),
  pushSubscribe: (subscription) => request('/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription }) }),
  pushUnsubscribe: (endpoint) => request('/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint }) }),
  pushTest: () => request('/push/test', { method: 'POST', body: JSON.stringify({}) }),
  getMessageThreads: () => request('/messages/threads'),
  getMessageContacts: (q = '') => request(`/messages/contacts?q=${encodeURIComponent(q)}`),
  getMessageThread: (userId) => request(`/messages/with/${userId}`),
  sendMessage: (userId, body) =>
    request(`/messages/with/${userId}`, { method: 'POST', body: JSON.stringify({ body }) }),
  getMessageBlocks: () => request('/messages/blocks'),
  getMailStatus: () => request('/admin/mail/status'),
  // Admin > Server Performance: GET /api/admin/server/metrics?range=1h|6h|24h|7d.
  getServerMetrics: (range = '24h') => request(`/admin/server/metrics?range=${encodeURIComponent(range)}`),
  sendServerAlertTest: () => request('/admin/server/alert-test', { method: 'POST' }),
  sendTestEmail: () => request('/admin/mail/test', { method: 'POST' }),
  sendTestMembershipExpiryEmail: () => request('/admin/mail/test-membership-expiry', { method: 'POST' }),
  sendTestMembershipExpiredEmail: () => request('/admin/mail/test-membership-expired', { method: 'POST' }),
  getMessageEmailPreference: () => request('/messages/email-preference'),
  setMessageEmailPreference: (emailMessageAlerts) =>
    request('/messages/email-preference', { method: 'POST', body: JSON.stringify({ emailMessageAlerts }) }),
  blockUser: (userId) => request(`/messages/blocks/${userId}`, { method: 'POST' }),
  unblockUser: (userId) => request(`/messages/blocks/${userId}`, { method: 'DELETE' }),
  reportMessageUser: (userId, reason) =>
    request('/messages/reports', { method: 'POST', body: JSON.stringify({ userId, reason }) }),
  getMessageReportSummary: () => request('/message-reports/summary'),
  getMessageReports: () => request('/message-reports'),
  handleMessageReport: (id, data) =>
    request(`/message-reports/${id}/handle`, { method: 'POST', body: JSON.stringify(data) }),
};

export const api = DEMO_MODE ? demoApi : networkApi;

// Bar Staff Portal (client/src/pages/BarStaffPortal.jsx, BarStaffMember.jsx): the same
// calls as the Venue Manager Portal, but against /api/bar-staff/* (see BAR_STAFF_ROUTES in
// server/src/index.js for what Bar Staff are allowed to reach). Everything else falls
// through to the normal api.
const barStaffNetworkApi = {
  streamVenueCheckins: (venueId, opts) => streamCheckins('/bar-staff', venueId, opts),
  setVenueJoinPolicy: (venueId, joinPolicy) =>
    request(`/bar-staff/venues/${encodeURIComponent(venueId)}/join-policy`, { method: 'POST', body: JSON.stringify({ joinPolicy }) }),
  setVenueExpiryEmails: (venueId, enabled) =>
    request(`/bar-staff/venues/${encodeURIComponent(venueId)}/expiry-emails`, { method: 'POST', body: JSON.stringify({ enabled }) }),
  setVenueExpiredEmails: (venueId, enabled) =>
    request(`/bar-staff/venues/${encodeURIComponent(venueId)}/expired-emails`, { method: 'POST', body: JSON.stringify({ enabled }) }),
  getVenueJoinRequests: (venueId) => request(`/bar-staff/join-requests?venueId=${encodeURIComponent(venueId)}`),
  decideVenueJoinRequest: (id, decision) =>
    request(`/bar-staff/join-requests/${encodeURIComponent(id)}/${decision === 'approve' ? 'approve' : 'decline'}`, { method: 'POST' }),
  getMyManagedVenues: () => request('/bar-staff/venues'),
  getVenueManagerStatus: (venueId) => request(`/bar-staff/status?venueId=${encodeURIComponent(venueId)}`),
  getVenueBookings: (venueId, refresh = false) =>
    request(`/bar-staff/bookings?venueId=${encodeURIComponent(venueId)}${refresh ? '&refresh=1' : ''}`),
  setVenueBookingPaid: (venueId, bookingId, paid) =>
    request(`/bar-staff/bookings/${encodeURIComponent(bookingId)}/paid`, { method: 'POST', body: JSON.stringify({ venueId, paid }) }),
  streamVenueBookings: async (venueId, { onUpdate, onOpen, signal } = {}) => {
    const token = getStoredToken();
    const res = await fetch(`${BASE}/bar-staff/bookings/stream?venueId=${encodeURIComponent(venueId)}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`Live updates unavailable (${res.status})`);
    if (onOpen) onOpen();
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut;
      while ((cut = buffer.indexOf('\n\n')) >= 0) {
        const chunk = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        if (/^event: bookings$/m.test(chunk) && onUpdate) onUpdate();
      }
    }
  },
  getWalkinTables: (venueId) =>
    request(`/bar-staff/walkin-tables?venueId=${encodeURIComponent(venueId)}`),
  bookWalkin: (venueId, tableId, start, minutes, player = {}) =>
    request('/bar-staff/walkins', {
      method: 'POST',
      body: JSON.stringify({ venueId, tableId, start, minutes, ...player }),
    }),
  cancelWalkin: (venueId, bookingId) =>
    request(`/bar-staff/bookings/${encodeURIComponent(bookingId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ venueId }),
    }),
  cancelBlock: (venueId, eventId) =>
    request(`/bar-staff/blocks/${encodeURIComponent(eventId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ venueId }),
    }),
  bookAllTables: (venueId, day, opts = {}) =>
    request('/bar-staff/walkins/book-all-tables', {
      method: 'POST',
      body: JSON.stringify({ venueId, day, ...opts }),
    }),
  getTableAvailability: (venueId, day) =>
    request(`/bar-staff/table-availability?venueId=${encodeURIComponent(venueId)}&day=${encodeURIComponent(day)}`),
  getVenueManagerDuePlayers: (venueId, months) =>
    request(`/bar-staff/status/players?venueId=${encodeURIComponent(venueId)}&months=${months}`),
  searchVenuePlayers: (venueId, q = '') =>
    request(`/bar-staff/players?venueId=${encodeURIComponent(venueId)}&q=${encodeURIComponent(q)}`),
  renewVenuePlayer: (venueId, playerId, months) =>
    request(`/bar-staff/players/${playerId}/renew`, {
      method: 'POST',
      body: JSON.stringify({ venueId, months }),
    }),
  setVenuePlayerDates: (venueId, playerId, startDate, endDate) =>
    request(`/bar-staff/players/${encodeURIComponent(playerId)}/membership-dates`, {
      method: 'POST',
      body: JSON.stringify({ venueId, startDate, endDate }),
    }),
  removeVenuePlayer: (venueId, playerId) =>
    request(`/bar-staff/players/${encodeURIComponent(playerId)}?venueId=${encodeURIComponent(venueId)}`, { method: 'DELETE' }),
  venueCheckin: (venueId, uid) =>
    request('/bar-staff/checkins', { method: 'POST', body: JSON.stringify({ venueId, uid }) }),
  getVenueMember: (venueId, userId) =>
    request(`/bar-staff/players/${encodeURIComponent(userId)}/membership?venueId=${encodeURIComponent(venueId)}`),
  addPlayerToVenue: (venueId, userId) =>
    request(`/bar-staff/players/${encodeURIComponent(userId)}/venue`, { method: 'POST', body: JSON.stringify({ venueId }) }),
  getVenueCheckinsToday: (venueId, all = false) =>
    request(`/bar-staff/checkins?venueId=${encodeURIComponent(venueId)}${all ? '&all=1' : ''}`),
  clearVenueCheckins: (venueId) =>
    request('/bar-staff/checkins/clear', { method: 'POST', body: JSON.stringify({ venueId }) }),
  deleteVenueCheckin: (venueId, id) =>
    request(`/bar-staff/checkins/${encodeURIComponent(id)}?venueId=${encodeURIComponent(venueId)}`, { method: 'DELETE' }),
  linkVenueCard: (venueId, playerId, uid, label = '') =>
    request(`/bar-staff/players/${playerId}/cards`, { method: 'POST', body: JSON.stringify({ venueId, uid, label }) }),
  unlinkVenueCard: (venueId, playerId, uid) =>
    request(`/bar-staff/players/${playerId}/cards/${encodeURIComponent(uid)}?venueId=${encodeURIComponent(venueId)}`, { method: 'DELETE' }),
  getCheckinTag: (venueId, rotate = false) =>
    request('/bar-staff/checkin-tag', { method: 'POST', body: JSON.stringify({ venueId, rotate }) }),
  getVenueTableBooking: (venueId) => request(`/bar-staff/table-booking?venueId=${encodeURIComponent(venueId)}`),
  getVenueTableDay: (venueId, day) =>
    request(`/bar-staff/table-booking/day?venueId=${encodeURIComponent(venueId)}&day=${encodeURIComponent(day)}`),
  addVenueTableBooking: (body) => request('/bar-staff/table-bookings', { method: 'POST', body: JSON.stringify(body) }),
  cancelVenueTableBooking: (id) => request(`/bar-staff/table-bookings/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
};

export const barStaffApi = DEMO_MODE ? demoApi : { ...networkApi, ...barStaffNetworkApi };
