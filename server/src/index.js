import express from 'express';
import cors from 'cors';
import compression from 'compression';
import crypto from 'crypto';
import { v4 as uuid } from 'uuid';
import { existsSync, mkdirSync, unlinkSync, readFileSync, writeFileSync } from 'fs';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { readDb, writeDb, resetDb, restoreDb, DATA_DIR } from './db.js';
import { sendMail, baseUrlFor, escapeHtml, emailHtml, getMailLog, mailSettings } from './mailer.js';
import { loadVapid, sendWebPush } from './webpush.js';
import { generateRoundRobin, generateRoundRobinDouble } from './services/roundRobin.js';
import { buildBracketRounds, buildDoubleElimBracket, RESERVED_SLOT } from './services/bracket.js';
import { nextRound as adaptiveNextRound } from './services/adaptiveDoubleElim.js';
import { computeStandings, parseScoring, resolveScoring, describeLeagueScoring, DEFAULT_SCORING } from './services/standings.js';
import { computeTeamStandings } from './services/teamStandings.js';
import { computeTourStandings } from './services/tours.js';
import { buildPlayerProfile } from './services/playerProfile.js';
import { initKillerState, recordShot as recordKillerShot, undoLastShot as undoLastKillerShot, KILLER_TYPES, CARDS_KILLER_MAX_PLAYERS } from './services/killer.js';
import { ApiError } from './errors.js';
import {
  CLASSIFICATIONS,
  hashPassword,
  verifyPassword,
  generateTempPassword,
  createSessionToken,
  verifySessionToken,
  publicUser,
  requireAuth,
  optionalAuth,
  requireAdmin,
  requireAnyAdmin,
  assertLeagueAccess,
  requireVenueManager,
  assertVenueAccess,
  venueSubscription,
  generateApiKeyValue,
  hashApiKey,
} from './userAuth.js';
import { recordAudit } from './services/auditLog.js';
import { registerPlayerBookingRoutes } from './routes/playerBookings.js';
import { registerBookAllTablesRoute } from './routes/bookAllTables.js';
import { registerTableBookingRoutes } from './routes/tableBookings.js';
import { registerCueBookingsCardRoutes } from './routes/cueBookingsCard.js';
import { registerVenueFormRoutes } from './routes/venueForms.js';
import { registerVenueMenuRoutes } from './routes/venueMenu.js';
import { registerAskTheRefRoutes } from './routes/askTheRef.js';
import { registerVenueEmailTestRoute, startMembershipExpiryEmailJob, expiryEmailSentAt, expiredEmailSentAt } from './venueEmails.js';
import { registerLeaguePaymentEmailRoutes } from './leaguePaymentEmail.js';
import { registerFixtureReminders, startFixtureReminderJob, dueGamesForUser, syncReleaseStamps } from './fixtureReminders.js';
import { registerTopSpinSingleLeagueRoute } from './routes/registerTopSpinSingleLeague.js';
import { registerSocialPostsRoutes } from './routes/socialPosts.js';
import { registerDailyJobsRoutes } from './routes/dailyJobs.js';
import { registerServerPerformanceRoutes } from './routes/serverPerformance.js';
import { registerVirtualTrainingRoutes } from './routes/virtualTraining.js';
import { registerPoolAcademyRoutes } from './routes/poolAcademy.js';
import { registerVtMatchRoutes } from './routes/vtMatch.js';

const STATUSES = ['active', 'suspended'];

// Late-entrant reserved bye slots (knockout only, singles only - see
// quick-add-player and claim-reserved-slot below). Up to this many round-1
// entrants are held back from normal pairing at fixture-generation time and
// seeded alone into their own bye box instead - see buildBracketRounds'
// reservedCount doc (server/src/services/bracket.js) for the full design,
// and generateKnockoutFixtures/generateDoubleElimFixtures below for how the
// resulting box is left deliberately unresolved until a late entrant claims
// it or an admin closes late entry for the division. Applied to BOTH
// knockout formats uniformly - buildDoubleElimBracket's loser-count math
// was extended (see its own comments) specifically so this could go beyond
// the single reserved pair an earlier, reverted version of this feature
// shipped with.
//
// Set to 0 to turn the whole feature off (temporarily, pending a rethink -
// Aug 2026): reservedByeCountFor floors at 0 regardless of entrant count,
// so generateKnockoutFixtures/generateDoubleElimFixtures never create a
// reserved box, and quick-add-player's "claim a reserved slot" path never
// finds one to claim (falling straight through to its existing "no
// reserved late-entrant slot is open" error once fixtures exist). Nothing
// else here was touched - the surrounding plumbing (routes, claim logic,
// close-late-entry, the client's "Reserved" labeling) is all still in
// place and will work again unchanged the moment this is raised above 0.
// Does not affect divisions whose fixtures were already generated while
// this was non-zero - any reserved boxes they already have stay as they
// are unless an admin claims or closes them.
const MAX_RESERVED_BYE_COUNT = 0;

// Caps how many round-1 boxes can be reserved for late entrants relative to
// the field size, so a small division doesn't end up mostly byes - always
// leaves at least one real round-1 match. Every knockout division gets as
// many reserved slots as this allows (up to MAX_RESERVED_BYE_COUNT) - not
// currently an admin-configurable per-division setting.
function reservedByeCountFor(entrantCount) {
  return Math.max(0, Math.min(MAX_RESERVED_BYE_COUNT, Math.floor(entrantCount / 2) - 1));
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_DIST = path.join(__dirname, '..', '..', 'client', 'dist');

const app = express();
app.use(cors());
// Gzip/brotli-compress every response (JSON API payloads, and the built
// client's JS/CSS/HTML if served from here) - cuts payload size roughly
// 70-80% for JSON/text, which matters most on slow mobile connections.
app.use(compression());
app.use(express.json({ limit: '20mb' })); // season CSV/Excel imports can be a few hundred rows; a full-system backup restore (see POST /api/admin/restore) can be larger still

const asyncRoute = (fn) => (req, res, next) => {
  try {
    fn(req, res);
  } catch (err) {
    next(err);
  }
};

// Free Play: a 2-player free-style singles game with no race-to-frames
// target - see the fuller comment further down (above where Killer Classic/
// Cards Killer are documented) for how this differs from every other
// format. Declared here, ahead of SCHEDULING_TYPES, purely so it can be
// used in that array below without a temporal-dead-zone error.
const FREE_PLAY = 'free_play';

const SCHEDULING_TYPES = ['round_robin_single', 'round_robin_double', 'knockout_single_elim', 'knockout_double_elim', 'knockout_double_elim_pcdek', 'knockout_double_elim_adek', FREE_PLAY, ...KILLER_TYPES];
// Divisions using any double-elimination format share almost all downstream
// logic (champion detection, knockout-only UI, public bracket view) - only
// fixture *generation* (generateDoubleElimFixtures / generatePCDEKFixtures,
// see each below) and late-entrant rebuild (which only 'knockout_double_elim'
// supports) differ.
const DOUBLE_ELIM_TYPES = ['knockout_double_elim', 'knockout_double_elim_pcdek', 'knockout_double_elim_adek'];

// "Adaptive Double Elimination Knockout" (ADEK). The odd one out among the
// double-elim formats: every other one builds its ENTIRE fixture graph at
// generation time and then reactively swaps entrants between boxes to dodge
// rematches. ADEK builds ONE ROUND AT A TIME - each round's pairings are
// computed only once the previous round's results are in, by
// services/adaptiveDoubleElim.js. That is what lets it GUARANTEE no rematch
// before the Losers Final / Winners Final / Grand Final, which a fixed
// routing graph provably cannot (see generatePCDEKFixtures' comment for that
// proof - it is correct, and it is a proof about FIXED routing, which is
// exactly the assumption this format drops).
//
// Consequences of being round-at-a-time, all deliberate:
//   * no nextFixtureId / loserNextFixtureId anywhere, so the reactive
//     placement engine (propagateWinner/propagateLoser/avoidRematchOn-
//     Placement) never touches these fixtures - ADEK does its own pairing.
//   * later rounds simply do not exist until they are earned. Rounds are
//     appended by appendAdaptiveRoundsIfDue() below.
//   * NO bracket reset - a single Grand Final decides the title (see the
//     guard in checkGrandFinalReset).
//   * late-entrant rebuild is not supported (nothing to rebuild).
const ADEK = 'knockout_double_elim_adek';

// Killer Classic / Cards Killer (see server/src/services/killer.js) are not
// match-based at all - a single free-for-all game runs for the whole
// division, so these two scheduling types never generate Fixture records
// and never go through generate-fixtures. Their entire live state
// (turn order, lives, current player, deck for Cards Killer) lives on
// division.killer instead - see POST /api/divisions/:id/killer/start below
// and the routes that follow it. Both are forced to entryType 'singles'
// (see createDivision/PATCH below) since "team" or "pairing" doesn't map
// onto a game with no fixed sides, and both ignore raceTo/legsPerMatch/
// pairingSize entirely - division.startingLives (default 3, matching both
// rule sheets' "three tally marks") replaces raceTo as this format's one
// game-length setting.

// Free Play (scheduling: FREE_PLAY = 'free_play') - "2 player free style
// without frame count target". Unlike Killer, this DOES go through the
// normal Fixture/generate-fixtures engine (it falls into
// generateRoundRobinFixtures' default branch, same as round_robin_single)
// and frames are still recorded one at a time exactly as normal - the only
// difference is there's no raceTo to reach. Forced to entryType 'singles'
// at creation (see createDivision/POST /api/adhoc-games/PATCH below), same
// reasoning as Killer, and division.raceTo/fixture.raceTo are both null.
// Two consequences of a null raceTo, handled specifically where they occur:
//   * POST /api/fixtures/:id/frames' "race target reached" guard is skipped
//     entirely when fixture.raceTo is null - otherwise `0 >= null` is true
//     in JS and would block the very first frame.
//   * POST /api/fixtures/:id/submit-result finishes a Free Play fixture
//     immediately (status -> 'completed' in the same request, winner =
//     whichever side currently has more frames) rather than moving it to
//     'pending_confirmation' and waiting on both sides - either player can
//     end their own Free Play match without the opponent also confirming.
//     Submitting while scores are level is rejected (there's no target to
//     break the tie by, so the frame history has to do it).

// ---------- Accounts & auth ----------
// One account model, one login. `db.users` holds everyone; `isAdmin` and
// `isCaptain` are just boolean flags on an account rather than a separate
// kind of account. Anyone can self-register (POST /users/register), and an
// admin can flag any account as admin and/or captain from the user
// management screen, or via the season CSV/Excel import.

app.post('/api/auth/login', asyncRoute((req, res) => {
  const { email, password } = req.body;
  if (!email || !password) throw new ApiError(400, 'Email and password are required');

  const db = readDb();
  const normalizedEmail = email.trim().toLowerCase();
  const user = db.users.find((u) => u.email.toLowerCase() === normalizedEmail);
  if (!user || !verifyPassword(password, user.passwordHash)) {
    throw new ApiError(401, 'Invalid email or password');
  }
  if (user.status === 'suspended') {
    throw new ApiError(403, 'This account has been suspended');
  }

  const { token, expiresAt } = createSessionToken(user.id);
  res.json({ token, expiresAt, user: publicUser(user) });
}));

// Consumes a password-reset link generated by an admin from a player's
// profile page (see POST /api/admin/users/:id/send-reset-link below) -
// public/unauthenticated, since the whole point is for someone who's lost
// access to their password to be able to set a new one. The token itself is
// the credential here (a long random value, single-use, short-lived), so
// there's nothing else to check the requester's identity against.
app.post('/api/auth/reset-password/:token', asyncRoute((req, res) => {
  const { newPassword } = req.body;
  if (!newPassword || newPassword.length < 8) throw new ApiError(400, 'New password must be at least 8 characters');

  const db = readDb();
  const reset = db.passwordResets.find((r) => r.token === req.params.token);
  if (!reset) throw new ApiError(404, 'This reset link is invalid');
  if (reset.usedAt) throw new ApiError(400, 'This reset link has already been used - request a new one from the Log In page, or ask an admin');
  if (Date.now() > reset.expiresAt) throw new ApiError(400, 'This reset link has expired - request a new one from the Log In page, or ask an admin');

  const user = db.users.find((u) => u.id === reset.userId);
  if (!user) throw new ApiError(404, 'Account not found');

  user.passwordHash = hashPassword(newPassword);
  reset.usedAt = new Date().toISOString();
  writeDb(db);
  res.json({ ok: true });
}));

// Self-service "Forgot password": a logged-out player asks for a reset link to
// be emailed to them. Public/unauthenticated, so it is deliberately careful:
//  * Always answers the same generic 200, whether or not the email matches an
//    account (no account enumeration), and answers BEFORE any email is sent so
//    response time doesn't reveal it either.
//  * Rate limited in memory (resets on deploy/restart): 5 requests per IP per
//    15 min (429), and at most 3 emails per address per hour (silently skipped).
//  * Suspended and synthetic walk-in (@no-login.cuesense) accounts get nothing.
//  * Earlier links stay valid until they expire or are used (so opening an older
//    email still works); at most 5 unused links are kept live per account.
// The link is the same single-use, 1-hour token the admin flow creates, consumed
// by POST /api/auth/reset-password/:token.
const FORGOT_IP_LIMIT = 5;
const FORGOT_IP_WINDOW_MS = 15 * 60 * 1000;
const FORGOT_EMAIL_LIMIT = 3;
const FORGOT_EMAIL_WINDOW_MS = 60 * 60 * 1000;
const forgotHitsByIp = new Map();
const forgotHitsByEmail = new Map();

function recentHits(map, key, windowMs) {
  const now = Date.now();
  const hits = (map.get(key) || []).filter((t) => now - t < windowMs);
  map.set(key, hits);
  if (map.size > 5000) {
    for (const [k, v] of map) if (!v.some((t) => now - t < windowMs)) map.delete(k);
  }
  return hits;
}

app.post('/api/auth/forgot-password', asyncRoute((req, res) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  if (!email || email.length > 254 || !/^[^@\s]+@[^@\s]+$/.test(email)) {
    throw new ApiError(400, 'Please enter a valid email address');
  }
  const ip = String(req.headers['fly-client-ip'] || req.ip || 'unknown');
  const ipHits = recentHits(forgotHitsByIp, ip, FORGOT_IP_WINDOW_MS);
  if (ipHits.length >= FORGOT_IP_LIMIT) {
    throw new ApiError(429, 'Too many requests - please wait a few minutes and try again');
  }
  ipHits.push(Date.now());

  const generic = { ok: true, message: 'If an account exists for that email, a reset link is on its way. It works once and expires in 1 hour.' };

  const emailHits = recentHits(forgotHitsByEmail, email, FORGOT_EMAIL_WINDOW_MS);
  if (emailHits.length >= FORGOT_EMAIL_LIMIT) return res.json(generic);
  emailHits.push(Date.now());

  const db = readDb();
  const user = db.users.find((u) => (u.email || '').toLowerCase() === email);
  if (!user || user.status === 'suspended' || /@no-login\.cuesense$/.test(user.email || '')) {
    return res.json(generic);
  }

  const nowIso = new Date().toISOString();
  // Housekeeping: drop links that expired more than a day ago, and keep at most
  // the 4 newest still-unused links for this account (the new one makes 5).
  db.passwordResets = db.passwordResets.filter((r) => Date.now() - r.expiresAt < 24 * 60 * 60 * 1000);
  const liveForUser = db.passwordResets
    .filter((r) => r.userId === user.id && !r.usedAt && r.expiresAt > Date.now())
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  const dropIds = new Set(liveForUser.slice(4).map((r) => r.id));
  if (dropIds.size) db.passwordResets = db.passwordResets.filter((r) => !dropIds.has(r.id));
  const token = crypto.randomBytes(32).toString('hex');
  db.passwordResets.push({
    id: uuid(),
    userId: user.id,
    token,
    createdAt: nowIso,
    expiresAt: Date.now() + 60 * 60 * 1000, // 1 hour
    usedAt: null,
    requestedBy: 'self',
  });
  writeDb(db);

  const resetLink = `${baseUrlFor(req)}/reset-password?token=${token}`;
  const first = user.firstName || 'there';
  res.json(generic);
  sendMail({
    to: user.email,
    toName: `${user.firstName || ''} ${user.lastName || ''}`.trim() || undefined,
    subject: 'Reset your Cue Sense password',
    text: `Hi ${first},\n\nSomeone (hopefully you) asked to reset the password for your Cue Sense account. Use this link to choose a new one:\n${resetLink}\n\nThe link works once and expires in 1 hour. If you didn't ask for this, you can ignore this email - your password won't change.`,
    html: emailHtml('Reset your password', `<p>Hi ${escapeHtml(first)},</p><p>Someone (hopefully you) asked to reset the password for your Cue Sense account.</p><p><a href="${escapeHtml(resetLink)}" style="display:inline-block;background:#166534;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Choose a new password</a></p><p style="color:#555;font-size:13px">The link works once and expires in 1 hour. If you didn't ask for this, you can ignore this email - your password won't change.</p>`),
  });
}));

// Admin-only email diagnostics: whether MailerSend is configured on this server,
// the last few send outcomes (in memory, addresses masked), and a test send to
// the calling admin's own address that reports MailerSend's actual answer.
app.get('/api/admin/mail/status', requireAdmin, asyncRoute((req, res) => {
  res.json({ ...mailSettings(), recent: getMailLog() });
}));

app.post('/api/admin/mail/test', requireAdmin, asyncRoute((req, res) => {
  const to = req.auth.user.email;
  sendMail({
    to,
    toName: `${req.auth.user.firstName || ''} ${req.auth.user.lastName || ''}`.trim() || undefined,
    subject: 'Cue Sense test email',
    text: 'This is a test email from Cue Sense League Management. If you can read this, email sending works.',
    html: emailHtml('Test email', '<p>This is a test email from Cue Sense League Management. If you can read this, email sending works.</p>'),
  }).then((result) => {
    res.json({ ...result, sentTo: to, ...mailSettings(), recent: getMailLog() });
  });
}));

// Top Spin membership-expiry email: admin-only TEST send (see venueEmails.js).
registerVenueEmailTestRoute(app, { requireAdmin, asyncRoute, sendMail, getMailLog, mailSettings });
// Automatic 5-day membership-expiry emails (production only, per-venue switch).
startMembershipExpiryEmailJob({ readDb, writeDb, sendMail, membershipAt, canEmail, recordAudit });
// League entry-fee payment request email (bank details, test send, email unpaid players) - see leaguePaymentEmail.js.
registerLeaguePaymentEmailRoutes(app, { requireAnyAdmin, assertLeagueAccess, asyncRoute, ApiError, readDb, writeDb, sendMail, canEmail, recordAudit });
// Fortnightly "games to play" reminders, per league (see fixtureReminders.js).
registerFixtureReminders(app, { requireAuth, requireAdmin, requireAnyAdmin, requireVenueManager, assertVenueAccess, assertLeagueAccess, asyncRoute, ApiError, readDb, writeDb, sendMail, isRoundVisible, recordAudit });
startFixtureReminderJob({ readDb, writeDb, sendMail, canEmail, pushToUser, badgeCountFor: (db, u) => notificationCounts(db, u).total, isRoundVisible, recordAudit });
// Top Spin + Top Spin Singles League sign-up link (Matt, 2026-10-27) - see routes/registerTopSpinSingleLeague.js.
registerTopSpinSingleLeagueRoute(app, {
  asyncRoute, ApiError, readDb, writeDb, uuid, verifyPassword, hashPassword, createSessionToken, publicUser,
  createUserAccount, ensureMembership, membershipAt, pendingJoinRequest, recordAudit, userDisplayName, notifyCheckinStreams,
});

// Registering from the Top Spin check-in tag (Matt, 2026-10-15): the tag's link carries the
// venue's checkinTagToken. For Top Spin ONLY, the sign-up page presets the venue (looked up
// from the token, not changeable) and the new account joins straight away even when the
// venue's join policy is 'approval' - the player is standing at the bar. Any other venue's
// tag is ignored here and gets the normal sign-up form. Top Spin is matched by name, the same
// way wixSiteIdForVenue does.
function topSpinVenueForTagToken(db, token) {
  const t = String(token || '');
  if (!t) return null;
  const venue = db.venues.find((v) => v.checkinTagToken && v.checkinTagToken === t);
  return venue && /^\s*top\s*spin\b/i.test(venue.name || '') ? venue : null;
}

// Public (logged-out players use it): which venue a scanned tag registers people at.
// Returns only the venue's name, and only for a Top Spin tag.
app.get('/api/checkin/:token/signup-venue', asyncRoute((req, res) => {
  const venue = topSpinVenueForTagToken(readDb(), req.params.token);
  res.json({ venueName: venue ? venue.name : null });
}));

// /RegisterTopSpin is on the printed Top Spin check-in poster's QR code (Matt, 2026-10-25), so
// that page now forwards players to Top Spin's bar check-in link (/checkin/<token>): sign in
// (or "Create one", which joins Top Spin straight away via the token), get checked in, see
// their membership status. Public because the player isn't logged in yet; it only returns
// the token already printed on the venue's tag/poster. Looked up live, so rotating the tag
// keeps the poster working. Null if Top Spin has no tag yet - the page then shows its form.
app.get('/api/checkin/topspin-link', asyncRoute((req, res) => {
  const venue = readDb().venues.find((v) => /^\s*top\s*spin\b/i.test(v.name || ''));
  res.json({ token: venue && venue.checkinTagToken ? venue.checkinTagToken : null });
}));

app.post('/api/users/register', asyncRoute((req, res) => {
  const {
    firstName, lastName, email, password,
    phone = '', teamName = '', classification = null, venueId = null, joinVia = null, checkinToken = null,
  } = req.body;

  if (!firstName || !firstName.trim()) throw new ApiError(400, 'First name is required');
  if (!lastName || !lastName.trim()) throw new ApiError(400, 'Last name is required');
  if (!email || !email.trim()) throw new ApiError(400, 'Email is required');
  if (!password || password.length < 8) throw new ApiError(400, 'Password must be at least 8 characters');
  if (classification && !CLASSIFICATIONS.includes(classification)) {
    throw new ApiError(400, `classification must be one of: ${CLASSIFICATIONS.join(', ')}`);
  }

  const db = readDb();
  const normalizedEmail = email.trim().toLowerCase();
  if (db.users.some((u) => u.email.toLowerCase() === normalizedEmail)) {
    throw new ApiError(409, 'An account with this email already exists');
  }

  // Optional venue picked on the sign-up form (Matt, 2026-10-09). Open venues
  // add a membership straight away (same as POST /api/users/me/venues); venues
  // set to 'approval' get a pending join request instead (same as
  // POST /api/users/me/venue-requests).
  let signupVenue = null;
  // Dedicated /RegisterAura page (Matt, 2026-10-12): joinVia 'aura' presets the
  // venue to Aura Technology (looked up by name, so it works whatever the
  // venue's id) and joins straight away even though the venue's normal join
  // policy is 'approval'. Only this one venue can be reached this way.
  let directJoin = false;
  if (joinVia === 'aura') {
    signupVenue = db.venues.find((v) => String(v.name || '').trim().toLowerCase() === 'aura technology');
    if (!signupVenue) throw new ApiError(400, 'The Aura Technology venue could not be found');
    directJoin = true;
  } else if (joinVia === 'topspin') {
    // Dedicated /RegisterTopSpin page (Matt, 2026-10-17): same idea as 'aura' above - venue
    // preset to Top Spin (matched by name, like topSpinVenueForTagToken / wixSiteIdForVenue)
    // and the account joins straight away even when the join policy is 'approval'.
    signupVenue = db.venues.find((v) => /^\s*top\s*spin\b/i.test(v.name || ''));
    if (!signupVenue) throw new ApiError(400, 'The Top Spin venue could not be found');
    directJoin = true;
  } else if (checkinToken && topSpinVenueForTagToken(db, checkinToken)) {
    signupVenue = topSpinVenueForTagToken(db, checkinToken);
    directJoin = true;
  } else if (venueId) {
    signupVenue = db.venues.find((v) => v.id === venueId);
    if (!signupVenue) throw new ApiError(400, 'That venue could not be found - please pick another');
  }
  const venueNeedsApproval = !!signupVenue && !directJoin && signupVenue.joinPolicy === 'approval';

  const user = createUserAccount(db, {
    firstName: firstName.trim(),
    lastName: lastName.trim(),
    email: email.trim(),
    passwordHash: hashPassword(password),
    phone: phone ? phone.trim() : '',
    // Team name is optional at self-registration (unlike the admin bulk-add
    // and season-import flows, which default a blank one to 'Unassigned') -
    // a player can register before knowing/being assigned to a team, so an
    // empty string is left as-is here rather than substituted.
    teamName: teamName ? teamName.trim() : '',
    classification: classification || null,
    isAdmin: false,
    isCaptain: false,
    venueId: signupVenue && !venueNeedsApproval ? signupVenue.id : null,
  });
  if (signupVenue) {
    if (venueNeedsApproval) {
      if (!Array.isArray(signupVenue.joinRequests)) signupVenue.joinRequests = [];
      signupVenue.joinRequests.push({
        id: uuid(),
        userId: user.id,
        status: 'pending',
        createdAt: new Date().toISOString(),
        decidedAt: null,
        decidedBy: null,
      });
    }
    recordAudit(db, {
      actor: userDisplayName(user),
      action: venueNeedsApproval ? 'venue.join_request' : 'user.venueMembership',
      targetType: venueNeedsApproval ? 'venue' : 'user',
      targetId: venueNeedsApproval ? signupVenue.id : user.id,
      details: venueNeedsApproval
        ? `${userDisplayName(user)} asked to join "${signupVenue.name}" while creating their account`
        : `${userDisplayName(user)} chose "${signupVenue.name}" as their venue while creating their account`,
    });
  }
  // /RegisterAura also registers interest in the Inter Aura League (Matt, 2026-10-25), so new
  // Aura sign-ups appear as pending on that league's League Interests page and a manager
  // adds them to a division. Looked up by name like the venue; skipped if the league isn't
  // open for registration, or the player already has an interest that wasn't declined.
  if (joinVia === 'aura') {
    const auraLeague = db.leagues.find((l) => String(l.name || '').trim().toLowerCase() === 'inter aura league' && l.isOpenForRegistration);
    if (auraLeague && !db.leagueInterests.some((r) => r.leagueId === auraLeague.id && r.playerId === user.playerId && r.status !== 'declined')) {
      db.leagueInterests.push({
        id: uuid(),
        leagueId: auraLeague.id,
        playerId: user.playerId,
        userId: user.id,
        status: 'pending',
        createdAt: new Date().toISOString(),
        decidedAt: null,
        decidedBy: null,
      });
      recordAudit(db, {
        actor: userDisplayName(user),
        action: 'league_interest.auto_register',
        targetType: 'league',
        targetId: auraLeague.id,
        details: `${userDisplayName(user)} registered interest in \"${auraLeague.name}\" while creating their account on /RegisterAura`,
      });
    }
  }
  writeDb(db);

  const { token, expiresAt } = createSessionToken(user.id);
  res.status(201).json({ token, expiresAt, user: publicUser(user) });

  // Signed up from a venue's code (/RegisterTopSpin, /RegisterAura or the bar tag) - the
  // player is at the venue, so the Venue Manager Portal pops their screen up (Matt, 2026-10-25).
  // No visit is logged; if they then check in, that shows on Today's check-ins as normal.
  if (signupVenue && directJoin) notifyCheckinStreams(signupVenue.id, { kind: 'registered', userId: user.id });

  // Tell the venue's managers about the request, as the in-app request does.
  if (venueNeedsApproval) {
    const link = `${baseUrlFor(req)}/venue-manager`;
    const who = userDisplayName(user);
    for (const managerId of signupVenue.managerUserIds || []) {
      const mgr = db.users.find((u) => u.id === managerId);
      if (!canEmail(mgr)) continue;
      sendMail({
        to: mgr.email,
        toName: userDisplayName(mgr),
        subject: `New request to join ${signupVenue.name}`,
        text: `Hi ${mgr.firstName || 'there'},\n\n${who} has asked to join ${signupVenue.name}. Approve or decline it from the Venue Manager Portal:\n${link}`,
        html: emailHtml('New join request', `<p>Hi ${escapeHtml(mgr.firstName || 'there')},</p><p><strong>${escapeHtml(who)}</strong> has asked to join <strong>${escapeHtml(signupVenue.name)}</strong>.</p><p><a href="${escapeHtml(link)}" style="display:inline-block;background:#166534;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Review the request</a></p>`),
      });
    }
  }
}));

app.get('/api/users/me', requireAuth, asyncRoute((req, res) => {
  res.json(publicUser(req.auth.user));
}));

// Player self-service venues (Account settings > My venues, Matt 2026-09-25).
// Any logged-in account can list venue names, join a venue (a membership
// entry with no dates - the venue sets dates when they pay) and leave one.
// A player can leave any venue. If the membership there is still running
// (end date today or later), the entry moves to user.leftVenueMemberships
// with its dates kept until the end date passes; adding the venue again
// before then restores it (see ensureMembership / leaveMembership).
app.get('/api/venues/list', optionalAuth, asyncRoute((req, res) => {
  const db = readDb();
  res.json(db.venues
    .map((v) => ({
      id: v.id,
      name: v.name,
      joinPolicy: v.joinPolicy === 'approval' ? 'approval' : 'open',
      membershipEnabled: venueMembershipOn(v),
      // This player's own pending request for the venue, if any.
      // (false for logged-out visitors - the sign-up form uses this list too.)
      requestPending: req.auth?.user ? !!pendingJoinRequest(v, req.auth.user.id) : false,
    }))
    .sort((a, b) => a.name.localeCompare(b.name)));
}));

app.post('/api/users/me/venues', requireAuth, asyncRoute((req, res) => {
  const { venueId } = req.body || {};
  const db = readDb();
  const user = db.users.find((u) => u.id === req.auth.user.id);
  if (!user) throw new ApiError(404, 'Account not found');
  const venue = db.venues.find((v) => v.id === venueId);
  if (!venue) throw new ApiError(404, 'Venue not found');
  if (venue.joinPolicy === 'approval' && !membershipAt(user, venue.id)) {
    throw new ApiError(403, `${venue.name} needs approval to join - send a request instead`);
  }
  if (!membershipAt(user, venue.id)) {
    ensureMembership(user, venue.id);
    recordAudit(db, {
      actor: `${user.firstName} ${user.lastName}`,
      action: 'user.venueMembership',
      targetType: 'user',
      targetId: user.id,
      details: `${user.firstName} ${user.lastName} added "${venue.name}" to their venues`,
    });
    writeDb(db);
  }
  res.json(publicUser(user));
}));

// Venues set to 'approval' (see POST /api/venue-manager/venues/:id/join-policy):
// a player sends a request instead of joining instantly. Venue Managers and
// admins approve/decline it (routes further down), and the venue's managers
// get an email when a request comes in.
app.post('/api/users/me/venue-requests', requireAuth, asyncRoute((req, res) => {
  const { venueId } = req.body || {};
  const db = readDb();
  const user = db.users.find((u) => u.id === req.auth.user.id);
  if (!user) throw new ApiError(404, 'Account not found');
  const venue = db.venues.find((v) => v.id === venueId);
  if (!venue) throw new ApiError(404, 'Venue not found');
  if (membershipAt(user, venue.id)) throw new ApiError(400, `You're already registered at ${venue.name}`);
  if (venue.joinPolicy !== 'approval') throw new ApiError(400, `${venue.name} doesn't need approval - you can add it directly`);
  if (pendingJoinRequest(venue, user.id)) throw new ApiError(400, `You already have a request waiting for ${venue.name}`);
  if (!Array.isArray(venue.joinRequests)) venue.joinRequests = [];
  venue.joinRequests.push({
    id: uuid(),
    userId: user.id,
    status: 'pending',
    createdAt: new Date().toISOString(),
    decidedAt: null,
    decidedBy: null,
  });
  recordAudit(db, {
    actor: userDisplayName(user),
    action: 'venue.join_request',
    targetType: 'venue',
    targetId: venue.id,
    details: `${userDisplayName(user)} asked to join "${venue.name}"`,
  });
  writeDb(db);
  res.status(201).json({ ok: true, status: 'pending' });

  const link = `${baseUrlFor(req)}/venue-manager`;
  const who = userDisplayName(user);
  for (const managerId of venue.managerUserIds || []) {
    const mgr = db.users.find((u) => u.id === managerId);
    if (!canEmail(mgr)) continue;
    sendMail({
      to: mgr.email,
      toName: userDisplayName(mgr),
      subject: `New request to join ${venue.name}`,
      text: `Hi ${mgr.firstName || 'there'},\n\n${who} has asked to join ${venue.name}. Approve or decline it from the Venue Manager Portal:\n${link}`,
      html: emailHtml('New join request', `<p>Hi ${escapeHtml(mgr.firstName || 'there')},</p><p><strong>${escapeHtml(who)}</strong> has asked to join <strong>${escapeHtml(venue.name)}</strong>.</p><p><a href="${escapeHtml(link)}" style="display:inline-block;background:#166534;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Review the request</a></p>`),
    });
  }
}));

app.delete('/api/users/me/venue-requests/:venueId', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const venue = db.venues.find((v) => v.id === req.params.venueId);
  if (!venue) throw new ApiError(404, 'Venue not found');
  const pending = pendingJoinRequest(venue, req.auth.user.id);
  if (pending) {
    venue.joinRequests = venue.joinRequests.filter((r) => r.id !== pending.id);
    writeDb(db);
  }
  res.json({ ok: true });
}));

app.delete('/api/users/me/venues/:venueId', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const user = db.users.find((u) => u.id === req.auth.user.id);
  if (!user) throw new ApiError(404, 'Account not found');
  const m = membershipAt(user, req.params.venueId);
  if (m) {
    const venue = db.venues.find((v) => v.id === m.venueId);
    const kept = leaveMembership(user, m.venueId);
    recordAudit(db, {
      actor: `${user.firstName} ${user.lastName}`,
      action: 'user.venueMembership',
      targetType: 'user',
      targetId: user.id,
      details: `${user.firstName} ${user.lastName} left "${venue ? venue.name : m.venueId}"${kept ? ` (membership details kept until ${m.renewalDate})` : ''}`,
    });
    writeDb(db);
  }
  res.json(publicUser(user));
}));

// A player's league/division membership, shown as a static read-only field
// in the Player Portal's "Your Details" section - deliberately separate from
// GET /api/users/me/fixtures (which only reflects divisions that already
// have released fixtures), so a newly-registered player who hasn't been
// fixtured yet still sees which league/division they're in.
app.get('/api/users/me/leagues', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const playerId = req.auth.user.playerId;
  if (!playerId) return res.json([]);
  const myTeamIds = db.teams.filter((t) => t.playerIds.includes(playerId)).map((t) => t.id);
  const myPairingIds = db.pairings.filter((p) => p.playerIds.includes(playerId)).map((p) => p.id);
  const divisions = db.divisions.filter((d) =>
    (d.playerIds || []).includes(playerId) ||
    (d.teamIds || []).some((id) => myTeamIds.includes(id)) ||
    (d.pairingIds || []).some((id) => myPairingIds.includes(id))
  );
  // divisionId/leagueId/status added alongside the original leagueName/
  // divisionName pair (kept for ProfileForm.jsx's existing inline summary)
  // so the player portal's own "My Leagues, Divisions & Ad Hoc/Quick Games"
  // section (NQT: list divisions/leagues they're in or have been in) can
  // link straight into each one and show whether it's still running.
  // isAdHocPool (2026-09-16) lets that same section split entries into
  // "My Leagues" / "Divisions" / "Ad Hoc/Quick Games" without matching on
  // the league's name string. Membership here is never cleared when a
  // division completes, so this already covers past divisions, not just
  // current ones.
  const result = divisions.map((d) => {
    const league = db.leagues.find((l) => l.id === d.leagueId);
    return {
      leagueId: d.leagueId,
      leagueName: league?.name || 'Unknown league',
      divisionId: d.id,
      divisionName: d.name,
      status: d.status || 'active',
      isAdHocPool: !!league?.isAdHocPool,
    };
  });
  res.json(result);
}));

// Shared account-creation helper: builds the User record (and its linked
// Player roster entry, find-or-create by name) the same way whether the
// account came from self-registration, the season CSV/Excel import, or the
// wizard's "add a player manually" step. Doesn't write to disk - caller
// batches the writeDb() once all rows in a request are processed.
function createUserAccount(db, fields) {
  // Quick Add (walk-in) only requires a first name, so lastName can be
  // empty here - tolerate that without leaving a stray trailing space.
  const fullName = `${fields.firstName} ${fields.lastName || ''}`.replace(/\s+/g, ' ').trim();
  let linkedPlayer = db.players.find((p) => p.name.toLowerCase() === fullName.toLowerCase());
  if (!linkedPlayer) {
    linkedPlayer = { id: uuid(), name: fullName };
    db.players.push(linkedPlayer);
  }
  const user = {
    id: uuid(),
    firstName: fields.firstName,
    lastName: fields.lastName,
    email: fields.email,
    passwordHash: fields.passwordHash,
    phone: fields.phone || '',
    teamName: fields.teamName,
    classification: fields.classification || null,
    isAdmin: !!fields.isAdmin,
    isCaptain: !!fields.isCaptain,
    isLeagueManager: !!fields.isLeagueManager,
    // Membership Management: every new account starts with no Venue and no
    // Venue Manager flag, same as every other role flag above - assigned
    // afterwards from Manage Users (see POST /api/admin/users/:id/venue and
    // /permissions below).
    venueMemberships: fields.venueId
      ? [{ venueId: fields.venueId, startDate: null, renewalDate: null, joinedAt: new Date().toISOString() }]
      : [],
    isVenueManager: !!fields.isVenueManager,
    // Land on the Venue Manager Portal after login - off until an admin ticks it.
    venuePortalDefault: false,
    // Player Portal stays on until an admin switches it off for a venue-manager-only account.
    playerPortalDisabled: false,
    status: 'active',
    playerId: linkedPlayer.id,
    createdAt: new Date().toISOString(),
  };
  db.users.push(user);
  return user;
}

// ---------- Venue memberships (Matt, 2026-09-25) ----------
// A player can belong to more than one venue. Each account carries
// user.venueMemberships = [{ venueId, startDate, renewalDate, joinedAt }]
// (dates are YYYY-MM-DD or null). This replaced the single user.venueId +
// membershipStartDate/membershipRenewalDate fields; db.js migrates old
// accounts into one membership entry and leaves the old fields untouched
// (no longer read) so a rollback still finds them.
// A venue's "Registered players" = every account with an entry for it.
function venueMembershipsOf(user) {
  return Array.isArray(user && user.venueMemberships) ? user.venueMemberships : [];
}
function membershipAt(user, venueId) {
  return venueMembershipsOf(user).find((m) => m.venueId === venueId) || null;
}
// Display name for a league's venue restriction (null when unrestricted or
// the venue has since been deleted).
function venueNameOf(db, venueId) {
  const v = venueId ? db.venues.find((x) => x.id === venueId) : null;
  return v ? v.name : null;
}
// Join requests for venues with joinPolicy 'approval' - see the routes next
// to POST /api/users/me/venue-requests and /api/venue-manager/join-requests.
function pendingJoinRequest(venue, userId) {
  return (venue.joinRequests || []).find((r) => r.userId === userId && r.status === 'pending') || null;
}
function userDisplayName(u) {
  return `${u.firstName || ''} ${u.lastName || ''}`.replace(/\s+/g, ' ').trim() || 'A player';
}
function canEmail(u) {
  return !!(u && u.email && u.status !== 'suspended' && !/@no-login\.cuesense$/.test(u.email));
}
// A league restricted to a venue is only open to players with a membership
// entry (any entry - see Matt 2026-10-01) at that venue.
function canJoinLeagueVenue(user, league) {
  if (!league.venueId) return true;
  return !!(user && membershipAt(user, league.venueId));
}
function userVenueIds(user) {
  return venueMembershipsOf(user).map((m) => m.venueId);
}
// Per-venue membership switch (Matt, 2026-10-12): not every venue has a
// membership. venue.membershipEnabled === false hides the membership features
// (dates, renewals, expiry emails, member chips) for that venue; anything else
// (including a venue that has never had the field) means ON, so existing
// venues are unchanged. Nothing is deleted when it is switched off.
function venueMembershipOn(venue) {
  return !venue || venue.membershipEnabled !== false;
}
// Table counts per venue (Matt, 2026-10-26): how many tables of each type a
// venue has. Plain stored numbers for now - not linked to the Wix bookable
// tables or to a league's named tables. Venue Managers of the venue and
// Overall Admins can change them (POST /api/venue-manager/venues/:id/tables).
const VENUE_TABLE_TYPES = [
  { key: 'english', label: 'English pool' },
  { key: 'chinese8', label: 'Chinese 8 ball' },
  { key: 'american', label: 'American pool' },
  { key: 'snooker', label: 'Snooker' },
  // Bar / dining tables (2026-12-05, Top Spin): bookable like pool tables, but
  // members-only on the website by default (see routes/tableBookings.js).
  { key: 'bar', label: 'Bar table' },
];
const VENUE_TABLE_MAX = 100;
function venueTableCounts(venue) {
  const src = (venue && venue.tableCounts && typeof venue.tableCounts === 'object') ? venue.tableCounts : {};
  const out = {};
  for (const t of VENUE_TABLE_TYPES) {
    const n = Number(src[t.key]);
    out[t.key] = Number.isInteger(n) && n >= 0 ? n : 0;
  }
  return out;
}
// Adds (or returns the existing) membership entry for venueId.
function ensureMembership(user, venueId) {
  if (!Array.isArray(user.venueMemberships)) user.venueMemberships = [];
  let m = membershipAt(user, venueId);
  if (!m) {
    // Rejoining a venue they left while the membership was still running
    // brings the kept dates back.
    m = takeLeftMembership(user, venueId)
      || { venueId, startDate: null, renewalDate: null, joinedAt: new Date().toISOString() };
    user.venueMemberships.push(m);
  }
  return m;
}
function removeMembership(user, venueId) {
  user.venueMemberships = venueMembershipsOf(user).filter((m) => m.venueId !== venueId);
}
// Memberships a player left while still running (Matt 2026-10-08): kept in
// user.leftVenueMemberships until the end date is in the past.
function pruneLeftMemberships(user) {
  const kept = (Array.isArray(user.leftVenueMemberships) ? user.leftVenueMemberships : []).filter(membershipActive);
  if (kept.length || Array.isArray(user.leftVenueMemberships)) user.leftVenueMemberships = kept;
  return kept;
}
function takeLeftMembership(user, venueId) {
  const kept = pruneLeftMemberships(user);
  const entry = kept.find((x) => x.venueId === venueId);
  if (!entry) return null;
  user.leftVenueMemberships = kept.filter((x) => x !== entry);
  const { leftAt, ...m } = entry;
  return m;
}
// Player leaves a venue. Returns true when the membership details were kept.
function leaveMembership(user, venueId) {
  const m = membershipAt(user, venueId);
  removeMembership(user, venueId);
  const kept = pruneLeftMemberships(user).filter((x) => x.venueId !== venueId);
  const keep = !!m && membershipActive(m);
  if (keep) kept.push({ ...m, leftAt: new Date().toISOString() });
  user.leftVenueMemberships = kept;
  return keep;
}
// True while a membership's end date is today or later (UK date).
function membershipActive(m) {
  if (!m || !m.renewalDate) return false;
  const todayUk = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
  return String(m.renewalDate) >= todayUk;
}
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Keeps a User's linked Player roster entry's display name in sync whenever
// the account's name changes, whether the edit came from the player
// themselves or from an admin.
function syncLinkedPlayerName(db, user) {
  if (!user.playerId) return;
  const player = db.players.find((p) => p.id === user.playerId);
  if (player) player.name = `${user.firstName} ${user.lastName || ''}`.replace(/\s+/g, ' ').trim();
}

function applyProfileFields(db, user, fields) {
  const { firstName, lastName, email, phone, teamName, classification } = fields;
  if (firstName !== undefined) {
    if (!firstName || !firstName.trim()) throw new ApiError(400, 'First name is required');
    user.firstName = firstName.trim();
  }
  if (lastName !== undefined) {
    if (!lastName || !lastName.trim()) throw new ApiError(400, 'Last name is required');
    user.lastName = lastName.trim();
  }
  if (email !== undefined) {
    if (!email || !email.trim()) throw new ApiError(400, 'Email is required');
    const normalized = email.trim().toLowerCase();
    if (db.users.some((u) => u.id !== user.id && u.email.toLowerCase() === normalized)) {
      throw new ApiError(409, 'An account with this email already exists');
    }
    user.email = email.trim();
  }
  if (phone !== undefined) user.phone = phone ? phone.trim() : '';
  if (teamName !== undefined) {
    if (!teamName || !teamName.trim()) throw new ApiError(400, 'Team name is required');
    user.teamName = teamName.trim();
  }
  if (classification !== undefined) {
    if (classification && !CLASSIFICATIONS.includes(classification)) {
      throw new ApiError(400, `classification must be one of: ${CLASSIFICATIONS.join(', ')}`);
    }
    user.classification = classification || null;
  }
  syncLinkedPlayerName(db, user);
}

app.patch('/api/users/me', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const user = db.users.find((u) => u.id === req.auth.userId);
  applyProfileFields(db, user, req.body);
  writeDb(db);
  res.json(publicUser(user));
}));

app.post('/api/users/me/change-password', requireAuth, asyncRoute((req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    throw new ApiError(400, 'Current and new password are required');
  }
  if (newPassword.length < 8) throw new ApiError(400, 'New password must be at least 8 characters');

  const db = readDb();
  const user = db.users.find((u) => u.id === req.auth.userId);
  if (!verifyPassword(currentPassword, user.passwordHash)) {
    throw new ApiError(401, 'Current password is incorrect');
  }
  user.passwordHash = hashPassword(newPassword);
  writeDb(db);
  res.json({ ok: true });
}));

// A player's own upcoming/recent fixtures, across every division they're
// registered in (singles) or rostered onto (teams) - powers the Player
// Portal's "My Fixtures" panel without the client having to know which
// divisions/teams they belong to.
app.get('/api/users/me/fixtures', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const user = req.auth.user;
  if (!user.playerId) return res.json([]);
  const playerId = user.playerId;

  const myTeamIds = db.teams.filter((t) => t.playerIds.includes(playerId)).map((t) => t.id);
  const myPairingIds = db.pairings.filter((p) => p.playerIds.includes(playerId)).map((p) => p.id);

  const fixtures = db.fixtures.filter((f) => {
    if (f.homePlayerId === playerId || f.awayPlayerId === playerId) return true;
    if (myTeamIds.includes(f.homeTeamId) || myTeamIds.includes(f.awayTeamId)) return true;
    if (myPairingIds.includes(f.homePlayerId) || myPairingIds.includes(f.awayPlayerId)) return true;
    return false;
  });

  // Even a fixture you're actually in doesn't show up here until the admin
  // has released its round - see isRoundVisible above. An admin viewing their
  // own "My Fixtures" (if their account is also linked to a player) still
  // sees everything, same as everywhere else this gate applies.
  const visibleFixtures = user.isAdmin
    ? fixtures
    : fixtures.filter((f) => isRoundVisible(db.divisions.find((d) => d.id === f.divisionId), f.round));

  const enriched = visibleFixtures.map((f) => {
    const division = db.divisions.find((d) => d.id === f.divisionId);
    const league = db.leagues.find((l) => l.id === f.leagueId);
    const isTeams = !!f.legs;
    const isDoubles = division?.entryType === 'doubles';
    const opponentId = isTeams
      ? (myTeamIds.includes(f.homeTeamId) ? f.awayTeamId : f.homeTeamId)
      : isDoubles
        ? (myPairingIds.includes(f.homePlayerId) ? f.awayPlayerId : f.homePlayerId)
        : (f.homePlayerId === playerId ? f.awayPlayerId : f.homePlayerId);
    const opponentName = isTeams
      ? db.teams.find((t) => t.id === opponentId)?.name
      : isDoubles
        ? db.pairings.find((p) => p.id === opponentId)?.name
        : db.players.find((p) => p.id === opponentId)?.name;
    // Singles only: resolve the opponent's own messaging account, so the
    // client can link their name straight into a conversation (see "Player
    // messaging" section further down). Team and doubles opponents aren't a
    // single person, so they're left un-linked for now. Final eligibility
    // (shared league/venue/ad hoc game, blocks) is still checked live when
    // the conversation loads - this is just "is there someone to link to".
    let opponentUserId = null;
    if (!isTeams && !isDoubles && opponentId) {
      const opponentUser = db.users.find((u) => u.playerId === opponentId);
      if (opponentUser && isMessageableUser(opponentUser) && opponentUser.id !== user.id) {
        opponentUserId = opponentUser.id;
      }
    }
    return {
      id: f.id,
      leagueName: league?.name,
      divisionName: division?.name,
      round: f.round,
      status: f.status,
      scheduledDate: f.scheduledDate || null,
      opponentName: opponentName || 'TBD',
      opponentUserId,
      // True when the paper score card scan (see "Scan a paper score card")
      // can be used on this match: singles/doubles with a frame target and
      // nothing recorded or submitted yet. Drives the Player Portal button.
      scanCardAvailable: !isTeams
        && f.raceTo != null
        && Array.isArray(f.frames) && f.frames.length === 0
        && !['completed', 'pending_confirmation', 'disputed'].includes(f.status),
    };
  });

  enriched.sort((a, b) => (a.scheduledDate || '').localeCompare(b.scheduledDate || '') || a.round - b.round);
  res.json(enriched);
}));

// A player's own results currently awaiting THEIR confirmation - fixtures
// where they're the home or away entrant (or team-fixture legs where they're
// the home- or away-nominated player) sitting at `pending_confirmation`,
// where THEIR side hasn't confirmed yet (see homeConfirmed/awayConfirmed -
// both sides must independently confirm before a result counts, see the
// "Result confirmation" section further down). This is the player-facing
// counterpart to the admin's Game Adjustments "Needs Attention" list
// (GET /api/admin/fixtures/needs-attention above), scoped to just the
// actions this one account can actually take - powers the "My Submissions"
// panel on the Player Portal (My Account). Defined here, ahead of
// isAwayEntrant/isHomeEntrant's declaration further down - safe because
// Express only calls this handler once a request arrives, long after every
// function declaration in the module has been hoisted and is available.
function pendingConfirmationsFor(db, user) {
  const playerId = user.playerId;
  const results = [];
  if (!playerId) return results;

  for (const f of db.fixtures) {
    const division = db.divisions.find((d) => d.id === f.divisionId);
    const league = db.leagues.find((l) => l.id === f.leagueId);
    // Same round-visibility gate as everywhere else - a result awaiting your
    // confirmation on a not-yet-released round shouldn't surface here either
    // (shouldn't normally happen since scoring itself is also blocked, but an
    // admin could in principle score ahead of release, so this stays
    // consistent rather than relying on that never happening).
    if (!user.isAdmin && !isRoundVisible(division, f.round)) continue;

    if (f.legs) {
      const homeTeam = db.teams.find((t) => t.id === f.homeTeamId);
      const awayTeam = db.teams.find((t) => t.id === f.awayTeamId);
      for (const leg of f.legs) {
        if (leg.status !== 'pending_confirmation') continue;
        const isHome = leg.homePlayerId === playerId;
        const isAway = leg.awayPlayerId === playerId;
        if (!isHome && !isAway) continue;
        if (isHome && leg.homeConfirmed) continue;
        if (isAway && leg.awayConfirmed) continue;
        const opponentPlayer = db.players.find((p) => p.id === (isHome ? leg.awayPlayerId : leg.homePlayerId));
        results.push({
          fixtureId: f.id,
          legNumber: leg.legNumber,
          leagueName: league?.name,
          divisionName: division?.name,
          round: f.round,
          opponentName: opponentPlayer?.name || (isHome ? awayTeam?.name : homeTeam?.name) || 'TBD',
          scoreLabel: `${leg.homeFrameScore}-${leg.awayFrameScore} frames`,
        });
      }
      continue;
    }

    if (f.status !== 'pending_confirmation') continue;
    const isDoubles = division?.entryType === 'doubles';
    const isHome = isHomeEntrant(db, division, f, playerId);
    const isAway = isAwayEntrant(db, division, f, playerId);
    if (!isHome && !isAway) continue;
    if (isHome && f.homeConfirmed) continue;
    if (isAway && f.awayConfirmed) continue;
    const opponentId = isHome ? f.awayPlayerId : f.homePlayerId;
    const opponentName = isDoubles
      ? db.pairings.find((p) => p.id === opponentId)?.name
      : db.players.find((p) => p.id === opponentId)?.name;
    results.push({
      fixtureId: f.id,
      legNumber: null,
      leagueName: league?.name,
      divisionName: division?.name,
      round: f.round,
      opponentName: opponentName || 'TBD',
      scoreLabel: `${f.homeFrameScore}-${f.awayFrameScore} frames`,
      submittedAt: f.resultSubmittedAt || null,
    });
  }

  results.sort((a, b) => (a.leagueName || '').localeCompare(b.leagueName || '') || a.round - b.round);
  return results;
}

app.get('/api/users/me/pending-confirmations', requireAuth, asyncRoute((req, res) => {
  res.json(pendingConfirmationsFor(readDb(), req.auth.user));
}));

// ---------- Leagues ----------

app.get('/api/leagues', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const { user } = req.auth;
  // League Managers (and only League Managers - an Overall Admin who also
  // happens to be flagged isLeagueManager still sees everything) are scoped
  // to just the league(s) an Overall Admin assigned them to via
  // league.managerUserIds - the same access boundary assertLeagueAccess
  // already enforces for write actions, applied here to the read/list
  // endpoint too. Without this, a League Manager's browse-everything home
  // page (LeagueList.jsx) showed every league in the app, not just their
  // own, even though the League Manager Portal and Manage Fixtures picker
  // already filtered client-side. Every other account type (admin, player,
  // captain, unflagged) still sees every league, same as before - this is
  // a public-ish directory for everyone except a scoped League Manager.
  let leagues = (user.isLeagueManager && !user.isAdmin)
    ? db.leagues.filter((l) => (l.managerUserIds || []).includes(user.id))
    : db.leagues;
  // The single system "Ad Hoc Games" league (see POST /api/adhoc-games,
  // further down) isn't a real league anyone browses to - it only ever
  // surfaces via "My Leagues & Divisions" on a participant's own account, or
  // a direct link to one of its divisions. Filtered out of this general
  // listing for everyone except an Overall Admin (who can still find it here
  // to keep an eye on/clean up ad hoc games) - this is the one place that
  // listing goes through, so every client picker built on GET /api/leagues
  // (home page, League Manager assignment, etc.) is covered automatically.
  if (!user.isAdmin) leagues = leagues.filter((l) => !l.isAdHocPool);
  res.json(leagues.map((l) => ({ ...l, venueName: venueNameOf(db, l.venueId) })));
}));

app.post('/api/leagues', requireAdmin, asyncRoute((req, res) => {
  const { name, sport = 'English 8-Ball Pool', scheduling = 'round_robin_single', payment, managerUserIds, venueId } = req.body;
  if (!name || !name.trim()) throw new ApiError(400, 'League name is required');

  // League scoring (win/draw/loss, frames, BND/RND) - every division in the
  // league uses it. See services/standings.js. Defaults when omitted.
  let leagueScoring = { ...DEFAULT_SCORING };
  if (req.body.scoring !== undefined) {
    const parsed = parseScoring(req.body.scoring);
    if (parsed.error) throw new ApiError(400, parsed.error);
    leagueScoring = parsed.value;
  }

  const db = readDb();

  // Optional venue restriction - see canJoinLeagueVenue above.
  if (venueId && !db.venues.some((v) => v.id === venueId)) throw new ApiError(400, 'Venue not found');

  // Optional: grant League Manager access to one or more already-flagged
  // users at creation time, same as POST /api/leagues/:id/managers would -
  // saves a second trip for the common "I already know who's running this
  // league" case. Silently ignores any id that isn't isLeagueManager-flagged
  // or doesn't exist, rather than erroring the whole league creation.
  let assignedManagerIds = [];
  if (Array.isArray(managerUserIds) && managerUserIds.length > 0) {
    for (const userId of managerUserIds) {
      const user = db.users.find((u) => u.id === userId);
      if (user && user.isLeagueManager) assignedManagerIds.push(userId);
    }
    assignedManagerIds = [...new Set(assignedManagerIds)];
  }

  const league = {
    id: uuid(),
    name: name.trim(),
    sport,
    // Race-to lives on each division now (see POST /api/leagues/:leagueId/divisions
    // below) so different divisions in the same league can use different
    // match lengths - a league itself only still carries a scheduling
    // default new divisions can start from.
    format: { scheduling },
    startDate: null,
    endDate: null,
    createdAt: new Date().toISOString(),
    // Named physical tables for scheduling fixtures onto - see
    // POST /api/leagues/:id/tables and POST /api/fixtures/:id/schedule.
    tables: [],
    // Payment wall - see normalizePaymentConfig/assertPaymentCleared below.
    payment: normalizePaymentConfig(payment),
    managerUserIds: assignedManagerIds,
    // "Open For Registration" - league-level equivalent of a division's "Is
    // Open" - lets any registered player register interest in this league
    // via GET /api/open-leagues + POST /api/leagues/:id/interests, without
    // a League Manager adding them to a division directly. See the
    // "---------- Open leagues ----------" block further down for the full
    // browse/interest/bulk-assign flow.
    isOpenForRegistration: !!req.body.isOpenForRegistration,
    // Only players registered at this venue can register interest (null = anyone).
    venueId: venueId || null,
    scoring: leagueScoring,
  };
  db.leagues.push(league);

  if (assignedManagerIds.length > 0) {
    const names = assignedManagerIds.map((id) => {
      const u = db.users.find((user) => user.id === id);
      return u ? `${u.firstName} ${u.lastName}` : id;
    });
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'league.manager_added',
      targetType: 'league',
      targetId: league.id,
      details: `Gave ${names.join(', ')} League Manager access to "${league.name}" at creation`,
    });
  }

  writeDb(db);
  res.status(201).json(league);
}));

// ---------- Table scheduling ----------
// Named physical tables belong to a league (not a division - the same
// tables serve every division in it), and a fixture can be assigned to one
// plus a date/time via POST /api/fixtures/:id/schedule below. See also the
// Arena display (GET /api/overlay/leagues/:id/arena) for a public read-only
// board of what's on which table.

app.post('/api/leagues/:id/tables', requireAnyAdmin, asyncRoute((req, res) => {
  const { name } = req.body;
  if (!name || !name.trim()) throw new ApiError(400, 'Table name is required');
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');
  assertLeagueAccess(req, league);
  league.tables.push({ id: uuid(), name: name.trim() });
  writeDb(db);
  res.status(201).json(league);
}));

app.delete('/api/leagues/:id/tables/:tableId', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');
  assertLeagueAccess(req, league);
  league.tables = league.tables.filter((t) => t.id !== req.params.tableId);
  // Unassign the table from any fixture that had it, rather than leaving a
  // dangling reference to a table that no longer exists.
  for (const fixture of db.fixtures) {
    if (fixture.leagueId === league.id && fixture.tableId === req.params.tableId) {
      fixture.tableId = null;
    }
  }
  writeDb(db);
  res.json(league);
}));

app.get('/api/leagues/:id', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');
  const divisions = db.divisions
    .filter((d) => d.leagueId === league.id)
    .sort((a, b) => a.order - b.order);
  const scoringView = describeLeagueScoring(league, divisions);
  res.json({
    ...league,
    divisions,
    venueName: venueNameOf(db, league.venueId),
    // What the Scoring panel shows. scoringSaved is false for a league created
    // before league scoring existed (its divisions still use their own settings).
    scoringSettings: scoringView.settings,
    scoringSaved: scoringView.saved,
    scoringMixed: scoringView.mixed,
  });
}));

// Leagues could previously only be created or deleted, never edited - this
// is mainly here so the payment wall (amount, window) can be turned on/off
// or adjusted after a league already exists, but also allows a rename.
app.patch('/api/leagues/:id', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');
  assertLeagueAccess(req, league);

  if (req.body.name !== undefined) {
    if (!req.body.name.trim()) throw new ApiError(400, 'League name is required');
    league.name = req.body.name.trim();
  }
  if (req.body.payment !== undefined) {
    league.payment = normalizePaymentConfig(req.body.payment);
  }
  // Venue restriction: a venue id limits interest registration to players
  // registered at that venue; null/'' clears it (open to everyone).
  if (req.body.venueId !== undefined) {
    const newVenueId = req.body.venueId || null;
    if (newVenueId && !db.venues.some((v) => v.id === newVenueId)) throw new ApiError(400, 'Venue not found');
    league.venueId = newVenueId;
  }
  // League scoring. Standings are calculated live from the fixtures every time
  // a division is loaded (hydrateDivision), so saving new scoring here changes
  // every division's table in this league immediately - nothing stored needs
  // rewriting. A roll-of-honour entry already recorded for a finished division
  // is a historic record and is left as it was.
  if (req.body.scoring !== undefined) {
    const parsed = parseScoring(req.body.scoring);
    if (parsed.error) throw new ApiError(400, parsed.error);
    const before = describeLeagueScoring(league, db.divisions.filter((d) => d.leagueId === league.id)).settings;
    league.scoring = parsed.value;
    const fmt = (s) => `win ${s.win}, draw ${s.draw}, loss ${s.loss}, frames ${s.framesToPoints ? 'added' : 'not added'}, BND +${s.bndPoints}, RND +${s.rndPoints}`;
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'league.scoring',
      targetType: 'league',
      targetId: league.id,
      details: `Changed scoring for "${league.name}" (tables recalculated) - was: ${fmt(before)}; now: ${fmt(league.scoring)}`,
    });
  }

  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'league.edit',
    targetType: 'league',
    targetId: league.id,
    details: `Updated settings for "${league.name}"`,
  });

  writeDb(db);
  res.json(league);
}));

// ---------- League Manager assignment ----------
// Overall-Admin-only (deliberately requireAdmin, not requireAnyAdmin/
// assertLeagueAccess) - a League Manager can do almost everything within a
// league they're assigned to, but can never assign or remove managers,
// including themselves, on any league. Only an Overall Admin controls who
// has manager access to which league. The "isLeagueManager" account flag
// (see POST /api/admin/users/:id/permissions) just marks someone as
// eligible to be assigned as a manager somewhere - assertLeagueAccess in
// userAuth.js checks league.managerUserIds for the actual per-league grant.
app.post('/api/leagues/:id/managers', requireAdmin, asyncRoute((req, res) => {
  const { userId } = req.body || {};
  if (!userId) throw new ApiError(400, 'userId is required');
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');
  const user = db.users.find((u) => u.id === userId);
  if (!user) throw new ApiError(404, 'User not found');
  if (!user.isLeagueManager) {
    throw new ApiError(400, `${user.firstName} ${user.lastName} isn't flagged as a League Manager yet - grant that on their account first`);
  }
  if (!Array.isArray(league.managerUserIds)) league.managerUserIds = [];
  if (!league.managerUserIds.includes(userId)) {
    league.managerUserIds.push(userId);
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'league.manager_added',
      targetType: 'league',
      targetId: league.id,
      details: `Gave ${user.firstName} ${user.lastName} League Manager access to "${league.name}"`,
    });
    writeDb(db);
  }
  res.json(league);
}));

app.delete('/api/leagues/:id/managers/:userId', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');
  const user = db.users.find((u) => u.id === req.params.userId);
  if (!Array.isArray(league.managerUserIds)) league.managerUserIds = [];
  const hadAccess = league.managerUserIds.includes(req.params.userId);
  league.managerUserIds = league.managerUserIds.filter((id) => id !== req.params.userId);
  if (hadAccess) {
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'league.manager_removed',
      targetType: 'league',
      targetId: league.id,
      details: `Removed ${user ? `${user.firstName} ${user.lastName}` : 'a user'}'s League Manager access to "${league.name}"`,
    });
    writeDb(db);
  }
  res.json(league);
}));

// ---------- Venues (Membership Management) ----------
// A Venue is a simple named record (id, name, managerUserIds[]) that every
// account type (player, captain, league manager, admin) can be assigned to
// via its own `venueId` field - see POST /api/admin/users/:id/venue above.
// Overall-Admin-only to create/rename/delete and to grant/revoke Venue
// Manager access, exactly the same shape as League Managers above but for
// venues rather than leagues. See the Venue Manager Portal routes further
// down for what a granted Venue Manager can actually do with this.

app.get('/api/venues', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  res.json([...db.venues]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((v) => ({ ...v, paid: v.paid !== false, subscription: venueSubscription(v), tableCounts: venueTableCounts(v) })));
}));

app.post('/api/venues', requireAdmin, asyncRoute((req, res) => {
  const { name } = req.body || {};
  if (!name || !name.trim()) throw new ApiError(400, 'Venue name is required');
  const db = readDb();
  const trimmed = name.trim();
  if (db.venues.some((v) => v.name.toLowerCase() === trimmed.toLowerCase())) {
    throw new ApiError(409, 'A venue with this name already exists');
  }
  const venue = { id: uuid(), name: trimmed, managerUserIds: [], joinPolicy: 'open', joinRequests: [], paid: true, unpaidSince: null, tableCounts: venueTableCounts(null), createdAt: new Date().toISOString() };
  db.venues.push(venue);
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'venue.create',
    targetType: 'venue',
    targetId: venue.id,
    details: `Created venue "${venue.name}"`,
  });
  writeDb(db);
  res.status(201).json(venue);
}));

app.patch('/api/venues/:id', requireAdmin, asyncRoute((req, res) => {
  const { name } = req.body || {};
  if (!name || !name.trim()) throw new ApiError(400, 'Venue name is required');
  const db = readDb();
  const venue = db.venues.find((v) => v.id === req.params.id);
  if (!venue) throw new ApiError(404, 'Venue not found');
  const trimmed = name.trim();
  if (db.venues.some((v) => v.id !== venue.id && v.name.toLowerCase() === trimmed.toLowerCase())) {
    throw new ApiError(409, 'A venue with this name already exists');
  }
  const previousName = venue.name;
  venue.name = trimmed;
  if (previousName !== venue.name) {
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'venue.rename',
      targetType: 'venue',
      targetId: venue.id,
      details: `Renamed venue "${previousName}" to "${venue.name}"`,
    });
    writeDb(db);
  }
  res.json(venue);
}));

// Paid / subscription flag (Matt, 2026-10-16). Overall Admin only. Unticking
// starts a 30-day countdown (unpaidSince); after it the Venue Manager and Bar
// Staff portals for the venue are locked (assertVenueAccess in userAuth.js).
// Ticking again clears it. Nothing is deleted at any point.
app.post('/api/venues/:id/paid', requireAdmin, asyncRoute((req, res) => {
  const { paid } = req.body || {};
  if (typeof paid !== 'boolean') throw new ApiError(400, 'paid must be true or false');
  const db = readDb();
  const venue = db.venues.find((v) => v.id === req.params.id);
  if (!venue) throw new ApiError(404, 'Venue not found');
  const wasPaid = venue.paid !== false;
  if (paid !== wasPaid) {
    venue.paid = paid;
    venue.unpaidSince = paid ? null : new Date().toISOString();
    recordAudit(db, {
      actor: req.adminSession.label,
      action: paid ? 'venue.paid' : 'venue.unpaid',
      targetType: 'venue',
      targetId: venue.id,
      details: paid ? `Marked "${venue.name}" as paid` : `Marked "${venue.name}" as unpaid (30-day countdown started)`,
    });
    writeDb(db);
  }
  res.json({ paid: venue.paid !== false, subscription: venueSubscription(venue) });
}));

// Blocked, rather than silently orphaning accounts, if anyone is still
// assigned to this venue - same reasoning as userInUse further down for
// deleting a user account. Reassign or clear every account's Venue first.
app.delete('/api/venues/:id', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const venue = db.venues.find((v) => v.id === req.params.id);
  if (!venue) throw new ApiError(404, 'Venue not found');
  const assignedCount = db.users.filter((u) => membershipAt(u, venue.id)).length;
  if (assignedCount > 0) {
    throw new ApiError(400, `${assignedCount} account(s) are still members of this venue - remove the venue from their account first`);
  }
  db.venues = db.venues.filter((v) => v.id !== venue.id);
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'venue.delete',
    targetType: 'venue',
    targetId: venue.id,
    details: `Deleted venue "${venue.name}"`,
  });
  writeDb(db);
  res.json({ ok: true });
}));

app.post('/api/venues/:id/managers', requireAdmin, asyncRoute((req, res) => {
  const { userId } = req.body || {};
  if (!userId) throw new ApiError(400, 'userId is required');
  const db = readDb();
  const venue = db.venues.find((v) => v.id === req.params.id);
  if (!venue) throw new ApiError(404, 'Venue not found');
  const user = db.users.find((u) => u.id === userId);
  if (!user) throw new ApiError(404, 'User not found');
  if (!user.isVenueManager) {
    throw new ApiError(400, `${user.firstName} ${user.lastName} isn't flagged as a Venue Manager yet - grant that on their account first`);
  }
  if (!Array.isArray(venue.managerUserIds)) venue.managerUserIds = [];
  if (!venue.managerUserIds.includes(userId)) {
    venue.managerUserIds.push(userId);
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'venue.manager_added',
      targetType: 'venue',
      targetId: venue.id,
      details: `Gave ${user.firstName} ${user.lastName} Venue Manager access to "${venue.name}"`,
    });
    writeDb(db);
  }
  res.json(venue);
}));

app.delete('/api/venues/:id/managers/:userId', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const venue = db.venues.find((v) => v.id === req.params.id);
  if (!venue) throw new ApiError(404, 'Venue not found');
  const user = db.users.find((u) => u.id === req.params.userId);
  if (!Array.isArray(venue.managerUserIds)) venue.managerUserIds = [];
  const hadAccess = venue.managerUserIds.includes(req.params.userId);
  venue.managerUserIds = venue.managerUserIds.filter((id) => id !== req.params.userId);
  if (hadAccess) {
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'venue.manager_removed',
      targetType: 'venue',
      targetId: venue.id,
      details: `Removed ${user ? `${user.firstName} ${user.lastName}` : 'a user'}'s Venue Manager access to "${venue.name}"`,
    });
    writeDb(db);
  }
  res.json(venue);
}));

// ---------- Venue Manager Portal ----------
// The Venue Manager's own landing page (client/src/pages/VenueManagerPortal.jsx):
// a Status box (registered players at this venue, and how many are due for
// membership renewal, each of the 6/4/2-month tiles now an exclusive band -
// see inRenewalBand below), a player search box, and a Registered Players
// list (everyone at the venue, via the same players endpoint with an empty
// query). An Overall Admin can also reach these (requireVenueManager lets
// isAdmin through, same as requireAnyAdmin does for leagues) and
// effectively sees every venue, exactly like an Overall Admin isn't scoped
// to specific leagues either.

// ---------- Bar Staff Portal ----------
// Bar Staff (2026-10-10) get their own copy of the Venue Manager Portal
// (client/src/pages/BarStaffPortal.jsx) that talks to /api/bar-staff/*. Each
// request is checked against BAR_STAFF_ROUTES below - the ONLY endpoints Bar
// Staff can reach - and then handled by the matching /api/venue-manager/*
// handler with req.barStaffMode set, which makes requireVenueManager accept the
// isBarStaff flag and assertVenueAccess limit the user to the venue(s) in their
// own venueMemberships (see userAuth.js). A Bar Staff account has no access to
// /api/venue-manager/* directly. To take a feature away from Bar Staff, delete
// its row here (and hide it in BarStaffPortal.jsx).
const BAR_STAFF_ROUTES = [
  ['GET', '/venues'],
  ['POST', '/venues/:id/join-policy'],
  ['POST', '/venues/:id/expiry-emails'],
  ['POST', '/venues/:id/expired-emails'],
  ['GET', '/join-requests'],
  ['POST', '/join-requests/:id/approve'],
  ['POST', '/join-requests/:id/decline'],
  ['GET', '/status'],
  ['GET', '/status/players'],
  ['GET', '/players'],
  ['GET', '/bookings/stream'],
  ['GET', '/bookings'],
  ['POST', '/bookings/:id/paid'],
  ['GET', '/walkin-tables'],
  ['POST', '/walkins'],
  ['POST', '/bookings/:id/cancel'],
  ['POST', '/walkins/:id/cancel'],
  ['POST', '/blocks/:id/cancel'],
  ['POST', '/walkins/book-all-tables'],
  ['GET', '/table-availability'],
  ['POST', '/players/:id/renew'],
  ['POST', '/players/:id/membership-dates'],
  ['DELETE', '/players/:id'],
  ['POST', '/checkins'],
  ['GET', '/checkins'],
  ['GET', '/checkins/stream'],
  ['POST', '/checkins/clear'],
  ['DELETE', '/checkins/:id'],
  ['GET', '/players/:id/membership'],
  ['POST', '/players/:id/venue'],
  ['POST', '/players/:id/cards'],
  ['DELETE', '/players/:id/cards/:uid'],
  ['POST', '/checkin-tag'],
  // In-app table booking (day view, walk-ins, blocks, cancel) - not the settings.
  ['GET', '/table-booking'],
  ['GET', '/table-booking/day'],
  ['POST', '/table-bookings'],
  ['POST', '/table-bookings/:id/cancel'],
];
const BAR_STAFF_ROUTE_MATCHERS = BAR_STAFF_ROUTES.map(([method, pattern]) => ({
  method,
  re: new RegExp('^' + pattern.replace(/:[A-Za-z]+/g, '[^/]+') + '$'),
}));
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/bar-staff/')) return next();
  const sub = req.path.slice('/api/bar-staff'.length);
  if (!BAR_STAFF_ROUTE_MATCHERS.some((r) => r.method === req.method && r.re.test(sub))) {
    return res.status(404).json({ error: 'Not found' });
  }
  req.barStaffMode = true;
  req.url = '/api/venue-manager' + req.url.slice('/api/bar-staff'.length);
  next();
});

app.get('/api/venue-manager/venues', requireVenueManager, asyncRoute((req, res) => {
  const db = readDb();
  const { user } = req.auth;
  // Bar Staff see the venue(s) they are a member of (user.venueMemberships).
  const memberVenueIds = new Set((Array.isArray(user.venueMemberships) ? user.venueMemberships : []).map((m) => m && m.venueId));
  const venues = user.isAdmin
    ? db.venues
    : req.barStaffMode
      ? db.venues.filter((v) => memberVenueIds.has(v.id))
      : db.venues.filter((v) => Array.isArray(v.managerUserIds) && v.managerUserIds.includes(user.id));
  res.json([...venues]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ joinRequests, ...v }) => {
      const out = {
        ...v,
        joinPolicy: v.joinPolicy === 'approval' ? 'approval' : 'open',
        membershipEnabled: venueMembershipOn(v),
        paid: v.paid !== false,
        subscription: venueSubscription(v),
        tableCounts: venueTableCounts(v),
        pendingJoinRequests: (joinRequests || []).filter((r) => r.status === 'pending').length,
      };
      if (req.barStaffMode) delete out.managerUserIds;
      return out;
    }));
}));

// Join policy for a venue: 'open' (players add it themselves) or 'approval'
// (players send a request that a Venue Manager/admin decides). Switching
// back to open leaves any pending requests in place for a manager to clear.
app.post('/api/venue-manager/venues/:id/join-policy', requireVenueManager, asyncRoute((req, res) => {
  const { joinPolicy } = req.body || {};
  if (joinPolicy !== 'open' && joinPolicy !== 'approval') throw new ApiError(400, "joinPolicy must be 'open' or 'approval'");
  const db = readDb();
  const venue = db.venues.find((v) => v.id === req.params.id);
  if (!venue) throw new ApiError(404, 'Venue not found');
  assertVenueAccess(req, venue);
  if (venue.joinPolicy !== joinPolicy) {
    venue.joinPolicy = joinPolicy;
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'venue.join_policy',
      targetType: 'venue',
      targetId: venue.id,
      details: `Set "${venue.name}" to ${joinPolicy === 'approval' ? 'require approval to join' : 'let players join freely'}`,
    });
    writeDb(db);
  }
  res.json({ joinPolicy: venue.joinPolicy });
}));

// Per-venue membership on/off (Matt, 2026-10-12). Venue Manager Portal tickbox
// (and Membership Management > Venue settings for Overall Admins). Venue
// Managers of the venue and Overall Admins only - Bar Staff are not in
// BAR_STAFF_ROUTES, so they cannot reach this. Off hides dates, renewals,
// expiry emails and member chips for the venue; nothing is deleted.
app.post('/api/venue-manager/venues/:id/membership', requireVenueManager, asyncRoute((req, res) => {
  if (req.barStaffMode) throw new ApiError(403, 'Only a Venue Manager or an admin can change this');
  const { enabled } = req.body || {};
  if (typeof enabled !== 'boolean') throw new ApiError(400, 'enabled must be true or false');
  const db = readDb();
  const venue = db.venues.find((v) => v.id === req.params.id);
  if (!venue) throw new ApiError(404, 'Venue not found');
  assertVenueAccess(req, venue);
  if (venueMembershipOn(venue) !== enabled) {
    venue.membershipEnabled = enabled;
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'venue.membership_enabled',
      targetType: 'venue',
      targetId: venue.id,
      details: `${enabled ? 'Turned on' : 'Turned off'} memberships for \"${venue.name}\"`,
    });
    writeDb(db);
  }
  res.json({ membershipEnabled: venueMembershipOn(venue) });
}));

// Table counts for a venue (Matt, 2026-10-26): English pool, Chinese 8 ball,
// American pool and Snooker. Whole numbers 0-100; only the types sent are
// changed. Venue Managers of the venue and Overall Admins only - Bar Staff are
// not in BAR_STAFF_ROUTES (and are refused here too).
app.post('/api/venue-manager/venues/:id/tables', requireVenueManager, asyncRoute((req, res) => {
  if (req.barStaffMode) throw new ApiError(403, 'Only a Venue Manager or an admin can change this');
  const { tableCounts } = req.body || {};
  if (!tableCounts || typeof tableCounts !== 'object' || Array.isArray(tableCounts)) throw new ApiError(400, 'tableCounts is required');
  const db = readDb();
  const venue = db.venues.find((v) => v.id === req.params.id);
  if (!venue) throw new ApiError(404, 'Venue not found');
  assertVenueAccess(req, venue);
  const before = venueTableCounts(venue);
  const next = { ...before };
  for (const key of Object.keys(tableCounts)) {
    const def = VENUE_TABLE_TYPES.find((t) => t.key === key);
    if (!def) throw new ApiError(400, `Unknown table type: ${key}`);
    const n = tableCounts[key];
    if (!Number.isInteger(n) || n < 0 || n > VENUE_TABLE_MAX) {
      throw new ApiError(400, `${def.label} must be a whole number from 0 to ${VENUE_TABLE_MAX}`);
    }
    next[key] = n;
  }
  const changed = VENUE_TABLE_TYPES.filter((t) => before[t.key] !== next[t.key]);
  if (changed.length > 0) {
    venue.tableCounts = next;
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'venue.table_counts',
      targetType: 'venue',
      targetId: venue.id,
      details: `Changed tables at "${venue.name}": ${changed.map((t) => `${t.label} ${before[t.key]} to ${next[t.key]}`).join(', ')}`,
    });
    writeDb(db);
  }
  res.json({ tableCounts: venueTableCounts(venue) });
}));

// Per-venue switch for the automatic membership-expiry emails (Matt, 2026-10-07).
// Off by default; when on, players at this venue are emailed once when their
// membership end date is 1-5 days away (see venueEmails.js). Venue Manager Portal tickbox.
app.post('/api/venue-manager/venues/:id/expiry-emails', requireVenueManager, asyncRoute((req, res) => {
  const { enabled } = req.body || {};
  if (typeof enabled !== 'boolean') throw new ApiError(400, 'enabled must be true or false');
  const db = readDb();
  const venue = db.venues.find((v) => v.id === req.params.id);
  if (!venue) throw new ApiError(404, 'Venue not found');
  assertVenueAccess(req, venue);
  if ((venue.expiryEmailsEnabled === true) !== enabled) {
    venue.expiryEmailsEnabled = enabled;
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'venue.expiry_emails',
      targetType: 'venue',
      targetId: venue.id,
      details: `${enabled ? 'Turned on' : 'Turned off'} automatic membership-expiry emails for "${venue.name}"`,
    });
    writeDb(db);
  }
  res.json({ expiryEmailsEnabled: venue.expiryEmailsEnabled === true });
}));

// Per-venue switch for the automatic "membership has expired" email (Matt,
// 2026-10-07). Separate from the 5-day switch above; off by default.
app.post('/api/venue-manager/venues/:id/expired-emails', requireVenueManager, asyncRoute((req, res) => {
  const { enabled } = req.body || {};
  if (typeof enabled !== 'boolean') throw new ApiError(400, 'enabled must be true or false');
  const db = readDb();
  const venue = db.venues.find((v) => v.id === req.params.id);
  if (!venue) throw new ApiError(404, 'Venue not found');
  assertVenueAccess(req, venue);
  if ((venue.expiredEmailsEnabled === true) !== enabled) {
    venue.expiredEmailsEnabled = enabled;
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'venue.expired_emails',
      targetType: 'venue',
      targetId: venue.id,
      details: `${enabled ? 'Turned on' : 'Turned off'} automatic membership-expired emails for "${venue.name}"`,
    });
    writeDb(db);
  }
  res.json({ expiredEmailsEnabled: venue.expiredEmailsEnabled === true });
}));

// Pending join requests for one venue, for its managers (or any admin).
app.get('/api/venue-manager/join-requests', requireVenueManager, asyncRoute((req, res) => {
  const { venueId } = req.query;
  if (!venueId) throw new ApiError(400, 'venueId is required');
  const db = readDb();
  const venue = db.venues.find((v) => v.id === venueId);
  if (!venue) throw new ApiError(404, 'Venue not found');
  assertVenueAccess(req, venue);
  const rows = (venue.joinRequests || [])
    .filter((r) => r.status === 'pending')
    .map((r) => {
      const u = db.users.find((x) => x.id === r.userId);
      return u ? {
        id: r.id,
        userId: u.id,
        playerId: u.playerId || null,
        name: userDisplayName(u),
        email: u.email || '',
        createdAt: r.createdAt,
      } : null;
    })
    .filter(Boolean)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  res.json(rows);
}));

function decideJoinRequest(decision) {
  return asyncRoute((req, res) => {
    const db = readDb();
    const venue = db.venues.find((v) => (v.joinRequests || []).some((r) => r.id === req.params.id));
    if (!venue) throw new ApiError(404, 'Request not found');
    assertVenueAccess(req, venue);
    const request = venue.joinRequests.find((r) => r.id === req.params.id);
    if (request.status !== 'pending') throw new ApiError(400, `This request was already ${request.status}`);
    const user = db.users.find((u) => u.id === request.userId);
    if (!user) throw new ApiError(404, 'That account no longer exists');
    request.status = decision === 'approve' ? 'approved' : 'declined';
    request.decidedAt = new Date().toISOString();
    request.decidedBy = req.adminSession.label;
    if (decision === 'approve') ensureMembership(user, venue.id);
    recordAudit(db, {
      actor: req.adminSession.label,
      action: decision === 'approve' ? 'user.venueMembership' : 'venue.join_declined',
      targetType: 'user',
      targetId: user.id,
      details: decision === 'approve'
        ? `Approved ${userDisplayName(user)}'s request to join "${venue.name}"`
        : `Declined ${userDisplayName(user)}'s request to join "${venue.name}"`,
    });
    writeDb(db);
    res.json({ ok: true, status: request.status });

    if (canEmail(user)) {
      const link = `${baseUrlFor(req)}/account`;
      const first = user.firstName || 'there';
      const approved = decision === 'approve';
      sendMail({
        to: user.email,
        toName: userDisplayName(user),
        subject: approved ? `You're registered at ${venue.name}` : `Your request to join ${venue.name}`,
        text: approved
          ? `Hi ${first},\n\nYour request to join ${venue.name} has been approved. You're now registered there.\n${link}`
          : `Hi ${first},\n\nYour request to join ${venue.name} wasn't approved this time. Speak to the venue if you think this is a mistake.`,
        html: emailHtml(
          approved ? 'Request approved' : 'Request not approved',
          approved
            ? `<p>Hi ${escapeHtml(first)},</p><p>Your request to join <strong>${escapeHtml(venue.name)}</strong> has been approved. You're now registered there.</p><p><a href="${escapeHtml(link)}" style="display:inline-block;background:#166534;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Open my account</a></p>`
            : `<p>Hi ${escapeHtml(first)},</p><p>Your request to join <strong>${escapeHtml(venue.name)}</strong> wasn't approved this time. Speak to the venue if you think this is a mistake.</p>`
        ),
      });
    }
  });
}
app.post('/api/venue-manager/join-requests/:id/approve', requireVenueManager, decideJoinRequest('approve'));
app.post('/api/venue-manager/join-requests/:id/decline', requireVenueManager, decideJoinRequest('decline'));

// Adds `months` calendar months to `from` (a Date), matching how a renewal
// window is normally talked about ("due in the next 6 months") rather than
// an approximate 30-day-per-month calculation.
function addMonths(from, months) {
  const d = new Date(from.getTime());
  d.setMonth(d.getMonth() + months);
  return d;
}

// Whether `renewalDate` falls in the exclusive band (lowMonths, highMonths]
// months from `now` - e.g. band(now, date, 2, 4) is true for a renewal more
// than 2 months away but no more than 4 months away. lowMonths of 0 makes
// the lower bound inclusive of `now` itself, so a renewal due today or
// already overdue still counts in the 2-month tile.
function inRenewalBand(now, renewalDate, lowMonths, highMonths) {
  const lowerCutoff = lowMonths === 0 ? now : addMonths(now, lowMonths);
  const upperCutoff = addMonths(now, highMonths);
  return lowMonths === 0
    ? renewalDate >= lowerCutoff && renewalDate <= upperCutoff
    : renewalDate > lowerCutoff && renewalDate <= upperCutoff;
}

// A venue manager login with "Switch off the Player Portal" ticked (e.g. a
// bar-staff account) is staff only, not a player, even though it carries a
// venue membership - so it never appears in the Venue Manager Portal's
// registered-player counts, due-renewal tiles or player lists.
const isVenuePlayerAt = (u, venueId) => !!membershipAt(u, venueId) && !u.playerPortalDisabled;

app.get('/api/venue-manager/status', requireVenueManager, asyncRoute((req, res) => {
  const { venueId } = req.query;
  if (!venueId) throw new ApiError(400, 'venueId is required');
  const db = readDb();
  const venue = db.venues.find((v) => v.id === venueId);
  if (!venue) throw new ApiError(404, 'Venue not found');
  assertVenueAccess(req, venue);

  // "Registered players with the same Venue" - every account (any type;
  // Venue is a variable on all of them, not just plain players) assigned to
  // this venue, excluding suspended accounts, same as everywhere else in
  // the app that counts "active" accounts.
  const venuePlayers = db.users.filter((u) => isVenuePlayerAt(u, venue.id) && u.status !== 'suspended');

  const now = new Date();
  // Each tier counts only players whose renewal falls in that tier's own
  // exclusive window - 2 months: due within the next 2 months; 4 months:
  // more than 2 but within 4; 6 months: more than 4 but within 6 - so a
  // player only ever appears in one tile, the one that actually matches
  // their renewal date (previously these were cumulative/overlapping,
  // which put anyone due soon into every tile up to their real window).
  // Every count is 0 until membershipRenewalDate is actually set against a
  // player - there's no UI to set one yet (a follow-up step), so that's
  // expected for now, not a bug.
  const dueWithin = (lowMonths, highMonths) => venuePlayers.filter((u) => {
    const m = membershipAt(u, venue.id);
    if (!m || !m.renewalDate) return false;
    const renewalDate = new Date(m.renewalDate);
    if (Number.isNaN(renewalDate.getTime())) return false;
    return inRenewalBand(now, renewalDate, lowMonths, highMonths);
  }).length;

  res.json({
    venueId: venue.id,
    venueName: venue.name,
    registeredPlayers: venuePlayers.length,
    dueIn6Months: dueWithin(4, 6),
    dueIn4Months: dueWithin(2, 4),
    dueIn2Months: dueWithin(0, 2),
  });
}));

// Backs the clickable "Due in N months" stat tiles on the Venue Manager
// Portal's Status box - returns the actual player records behind one of
// those counts (same exclusive-band definition as dueWithin above, same
// suspended-account exclusion, so the list's length always matches the
// number that was clicked), sorted soonest-due first.
app.get('/api/venue-manager/status/players', requireVenueManager, asyncRoute((req, res) => {
  const { venueId, months } = req.query;
  if (!venueId) throw new ApiError(400, 'venueId is required');
  const monthsNum = Number(months);
  if (![2, 4, 6].includes(monthsNum)) throw new ApiError(400, 'months must be one of: 2, 4, 6');
  const db = readDb();
  const venue = db.venues.find((v) => v.id === venueId);
  if (!venue) throw new ApiError(404, 'Venue not found');
  assertVenueAccess(req, venue);

  const venuePlayers = db.users.filter((u) => isVenuePlayerAt(u, venue.id) && u.status !== 'suspended');
  const now = new Date();
  // Same exclusive band as the Status tile this drill-down was opened from
  // (see inRenewalBand above), so the list's length always matches the
  // number that was clicked - e.g. months=6 only lists players due more
  // than 4 months out but within 6, not everyone due within 6 months.
  const bandLow = { 2: 0, 4: 2, 6: 4 }[monthsNum];
  const renewalOf = (u) => membershipAt(u, venue.id).renewalDate;
  const due = venuePlayers.filter((u) => {
    if (!renewalOf(u)) return false;
    const renewalDate = new Date(renewalOf(u));
    if (Number.isNaN(renewalDate.getTime())) return false;
    return inRenewalBand(now, renewalDate, bandLow, monthsNum);
  });
  due.sort((a, b) => new Date(renewalOf(a)) - new Date(renewalOf(b)));

  res.json(due.map((u) => ({
    id: u.id,
    playerId: u.playerId || null,
    firstName: u.firstName,
    lastName: u.lastName,
    email: u.email,
    membershipRenewalDate: renewalOf(u),
    expiryEmailSentAt: expiryEmailSentAt(membershipAt(u, venue.id)),
    expiredEmailSentAt: expiredEmailSentAt(membershipAt(u, venue.id)),
  })));
}));

// Single search box - matches first name, last name, or the full "First
// Last" combination, same substring/case-insensitive style as Manage Users'
// own search (GET /api/admin/users above), scoped to just this venue's
// registered accounts.
app.get('/api/venue-manager/players', requireVenueManager, asyncRoute((req, res) => {
  const { venueId, q = '' } = req.query;
  if (!venueId) throw new ApiError(400, 'venueId is required');
  const db = readDb();
  const venue = db.venues.find((v) => v.id === venueId);
  if (!venue) throw new ApiError(404, 'Venue not found');
  assertVenueAccess(req, venue);

  const query = q.trim().toLowerCase();
  let players = db.users.filter((u) => isVenuePlayerAt(u, venue.id));
  if (query) {
    players = players.filter((u) =>
      (u.firstName || '').toLowerCase().includes(query) ||
      (u.lastName || '').toLowerCase().includes(query) ||
      `${u.firstName} ${u.lastName}`.toLowerCase().includes(query)
    );
  }
  players = [...players].sort((a, b) => a.lastName.localeCompare(b.lastName));
  res.json(players.map((u) => ({
    id: u.id,
    playerId: u.playerId || null,
    firstName: u.firstName,
    lastName: u.lastName,
    email: u.email,
    status: u.status,
    membershipRenewalDate: membershipAt(u, venue.id).renewalDate,
    expiryEmailSentAt: expiryEmailSentAt(membershipAt(u, venue.id)),
    expiredEmailSentAt: expiredEmailSentAt(membershipAt(u, venue.id)),
    // Linked NFC cards (see "NFC cards and bar check-in" below).
    cards: (Array.isArray(u.nfcCards) ? u.nfcCards : []).map((c) => ({ uid: c.uid, label: c.label || '' })),
  })));
}));

// ---------- Wix table bookings (Venue Manager Portal) ----------
// Reads the table bookings customers make on a venue's own Wix website
// (Wix Bookings) so the Venue Manager Portal can list today's and future
// bookings. Read-only: nothing here creates, changes or cancels a booking.
// Auth is a Wix API key (Wix dashboard > API Keys, with Wix Bookings read
// permission) set as the WIX_API_KEY runtime secret; every request also
// names the target site with the wix-site-id header, per Wix's REST API
// Authentication article. With no key set the endpoint just reports
// configured:false and the page says so - nothing breaks.
// Only Top Spin is linked for now (Matt, 2026-09-24): its venue record
// matches by name to the "Top Spin Pool And Sports Bar" Wix site. A venue
// can also carry an explicit wixSiteId, which wins over the name match.
//
// Sync schedule (Matt, 2026-09-24): bookings are pulled from Wix at 09:00,
// 11:00 and 17:00 UK time only, saved to DATA_DIR/wix-bookings.json, and
// the page shows that saved list - no live Wix call per page view. Fly
// stops idle machines (min_machines_running = 0), so a timer alone could
// miss a slot while the machine sleeps; the page request also "catches up"
// - if the most recent 09/11/17 slot is newer than the saved sync, it syncs
// once before answering. Either way the list always reflects the latest
// slot that has passed. The page's Refresh button (Matt, 2026-09-24) can
// also ask for an immediate sync, limited to once a minute per site.
const WIX_TOPSPIN_SITE_ID = process.env.WIX_TOPSPIN_SITE_ID || '80f3f389-3377-4c7f-882e-05b689a5cde0';
const WIX_BOOKINGS_QUERY_URL = 'https://www.wixapis.com/bookings/bookings-reader/v2/extended-bookings/query';
const WIX_SYNC_HOURS = [9, 11, 17]; // UK time
const WIX_SYNC_RETRY_MS = 5 * 60 * 1000; // after a failed sync, wait before trying again
const WIX_REFRESH_MIN_MS = 60 * 1000; // Refresh button: at most one Wix call a minute per site
const WIX_BOOKINGS_FILE = path.join(DATA_DIR, 'wix-bookings.json');

function wixSiteIdForVenue(venue) {
  // An Overall Admin can move a venue off Wix onto the in-app table booking
  // (POST /api/venue-manager/venues/:id/booking-system in routes/tableBookings.js).
  if (venue && venue.wixBooking === false) return null;
  if (venue && typeof venue.wixSiteId === 'string' && venue.wixSiteId.trim()) return venue.wixSiteId.trim();
  if (venue && /^\s*top\s*spin\b/i.test(venue.name || '')) return WIX_TOPSPIN_SITE_ID;
  return null;
}

// Midnight at the start of today in UK time (Europe/London), as a UTC ISO
// string - Wix date filters must be UTC. Works across BST/GMT changes.
function startOfTodayLondonIso(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour), Number(parts.minute), Number(parts.second));
  const offsetMs = asUtc - Math.floor(now.getTime() / 1000) * 1000; // London minus UTC
  const midnightLocalAsUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  return new Date(midnightLocalAsUtc - offsetMs).toISOString();
}

async function fetchWixBookings(siteId, fromIso) {
  const apiKey = process.env.WIX_API_KEY;
  const all = [];
  let cursor = null;
  for (let page = 0; page < 5; page++) {
    const query = cursor
      ? { cursorPaging: { limit: 100, cursor } }
      : { filter: { startDate: { $gte: fromIso } }, cursorPaging: { limit: 100 } };
    const resp = await fetch(WIX_BOOKINGS_QUERY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: apiKey, 'wix-site-id': siteId },
      body: JSON.stringify({ query }),
    });
    if (!resp.ok) {
      let detail = '';
      try { detail = (await resp.text()).slice(0, 300); } catch { /* ignore */ }
      const err = new Error(`Wix returned ${resp.status}${detail ? `: ${detail}` : ''}`);
      err.wixStatus = resp.status;
      throw err;
    }
    const data = await resp.json();
    const items = Array.isArray(data.extendedBookings) ? data.extendedBookings : [];
    all.push(...items);
    const next = data.pagingMetadata && data.pagingMetadata.cursors && data.pagingMetadata.cursors.next;
    if (!next || items.length === 0) break;
    cursor = next;
  }
  return all.map((e) => {
    const b = (e && e.booking) || {};
    const entity = b.bookedEntity || {};
    const slot = entity.slot || {};
    const contact = b.contactDetails || {};
    const title = entity.title || '';
    return {
      id: b.id,
      table: (slot.resource && slot.resource.name) || title.replace(/^book\s+/i, '') || 'Table',
      start: b.startDate || slot.startDate || null,
      end: b.endDate || slot.endDate || null,
      status: b.status || null,
      paymentStatus: b.paymentStatus || null,
      customerName: [contact.firstName, contact.lastName].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim(),
      email: (contact.email || '').trim().toLowerCase() || null,
      participants: b.totalParticipants || null,
    };
  })
    // Bookings the customer never finished (status CREATED) don't appear in
    // the Wix booking calendar either, so they're left out here too.
    .filter((b) => b.start && b.status !== 'CREATED')
    .sort((x, y) => String(x.start).localeCompare(String(y.start)));
}

// Converts a UK wall-clock time (year, month 1-12, day, hour) to a UTC Date,
// using the UK offset in force at that moment (handles BST/GMT).
function londonWallTimeToUtc(year, month, day, hour) {
  const guess = new Date(Date.UTC(year, month - 1, day, hour));
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(guess).map((p) => [p.type, p.value]));
  const shownAsUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
  return new Date(guess.getTime() - (shownAsUtc - guess.getTime()));
}

// The most recent 09/11/17 UK sync slot at or before `now`, and the next one after it.
function wixSyncSlots(now = new Date()) {
  const slots = [];
  for (let dayOffset = -1; dayOffset <= 1; dayOffset++) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(now.getTime() + dayOffset * 24 * 60 * 60 * 1000)).map((x) => [x.type, x.value]));
    for (const h of WIX_SYNC_HOURS) slots.push(londonWallTimeToUtc(Number(p.year), Number(p.month), Number(p.day), h));
  }
  slots.sort((a, b) => a - b);
  const past = slots.filter((s) => s <= now);
  const future = slots.filter((s) => s > now);
  return { latest: past[past.length - 1], next: future[0] };
}

let wixSnapshots = null; // siteId -> { syncedAt, slotAt, bookings, lastError, lastAttemptAt }
const wixSyncInFlight = new Map(); // siteId -> Promise

function loadWixSnapshots() {
  if (wixSnapshots) return wixSnapshots;
  wixSnapshots = {};
  try {
    if (existsSync(WIX_BOOKINGS_FILE)) wixSnapshots = JSON.parse(readFileSync(WIX_BOOKINGS_FILE, 'utf8')) || {};
  } catch (err) {
    console.warn('Could not read saved Wix bookings:', err.message);
    wixSnapshots = {};
  }
  return wixSnapshots;
}

function saveWixSnapshots() {
  try {
    writeFileSync(WIX_BOOKINGS_FILE, JSON.stringify(wixSnapshots));
  } catch (err) {
    console.warn('Could not save Wix bookings:', err.message);
  }
}

// Syncs one site if its saved list is older than the latest scheduled slot.
// Never throws; a failure keeps the previous list and is retried after
// WIX_SYNC_RETRY_MS (on the next timer tick or page view).
// `force` (the page's Refresh button) skips the schedule check but is still
// limited to one Wix call per `minGapMs` (WIX_REFRESH_MIN_MS by default) per
// site, so repeated taps can't hammer Wix. The Wix booking webhook passes
// minGapMs = 0 so a new booking is always picked up.
async function syncWixSiteIfDue(siteId, now = new Date(), force = false, minGapMs = WIX_REFRESH_MIN_MS) {
  if (!process.env.WIX_API_KEY) return;
  const snaps = loadWixSnapshots();
  const snap = snaps[siteId];
  const { latest } = wixSyncSlots(now);
  const sinceAttempt = snap && snap.lastAttemptAt ? now - new Date(snap.lastAttemptAt) : Infinity;
  if (force) {
    if (sinceAttempt < minGapMs) return;
  } else {
    if (snap && snap.slotAt && new Date(snap.slotAt) >= latest) return;
    if (sinceAttempt < WIX_SYNC_RETRY_MS) return;
  }
  if (wixSyncInFlight.has(siteId)) return wixSyncInFlight.get(siteId);
  const job = (async () => {
    const attemptAt = new Date();
    try {
      const bookings = await fetchWixBookings(siteId, startOfTodayLondonIso(attemptAt));
      snaps[siteId] = { syncedAt: attemptAt.toISOString(), slotAt: latest.toISOString(), bookings, lastError: null, lastAttemptAt: attemptAt.toISOString() };
      console.log(`Wix bookings synced for site ${siteId}: ${bookings.length} booking(s)`);
      notifyWixBookingStreams(siteId, attemptAt.toISOString());
    } catch (err) {
      console.warn('Wix bookings sync failed:', err.message);
      snaps[siteId] = {
        ...(snap || { bookings: [] }),
        lastError: err.wixStatus === 401 || err.wixStatus === 403
          ? 'Wix refused the API key - check it has Wix Bookings read permission for this site.'
          : 'Could not load bookings from Wix at the last update.',
        lastAttemptAt: attemptAt.toISOString(),
      };
    }
    saveWixSnapshots();
  })().finally(() => wixSyncInFlight.delete(siteId));
  wixSyncInFlight.set(siteId, job);
  return job;
}

// While the machine is awake, check every 5 minutes whether a slot has
// passed. unref() so this timer never keeps the process alive by itself.
setInterval(() => {
  try {
    const siteIds = new Set(readDb().venues.map(wixSiteIdForVenue).filter(Boolean));
    for (const siteId of siteIds) syncWixSiteIfDue(siteId);
  } catch (err) {
    console.warn('Wix bookings timer error:', err.message);
  }
}, 5 * 60 * 1000).unref();


// ---------- Wix bookings: instant updates (Matt, 2026-09-24) ----------
// 1) Wix -> server: a Wix Automation on the venue's site ("booking created",
//    plus cancelled/changed if wanted) uses the "Send HTTP request" action
//    to call POST /api/wix/booking-hook/<WIX_HOOK_TOKEN>. The token is a
//    long random secret set as the WIX_HOOK_TOKEN runtime secret; with it
//    unset the hook answers 404. The request body isn't trusted or needed -
//    the hook just triggers a fresh read from Wix a few seconds later (so
//    duplicate / out-of-order / partial webhook calls can't corrupt the
//    list). Scheduled 09/11/17 syncs stay as a backstop.
// 2) server -> open page: GET /api/venue-manager/bookings/stream is a
//    Server-Sent Events stream. After every successful sync it sends
//    "event: bookings" and the page re-reads the saved list. Cache-Control
//    no-transform stops the compression middleware buffering the stream;
//    a comment line every 25s keeps proxies from closing it. The page
//    disconnects while its tab is hidden so an idle phone doesn't keep the
//    Fly machine awake.
const wixBookingStreams = new Map(); // siteId -> Set<res>
const WIX_HOOK_DELAY_MS = 3000;
const wixHookTimers = new Map(); // siteId -> timeout

function notifyWixBookingStreams(siteId, syncedAt) {
  const set = wixBookingStreams.get(siteId);
  if (!set || set.size === 0) return;
  const msg = `event: bookings\ndata: ${JSON.stringify({ syncedAt })}\n\n`;
  for (const res of set) {
    try {
      res.write(msg);
      if (typeof res.flush === 'function') res.flush();
    } catch {
      set.delete(res);
    }
  }
}

function scheduleWixHookSync(siteId) {
  clearTimeout(wixHookTimers.get(siteId));
  wixHookTimers.set(siteId, setTimeout(async () => {
    wixHookTimers.delete(siteId);
    try {
      // If a sync is already running it may have started before the new
      // booking existed, so wait for it and then read again.
      if (wixSyncInFlight.has(siteId)) await wixSyncInFlight.get(siteId);
      await syncWixSiteIfDue(siteId, new Date(), true, 0);
    } catch (err) {
      console.warn('Wix booking hook sync failed:', err.message);
    }
  }, WIX_HOOK_DELAY_MS));
}

function wixHookHandler(req, res) {
  const expected = process.env.WIX_HOOK_TOKEN || '';
  const given = Buffer.from(String(req.params.token || ''));
  const want = Buffer.from(expected);
  if (!expected || given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    return res.status(404).json({ error: 'Not found' });
  }
  if (!process.env.WIX_API_KEY) return res.json({ ok: true, synced: false });
  let siteIds = [];
  try {
    siteIds = [...new Set(readDb().venues.map(wixSiteIdForVenue).filter(Boolean))];
  } catch (err) {
    console.warn('Wix booking hook: could not read venues:', err.message);
  }
  siteIds.forEach(scheduleWixHookSync);
  console.log(`Wix booking hook received; refreshing ${siteIds.length} site(s)`);
  res.json({ ok: true });
}
app.post('/api/wix/booking-hook/:token', wixHookHandler);
app.get('/api/wix/booking-hook/:token', wixHookHandler);

// Venues moved off Wix (venue.wixBooking === false): the same Table bookings
// card, answered from Cue Sense's own bookings. Must stay above the Wix
// handlers below, which it hands every other venue on to.
let tableBookingApi = null; // set where registerTableBookingRoutes is called
const cueBookingsCard = registerCueBookingsCardRoutes(app, {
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
  tableBooking: () => tableBookingApi,
});

app.get('/api/venue-manager/bookings/stream', requireVenueManager, (req, res, next) => {
  try {
    const { venueId } = req.query;
    if (!venueId) throw new ApiError(400, 'venueId is required');
    const venue = readDb().venues.find((v) => v.id === venueId);
    if (!venue) throw new ApiError(404, 'Venue not found');
    assertVenueAccess(req, venue);
    const siteId = wixSiteIdForVenue(venue);
    if (!siteId) return res.status(204).end();

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 5000\n: connected\n\n');
    if (typeof res.flush === 'function') res.flush();

    if (!wixBookingStreams.has(siteId)) wixBookingStreams.set(siteId, new Set());
    const set = wixBookingStreams.get(siteId);
    set.add(res);
    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
        if (typeof res.flush === 'function') res.flush();
      } catch {
        /* closed - cleaned up below */
      }
    }, 25 * 1000);
    req.on('close', () => {
      clearInterval(ping);
      set.delete(res);
    });
  } catch (err) {
    next(err);
  }
});

// asyncRoute above only catches synchronous throws, so this async handler
// forwards its own rejections (e.g. the ApiErrors below) to next().
app.get('/api/venue-manager/bookings', requireVenueManager, (req, res, next) => (async () => {
  const { venueId } = req.query;
  if (!venueId) throw new ApiError(400, 'venueId is required');
  const db = readDb();
  const venue = db.venues.find((v) => v.id === venueId);
  if (!venue) throw new ApiError(404, 'Venue not found');
  assertVenueAccess(req, venue);

  const siteId = wixSiteIdForVenue(venue);
  if (!siteId) return res.json({ linked: false });
  if (!process.env.WIX_API_KEY) return res.json({ linked: true, configured: false });

  await syncWixSiteIfDue(siteId, new Date(), req.query.refresh === '1');
  const snap = loadWixSnapshots()[siteId] || { bookings: [] };
  // Only today (UK) and later - a list saved yesterday evening still holds
  // yesterday's bookings until the 09:00 sync.
  const fromIso = startOfTodayLondonIso();
  const walkins = loadWalkins();
  const paidMarks = loadBookingPaid();
  const membersByEmail = new Map();
  for (const u of db.users) {
    if (u.email && membershipAt(u, venue.id)) membersByEmail.set(String(u.email).trim().toLowerCase(), u);
  }
  const realBookings = (snap.bookings || [])
    .filter((b) => b.start && new Date(b.start) >= new Date(fromIso))
    // Cancelled/declined bookings pile up here indefinitely otherwise - the
    // customer already sees a "cancelled" notice at the moment of cancelling
    // (see cancelWalkin in VenueManagerPortal.jsx), so there's no reason to
    // keep showing them in this list afterwards.
    .filter((b) => b.status !== 'CANCELED' && b.status !== 'DECLINED')
    .map((b) => (walkins[b.id] ? { ...b, walkIn: true } : b))
    // Unpaid bookings also say whether the customer is a member of this venue
    // (matched by email) and whether staff have marked them paid here - the
    // card turns that into "Active Membership" / "Membership Expired" /
    // "Needs to pay" (tap = Paid). Nothing is changed in Wix.
    .map((b) => {
      if (b.paymentStatus !== 'NOT_PAID' && b.paymentStatus !== 'UNDEFINED') return b;
      const member = b.email ? membersByEmail.get(String(b.email).trim().toLowerCase()) : null;
      return {
        ...b,
        membershipStatus: member ? membershipStatusAt(member, venue.id) : 'not-member',
        markedPaid: !!paidMarks[b.id],
      };
    });
  const blockedEvents = await getBlockedTableEvents(siteId);
  const bookings = [...realBookings, ...blockedEvents.filter((e) => new Date(e.start) >= new Date(fromIso))]
    .sort((a, b) => new Date(a.start) - new Date(b.start));
  res.json({
    linked: true,
    walkIns: true,
    configured: true,
    syncedAt: snap.syncedAt || null,
    nextSyncAt: wixSyncSlots().next.toISOString(),
    syncHours: WIX_SYNC_HOURS,
    error: snap.syncedAt ? null : snap.lastError || null,
    warning: snap.syncedAt && snap.lastError ? snap.lastError : null,
    bookings,
  });
})().catch(next));

// ---------- Walk-in table bookings (Matt, 2026-09-24) ----------
// "Book walk-in" on the Venue Manager Table bookings card creates a real,
// confirmed booking on the venue's Wix site (name "Walk-in", no customer
// messages) so the table drops out of online booking and can't be double
// booked. What Wix accepts was checked with live test bookings on
// 2026-09-24 (all cancelled straight after):
// - every table is its own APPOINTMENT service with one resource;
// - only 60- or 120-minute bookings starting on :00 or :30 are accepted, so
//   a 3-hour walk-in is booked as 2h + 1h back to back;
// - the slot's location must carry the business location id, otherwise Wix
//   answers SLOT_NOT_AVAILABLE;
// - Wix's own availability check refuses slots that have already started or
//   start inside the 10-minute online notice window. Only for those, the
//   server checks the table itself against a fresh read of the Wix bookings
//   and then books with Wix's check skipped (online customers can't book
//   those slots anyway). Later slots always go through Wix's own check.
// Walk-ins made here are remembered in DATA_DIR/wix-walkins.json so only
// they get a Cancel button on the card.
const WIX_SERVICES_QUERY_URL = 'https://www.wixapis.com/bookings/v2/services/query';
const WIX_BOOKINGS_WRITE_URL = 'https://www.wixapis.com/_api/bookings-service/v2/bookings';
const WIX_WALKINS_FILE = path.join(DATA_DIR, 'wix-walkins.json');
const WALKIN_LENGTHS = [60, 120, 180]; // minutes; 180 = 120 + 60
// Top Spin opening hours (Matt, 2026-09-24), UK time, as minutes after
// midnight, indexed by day of week (0 = Sunday). Walk-ins must start at or
// after opening and finish by closing, so nothing can start at closing time.
// Mon-Sat 11:00-23:00, Sun 11:00-22:00.
const WALKIN_OPENING_HOURS = [
  { open: 11 * 60, close: 22 * 60 }, // Sun
  { open: 11 * 60, close: 23 * 60 }, // Mon
  { open: 11 * 60, close: 23 * 60 }, // Tue
  { open: 11 * 60, close: 23 * 60 }, // Wed
  { open: 11 * 60, close: 23 * 60 }, // Thu
  { open: 11 * 60, close: 23 * 60 }, // Fri
  { open: 11 * 60, close: 23 * 60 }, // Sat
];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
function hhmm(mins) {
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}
// start = "YYYY-MM-DDTHH:MM" UK wall-clock time; throws if the walk-in would
// start before opening or run past closing that day.
function assertWithinOpeningHours(start, mins) {
  const [datePart, timePart] = String(start).split('T');
  const [y, mo, d] = datePart.split('-').map(Number);
  const [h, mi] = timePart.split(':').map(Number);
  const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  const hours = WALKIN_OPENING_HOURS[dow];
  const startMin = h * 60 + mi;
  if (startMin < hours.open || startMin + mins > hours.close) {
    const close = hhmm(hours.close) === '24:00' ? 'midnight' : hhmm(hours.close);
    throw new ApiError(400, `On ${DAY_NAMES[dow]}s tables can be booked from ${hhmm(hours.open)} and must finish by ${close}.`);
  }
}
const WALKIN_NOTICE_MS = 15 * 60 * 1000; // a little wider than Wix's 10-minute online notice
const WALKIN_MAX_AHEAD_MS = 7 * 24 * 60 * 60 * 1000; // Wix's own 7-day booking limit
// Table blocks are calendar events, not bookings, so Wix's 7-day booking
// limit doesn't apply to them - "Book table(s) for a day" / "Block book
// table(s) for a day" can reach two weeks ahead (Matt, 2026-10-03).
const BLOCK_MAX_AHEAD_MS = 14 * 24 * 60 * 60 * 1000;
const WALKIN_TABLES_CACHE_MS = 10 * 60 * 1000;
const walkinTablesCache = new Map(); // siteId -> { at, tables }

async function wixPost(siteId, url, body) {
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: process.env.WIX_API_KEY, 'wix-site-id': siteId },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
  if (!resp.ok) {
    const appErr = data && data.details && data.details.applicationError;
    const err = new Error(`Wix returned ${resp.status}: ${(data && data.message) || text.slice(0, 200)}`);
    err.wixStatus = resp.status;
    err.wixCode = (appErr && appErr.code) || null;
    throw err;
  }
  return data;
}

// The venue's bookable tables = its Wix appointment services with exactly
// one resource (the table). Cached for 10 minutes.
async function getWalkinTables(siteId) {
  const hit = walkinTablesCache.get(siteId);
  if (hit && Date.now() - hit.at < WALKIN_TABLES_CACHE_MS) return hit.tables;
  const data = await wixPost(siteId, WIX_SERVICES_QUERY_URL, { query: { paging: { limit: 100 } } });
  const tables = (data.services || [])
    .filter((s) => s && s.type === 'APPOINTMENT' && !s.hidden && s.schedule && s.schedule.id
      && Array.isArray(s.staffMemberIds) && s.staffMemberIds.length === 1)
    .map((s) => {
      const loc = (s.locations || []).find((l) => l && l.type === 'BUSINESS');
      return {
        id: s.id,
        name: String(s.name || '').replace(/^book\s+/i, '').trim() || s.name,
        scheduleId: s.schedule.id,
        resourceId: s.staffMemberIds[0],
        locationId: loc ? (loc.id || (loc.business && loc.business.id) || null) : null,
        sortOrder: Number(s.sortOrder) || 0,
      };
    })
    .filter((t) => t.locationId)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  walkinTablesCache.set(siteId, { at: Date.now(), tables });
  return tables;
}

async function wixGet(siteId, url) {
  const resp = await fetch(url, {
    headers: { Authorization: process.env.WIX_API_KEY, 'wix-site-id': siteId },
  });
  const text = await resp.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
  if (!resp.ok) {
    const appErr = data && data.details && data.details.applicationError;
    const err = new Error(`Wix returned ${resp.status}: ${(data && data.message) || text.slice(0, 200)}`);
    err.wixStatus = resp.status;
    err.wixCode = (appErr && appErr.code) || null;
    throw err;
  }
  return data;
}

// Each Wix Bookings resource (table) has its own "events schedule" - the
// calendar that Wix Bookings availability checks against, and the same one
// the "Block staff time" panel in the Wix dashboard writes to. Cached
// alongside the table list since it rarely changes.
const RESOURCE_SCHEDULE_CACHE_MS = 60 * 60 * 1000;
const resourceScheduleCache = new Map(); // resourceId -> { at, scheduleId }
async function getResourceScheduleId(siteId, resourceId) {
  const hit = resourceScheduleCache.get(resourceId);
  if (hit && Date.now() - hit.at < RESOURCE_SCHEDULE_CACHE_MS) return hit.scheduleId;
  const data = await wixGet(siteId, `https://www.wixapis.com/bookings/v2/resources/${encodeURIComponent(resourceId)}`);
  const scheduleId = data.resource && data.resource.eventsSchedule && data.resource.eventsSchedule.scheduleId;
  if (!scheduleId) throw new Error(`Resource ${resourceId} has no events schedule`);
  resourceScheduleCache.set(resourceId, { at: Date.now(), scheduleId });
  return scheduleId;
}

// "Book all tables for a day" (Matt, 2026-09-29 rewrite) creates a plain
// calendar block on the table's own events schedule - the same thing the
// Wix dashboard's "Block staff time" panel does - instead of creating a
// walk-in Bookings appointment. This sidesteps Wix's SLOT_NOT_AVAILABLE
// availability check entirely (which was giving false negatives on rapid
// back-to-back appointment-create calls), and needs only one Wix write per
// table regardless of how long the day is, instead of one per <=2h chunk.
// Downside: because this isn't a Bookings appointment, it won't appear in
// this app's own "Table bookings" list - only in Wix's own calendar/dashboard.
async function blockTableForDay(siteId, table, start, end, title) {
  const scheduleId = await getResourceScheduleId(siteId, table.resourceId);
  const data = await wixPost(siteId, 'https://www.wixapis.com/calendar/v3/events', {
    event: {
      scheduleId,
      title,
      start: { localDate: londonLocalString(start) },
      end: { localDate: londonLocalString(end) },
    },
  });
  if (!data.event || !data.event.id) throw new Error('Wix did not return the new blocked event');
  return data.event;
}

// Reverses blockTableForDay - a block is a Calendar Event, not a Booking, so
// it needs the Calendar Events API's own cancel endpoint, not
// cancelWixBooking. Also drops the blockedEventsCache entry so the Table
// bookings card stops showing it immediately, rather than waiting out
// BLOCKED_EVENTS_CACHE_MS.
async function unblockTable(siteId, eventId) {
  await wixPost(siteId, `https://www.wixapis.com/calendar/v3/events/${encodeURIComponent(eventId)}/cancel`, {});
  blockedEventsCache.delete(siteId);
}

// Blocked-table entries for the Table bookings card (Matt, 2026-09-29): the
// card reads Wix Bookings, which block events never appear in (see
// blockTableForDay above), so this queries each table's own events schedule
// directly and shapes the results to look like a booking row. Cached
// briefly since it's one Wix call per table on every card load/refresh.
const BLOCKED_EVENTS_CACHE_MS = 2 * 60 * 1000;
const blockedEventsCache = new Map(); // siteId -> { at, events }
async function getBlockedTableEvents(siteId) {
  const hit = blockedEventsCache.get(siteId);
  if (hit && Date.now() - hit.at < BLOCKED_EVENTS_CACHE_MS) return hit.events;
  let tables;
  try {
    tables = await getWalkinTables(siteId);
  } catch {
    return [];
  }
  const from = new Date();
  const to = new Date(Date.now() + BLOCK_MAX_AHEAD_MS + 24 * 60 * 60 * 1000);
  const perTable = await Promise.all(tables.map(async (table) => {
    try {
      const data = await wixPost(siteId, 'https://www.wixapis.com/calendar/v3/events/query', {
        fromLocalDate: londonLocalString(from),
        toLocalDate: londonLocalString(to),
        query: { filter: { externalScheduleId: table.resourceId } },
      });
      return (data.events || []).map((e) => {
        const start = e.start && e.start.localDate && parseLondonLocal(e.start.localDate.slice(0, 16));
        const end = e.end && e.end.localDate && parseLondonLocal(e.end.localDate.slice(0, 16));
        if (!start) return null;
        return {
          id: e.id,
          table: table.name,
          start: start.toISOString(),
          end: end ? end.toISOString() : null,
          status: 'CONFIRMED',
          customerName: e.title || 'Blocked',
          blocked: true,
        };
      }).filter(Boolean);
    } catch (err) {
      console.warn(`Could not load blocked events for ${table.name}:`, err.message);
      return [];
    }
  }));
  const events = perTable.flat();
  blockedEventsCache.set(siteId, { at: Date.now(), events });
  return events;
}

let walkinStore = null; // bookingId -> { siteId, venueId, table, start, end, createdAt, by, cancelledAt? }
function loadWalkins() {
  if (walkinStore) return walkinStore;
  walkinStore = {};
  try {
    if (existsSync(WIX_WALKINS_FILE)) walkinStore = JSON.parse(readFileSync(WIX_WALKINS_FILE, 'utf8')) || {};
  } catch (err) {
    console.warn('Could not read saved walk-ins:', err.message);
    walkinStore = {};
  }
  return walkinStore;
}
function saveWalkins() {
  const store = loadWalkins();
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000; // forget walk-ins that ended over 30 days ago
  for (const [id, w] of Object.entries(store)) {
    if (new Date(w.end || w.createdAt).getTime() < cutoff) delete store[id];
  }
  try {
    writeFileSync(WIX_WALKINS_FILE, JSON.stringify(store));
  } catch (err) {
    console.warn('Could not save walk-ins:', err.message);
  }
}

// "Paid" marks on unpaid table bookings (Matt, 2026-10-06). Tapping the red
// "Needs to pay" chip on the Venue Manager Table bookings card saves the
// booking id here (DATA_DIR/wix-paid.json) so the card shows a green "Paid".
// It is this app's own record - the booking in Wix is NOT changed (Wix
// orders marked paid there can't be set back to unpaid, so that is left to the
// Wix dashboard).
const WIX_PAID_FILE = path.join(DATA_DIR, 'wix-paid.json');
let bookingPaidStore = null; // bookingId -> { venueId, siteId, paidAt, by }
function loadBookingPaid() {
  if (bookingPaidStore) return bookingPaidStore;
  bookingPaidStore = {};
  try {
    if (existsSync(WIX_PAID_FILE)) bookingPaidStore = JSON.parse(readFileSync(WIX_PAID_FILE, 'utf8')) || {};
  } catch (err) {
    console.warn('Could not read saved paid marks:', err.message);
    bookingPaidStore = {};
  }
  return bookingPaidStore;
}
function saveBookingPaid() {
  const store = loadBookingPaid();
  const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000; // forget marks older than 90 days
  for (const [id, w] of Object.entries(store)) {
    if (new Date(w.paidAt).getTime() < cutoff) delete store[id];
  }
  try {
    writeFileSync(WIX_PAID_FILE, JSON.stringify(store));
  } catch (err) {
    console.warn('Could not save paid marks:', err.message);
  }
}

app.post('/api/venue-manager/bookings/:id/paid', requireVenueManager, asyncRoute((req, res) => {
  const { venueId, paid } = req.body || {};
  const db = readDb();
  const venue = managedVenueOr404(req, db, venueId);
  const siteId = wixSiteIdForVenue(venue);
  if (!siteId) throw new ApiError(400, 'This venue has no Wix site linked');
  const bookingId = req.params.id;
  const snap = loadWixSnapshots()[siteId] || { bookings: [] };
  const booking = (snap.bookings || []).find((b) => b.id === bookingId);
  if (!booking) throw new ApiError(404, 'Booking not found - refresh the list and try again');
  const store = loadBookingPaid();
  if (paid === false) {
    delete store[bookingId];
  } else {
    store[bookingId] = { venueId: venue.id, siteId, paidAt: new Date().toISOString(), by: (req.adminSession && req.adminSession.label) || null };
  }
  saveBookingPaid();
  res.json({ ok: true, markedPaid: paid !== false });
}));

// "YYYY-MM-DDTHH:MM:00" in UK time, as Wix's slot dates expect.
function londonLocalString(date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00`;
}

// "YYYY-MM-DDTHH:MM" in UK time -> Date (null if malformed or impossible).
function parseLondonLocal(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(str || ''));
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const dt = new Date(londonWallTimeToUtc(y, mo, d, h).getTime() + mi * 60 * 1000);
  return londonLocalString(dt).slice(0, 16) === str ? dt : null;
}

// Every Wix booking whose start falls in [from, to).
async function wixBookingsStartingBetween(siteId, from, to) {
  const all = [];
  let cursor = null;
  for (let page = 0; page < 5; page++) {
    const query = cursor
      ? { cursorPaging: { limit: 100, cursor } }
      : {
        filter: { $and: [{ startDate: { $gte: from.toISOString() } }, { startDate: { $lt: to.toISOString() } }] },
        cursorPaging: { limit: 100 },
      };
    const data = await wixPost(siteId, WIX_BOOKINGS_QUERY_URL, { query });
    const items = Array.isArray(data.extendedBookings) ? data.extendedBookings : [];
    all.push(...items.map((e) => (e && e.booking) || {}));
    const next = data.pagingMetadata && data.pagingMetadata.cursors && data.pagingMetadata.cursors.next;
    if (!next || items.length === 0) break;
    cursor = next;
  }
  return all;
}

// True if no live booking on this table overlaps [start, end).
async function walkinTableIsFree(siteId, table, start, end) {
  const list = await wixBookingsStartingBetween(siteId, new Date(start.getTime() - 4 * 60 * 60 * 1000), end);
  return !list.some((b) => {
    if (['CANCELED', 'DECLINED', 'CREATED'].includes(b.status)) return false;
    const slot = (b.bookedEntity && b.bookedEntity.slot) || {};
    const sameTable = (slot.resource && slot.resource.id === table.resourceId) || slot.serviceId === table.id;
    if (!sameTable) return false;
    const bs = new Date(b.startDate).getTime();
    const be = new Date(b.endDate).getTime();
    return bs < end.getTime() && be > start.getTime();
  });
}

// Every live booking and table block that overlaps [from, to), as
// { tableId, start, end } (Dates). Reads Wix fresh (the saved bookings list
// only updates at 09:00/11:00/17:00), so "Block book table(s)" only ever
// offers - and accepts - times that are genuinely free.
async function tableBusyIntervals(siteId, tables, from, to) {
  const busy = [];
  const list = await wixBookingsStartingBetween(siteId, new Date(from.getTime() - 4 * 60 * 60 * 1000), to);
  for (const b of list) {
    if (['CANCELED', 'DECLINED', 'CREATED'].includes(b.status)) continue;
    const slot = (b.bookedEntity && b.bookedEntity.slot) || {};
    const table = tables.find((t) => (slot.resource && slot.resource.id === t.resourceId) || slot.serviceId === t.id);
    if (!table || !b.startDate || !b.endDate) continue;
    busy.push({ tableId: table.id, start: new Date(b.startDate), end: new Date(b.endDate) });
  }
  blockedEventsCache.delete(siteId);
  for (const e of await getBlockedTableEvents(siteId)) {
    const table = tables.find((t) => t.name === e.table);
    if (!table || !e.end) continue;
    busy.push({ tableId: table.id, start: new Date(e.start), end: new Date(e.end) });
  }
  return busy.filter((b) => b.start.getTime() < to.getTime() && b.end.getTime() > from.getTime());
}

async function createWalkinPart(siteId, table, start, end, skipWixCheck, contact = null) {
  const data = await wixPost(siteId, WIX_BOOKINGS_WRITE_URL, {
    booking: {
      bookedEntity: {
        slot: {
          serviceId: table.id,
          scheduleId: table.scheduleId,
          startDate: londonLocalString(start),
          endDate: londonLocalString(end),
          timezone: 'Europe/London',
          resource: { id: table.resourceId, name: table.name },
          location: { id: table.locationId, locationType: 'OWNER_BUSINESS' },
        },
      },
      contactDetails: contact && contact.firstName
        ? {
          firstName: contact.firstName,
          ...(contact.lastName ? { lastName: contact.lastName } : {}),
          ...(contact.email ? { email: contact.email } : {}),
        }
        : { firstName: 'Walk-in' },
      totalParticipants: 1,
      selectedPaymentOption: 'OFFLINE',
      status: 'CONFIRMED',
    },
    participantNotification: { notifyParticipants: false },
    sendSmsReminder: false,
    flowControlSettings: { skipAvailabilityValidation: !!skipWixCheck },
  });
  if (!data.booking || !data.booking.id) throw new Error('Wix did not return the new booking');
  return data.booking;
}

async function bookWalkinPart(siteId, table, start, end, contact = null) {
  try {
    return await createWalkinPart(siteId, table, start, end, false, contact);
  } catch (err) {
    if (err.wixCode !== 'SLOT_NOT_AVAILABLE') throw err;
    if (start.getTime() > Date.now() + WALKIN_NOTICE_MS) {
      throw new ApiError(409, `${table.name} can't be booked from ${londonLocalString(start).slice(11, 16)} - it's already booked or outside opening hours on Wix.`);
    }
    if (!(await walkinTableIsFree(siteId, table, start, end))) {
      throw new ApiError(409, `${table.name} is already booked for part of that time.`);
    }
    return createWalkinPart(siteId, table, start, end, true, contact);
  }
}

async function getWixBooking(siteId, bookingId) {
  const data = await wixPost(siteId, WIX_BOOKINGS_QUERY_URL, { query: { filter: { id: bookingId } } });
  return ((data.extendedBookings || [])[0] || {}).booking || null;
}

// notify=true lets Wix send the customer its standard cancellation
// email/SMS (used for bookings customers made online); walk-ins stay silent.
async function cancelWixBooking(siteId, bookingId, notify = false, existing = null) {
  const b = existing || await getWixBooking(siteId, bookingId);
  if (!b) throw new ApiError(404, 'That booking was not found on Wix.');
  if (b.status === 'CANCELED') return b;
  const out = await wixPost(siteId, `${WIX_BOOKINGS_WRITE_URL}/${encodeURIComponent(bookingId)}/cancel`, {
    bookingId,
    revision: b.revision,
    participantNotification: { notifyParticipants: !!notify },
    flowControlSettings: { ignoreCancellationPolicy: true },
  });
  return out.booking || b;
}

// Pull the list again straight after a change so the card (and any other
// open copy of it, via the live stream) shows it at once.
async function resyncAfterWalkin(siteId) {
  try {
    if (wixSyncInFlight.has(siteId)) await wixSyncInFlight.get(siteId);
    await syncWixSiteIfDue(siteId, new Date(), true, 0);
  } catch (err) {
    console.warn('Wix re-sync after walk-in failed:', err.message);
  }
}

function walkinVenue(req, venueId) {
  if (!venueId) throw new ApiError(400, 'venueId is required');
  const venue = readDb().venues.find((v) => v.id === venueId);
  if (!venue) throw new ApiError(404, 'Venue not found');
  assertVenueAccess(req, venue);
  const siteId = wixSiteIdForVenue(venue);
  if (!siteId) throw new ApiError(400, 'This venue is not linked to a Wix booking site.');
  if (!process.env.WIX_API_KEY) throw new ApiError(503, 'Wix bookings are not connected yet.');
  return { venue, siteId };
}

function walkinWixError(err, fallback) {
  if (err instanceof ApiError) return err;
  console.warn(`${fallback}:`, err.message);
  return new ApiError(502, `${fallback}. Please try again, or use the Wix dashboard.`);
}

app.get('/api/venue-manager/walkin-tables', requireVenueManager, (req, res, next) => (async () => {
  const { siteId } = walkinVenue(req, req.query.venueId);
  let tables;
  try {
    tables = await getWalkinTables(siteId);
  } catch (err) {
    throw walkinWixError(err, 'Could not load the tables from Wix');
  }
  res.json({ tables: tables.map((t) => ({ id: t.id, name: t.name })), lengths: WALKIN_LENGTHS, openingHours: WALKIN_OPENING_HOURS });
})().catch(next));

// Walk-in player details (Matt, 2026-09-24): the walk-in form can also take
// a first name, last name and email, with three independent tick boxes:
//  - "Sign up": create a player account and email a welcome message with a
//    single-use link (valid 7 days) to set their password;
//  - "1 month membership" / "1 year membership": create the account the same
//    way if there isn't one, then set membershipStartDate = today (UK) and
//    membershipRenewalDate = today + 1 month / 1 year, and set the player's
//    venue to the venue the booking is for (so they join its Registered
//    players list). A new account made only for a membership also gets the
//    welcome email - it can't be used without a password.
// An email that already has an account never gets a second account or a
// welcome email: with a membership box ticked, that account's membership
// and venue are updated instead.
const WALKIN_WELCOME_LINK_MS = 7 * 24 * 60 * 60 * 1000;
const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function walkinPlayerRequest(body) {
  const firstName = String(body.firstName || '').trim();
  const lastName = String(body.lastName || '').trim();
  const email = String(body.email || '').trim();
  const signUp = !!body.signUp;
  const membershipMonths = body.membership === '1m' ? 1 : body.membership === '12m' ? 12 : 0;
  if (body.membership && !membershipMonths) throw new ApiError(400, 'Membership must be 1 month or 1 year.');
  const wantsAccount = signUp || membershipMonths > 0;
  if (wantsAccount) {
    if (!firstName) throw new ApiError(400, 'First name is needed to sign up.');
    if (!lastName) throw new ApiError(400, 'Last name is needed to sign up.');
    if (!email) throw new ApiError(400, 'Email is needed to sign up.');
  }
  if (email && !SIMPLE_EMAIL_RE.test(email)) throw new ApiError(400, 'That email address doesn’t look right.');
  if (firstName.length > 60 || lastName.length > 60 || email.length > 200) throw new ApiError(400, 'Name or email is too long.');
  return { firstName, lastName, email, signUp, membershipMonths, wantsAccount };
}

// Returns a summary for the response; writes db (caller saves it) and sends
// the welcome email in the background.
function applyWalkinPlayer(db, req, venue, p, by) {
  if (!p.wantsAccount) return null;
  const normalized = p.email.toLowerCase();
  let user = db.users.find((u) => (u.email || '').toLowerCase() === normalized);
  const out = { email: p.email, accountCreated: false, alreadyRegistered: !!user, welcomeEmail: false, membership: null };
  if (!user) {
    user = createUserAccount(db, {
      firstName: p.firstName,
      lastName: p.lastName,
      email: p.email,
      // Random throwaway password - the player sets their own via the welcome link.
      passwordHash: hashPassword(crypto.randomBytes(24).toString('hex')),
      teamName: '',
      isAdmin: false,
      isCaptain: false,
    });
    out.accountCreated = true;
    recordAudit(db, {
      actor: by,
      action: 'user.registeredByVenue',
      targetType: 'user',
      targetId: user.id,
      details: `Signed up ${user.firstName} ${user.lastName} (${user.email}) from the Venue Manager walk-in form at ${venue.name}`,
    });
    const token = crypto.randomBytes(32).toString('hex');
    db.passwordResets.push({
      id: uuid(),
      userId: user.id,
      token,
      createdAt: new Date().toISOString(),
      expiresAt: Date.now() + WALKIN_WELCOME_LINK_MS,
      usedAt: null,
      requestedBy: 'welcome',
    });
    const link = `${baseUrlFor(req)}/reset-password?token=${token}`;
    const first = user.firstName || 'there';
    const venueName = venue.name || 'the venue';
    out.welcomeEmail = true;
    sendMail({
      to: user.email,
      toName: `${user.firstName || ''} ${user.lastName || ''}`.trim() || undefined,
      subject: 'Welcome to Cue Sense - set your password',
      text: `Hi ${first},\n\nWelcome to Cue Sense! ${venueName} has created a player account for you.\n\nUse this link to set your password and log in:\n${link}\n\nThe link works once and expires in 7 days. After that you can use "Forgot password" on the Log In page with this email address.`,
      html: emailHtml('Welcome to Cue Sense', `<p>Hi ${escapeHtml(first)},</p><p>Welcome to Cue Sense! ${escapeHtml(venueName)} has created a player account for you.</p><p><a href="${escapeHtml(link)}" style="display:inline-block;background:#166534;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Set your password</a></p><p style="color:#555;font-size:13px">The link works once and expires in 7 days. After that you can use "Forgot password" on the Log In page with this email address.</p>`),
    }).catch((err) => console.warn('Welcome email failed:', err && err.message));
  }
  if (p.membershipMonths && venueMembershipOn(venue)) {
    const today = londonLocalString(new Date()).slice(0, 10);
    const [y, m, d] = today.split('-').map(Number);
    const end = addMonths(new Date(Date.UTC(y, m - 1, d, 12)), p.membershipMonths).toISOString().slice(0, 10);
    const mem = ensureMembership(user, venue.id);
    const prev = { start: mem.startDate, end: mem.renewalDate };
    mem.startDate = today;
    mem.renewalDate = end;
    out.membership = { months: p.membershipMonths, start: today, end };
    recordAudit(db, {
      actor: by,
      action: 'user.membershipDates',
      targetType: 'user',
      targetId: user.id,
      details: `${p.membershipMonths === 12 ? '1 year' : '1 month'} membership for ${user.firstName} ${user.lastName} at ${venue.name} from the walk-in form: ${today} to ${end} (was start=${prev.start || 'none'}, end=${prev.end || 'none'})`,
    });
  }
  return out;
}

app.post('/api/venue-manager/walkins', requireVenueManager, (req, res, next) => (async () => {
  const { venueId, tableId, start, minutes } = req.body || {};
  const { venue, siteId } = walkinVenue(req, venueId);
  const player = walkinPlayerRequest(req.body || {});
  const contact = player.firstName ? { firstName: player.firstName, lastName: player.lastName } : null;
  const mins = Number(minutes);
  if (!WALKIN_LENGTHS.includes(mins)) throw new ApiError(400, 'Length must be 1, 2 or 3 hours.');
  const startAt = parseLondonLocal(start);
  if (!startAt || ![0, 30].includes(startAt.getUTCMinutes())) {
    throw new ApiError(400, 'Start time must be on the hour or half past (UK time).');
  }
  const now = Date.now();
  if (startAt.getTime() + 30 * 60 * 1000 <= now) throw new ApiError(400, 'That start time has already passed.');
  if (startAt.getTime() > now + WALKIN_MAX_AHEAD_MS) throw new ApiError(400, 'Walk-ins can be booked up to 7 days ahead.');
  assertWithinOpeningHours(start, mins);

  let tables;
  try {
    tables = await getWalkinTables(siteId);
  } catch (err) {
    throw walkinWixError(err, 'Could not load the tables from Wix');
  }
  const table = tables.find((t) => t.id === tableId);
  if (!table) throw new ApiError(400, 'Choose a table.');

  const parts = mins === 180 ? [120, 60] : [mins];
  const created = [];
  let cursor = startAt;
  try {
    for (const len of parts) {
      const partEnd = new Date(cursor.getTime() + len * 60 * 1000);
      created.push(await bookWalkinPart(siteId, table, cursor, partEnd, contact));
      cursor = partEnd;
    }
  } catch (err) {
    // Don't leave half a walk-in behind (e.g. the 2h part of a 3h booking).
    for (const b of created) {
      try { await cancelWixBooking(siteId, b.id); } catch (e) { console.warn('Could not undo walk-in part:', e.message); }
    }
    if (created.length) resyncAfterWalkin(siteId);
    throw walkinWixError(err, 'Wix would not take the walk-in booking');
  }

  const store = loadWalkins();
  const by = (req.adminSession && req.adminSession.label) || null;
  for (const b of created) {
    store[b.id] = {
      siteId, venueId: venue.id, table: table.name,
      start: b.startDate || null, end: b.endDate || null,
      createdAt: new Date().toISOString(), by,
    };
  }
  saveWalkins();
  const endAt = cursor;
  const db = readDb();
  recordAudit(db, {
    actor: by,
    action: 'venue.walkinBooking',
    targetType: 'venue',
    targetId: venue.id,
    details: `Walk-in booked on Wix: ${table.name}, ${londonLocalString(startAt).slice(0, 16).replace('T', ' ')} to ${londonLocalString(endAt).slice(11, 16)}${contact ? ` for ${[contact.firstName, contact.lastName].filter(Boolean).join(' ')}` : ''} (${created.map((b) => b.id).join(', ')})`,
  });
  const playerResult = applyWalkinPlayer(db, req, venue, player, by);
  writeDb(db);
  await resyncAfterWalkin(siteId);
  res.json({
    ok: true,
    table: table.name,
    start: startAt.toISOString(),
    end: endAt.toISOString(),
    bookingIds: created.map((b) => b.id),
    player: playerResult,
  });
})().catch(next));

// Cancel any booking on the venue's Wix site from the Table bookings card
// (Matt, 2026-09-24): walk-ins made here are cancelled silently; bookings
// customers made online are cancelled with Wix's standard customer
// cancellation email/SMS. Top Spin's tables are pay-in-person only, so there
// is no online payment to refund. The booking is looked up on the venue's
// own Wix site (wix-site-id header), so a manager can only cancel bookings
// for their own venue.
function cancelVenueBookingHandler(req, res, next) {
  return (async () => {
    const { venue, siteId } = walkinVenue(req, (req.body || {}).venueId);
    const bookingId = String(req.params.id || '');
    const store = loadWalkins();
    const rec = store[bookingId] && store[bookingId].siteId === siteId ? store[bookingId] : null;
    let booking;
    try {
      booking = await getWixBooking(siteId, bookingId);
    } catch (err) {
      throw walkinWixError(err, 'Could not look up the booking on Wix');
    }
    if (!booking) throw new ApiError(404, 'That booking was not found on Wix.');
    if (booking.status === 'DECLINED') throw new ApiError(400, 'That booking was already declined.');
    const slot = (booking.bookedEntity && booking.bookedEntity.slot) || {};
    const table = (slot.resource && slot.resource.name) || rec?.table || 'table';
    const contact = booking.contactDetails || {};
    const who = [contact.firstName, contact.lastName].filter(Boolean).join(' ') || 'customer';
    const notify = !rec;
    if (booking.status !== 'CANCELED') {
      try {
        await cancelWixBooking(siteId, bookingId, notify, booking);
      } catch (err) {
        throw walkinWixError(err, 'Wix would not cancel the booking');
      }
    }
    if (rec) {
      rec.cancelledAt = new Date().toISOString();
      saveWalkins();
    }
    const db = readDb();
    const by = (req.adminSession && req.adminSession.label) || null;
    recordAudit(db, {
      actor: by,
      action: rec ? 'venue.walkinCancel' : 'venue.bookingCancel',
      targetType: 'venue',
      targetId: venue.id,
      details: rec
        ? `Walk-in cancelled on Wix: ${table} (${bookingId})`
        : `Online booking cancelled on Wix: ${table}, ${who}, ${booking.startDate || ''} - customer notified by Wix (${bookingId})`,
    });
    writeDb(db);
    await resyncAfterWalkin(siteId);
    res.json({ ok: true, notified: notify });
  })().catch(next);
}
app.post('/api/venue-manager/bookings/:id/cancel', requireVenueManager, cancelVenueBookingHandler);
// Older clients (cached by the service worker) still call this path.
app.post('/api/venue-manager/walkins/:id/cancel', requireVenueManager, cancelVenueBookingHandler);

// Reverses "Book all tables for a day" / the single-table option - id is a
// Calendar Events id (blockTableForDay), never a Bookings id, so this can't
// go through cancelVenueBookingHandler above.
app.post('/api/venue-manager/blocks/:id/cancel', requireVenueManager, (req, res, next) => (async () => {
  const { venue, siteId } = walkinVenue(req, (req.body || {}).venueId);
  const eventId = String(req.params.id || '');
  try {
    await unblockTable(siteId, eventId);
  } catch (err) {
    throw walkinWixError(err, 'Wix would not remove the block');
  }
  const db = readDb();
  const by = (req.adminSession && req.adminSession.label) || null;
  recordAudit(db, {
    actor: by,
    action: 'venue.unblockTable',
    targetType: 'venue',
    targetId: venue.id,
    details: `Removed table block (${eventId})`,
  });
  writeDb(db);
  res.json({ ok: true });
})().catch(next));

// Player Portal "My Bookings" card (Matt, 2026-09-26): a player's own view
// of, and ability to cancel, their table bookings - see
// server/src/routes/playerBookings.js for the routes themselves (kept in
// its own file since this one is already very large). Reuses the same Wix
// booking helpers defined above rather than duplicating them.
registerPlayerBookingRoutes(app, {
  requireAuth,
  readDb,
  writeDb,
  wixSiteIdForVenue,
  startOfTodayLondonIso,
  syncWixSiteIfDue,
  loadWixSnapshots,
  getWixBooking,
  cancelWixBooking,
  resyncAfterWalkin,
  walkinWixError,
  asyncRoute,
  membershipAt,
  membershipActive,
  getWalkinTables,
  bookWalkinPart,
  assertWithinOpeningHours,
  parseLondonLocal,
  WALKIN_LENGTHS,
  WALKIN_OPENING_HOURS,
  WALKIN_MAX_AHEAD_MS,
  wixBookingsStartingBetween,
  getBlockedTableEvents,
});

// In-app table booking for venues NOT on the Wix booking system (2026-10-26) -
// see server/src/routes/tableBookings.js.
registerVenueFormRoutes(app, { requireVenueManager, assertVenueAccess, readDb, writeDb, asyncRoute, uuid });
// Venue food, drink, stock and offers, plus the public website feed.
registerVenueMenuRoutes(app, { requireVenueManager, assertVenueAccess, readDb, writeDb, asyncRoute, uuid, recordAudit });
// Social posts for Top Spin (Matt, 2026-12-06): reads and decides the posts in the MBailey planner. Top Spin
// managers and Overall Admins only; changes only when PLANNER_WRITES=on - see routes/socialPosts.js.
registerSocialPostsRoutes(app, { requireVenueManager, assertVenueAccess, readDb, writeDb, recordAudit });
// Daily jobs pop-up list per venue (Matt, 2026-12-09): see routes/dailyJobs.js. Not in BAR_STAFF_ROUTES.
registerDailyJobsRoutes(app, { requireVenueManager, assertVenueAccess, readDb, writeDb, asyncRoute, uuid, recordAudit });
tableBookingApi = registerTableBookingRoutes(app, {
  onChange: cueBookingsCard.notify,
  requireAuth,
  requireVenueManager,
  assertVenueAccess,
  readDb,
  writeDb,
  asyncRoute,
  uuid,
  membershipAt,
  parseLondonLocal,
  londonLocalString,
  wixSiteIdForVenue,
  venueTableCounts,
  VENUE_TABLE_TYPES,
});

// Ask the Ref - AI rules Q&A for players (2026-10-28) - see server/src/routes/askTheRef.js.
registerAskTheRefRoutes(app, { requireAuth, requireAdmin, readDb, writeDb, asyncRoute, uuid });

registerBookAllTablesRoute(app, {
  requireVenueManager,
  ApiError,
  walkinVenue,
  getWalkinTables,
  walkinWixError,
  blockTableForDay,
  tableBusyIntervals,
  readDb,
  writeDb,
  recordAudit,
  WALKIN_OPENING_HOURS,
  BLOCK_MAX_AHEAD_MS,
  londonWallTimeToUtc,
});

registerServerPerformanceRoutes(app, { requireAdmin, asyncRoute, sendMail, emailHtml, escapeHtml, mailSettings });

// Virtual Training profile (2026-10-25): the separate 3D training app records a
// player's results on their own account - see routes/virtualTraining.js.
registerVirtualTrainingRoutes(app, { requireAuth, requireAdmin, asyncRoute, ApiError, readDb, writeDb, recordAudit, DATA_DIR });
registerPoolAcademyRoutes(app, { requireAuth, requireAdmin, asyncRoute, ApiError, readDb, writeDb, recordAudit, DATA_DIR });
registerVtMatchRoutes(app, { asyncRoute, ApiError });

// Quick-renew buttons (Search players, Registered players, the check-in
// result and the member page reached from Today's check-ins) - 1, 6 or 12
// months. Date rule (Matt, 2026-09-25):
//  - membership still active (end date today or later): the months are
//    added to the current end date;
//  - ended, no dates yet, or no membership here: it starts today and ends
//    today + the months (start date set to today).
// A player with no membership at this venue can only be given one if they
// have checked in here (card or bar tag) - otherwise a Venue Manager could
// add a membership to any account id. Scoped with assertVenueAccess like
// every other Venue Manager Portal route.
function addMonthsIso(iso, months) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12));
  dt.setUTCMonth(dt.getUTCMonth() + months);
  return dt.toISOString().slice(0, 10);
}

function hasVisitedVenue(db, userId, venueId) {
  return (db.venueVisits || []).some((v) => v.userId === userId && v.venueId === venueId);
}

app.post('/api/venue-manager/players/:id/renew', requireVenueManager, asyncRoute((req, res) => {
  const { venueId, months } = req.body || {};
  if (!venueId) throw new ApiError(400, 'venueId is required');
  const monthsNum = Number(months);
  if (![1, 6, 12].includes(monthsNum)) throw new ApiError(400, 'months must be one of: 1, 6, 12');
  const db = readDb();
  const venue = db.venues.find((v) => v.id === venueId);
  if (!venue) throw new ApiError(404, 'Venue not found');
  assertVenueAccess(req, venue);

  const player = db.users.find((u) => u.id === req.params.id);
  if (!player) throw new ApiError(404, 'Player not found');
  let mem = membershipAt(player, venue.id);
  const wasMember = !!mem;
  if (!mem) {
    if (!hasVisitedVenue(db, player.id, venue.id)) throw new ApiError(403, 'Player is not registered to this venue');
    mem = ensureMembership(player, venue.id);
  }

  const today = todayUkString();
  const prev = { start: mem.startDate || null, end: mem.renewalDate || null };
  const extending = !!(mem.renewalDate && ISO_DATE_RE.test(mem.renewalDate) && mem.renewalDate >= today);
  if (extending) {
    mem.renewalDate = addMonthsIso(mem.renewalDate, monthsNum);
    if (!mem.startDate) mem.startDate = today;
  } else {
    mem.startDate = today;
    mem.renewalDate = addMonthsIso(today, monthsNum);
  }
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'user.membershipRenewal',
    targetType: 'user',
    targetId: player.id,
    details: `${extending ? 'Extended' : wasMember ? 'Restarted' : 'Started'} ${player.firstName} ${player.lastName}'s membership at ${venue.name} by ${monthsNum} month(s): ${prev.start || 'none'}..${prev.end || 'none'} -> ${mem.startDate}..${mem.renewalDate}`,
  });
  writeDb(db);

  res.json({
    id: player.id,
    playerId: player.playerId || null,
    firstName: player.firstName,
    lastName: player.lastName,
    email: player.email,
    status: player.status,
    membershipStartDate: mem.startDate,
    membershipRenewalDate: mem.renewalDate,
    membershipStatus: membershipStatusAt(player, venue.id),
    expiryEmailSentAt: expiryEmailSentAt(mem),
    expiredEmailSentAt: expiredEmailSentAt(mem),
    extended: extending,
  });
}));

// Member page > "Edit dates" (Matt, 2026-10-06): a Venue Manager can set a
// player's membership start and end dates by hand, for when Add 1 month /
// Add 1 year isn't the right answer (a back-dated start, a paid-for period
// that isn't a round month, a mistake to fix). Both dates are required, must
// be real calendar dates, and the end can't be before the start. Same guard
// as the renew route for a player with no membership here: they must have
// checked in at this venue. Audit-logged with the before and after dates.
app.post('/api/venue-manager/players/:id/membership-dates', requireVenueManager, asyncRoute((req, res) => {
  const { venueId, startDate, endDate } = req.body || {};
  const db = readDb();
  const venue = managedVenueOr404(req, db, venueId);
  const isRealDate = (s) => typeof s === 'string' && ISO_DATE_RE.test(s) && new Date(`${s}T12:00:00Z`).toISOString().slice(0, 10) === s;
  if (!isRealDate(startDate) || !isRealDate(endDate)) throw new ApiError(400, 'Enter both a start date and an end date.');
  if (endDate < startDate) throw new ApiError(400, 'The end date cannot be before the start date.');

  const player = db.users.find((u) => u.id === req.params.id);
  if (!player) throw new ApiError(404, 'Player not found');
  let mem = membershipAt(player, venue.id);
  const wasMember = !!mem;
  if (!mem) {
    if (!hasVisitedVenue(db, player.id, venue.id)) throw new ApiError(403, 'Player is not registered to this venue');
    mem = ensureMembership(player, venue.id);
  }

  const prev = { start: mem.startDate || null, end: mem.renewalDate || null };
  mem.startDate = startDate;
  mem.renewalDate = endDate;
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'user.membershipDates',
    targetType: 'user',
    targetId: player.id,
    details: `${wasMember ? 'Edited' : 'Set'} ${player.firstName} ${player.lastName}'s membership dates at ${venue.name} by hand: ${prev.start || 'none'}..${prev.end || 'none'} -> ${mem.startDate}..${mem.renewalDate}`,
  });
  writeDb(db);

  res.json({
    id: player.id,
    playerId: player.playerId || null,
    firstName: player.firstName,
    lastName: player.lastName,
    email: player.email,
    status: player.status,
    membershipStartDate: mem.startDate,
    membershipRenewalDate: mem.renewalDate,
    membershipStatus: membershipStatusAt(player, venue.id),
    expiryEmailSentAt: expiryEmailSentAt(mem),
    expiredEmailSentAt: expiredEmailSentAt(mem),
  });
}));

// Remove a player from this venue's Registered players (Venue Manager
// Portal, Registered players card). Only drops the player's membership entry
// for THIS venue - their account, leagues, fixtures and other venues are
// untouched. To come back they register again the normal way: instantly on
// an 'open' venue, or by sending a join request on an 'approval' venue (see
// POST /api/users/me/venues and /api/users/me/venue-requests). The player
// gets an email telling them (Matt, 2026-10-03).
app.delete('/api/venue-manager/players/:id', requireVenueManager, asyncRoute((req, res) => {
  const venueId = req.query.venueId;
  if (!venueId) throw new ApiError(400, 'venueId is required');
  const db = readDb();
  const venue = db.venues.find((v) => v.id === venueId);
  if (!venue) throw new ApiError(404, 'Venue not found');
  assertVenueAccess(req, venue);

  const player = db.users.find((u) => u.id === req.params.id);
  if (!player) throw new ApiError(404, 'Player not found');
  if (!membershipAt(player, venue.id)) throw new ApiError(404, 'Player is not registered to this venue');

  removeMembership(player, venue.id);
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'user.venueMembership',
    targetType: 'user',
    targetId: player.id,
    details: `Removed ${userDisplayName(player)} from "${venue.name}" (Venue Manager Portal)`,
  });
  writeDb(db);
  res.json({ ok: true, id: player.id });

  if (canEmail(player)) {
    const link = `${baseUrlFor(req)}/account`;
    const first = player.firstName || 'there';
    const needsApproval = venue.joinPolicy === 'approval';
    const how = needsApproval
      ? `If you'd like to use ${venue.name} again, you'll need to register again from your Player Portal by sending a request, which the venue will then approve.`
      : `If you'd like to use ${venue.name} again, you can register again from your Player Portal.`;
    sendMail({
      to: player.email,
      toName: userDisplayName(player),
      subject: `You've been removed from ${venue.name}`,
      text: `Hi ${first},\n\nYou've been removed from ${venue.name}'s registered players. ${how}\n${link}`,
      html: emailHtml(
        'Removed from venue',
        `<p>Hi ${escapeHtml(first)},</p><p>You've been removed from <strong>${escapeHtml(venue.name)}</strong>'s registered players. ${escapeHtml(how)}</p><p><a href="${escapeHtml(link)}">Open your Player Portal</a></p>`
      ),
    });
  }
}));

// ---------- NFC cards and bar check-in (2026-09-25) ----------
// Players "sign in" at the bar in two ways (Matt, 2026-09-25):
//  1. Bar phone reads the player's card: a Venue Manager opens "Tap to check
//     in" on the Venue Manager Portal (Web NFC, Chrome on Android) and the
//     player taps their NFC card/sticker on it. The card's serial number
//     (UID) is looked up in user.nfcCards, a visit is logged, and the page
//     shows the player's membership status at this venue, with renew and
//     walk-in buttons. The same route takes a typed card number, so a USB
//     desk reader that types the number (keyboard wedge) can replace the
//     phone later with no change to the cards.
//  2. Player's phone taps a tag on the bar: the tag holds a link to
//     /checkin/<venue.checkinTagToken>. Opening it while logged in logs a
//     visit for that player (source 'tag'). Renewing is never offered here -
//     membership is behind a paywall, so only the venue does that.
// Cards are linked to players by a Venue Manager (a player of that venue).
// Visits live in db.venueVisits: { id, venueId, userId, source ('card' |
// 'tag'), cardUid, membershipStatus, at, by }. A repeat check-in by the same
// player at the same venue within CHECKIN_REPEAT_MS returns the earlier
// visit instead of logging another. Visits older than VISIT_KEEP_DAYS are
// dropped when a new one is logged, so the JSON file doesn't grow forever.
const CHECKIN_REPEAT_MS = 2 * 60 * 1000;
const VISIT_KEEP_DAYS = 400;
const CARD_UID_RE = /^[0-9A-F]{6,40}$/;

// Web NFC gives "04:a2:3b:..."; readers and people type "04A23B..." or
// "04-a2-3b". All become upper-case hex with no separators.
function normalizeCardUid(raw) {
  const uid = String(raw || '').replace(/[\s:\-]/g, '').toUpperCase();
  if (!CARD_UID_RE.test(uid)) throw new ApiError(400, "That card number doesn't look right.");
  return uid;
}

function cardsOf(user) {
  return Array.isArray(user.nfcCards) ? user.nfcCards : [];
}

function findUserByCard(db, uid) {
  return db.users.find((u) => cardsOf(u).some((c) => c.uid === uid)) || null;
}

function todayUkString() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
}

// 'active' (end date today or later), 'expired', 'no-dates' (a member entry
// with no end date yet) or 'not-member' (no entry at this venue).
function membershipStatusAt(user, venueId) {
  const m = membershipAt(user, venueId);
  if (!m) return 'not-member';
  if (!m.renewalDate) return 'no-dates';
  return membershipActive(m) ? 'active' : 'expired';
}

function checkinPlayerView(db, user, venueId) {
  const m = membershipAt(user, venueId);
  const visits = (db.venueVisits || []).filter((v) => v.venueId === venueId && v.userId === user.id);
  return {
    id: user.id,
    playerId: user.playerId || null,
    firstName: user.firstName,
    lastName: user.lastName,
    email: user.email,
    status: user.status,
    membership: m ? { startDate: m.startDate || null, renewalDate: m.renewalDate || null } : null,
    membershipStatus: membershipStatusAt(user, venueId),
    membershipRenewalDate: m ? m.renewalDate || null : null,
    visitCount: visits.length,
    cards: cardsOf(user).map((c) => ({ uid: c.uid, label: c.label || '', linkedAt: c.linkedAt || null })),
  };
}

// Logs (or reuses a very recent) visit. Returns { visit, repeat }.
function logVenueVisit(db, { venueId, user, source, cardUid = null, by = null }) {
  if (!Array.isArray(db.venueVisits)) db.venueVisits = [];
  const now = Date.now();
  // A visit hidden by "Clear list" isn't reused, so a tap straight after
  // clearing still shows up on Today's check-ins.
  const venueRow = (db.venues || []).find((x) => x.id === venueId);
  const clearedAt = (venueRow && venueRow.checkinsClearedAt) || '';
  const recent = db.venueVisits.find((v) => v.venueId === venueId && v.userId === user.id && now - new Date(v.at).getTime() < CHECKIN_REPEAT_MS && !(clearedAt && v.at <= clearedAt));
  if (recent) return { visit: recent, repeat: true };
  const cutoff = now - VISIT_KEEP_DAYS * 24 * 60 * 60 * 1000;
  db.venueVisits = db.venueVisits.filter((v) => new Date(v.at).getTime() >= cutoff);
  const visit = {
    id: uuid(),
    venueId,
    userId: user.id,
    source,
    cardUid,
    membershipStatus: membershipStatusAt(user, venueId),
    at: new Date(now).toISOString(),
    by,
  };
  db.venueVisits.push(visit);
  return { visit, repeat: false };
}

function managedVenueOr404(req, db, venueId) {
  if (!venueId) throw new ApiError(400, 'venueId is required');
  const venue = db.venues.find((v) => v.id === venueId);
  if (!venue) throw new ApiError(404, 'Venue not found');
  assertVenueAccess(req, venue);
  return venue;
}

// Bar phone / desk reader: a card was tapped. Logs a visit and answers with
// the player and their membership status here. An unknown card answers
// { found: false, uid } (not an error) so the page can offer to link it.
app.post('/api/venue-manager/checkins', requireVenueManager, asyncRoute((req, res) => {
  const { venueId, uid: rawUid } = req.body || {};
  const db = readDb();
  const venue = managedVenueOr404(req, db, venueId);
  const uid = normalizeCardUid(rawUid);
  const user = findUserByCard(db, uid);
  if (!user) return res.json({ found: false, uid });
  const { visit, repeat } = logVenueVisit(db, { venueId: venue.id, user, source: 'card', cardUid: uid, by: req.adminSession.label });
  if (!repeat) { writeDb(db); notifyCheckinStreams(venue.id, { kind: 'checkin', userId: user.id }); }
  res.json({ found: true, uid, repeat, visit, player: checkinPlayerView(db, user, venue.id) });
}));

// Live updates for Today's check-ins (Matt, 2026-10-10): the card holds a
// Server-Sent Events stream open per venue; whenever a check-in is logged (a
// player tapping the bar tag, or a card tapped on the reader), cleared or
// deleted, the server sends "event: checkins" and the card re-reads the list.
// Same shape as the Table bookings stream (GET /bookings/stream above): the
// page disconnects while its tab is hidden and keeps its 30s refresh as a backstop.
const checkinStreams = new Map(); // venueId -> Set<res>
// `info` (Matt, 2026-10-25) says who triggered it - { kind: 'checkin' | 'registered', userId } -
// so the Venue Manager Portal can pop that player's membership screen up straight away.
// Clear/delete send no info (the list just reloads).
function notifyCheckinStreams(venueId, info = null) {
  const set = checkinStreams.get(venueId);
  if (!set || set.size === 0) return;
  const msg = `event: checkins\ndata: ${JSON.stringify({ at: new Date().toISOString(), ...(info || {}) })}\n\n`;
  for (const res of set) {
    try {
      res.write(msg);
      if (typeof res.flush === 'function') res.flush();
    } catch {
      /* closed - cleaned up when the request closes */
    }
  }
}

app.get('/api/venue-manager/checkins/stream', requireVenueManager, (req, res, next) => {
  try {
    const venue = managedVenueOr404(req, readDb(), req.query.venueId);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 5000\n: connected\n\n');
    if (typeof res.flush === 'function') res.flush();
    if (!checkinStreams.has(venue.id)) checkinStreams.set(venue.id, new Set());
    const set = checkinStreams.get(venue.id);
    set.add(res);
    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
        if (typeof res.flush === 'function') res.flush();
      } catch {
        /* closed - cleaned up below */
      }
    }, 25 * 1000);
    req.on('close', () => {
      clearInterval(ping);
      set.delete(res);
    });
  } catch (err) {
    next(err);
  }
});

// Today's check-ins (UK day) at a venue, newest first - card and bar tag.
app.get('/api/venue-manager/checkins', requireVenueManager, asyncRoute((req, res) => {
  const db = readDb();
  const venue = managedVenueOr404(req, db, req.query.venueId);
  const today = todayUkString();
  const dayOf = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date(iso));
  const usersById = new Map(db.users.map((u) => [u.id, u]));
  // "Clear list" (Matt, 2026-09-26) only hides: visits at or before
  // venue.checkinsClearedAt are left out unless ?all=1, which marks them
  // hidden: true instead (the page's "Show cleared" toggle). The visits
  // themselves stay recorded (player visit counts, the checked-in rule).
  const clearedAt = venue.checkinsClearedAt || '';
  const includeHidden = req.query.all === '1';
  const list = (db.venueVisits || [])
    .filter((v) => v.venueId === venue.id && dayOf(v.at) === today)
    .filter((v) => includeHidden || !(clearedAt && v.at <= clearedAt))
    .sort((a, b) => (a.at < b.at ? 1 : -1))
    .map((v) => {
      const u = usersById.get(v.userId);
      return {
        id: v.id,
        hidden: !!(clearedAt && v.at <= clearedAt),
        at: v.at,
        source: v.source,
        membershipStatus: v.membershipStatus,
        userId: v.userId,
        playerId: u ? u.playerId || null : null,
        name: u ? `${u.firstName} ${u.lastName}` : 'Deleted account',
      };
    });
  res.json(list);
}));

// Today's check-ins > "Clear list": hides every check-in so far today
// from the list (they stay recorded). Later check-ins show as normal.
app.post('/api/venue-manager/checkins/clear', requireVenueManager, asyncRoute((req, res) => {
  const db = readDb();
  const venue = managedVenueOr404(req, db, (req.body || {}).venueId);
  venue.checkinsClearedAt = new Date().toISOString();
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'venue.checkinsCleared',
    targetType: 'venue',
    targetId: venue.id,
    details: `Cleared Today's check-ins list at ${venue.name} (visits kept)`,
  });
  writeDb(db);
  notifyCheckinStreams(venue.id);
  res.json({ clearedAt: venue.checkinsClearedAt });
}));

// Today's check-ins > remove one: deletes that visit for good (e.g. an
// accidental tap), so it no longer counts anywhere. Only visits at a venue
// the caller manages.
app.delete('/api/venue-manager/checkins/:id', requireVenueManager, asyncRoute((req, res) => {
  const db = readDb();
  const venue = managedVenueOr404(req, db, req.query.venueId);
  const visit = (db.venueVisits || []).find((v) => v.id === req.params.id && v.venueId === venue.id);
  if (!visit) throw new ApiError(404, 'Check-in not found');
  db.venueVisits = db.venueVisits.filter((v) => v.id !== visit.id);
  const u = db.users.find((x) => x.id === visit.userId);
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'venue.checkinDeleted',
    targetType: 'user',
    targetId: visit.userId,
    details: `Deleted ${u ? `${u.firstName} ${u.lastName}` : 'a deleted account'}'s check-in at ${venue.name} (${visit.source}, ${visit.at})`,
  });
  writeDb(db);
  notifyCheckinStreams(venue.id);
  res.json({ ok: true, id: visit.id });
}));

// Member page (Venue Manager Portal > Today's check-ins > a name): the
// player's membership at this venue, their visits here and linked cards.
// Only for players who are members here or have checked in here.
app.get('/api/venue-manager/players/:id/membership', requireVenueManager, asyncRoute((req, res) => {
  const db = readDb();
  const venue = managedVenueOr404(req, db, req.query.venueId);
  const player = db.users.find((u) => u.id === req.params.id);
  if (!player || (!membershipAt(player, venue.id) && !hasVisitedVenue(db, player.id, venue.id))) {
    throw new ApiError(404, 'Player not found at this venue');
  }
  const visits = (db.venueVisits || [])
    .filter((v) => v.venueId === venue.id && v.userId === player.id)
    .sort((a, b) => (a.at < b.at ? 1 : -1))
    .slice(0, 20)
    .map((v) => ({ id: v.id, at: v.at, source: v.source }));
  res.json({ venueId: venue.id, venueName: venue.name, membershipEnabled: venueMembershipOn(venue), player: checkinPlayerView(db, player, venue.id), visits });
}));

// Member page > "Add to <venue>" (Matt, 2026-09-25): a Venue Manager can
// add a player who has checked in at their venue to that venue - a
// membership entry with no dates, so they join Registered players. Dates
// are set with Add 1 month / Add 1 year once they've paid. Only for players
// who have checked in here (same guard as renewing a non-member).
app.post('/api/venue-manager/players/:id/venue', requireVenueManager, asyncRoute((req, res) => {
  const db = readDb();
  const venue = managedVenueOr404(req, db, (req.body || {}).venueId);
  const player = db.users.find((u) => u.id === req.params.id);
  if (!player) throw new ApiError(404, 'Player not found');
  if (!membershipAt(player, venue.id)) {
    if (!hasVisitedVenue(db, player.id, venue.id)) {
      throw new ApiError(403, 'Only players who have checked in at this venue can be added here.');
    }
    ensureMembership(player, venue.id);
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'user.venueMembership',
      targetType: 'user',
      targetId: player.id,
      details: `Added ${player.firstName} ${player.lastName} to ${venue.name} (no membership dates) from the Venue Manager member page`,
    });
    writeDb(db);
  }
  res.json(checkinPlayerView(db, player, venue.id));
}));

// Link a card to a player of this venue. A card can only belong to one
// account; the name of its current owner is only shown when that owner is
// also a player of this venue.
app.post('/api/venue-manager/players/:id/cards', requireVenueManager, asyncRoute((req, res) => {
  const { venueId, uid: rawUid, label = '' } = req.body || {};
  const db = readDb();
  const venue = managedVenueOr404(req, db, venueId);
  const player = db.users.find((u) => u.id === req.params.id);
  if (!player) throw new ApiError(404, 'Player not found');
  if (!membershipAt(player, venue.id)) throw new ApiError(403, 'Player is not registered to this venue');
  const uid = normalizeCardUid(rawUid);
  const owner = findUserByCard(db, uid);
  if (owner && owner.id === player.id) return res.json(checkinPlayerView(db, player, venue.id));
  if (owner) {
    const who = membershipAt(owner, venue.id) ? `${owner.firstName} ${owner.lastName}` : 'another player';
    throw new ApiError(409, `This card is already linked to ${who}. Unlink it from them first.`);
  }
  if (!Array.isArray(player.nfcCards)) player.nfcCards = [];
  player.nfcCards.push({
    uid,
    label: String(label || '').trim().slice(0, 40),
    linkedAt: new Date().toISOString(),
    linkedBy: req.adminSession.label,
    linkedAtVenueId: venue.id,
  });
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'user.nfcCardLinked',
    targetType: 'user',
    targetId: player.id,
    details: `Linked card ${uid} to ${player.firstName} ${player.lastName} at ${venue.name}`,
  });
  writeDb(db);
  res.json(checkinPlayerView(db, player, venue.id));
}));

app.delete('/api/venue-manager/players/:id/cards/:uid', requireVenueManager, asyncRoute((req, res) => {
  const db = readDb();
  const venue = managedVenueOr404(req, db, req.query.venueId);
  const player = db.users.find((u) => u.id === req.params.id);
  if (!player) throw new ApiError(404, 'Player not found');
  if (!membershipAt(player, venue.id)) throw new ApiError(403, 'Player is not registered to this venue');
  const uid = normalizeCardUid(req.params.uid);
  const before = cardsOf(player).length;
  player.nfcCards = cardsOf(player).filter((c) => c.uid !== uid);
  if (player.nfcCards.length !== before) {
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'user.nfcCardUnlinked',
      targetType: 'user',
      targetId: player.id,
      details: `Unlinked card ${uid} from ${player.firstName} ${player.lastName} at ${venue.name}`,
    });
    writeDb(db);
  }
  res.json(checkinPlayerView(db, player, venue.id));
}));

// The bar tag's link. Created the first time it's asked for; rotate=true
// makes a new one (any tag written with the old link stops working).
app.post('/api/venue-manager/checkin-tag', requireVenueManager, asyncRoute((req, res) => {
  const { venueId, rotate = false } = req.body || {};
  const db = readDb();
  const venue = managedVenueOr404(req, db, venueId);
  if (!venue.checkinTagToken || rotate) {
    const had = !!venue.checkinTagToken;
    venue.checkinTagToken = crypto.randomBytes(12).toString('hex');
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'venue.checkinTag',
      targetType: 'venue',
      targetId: venue.id,
      details: had ? `New bar check-in tag link for ${venue.name} (the old tag link no longer works)` : `Bar check-in tag link created for ${venue.name}`,
    });
    writeDb(db);
  }
  res.json({ token: venue.checkinTagToken, url: `${baseUrlFor(req)}/checkin/${venue.checkinTagToken}` });
}));

// Player's phone tapped the bar tag (opens /checkin/:token). Logs a visit
// for the logged-in account and answers with their status at that venue.
// No renew option here - renewals are done by the venue.
app.post('/api/checkin/:token', requireAuth, asyncRoute((req, res) => {
  const token = String(req.params.token || '');
  const db = readDb();
  const venue = token ? db.venues.find((v) => v.checkinTagToken && v.checkinTagToken === token) : null;
  if (!venue) throw new ApiError(404, "This check-in tag isn't recognised. Please ask the bar staff.");
  const user = db.users.find((u) => u.id === req.auth.user.id);
  if (!user) throw new ApiError(404, 'Account not found');
  const { visit, repeat } = logVenueVisit(db, { venueId: venue.id, user, source: 'tag' });
  if (!repeat) { writeDb(db); notifyCheckinStreams(venue.id, { kind: 'checkin', userId: user.id }); }
  const m = membershipAt(user, venue.id);
  res.json({
    venueName: venue.name,
    membershipEnabled: venueMembershipOn(venue),
    repeat,
    at: visit.at,
    firstName: user.firstName,
    membershipStatus: membershipStatusAt(user, venue.id),
    membership: m ? { startDate: m.startDate || null, renewalDate: m.renewalDate || null } : null,
  });
}));

// ---------- League payments (manual confirmation) ----------
// A league can require players to have a confirmed (or waived) payment
// before being added as an entrant to any of its divisions - see
// assertPaymentCleared, used by every place a player becomes an entrant
// (singles/team/pairing add, season-wizard import, substitution). Payment
// is tracked once per (league, player) - not per division - so clearing it
// for one division's entry covers every other division in the same league
// too.

// Admin-only: mark a player's payment 'confirmed' (they paid, however that
// happened outside the app), 'waived' (comp entry - counts the same as
// confirmed for the purposes of assertPaymentCleared), or back to 'unpaid'.
// This only gates *future* adds - it never removes someone already in a
// division.
app.post('/api/leagues/:id/payments/:playerId', requireAnyAdmin, asyncRoute((req, res) => {
  const { status, notes = '' } = req.body || {};
  if (!['confirmed', 'waived', 'unpaid'].includes(status)) {
    throw new ApiError(400, "status must be 'confirmed', 'waived' or 'unpaid'");
  }
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');
  assertLeagueAccess(req, league);
  const player = db.players.find((p) => p.id === req.params.playerId);
  if (!player) throw new ApiError(404, 'Player not found');

  let record = db.leaguePayments.find((p) => p.leagueId === league.id && p.playerId === player.id);
  if (!record) {
    record = {
      id: uuid(),
      leagueId: league.id,
      playerId: player.id,
      status: 'unpaid',
      amount: league.payment.amount,
      currency: league.payment.currency,
      confirmedBy: null,
      confirmedAt: null,
      notes: '',
    };
    db.leaguePayments.push(record);
  }
  record.status = status;
  record.notes = notes;
  record.confirmedBy = status === 'unpaid' ? null : req.adminSession.label;
  record.confirmedAt = status === 'unpaid' ? null : new Date().toISOString();

  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'league.payment',
    targetType: 'league',
    targetId: league.id,
    details: `${player.name}: payment marked ${status} for "${league.name}"`,
  });

  writeDb(db);
  res.json(record);
}));

// Lists, against their payment status for this league (for the admin
// "Payments" tab), every player who has actually requested to join this
// league - i.e. has a League Interest registration for it that's still
// 'pending' or was accepted ('assigned' - see POST /api/league-interests/
// bulk-assign). A 'declined' request doesn't count - the manager already
// turned them away, so there's nothing to track payment for. This used to
// list every registered player in the whole app regardless of any
// connection to this league; narrowed to actual requesters so the list
// stays relevant. Includes players with no leaguePayments record yet at
// all (shown as 'unpaid' without writing one, so just viewing this list
// never silently creates rows).
app.get('/api/leagues/:id/payments', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');
  assertLeagueAccess(req, league);
  const recordsByPlayer = new Map(
    db.leaguePayments.filter((p) => p.leagueId === league.id).map((p) => [p.playerId, p])
  );
  const requestedPlayerIds = new Set(
    db.leagueInterests
      .filter((r) => r.leagueId === league.id && (r.status === 'pending' || r.status === 'assigned'))
      .map((r) => r.playerId)
  );
  const players = registeredPlayers(db)
    .filter((player) => requestedPlayerIds.has(player.id))
    .map((player) => {
      const record = recordsByPlayer.get(player.id);
      return {
        playerId: player.id,
        playerName: player.name,
        status: record ? record.status : 'unpaid',
        amount: record ? record.amount : league.payment.amount,
        currency: record ? record.currency : league.payment.currency,
        confirmedBy: record ? record.confirmedBy : null,
        confirmedAt: record ? record.confirmedAt : null,
        notes: record ? record.notes : '',
      };
    });
  res.json({ league: { id: league.id, name: league.name, payment: league.payment }, players });
}));

// ---------- Divisions ----------
// A division has two independent axes:
// - entryType: "singles" (players register directly), "teams" (teams
//   register, each fixture is `legsPerMatch` nominated player-vs-player legs),
//   or "doubles" (2-3 named registered players register together as one
//   `Pairing` and play alternate-shot as a single side - structurally a
//   Pairing is just a named group of players like a Team, but a doubles/
//   triples fixture is scored exactly like a singles fixture: one continuous
//   frame race, no legs, `homePlayerId`/`awayPlayerId` just hold a Pairing id
//   instead of a Player id - see the "Pairings" section below)
// - scheduling: "round_robin_single" (default - Standard League - Single Leg, everyone
//   plays everyone once), "round_robin_double" (Standard League - Double Leg,
//   everyone plays everyone twice - a home leg and an away leg with sides
//   swapped, see services/roundRobin.js), "knockout_single_elim"
//   (single-elimination bracket, byes only in a round whose survivor count
//   is odd - never just to pad up to a power of two), "knockout_double_elim"
//   (winners bracket + losers bracket + Grand Final, with a bracket-reset
//   decider if the losers-bracket finalist wins the Grand Final - any
//   entrant count of 4+, not just an exact power of 2, see
//   services/bracket.js), or
//   "knockout_double_elim_pcdek" ("Pre Configured Double Elimination
//   Knockout" - see generatePCDEKFixtures below for what "pre configured"
//   actually means here and why it does NOT guarantee zero rematches
//   before the Grand Final, despite that being the format's original
//   brief). This can
//   differ per division from the league's
//   own default, since a league often runs its regular season as a round
//   robin but a separate cup division as a knockout.

app.post('/api/leagues/:leagueId/divisions', requireAnyAdmin, asyncRoute((req, res) => {
  const { name, order = 0, legsPerMatch = 5, pairingSize = 2, raceTo = 6, startingLives = 3 } = req.body;
  let { entryType = 'singles' } = req.body;
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.leagueId);
  if (!league) throw new ApiError(404, 'League not found');
  assertLeagueAccess(req, league);
  const scheduling = req.body.scheduling || league.format.scheduling || 'round_robin_single';
  const isKiller = KILLER_TYPES.includes(scheduling);
  const isFreePlay = scheduling === FREE_PLAY;
  if (isKiller || isFreePlay) entryType = 'singles'; // no fixed sides in a free-for-all/2-player game - see the KILLER_TYPES/FREE_PLAY comments above

  if (!name || !name.trim()) throw new ApiError(400, 'Division name is required');
  if (!['singles', 'teams', 'doubles'].includes(entryType)) {
    throw new ApiError(400, 'entryType must be "singles", "teams" or "doubles"');
  }
  if (!SCHEDULING_TYPES.includes(scheduling)) {
    throw new ApiError(400, `scheduling must be one of: ${SCHEDULING_TYPES.join(', ')}`);
  }
  if (entryType === 'teams' && (!Number.isInteger(Number(legsPerMatch)) || Number(legsPerMatch) < 1)) {
    throw new ApiError(400, 'legsPerMatch must be a positive whole number');
  }
  if (entryType === 'doubles' && ![2, 3].includes(Number(pairingSize))) {
    throw new ApiError(400, 'pairingSize must be 2 (doubles) or 3 (triples)');
  }
  // raceTo (Match Format / Race To) doesn't apply to Killer Classic/Cards
  // Killer - there's no per-match frame race, just lives - or to Free Play -
  // there's no frame count target at all - so it's skipped entirely for
  // those (and startingLives is validated instead, for Killer only).
  if (!isKiller && !isFreePlay && (!Number.isInteger(Number(raceTo)) || Number(raceTo) < 1)) {
    throw new ApiError(400, 'raceTo must be a whole number of 1 or more');
  }
  if (isKiller && (!Number.isInteger(Number(startingLives)) || Number(startingLives) < 1)) {
    throw new ApiError(400, 'startingLives must be a whole number of 1 or more');
  }

  const division = {
    id: uuid(),
    leagueId: league.id,
    name: name.trim(),
    order,
    entryType,
    scheduling,
    // Match length - each division sets its own rather than inheriting one
    // fixed value from the league, since a league often runs a main
    // division at one length (e.g. race to 7) and a shorter side division
    // (e.g. a plate/consolation event) at another. Every fixture this
    // division ever generates reads it from here (see makeSinglesFixture/
    // makeTeamFixture) - changing it after fixtures already exist has no
    // effect on fixtures already created, only ones generated after.
    // null for Killer Classic/Cards Killer (which use startingLives instead)
    // and for Free Play (which has no frame count target at all).
    raceTo: (isKiller || isFreePlay) ? null : Number(raceTo),
    // Killer Classic/Cards Killer only - lives each player starts the game
    // with (see server/src/services/killer.js). null for every other format.
    startingLives: isKiller ? Number(startingLives) : null,
    // Killer Classic/Cards Killer only - the live game state (turn order,
    // lives, current player, deck). Set by POST
    // /api/divisions/:id/killer/start, not at creation, so the roster can
    // still be built up first exactly like every other format. null until
    // then, and null again for every non-killer division.
    killer: null,
    playerIds: [],
    teamIds: [],
    pairingIds: [],
    legsPerMatch: entryType === 'teams' ? Number(legsPerMatch) : null,
    pairingSize: entryType === 'doubles' ? Number(pairingSize) : null,
    gapDays: null,
    fixturesGenerated: false,
    // No round is visible to players until an admin explicitly releases it
    // from "Manage Fixtures" - see isRoundVisible / POST
    // /api/divisions/:id/rounds/:round/visibility below. Admins always see
    // every round regardless of this list.
    visibleRounds: [],
    // 'active' | 'completed' - see POST /api/divisions/:id/close-early
    // below (or its league-wide equivalent, POST /api/leagues/:id/close-early).
    // A division also ends up functionally "complete" the moment its last
    // fixture finishes naturally (see recordChampionIfDivisionComplete), but
    // this field is only ever set by that explicit admin action.
    status: 'active',
    completedAt: null,
    completedBy: null,
    // NQT: "Is Open" - lets any registered player request to join this
    // division without an admin/League Manager adding them directly. See
    // POST /api/divisions/:id/join-requests and the /api/join-requests/:id
    // approve/reject routes further down.
    isOpen: !!req.body.isOpen,
    // "Add frames to points" - see services/standings.js. Standard League
    // (round robin) singles/doubles only; ignored by every other format.
    addFramesToPoints: !!req.body.addFramesToPoints,
  };
  db.divisions.push(division);
  writeDb(db);
  res.status(201).json(division);
}));

// Finds (or lazily creates, on first use) the single system-owned league
// every player-initiated Ad Hoc Game's division lives under - see POST
// /api/adhoc-games just below. Reusing one shared hidden league rather than
// minting a brand new League record per ad hoc game means each one gets the
// full Division/fixture engine (standings, roll of honour, the division
// detail page) for free, without a `db.leagues` row per one-off game and
// without ever showing up in the normal league list (see GET /api/leagues'
// isAdHocPool filter above). Doesn't call writeDb itself - like the rest of
// this file's helpers, the caller persists once at the end of its own
// request handling.
function getOrCreateAdHocLeague(db) {
  const existing = db.leagues.find((l) => l.isAdHocPool);
  if (existing) return existing;
  const league = {
    id: uuid(),
    name: 'Ad Hoc Games',
    sport: 'English 8-Ball Pool',
    format: { scheduling: 'round_robin_single' },
    startDate: null,
    endDate: null,
    createdAt: new Date().toISOString(),
    tables: [],
    // No entry fee for a casual one-off game - see normalizePaymentConfig.
    payment: normalizePaymentConfig(undefined),
    managerUserIds: [],
    isOpenForRegistration: false,
    // Marks this as the one system-owned league ad hoc games live under -
    // see GET /api/leagues and the comment above.
    isAdHocPool: true,
  };
  db.leagues.push(league);
  return league;
}

// Player-initiated one-off game (see PlayerPortal.jsx's "+ Ad Hoc Game"
// button and client/src/pages/AdHocGame.jsx's two-step wizard): lets ANY
// logged-in player spin up a division without League Manager/Admin access,
// by creating one under the shared hidden "Ad Hoc Games" league instead of
// a league they'd need manage access to. Deliberately requireAuth only -
// this is the one place a division gets created without requireAnyAdmin.
//
// The validation below intentionally mirrors POST
// /api/leagues/:leagueId/divisions above line-for-line rather than sharing
// a helper, so a future change to the admin-facing route's behaviour can't
// silently change this one (or vice versa) - the two are allowed to diverge
// on purpose (e.g. if ad hoc games ever need their own limits).
app.post('/api/adhoc-games', requireAuth, asyncRoute((req, res) => {
  const { name, legsPerMatch = 5, pairingSize = 2, raceTo = 6, startingLives = 3 } = req.body;
  let { entryType = 'singles', scheduling = 'round_robin_single' } = req.body;
  const db = readDb();
  const league = getOrCreateAdHocLeague(db);
  const isKiller = KILLER_TYPES.includes(scheduling);
  const isFreePlay = scheduling === FREE_PLAY;
  if (isKiller || isFreePlay) entryType = 'singles'; // no fixed sides in a free-for-all/2-player game - see the KILLER_TYPES/FREE_PLAY comments further up.

  if (!name || !name.trim()) throw new ApiError(400, 'Game name is required');
  if (!['singles', 'teams', 'doubles'].includes(entryType)) {
    throw new ApiError(400, 'entryType must be "singles", "teams" or "doubles"');
  }
  if (!SCHEDULING_TYPES.includes(scheduling)) {
    throw new ApiError(400, `scheduling must be one of: ${SCHEDULING_TYPES.join(', ')}`);
  }
  if (entryType === 'teams' && (!Number.isInteger(Number(legsPerMatch)) || Number(legsPerMatch) < 1)) {
    throw new ApiError(400, 'legsPerMatch must be a positive whole number');
  }
  if (entryType === 'doubles' && ![2, 3].includes(Number(pairingSize))) {
    throw new ApiError(400, 'pairingSize must be 2 (doubles) or 3 (triples)');
  }
  if (!isKiller && !isFreePlay && (!Number.isInteger(Number(raceTo)) || Number(raceTo) < 1)) {
    throw new ApiError(400, 'raceTo must be a whole number of 1 or more');
  }
  if (isKiller && (!Number.isInteger(Number(startingLives)) || Number(startingLives) < 1)) {
    throw new ApiError(400, 'startingLives must be a whole number of 1 or more');
  }

  const division = {
    id: uuid(),
    leagueId: league.id,
    name: name.trim(),
    order: db.divisions.filter((d) => d.leagueId === league.id).length,
    entryType,
    scheduling,
    raceTo: (isKiller || isFreePlay) ? null : Number(raceTo),
    startingLives: isKiller ? Number(startingLives) : null,
    killer: null,
    playerIds: [],
    teamIds: [],
    pairingIds: [],
    legsPerMatch: entryType === 'teams' ? Number(legsPerMatch) : null,
    pairingSize: entryType === 'doubles' ? Number(pairingSize) : null,
    gapDays: null,
    fixturesGenerated: false,
    visibleRounds: [],
    status: 'active',
    completedAt: null,
    completedBy: null,
    isOpen: false,
    // Who spun this one-off game up - not shown anywhere yet, but keeps the
    // door open for a future "my ad hoc games" filter with no schema change.
    createdByUserId: req.auth.userId,
  };
  db.divisions.push(division);
  writeDb(db);
  res.status(201).json(division);
}));

// Round visibility ("Manage Fixtures"): a division's `visibleRounds` (array
// of round numbers) controls which rounds a non-admin account is allowed to
// see or take any action on at all - fixture lists, "My Fixtures"/"Needs Your
// Confirmation", direct fixture pages, and every scoring route. Admins always
// see and can act on every round regardless of this list, so a season can be
// built (and even scored ahead of time) before any of it is revealed to
// players. See POST /api/divisions/:id/rounds/:round/visibility below.
function isRoundVisible(division, round) {
  return !!division && Array.isArray(division.visibleRounds) && division.visibleRounds.includes(round);
}

function hydrateDivision(db, division) {
  // ADEK invents its next round from the results of the last one, so that has
  // to happen BEFORE the fixture list below is built - otherwise the very
  // request that completed a round would return a division with nothing left
  // to play. Loop-with-a-cap rather than once: a round can in principle
  // resolve instantly, and an unbounded loop here would be a hang.
  for (let guard = 0; guard < 4 && appendAdaptiveRoundsIfDue(db, division); guard += 1) {
    writeDb(db);
  }
  // Filtered once here, then reused below - computeStandings/
  // computeTeamStandings used to each be handed the *whole* db.fixtures
  // array and re-filter it by divisionId themselves, meaning every call to
  // hydrateDivision (every division page load, every roster/fixture change)
  // did two full scans over every fixture in the entire app instead of one.
  const fixtures = db.fixtures.filter((f) => f.divisionId === division.id);
  const league = db.leagues.find((l) => l.id === division.leagueId);
  const leagueName = league ? league.name : null;

  // `bothEntrantsKnown` mirrors the same field the single-fixture endpoint
  // (GET /api/fixtures/:id) and the public/overlay endpoints already expose
  // (see buildOverlayFixture) - added here too so every fixture-list view
  // fed by hydrateDivision (division page, "Manage Fixtures", etc.) can tell
  // "genuinely scheduled and ready to play" apart from "this knockout slot
  // is still waiting on an earlier round's winner" without re-deriving that
  // check in every consuming component. Built as a fresh array (not a
  // mutation of the db.fixtures objects themselves) so the extra field never
  // gets persisted to db.json.
  const isTeamsDivision = division.entryType === 'teams';
  const displayFixtures = fixtures.map((f) => ({
    ...f,
    bothEntrantsKnown: isTeamsDivision
      ? !!(f.homeTeamId && f.awayTeamId)
      : !!(f.homePlayerId && f.awayPlayerId),
  }));
  // Single-elimination round count, computed from the *full* (pre round-
  // visibility-filter) fixture list so it's accurate even for a non-admin
  // viewer who's only been released a later round - see the "Manage
  // Fixtures round visibility" filtering GET /api/divisions/:id does after
  // calling this. Lets the client label rounds by their real distance from
  // the Final (Quarter-final, Semi-final...) instead of a raw round number,
  // without needing to see every earlier round to work out where it sits.
  // null for anything that isn't single-elimination knockout - the client
  // falls back to plain "Round N" labels for those.
  const totalRounds = division.scheduling === 'knockout_single_elim' && fixtures.length > 0
    ? Math.max(...fixtures.map((f) => f.round))
    : null;

  let hydrated;
  if (division.entryType === 'teams') {
    const teams = db.teams
      .filter((t) => division.teamIds.includes(t.id))
      .map((t) => ({ ...t, players: db.players.filter((p) => t.playerIds.includes(p.id)) }));
    const standings = computeTeamStandings(division, fixtures, db.teams);
    hydrated = { ...division, leagueName, teams, fixtures: displayFixtures, standings };
  } else if (division.entryType === 'doubles') {
    const pairings = db.pairings
      .filter((p) => division.pairingIds.includes(p.id))
      .map((p) => ({ ...p, players: db.players.filter((pl) => p.playerIds.includes(pl.id)) }));
    // computeStandings just needs an entrant-id list (division.playerIds) and
    // a matching list of { id, name } entrants to label rows with - a Pairing
    // already has both fields, so this reuses the singles standings
    // calculation unmodified rather than needing its own version.
    const standings = computeStandings({ ...division, playerIds: division.pairingIds }, fixtures, pairings, resolveScoring(division, league));
    hydrated = { ...division, leagueName, pairings, fixtures: displayFixtures, standings };
  } else {
    const players = db.players.filter((p) => division.playerIds.includes(p.id));
    const standings = computeStandings(division, fixtures, db.players, resolveScoring(division, league));
    hydrated = { ...division, leagueName, players, fixtures: displayFixtures, standings };
  }
  // The scoring this division's table is using (from its league) - shown
  // under the table so everyone can see how Pts are made up.
  hydrated.scoring = resolveScoring(division, league);
  hydrated.totalRounds = totalRounds;
  hydrated.leaguePayment = league ? league.payment : null;
  // So DivisionDetail.jsx can compute canManageLeague(...) for a League
  // Manager without a second round-trip to GET /api/leagues/:id.
  hydrated.leagueManagerUserIds = league && Array.isArray(league.managerUserIds) ? league.managerUserIds : [];
  // Ad Hoc / Head-to-Head games only: the creator's display name, so
  // DivisionDetail.jsx can show a "Created by ..." note under the game's
  // description. Left off regular league divisions entirely.
  if (league?.isAdHocPool && division.createdByUserId) {
    const creator = db.users.find((u) => u.id === division.createdByUserId);
    hydrated.createdByName = creator
      ? `${creator.firstName || ''} ${creator.lastName || ''}`.replace(/\s+/g, ' ').trim() || null
      : null;
  }

  // Roll of Honour: rather than hooking every single fixture-completion code
  // path (confirm-result, no-show walkovers, admin overrides, team leg
  // majorities...) to separately check "is the division finished now?",
  // it's checked once, centrally, right here - hydrateDivision already runs
  // at the end of every one of those routes (plus every plain GET), so this
  // reliably catches the transition to "complete" wherever it happens. The
  // first hydrate after the division's last fixture completes records the
  // champion (and does one extra writeDb to persist it, since this function
  // runs after the route's own write); every hydrate after that is a cheap
  // no-op, short-circuited by the existing-record check below.
  recordChampionIfDivisionComplete(db, division, hydrated);

  return hydrated;
}

function recordChampionIfDivisionComplete(db, division, hydrated) {
  if (db.rollOfHonour.some((r) => r.divisionId === division.id)) return; // already recorded

  // Killer Classic/Cards Killer never generate fixtures - the win condition
  // is division.killer.status === 'finished' instead of "every fixture
  // completed", so this is handled entirely separately from the
  // fixture-based formats below.
  if (KILLER_TYPES.includes(division.scheduling)) {
    if (!division.killer || division.killer.status !== 'finished' || !division.killer.winnerId) return;
    const championId = division.killer.winnerId;
    const championRow = hydrated.standings.find((row) => row.playerId === championId);
    const championName = championRow ? championRow.playerName : 'Unknown';
    const league = db.leagues.find((l) => l.id === division.leagueId);
    db.rollOfHonour.push({
      id: uuid(),
      leagueId: division.leagueId,
      leagueName: league ? league.name : 'Unknown league',
      divisionId: division.id,
      divisionName: division.name,
      entryType: division.entryType,
      scheduling: division.scheduling,
      championId,
      championName,
      recordedAt: new Date().toISOString(),
    });
    writeDb(db);
    return;
  }

  if (!division.fixturesGenerated) return;
  const fixtures = hydrated.fixtures;
  if (fixtures.length === 0) return;
  if (fixtures.some((f) => f.status !== 'completed')) return;

  const idField = division.entryType === 'teams' ? 'teamId' : 'playerId';
  const nameField = division.entryType === 'teams' ? 'teamName' : 'playerName';
  let championId = null;

  if (DOUBLE_ELIM_TYPES.includes(division.scheduling)) {
    // The winners-bracket finalist can win the Grand Final outright, or lose
    // it and force a bracket-reset decider (see checkGrandFinalReset)
    // - resetFixtureId is only ever set on a completed grand_final fixture
    // once that decider exists, so it's the reliable signal for which
    // fixture actually decided the title. Identical fixture-graph shape for
    // both double-elim formats (bracketRole/nextFixtureId/resetFixtureId),
    // so this detection logic is genuinely format-agnostic - no need for an
    // Ally-specific copy.
    const grandFinal = fixtures.find((f) => f.bracketRole === 'grand_final');
    if (!grandFinal) return;
    const finalFixture = grandFinal.resetFixtureId
      ? fixtures.find((f) => f.id === grandFinal.resetFixtureId)
      : grandFinal;
    if (!finalFixture || finalFixture.status !== 'completed') return;
    championId = division.entryType === 'teams' ? finalFixture.winnerTeamId : finalFixture.winnerPlayerId;
  } else if (division.scheduling === 'knockout_single_elim') {
    // Every fixture but the final has a nextFixtureId pointing further into
    // the bracket - the final is the one and only fixture with none.
    const finalFixture = fixtures.find((f) => !f.nextFixtureId);
    if (!finalFixture) return;
    championId = division.entryType === 'teams' ? finalFixture.winnerTeamId : finalFixture.winnerPlayerId;
  } else {
    // round_robin_single / round_robin_double: champion is top of the final
    // standings (already sorted points -> frame difference -> frames for).
    // A top standing with 0 points means nobody actually won a match - the
    // whole division was closed early (closeOutstandingFixtures) before a
    // single result was played out - so there's no real champion to crown,
    // just whoever happened to sort first among an all-0 table.
    const top = hydrated.standings[0];
    if (!top || top.points === 0) return;
    championId = top[idField];
  }
  if (!championId) return;

  const championRow = hydrated.standings.find((row) => row[idField] === championId);
  const championName = championRow ? championRow[nameField] : 'Unknown';
  const league = db.leagues.find((l) => l.id === division.leagueId);

  db.rollOfHonour.push({
    id: uuid(),
    leagueId: division.leagueId,
    leagueName: league ? league.name : 'Unknown league',
    divisionId: division.id,
    divisionName: division.name,
    entryType: division.entryType,
    scheduling: division.scheduling,
    championId,
    championName,
    recordedAt: new Date().toISOString(),
  });
  writeDb(db);
}

app.get('/api/divisions/:id', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  const hydrated = hydrateDivision(db, division);
  // Only someone who can actually manage this division's rounds (an Overall
  // Admin, or a League Manager granted access to this league - same check as
  // assertLeagueAccess, but non-throwing since a plain player is allowed to
  // view the division, just with unreleased rounds filtered out) sees every
  // fixture regardless of round visibility. Everyone else only ever sees
  // fixtures from rounds that have been released - see isRoundVisible above.
  // Standings are left untouched (computed from the full fixture list before
  // this filter) since a not-yet-released round shouldn't have any results
  // on it under normal use anyway.
  const user = req.auth.user;
  const canManageDivision =
    user.isAdmin ||
    (user.isLeagueManager &&
      league &&
      Array.isArray(league.managerUserIds) &&
      league.managerUserIds.includes(user.id));
  if (!canManageDivision) {
    hydrated.fixtures = hydrated.fixtures.filter((f) => isRoundVisible(division, f.round));
  }
  res.json(hydrated);
}));

// Rename a division. Open to Overall Admins and the League Managers of the
// division's league. Unlike the game-type PATCH below this stays allowed after
// fixtures exist, since the name is display-only (everything else reads
// division.name at request time).
app.patch('/api/divisions/:id/name', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  assertLeagueAccess(req, league);
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  if (!name) throw new ApiError(400, 'Division name is required');
  if (name.length > 80) throw new ApiError(400, 'Division name must be 80 characters or fewer');
  const oldName = division.name;
  if (name !== oldName) {
    division.name = name;
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'division.edit',
      targetType: 'division',
      targetId: division.id,
      details: `Renamed division "${oldName}" to "${name}"`,
    });
    writeDb(db);
  }
  res.json(hydrateDivision(db, division));
}));

// "Change Game Type" (see client/src/pages/DivisionDetail.jsx's
// GenerateFixturesButton): lets an admin revise a division's entryType/
// scheduling/raceTo/legsPerMatch/pairingSize before fixtures exist, mainly so
// the client-side "Estimated Game Time"/"Estimated No. of Games" figures
// shown above the Generate Fixtures button can be corrected without
// deleting and recreating the whole division. Deliberately narrower than
// PATCH /api/leagues/:id: once fixturesGenerated is true the game type is
// locked (mirrors the roster-locking behaviour already enforced elsewhere
// on this division once fixtures exist), and entryType can't be changed
// out from under a roster that's already been built in the old shape
// (singles players vs. teams vs. pairings aren't interchangeable records).
app.patch('/api/divisions/:id', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  assertLeagueAccess(req, league);

  if (division.fixturesGenerated) {
    throw new ApiError(400, "Can't change game type once fixtures have been generated for this division.");
  }

  const {
    scheduling = division.scheduling,
    raceTo = division.raceTo,
    startingLives = division.startingLives || 3,
    legsPerMatch,
    pairingSize,
  } = req.body || {};
  let { entryType = division.entryType } = req.body || {};
  const isKiller = KILLER_TYPES.includes(scheduling);
  const isFreePlay = scheduling === FREE_PLAY;
  if (isKiller || isFreePlay) entryType = 'singles'; // see the KILLER_TYPES/FREE_PLAY comments above createDivision

  if (!['singles', 'teams', 'doubles'].includes(entryType)) {
    throw new ApiError(400, 'entryType must be "singles", "teams" or "doubles"');
  }
  if (!SCHEDULING_TYPES.includes(scheduling)) {
    throw new ApiError(400, `scheduling must be one of: ${SCHEDULING_TYPES.join(', ')}`);
  }
  if (!isKiller && !isFreePlay && (!Number.isInteger(Number(raceTo)) || Number(raceTo) < 1)) {
    throw new ApiError(400, 'raceTo must be a whole number of 1 or more');
  }
  if (isKiller && (!Number.isInteger(Number(startingLives)) || Number(startingLives) < 1)) {
    throw new ApiError(400, 'startingLives must be a whole number of 1 or more');
  }
  const effectiveLegsPerMatch = legsPerMatch !== undefined ? legsPerMatch : division.legsPerMatch || 5;
  const effectivePairingSize = pairingSize !== undefined ? pairingSize : division.pairingSize || 2;
  if (entryType === 'teams' && (!Number.isInteger(Number(effectiveLegsPerMatch)) || Number(effectiveLegsPerMatch) < 1)) {
    throw new ApiError(400, 'legsPerMatch must be a positive whole number');
  }
  if (entryType === 'doubles' && ![2, 3].includes(Number(effectivePairingSize))) {
    throw new ApiError(400, 'pairingSize must be 2 (doubles) or 3 (triples)');
  }

  if (entryType !== division.entryType) {
    const hasRoster = division.playerIds.length > 0 || division.teamIds.length > 0 || division.pairingIds.length > 0;
    if (hasRoster) {
      throw new ApiError(400, "Can't change entry type: this division already has players, teams or pairings registered - remove them first.");
    }
  }

  division.entryType = entryType;
  division.scheduling = scheduling;
  division.raceTo = (isKiller || isFreePlay) ? null : Number(raceTo);
  division.startingLives = isKiller ? Number(startingLives) : null;
  division.legsPerMatch = entryType === 'teams' ? Number(effectiveLegsPerMatch) : null;
  division.pairingSize = entryType === 'doubles' ? Number(effectivePairingSize) : null;
  if (req.body && req.body.addFramesToPoints !== undefined) division.addFramesToPoints = !!req.body.addFramesToPoints;

  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'division.edit',
    targetType: 'division',
    targetId: division.id,
    details: `Changed game type for "${division.name}" - entryType: ${entryType}, scheduling: ${scheduling}, ${isKiller ? `startingLives: ${startingLives}` : isFreePlay ? 'no frame count target' : `raceTo: ${raceTo}`}`,
  });

  writeDb(db);
  const hydrated = hydrateDivision(db, division);
  res.json(hydrated);
}));

// ---------- Killer Classic / Cards Killer ----------
// See server/src/services/killer.js for the game logic itself - these
// routes just load the division, check permissions, and persist whatever
// that module hands back. division.killer is the entire live state; there
// are no Fixture records for these two formats.

// Starts the game from whoever's currently on the division's roster
// (division.playerIds - the same "Add player" flow every singles division
// uses). Reuses fixturesGenerated as the "roster is now locked" flag so
// every existing roster-locking check elsewhere in the app (SinglesRoster,
// PlayerSubstitutionPanel, close-early, etc.) applies to a started killer
// game without needing its own parallel set of checks.
//
// Deliberately requireAuth only, not requireAnyAdmin/assertLeagueAccess -
// this is the Killer equivalent of POST /api/divisions/:id/generate-fixtures
// (also open to any signed-in user), so a standard player running their own
// Ad Hoc Game can start a Killer Classic/Cards Killer game themselves rather
// than needing an Overall Admin to do it for them. See killer/shot and
// killer/undo just below, which get the same treatment for the same reason -
// otherwise a standard player could start the game but never actually play
// it, since nobody would be able to record a shot.
app.post('/api/divisions/:id/killer/start', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');

  if (!KILLER_TYPES.includes(division.scheduling)) {
    throw new ApiError(400, 'This division is not a Killer Classic or Cards Killer division');
  }
  if (division.killer && division.killer.status !== 'not_started') {
    throw new ApiError(400, 'This killer game has already been started');
  }

  const result = initKillerState(division.playerIds, division.scheduling, division.startingLives || 3);
  if (!result.ok) throw new ApiError(400, result.error);

  division.killer = result.state;
  division.fixturesGenerated = true; // locks the roster, same as every other format once play begins

  recordAudit(db, {
    actor: `${req.auth.user.firstName} ${req.auth.user.lastName}`.trim(),
    action: 'division.edit',
    targetType: 'division',
    targetId: division.id,
    details: `Started ${division.scheduling === 'cards_killer' ? 'Cards Killer' : 'Killer Classic'} for "${division.name}" - ${division.playerIds.length} player(s), ${division.startingLives} lives each`,
  });

  writeDb(db);
  res.status(201).json(hydrateDivision(db, division));
}));

// Records one shot's outcome and advances the game. See
// services/killer.js's recordShot for what each outcome means.
//
// requireAuth only - see the comment on killer/start above; this is the
// Killer equivalent of POST /api/fixtures/:id/frames (also requireAuth
// only, not restricted to the fixture's own two players), so scoring stays
// open to any signed-in user the same way frame-recording already is.
app.post('/api/divisions/:id/killer/shot', requireAuth, asyncRoute((req, res) => {
  const { outcome, lastBall } = req.body || {};
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');

  if (!KILLER_TYPES.includes(division.scheduling)) {
    throw new ApiError(400, 'This division is not a Killer Classic or Cards Killer division');
  }
  if (!division.killer) throw new ApiError(400, 'This killer game has not been started yet');

  const result = recordKillerShot(division.killer, outcome, { lastBall: !!lastBall });
  if (!result.ok) throw new ApiError(400, result.error);
  division.killer = result.state;

  writeDb(db);
  res.json(hydrateDivision(db, division));
}));

// Undoes the last recorded shot (whole-state snapshot restore - see
// undoLastShot in services/killer.js). Mirrors the "undo last frame"
// affordance every other scoring UI in this app has.
//
// requireAuth only - see the comment on killer/start above.
app.post('/api/divisions/:id/killer/undo', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');

  if (!KILLER_TYPES.includes(division.scheduling)) {
    throw new ApiError(400, 'This division is not a Killer Classic or Cards Killer division');
  }
  if (!division.killer) throw new ApiError(400, 'This killer game has not been started yet');

  const result = undoLastKillerShot(division.killer);
  if (!result.ok) throw new ApiError(400, result.error);
  division.killer = result.state;

  writeDb(db);
  res.json(hydrateDivision(db, division));
}));

// Resets the game back to "not started" (roster unlocked again) - for a
// setup mistake (wrong roster, wrong starting lives) rather than an
// in-progress correction (use undo for that). Also removes any Roll of
// Honour entry already recorded for this division, matching DELETE
// /api/divisions/:id's own cleanup, so a re-played game can be recorded
// again once it finishes rather than being silently skipped by the
// dedup check in recordChampionIfDivisionComplete.
//
// requireAuth only - see the comment on killer/start above; a standard
// player who set their own Ad Hoc Killer game up wrong should be able to
// unlock the roster and fix it themselves, the same way they could freely
// add/remove players before starting it in the first place.
app.post('/api/divisions/:id/killer/reset', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');

  if (!KILLER_TYPES.includes(division.scheduling)) {
    throw new ApiError(400, 'This division is not a Killer Classic or Cards Killer division');
  }

  division.killer = null;
  division.fixturesGenerated = false;
  db.rollOfHonour = db.rollOfHonour.filter((r) => r.divisionId !== division.id);

  recordAudit(db, {
    actor: `${req.auth.user.firstName} ${req.auth.user.lastName}`.trim(),
    action: 'division.edit',
    targetType: 'division',
    targetId: division.id,
    details: `Reset killer game for "${division.name}" - roster unlocked`,
  });

  writeDb(db);
  res.json(hydrateDivision(db, division));
}));

// Toggles "Is Open" on an already-existing division - previously this could
// only be set once, at creation time (see the New Division form in
// client/src/pages/LeagueDetail.jsx). Lets an admin open a division for
// join requests after the fact, or close one back off without deleting and
// recreating it. Deliberately its own route rather than folded into the
// PATCH above: PATCH is locked out entirely once fixturesGenerated (it's
// about the game type, which can't change once a roster/bracket exists),
// but closing join requests should still be possible at any point, and
// opening is only blocked because a locked roster makes it pointless -
// see POST /api/join-requests/:id/approve's own fixturesGenerated check.
app.post('/api/divisions/:id/set-open', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  assertLeagueAccess(req, league);

  const { isOpen } = req.body || {};
  if (typeof isOpen !== 'boolean') throw new ApiError(400, 'isOpen must be true or false');
  if (isOpen && division.fixturesGenerated) {
    throw new ApiError(400, "Can't open this division for join requests once fixtures have been generated.");
  }

  division.isOpen = isOpen;

  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'division.edit',
    targetType: 'division',
    targetId: division.id,
    details: `${isOpen ? 'Opened' : 'Closed'} "${division.name}" for join requests`,
  });

  writeDb(db);
  const hydrated = hydrateDivision(db, division);
  res.json(hydrated);
}));

// League-level version of the above: toggles "Open For Registration" on an
// already-existing league. Unlike a division, a league has no roster or
// fixturesGenerated flag of its own, so there's nothing to lock this
// behind - it can be flipped at any time. See the "---------- Open
// leagues ----------" block further down for what "open" actually exposes.
app.post('/api/leagues/:id/set-open', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');
  assertLeagueAccess(req, league);

  const { isOpenForRegistration } = req.body || {};
  if (typeof isOpenForRegistration !== 'boolean') throw new ApiError(400, 'isOpenForRegistration must be true or false');

  league.isOpenForRegistration = isOpenForRegistration;

  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'league.edit',
    targetType: 'league',
    targetId: league.id,
    details: `${isOpenForRegistration ? 'Opened' : 'Closed'} "${league.name}" for interest registration`,
  });

  writeDb(db);
  res.json(league);
}));

// League Manager (scoped to their assigned league) or Overall Admin -
// mirrors DELETE /api/leagues/:id one level down. Permanently deletes just
// this division and everything scoped to it (fixtures, teams/pairings,
// roll-of-honour entries, and its slot in any tour's divisionIds), leaving
// the rest of the league untouched.
app.delete('/api/divisions/:id', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  // A standard player may delete an Ad Hoc Game (any format - Free Play,
  // Killer, Knockout, Standard League, Teams, Doubles) they created
  // themselves, with no Admin/League Manager access needed - see
  // createdByUserId on POST /api/adhoc-games. Deliberately keyed on being
  // the creator, not on isCaptain/isLeagueManager, so a League Manager or
  // Captain who didn't create this particular game gets no special access
  // to it (the Ad Hoc league has no managers anyway, so a League Manager
  // could never pass assertLeagueAccess for it regardless). Every other
  // division still requires the normal Admin/League-Manager check below.
  const isOwnAdHocGame = !!(
    league?.isAdHocPool &&
    division.createdByUserId &&
    division.createdByUserId === req.auth.userId
  );
  if (!isOwnAdHocGame) {
    assertLeagueAccess(req, league);
  }

  const fixturesRemoved = db.fixtures.filter((f) => f.divisionId === division.id).length;
  db.fixtures = db.fixtures.filter((f) => f.divisionId !== division.id);
  db.teams = db.teams.filter((t) => t.divisionId !== division.id);
  db.pairings = db.pairings.filter((p) => p.divisionId !== division.id);
  db.rollOfHonour = db.rollOfHonour.filter((r) => r.divisionId !== division.id);
  db.tours.forEach((tour) => {
    tour.divisionIds = tour.divisionIds.filter((id) => id !== division.id);
  });
  db.divisions = db.divisions.filter((d) => d.id !== division.id);

  recordAudit(db, {
    actor: `${req.auth.user.firstName} ${req.auth.user.lastName}`.trim(),
    action: 'division.delete',
    targetType: 'division',
    targetId: division.id,
    details: `Deleted division "${division.name}" from league "${league ? league.name : 'Unknown'}" - ${fixturesRemoved} fixture(s)`,
  });

  writeDb(db);
  res.json({ deleted: true, divisionId: division.id, fixturesRemoved });
}));

// ---------- Close a division early ----------
// Lets an admin force-finish a division without waiting on the normal
// submit -> confirm handshake: every fixture that isn't already completed
// is force-completed at 0-0 (0 legs each for a team fixture), with no
// winner, exactly as if it had been abandoned - no player action or
// confirmation is needed or possible. A 0-0/no-winner result is a genuinely
// new outcome for a singles/doubles fixture (normal race-to-N play can never
// end level - see the override route above), so it's treated as a void: it
// counts as "played" for both sides in standings/career stats, but isn't a
// win or a loss for either one and awards no points - see the matching
// changes in services/standings.js and services/playerProfile.js. A team
// fixture closed this way is simply a 0-0 draw, which the standings/legs
// model already supported before this feature existed. Available at both
// the division level (this route) and the league level (POST
// /api/leagues/:id/close-early below, which applies this to every division
// in the league in one call).
function closeOutstandingFixtures(db, division, actorLabel) {
  const outstanding = db.fixtures.filter((f) => f.divisionId === division.id && f.status !== 'completed');
  const closedAt = new Date().toISOString();

  for (const fixture of outstanding) {
    if (division.entryType === 'teams') {
      fixture.homeLegsWon = 0;
      fixture.awayLegsWon = 0;
      fixture.winnerTeamId = null; // drawn - computeTeamStandings already awards 1 point each for this
      fixture.legs = fixture.legs.map((leg) => (leg.status === 'completed' ? leg : {
        ...leg,
        homePlayerId: leg.homePlayerId,
        awayPlayerId: leg.awayPlayerId,
        frames: [],
        homeFrameScore: 0,
        awayFrameScore: 0,
        status: 'completed',
        winnerPlayerId: null,
      }));
    } else {
      fixture.homeFrameScore = 0;
      fixture.awayFrameScore = 0;
      fixture.frames = [];
      fixture.winnerPlayerId = null; // void - see services/standings.js
    }
    fixture.status = 'completed';
    fixture.disputeReason = null;
    fixture.closedEarly = { at: closedAt, by: actorLabel };
  }

  if (outstanding.length > 0 || division.status !== 'completed') {
    division.status = 'completed';
    division.completedAt = closedAt;
    division.completedBy = actorLabel;
  }

  return outstanding.length;
}

app.post('/api/divisions/:id/close-early', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  assertLeagueAccess(req, league);

  const closedCount = closeOutstandingFixtures(db, division, req.adminSession.label);

  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'division.closeEarly',
    targetType: 'division',
    targetId: division.id,
    details: closedCount > 0
      ? `Closed the division early - force-completed ${closedCount} outstanding fixture(s) 0-0`
      : 'Marked the division as complete (no outstanding fixtures)',
  });

  writeDb(db);
  res.json(hydrateDivision(db, division));
}));

// League-level equivalent of the route above: applies the exact same
// force-complete-at-0-0 treatment to every division in the league in one
// call, for "close the whole league's season early" rather than one
// division at a time. Surfaced from the league management page.
app.post('/api/leagues/:id/close-early', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');
  assertLeagueAccess(req, league);

  const divisions = db.divisions.filter((d) => d.leagueId === league.id);
  let totalClosed = 0;
  let divisionsAffected = 0;
  for (const division of divisions) {
    const closedCount = closeOutstandingFixtures(db, division, req.adminSession.label);
    if (closedCount > 0) {
      divisionsAffected += 1;
      totalClosed += closedCount;
    }
  }

  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'league.closeEarly',
    targetType: 'league',
    targetId: league.id,
    details: totalClosed > 0
      ? `Closed the league early - force-completed ${totalClosed} outstanding fixture(s) 0-0 across ${divisionsAffected} division(s)`
      : 'Marked every division in the league as complete (no outstanding fixtures)',
  });

  writeDb(db);
  res.json({
    leagueId: league.id,
    divisionsAffected,
    fixturesClosed: totalClosed,
    divisions: divisions.map((d) => hydrateDivision(db, d)),
  });
}));

// Permanently deletes a league and everything that belongs to it - every
// division, fixture, team and pairing scoped to it, plus its roll-of-honour
// entries, and it's stripped out of any tour's divisionIds. This is the
// destructive counterpart to close-early above (which just force-completes
// outstanding fixtures but leaves the league and its history in place) -
// use this to actually remove a league that was created by mistake or is no
// longer wanted, not just to end its season. There's no undo.
app.delete('/api/leagues/:id', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');
  assertLeagueAccess(req, league);

  const divisions = db.divisions.filter((d) => d.leagueId === league.id);
  const divisionIds = new Set(divisions.map((d) => d.id));

  const fixturesRemoved = db.fixtures.filter((f) => f.leagueId === league.id).length;
  db.fixtures = db.fixtures.filter((f) => f.leagueId !== league.id);
  db.teams = db.teams.filter((t) => !divisionIds.has(t.divisionId));
  db.pairings = db.pairings.filter((p) => !divisionIds.has(p.divisionId));
  db.rollOfHonour = db.rollOfHonour.filter((r) => r.leagueId !== league.id);
  db.tours.forEach((tour) => {
    tour.divisionIds = tour.divisionIds.filter((id) => !divisionIds.has(id));
  });
  db.divisions = db.divisions.filter((d) => d.leagueId !== league.id);
  db.leagues = db.leagues.filter((l) => l.id !== league.id);

  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'league.delete',
    targetType: 'league',
    targetId: league.id,
    details: `Deleted league "${league.name}" - ${divisions.length} division(s), ${fixturesRemoved} fixture(s)`,
  });

  writeDb(db);
  res.json({ deleted: true, leagueId: league.id, divisionsRemoved: divisions.length, fixturesRemoved });
}));

// ---- Singles players ----
// Players are only ever registered `Users` now (see registeredPlayers()
// below) - a captain picks a name from the list of people who've actually
// signed up rather than typing an arbitrary free-text name. This keeps the
// roster tied to real accounts instead of one-off placeholder names.

// Every registered, active user has (via registration) a linked Player
// record - this is the pool of names a captain/admin can pick from when
// building a division roster or a team. Demo/seed players created directly
// in db.players without a linked user (e.g. the seeded Premier League demo
// data) are NOT included here, since they don't correspond to a real account.
// ---------- League payment wall helpers ----------
// `required: false` keeps the shape stable but inert, so every league (even
// ones that never touch this feature) always has a payment object rather
// than sometimes having one - callers never need an extra null check.
function normalizePaymentConfig(input) {
  const required = !!(input && input.required);
  if (!required) {
    return { required: false, amount: 0, currency: 'GBP', windowStart: null, windowEnd: null };
  }
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new ApiError(400, 'Payment amount must be a number greater than 0');
  }
  const windowStart = input.windowStart || null;
  const windowEnd = input.windowEnd || null;
  if (windowStart && windowEnd && new Date(windowEnd) < new Date(windowStart)) {
    throw new ApiError(400, 'Payment window end date cannot be before the start date');
  }
  return {
    required: true,
    amount,
    currency: (input.currency || 'GBP').toUpperCase(),
    windowStart,
    windowEnd,
  };
}

function formatMoney(amount, currency) {
  try {
    return new Intl.NumberFormat('en-GB', { style: 'currency', currency: currency || 'GBP' }).format(amount);
  } catch {
    return `${amount} ${currency || 'GBP'}`;
  }
}

// Throws unless `playerId` has a confirmed or waived payment record for the
// league that owns `division` - a no-op when that league doesn't require
// payment. Called from every place a player becomes an entrant: adding to a
// singles division, a team, a pairing, and substituting a replacement in
// (the season wizard's bulk CSV import is deliberately NOT gated here - see
// the note at POST /api/admin/seasons/:leagueId/import-players for why).
function assertPaymentCleared(db, division, playerId) {
  const league = db.leagues.find((l) => l.id === division.leagueId);
  if (!league || !league.payment || !league.payment.required) return;
  const record = db.leaguePayments.find((p) => p.leagueId === league.id && p.playerId === playerId);
  if (record && ['confirmed', 'waived'].includes(record.status)) return;
  const player = db.players.find((p) => p.id === playerId);
  throw new ApiError(
    402,
    `${player ? player.name : 'This player'} hasn't paid the ${formatMoney(league.payment.amount, league.payment.currency)} entry fee for "${league.name}" yet - confirm or waive their payment from the league's Payments tab before adding them.`
  );
}

function registeredPlayers(db) {
  const linkedPlayerIds = new Set(
    db.users.filter((u) => u.status === 'active' && u.playerId).map((u) => u.playerId)
  );
  return db.players
    .filter((p) => linkedPlayerIds.has(p.id))
    .sort((a, b) => a.name.localeCompare(b.name));
}

app.get('/api/registered-players', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  res.json(registeredPlayers(db));
}));

// Lets the "Pre Configured Double Elimination Knockout" player-count
// selector in the client show what a given entrant count's bracket looks
// like (round counts, byes, estimated games) before a division/roster even
// exists - see pcdekTemplateSummary's own doc comment for what "template"
// does and doesn't mean here. No division context needed, so this is a
// plain reference-data lookup, not scoped to any league/division.
app.get('/api/game-formats/pcdek/:playerCount', requireAuth, asyncRoute((req, res) => {
  const playerCount = Number(req.params.playerCount);
  if (!Number.isInteger(playerCount) || playerCount < 1 || playerCount > 50) {
    throw new ApiError(400, 'playerCount must be a whole number from 1 to 50');
  }
  res.json(pcdekTemplateSummary(playerCount));
}));

// Powers the admin "Game Adjustments" page (search a player, then pick the
// fixture to adjust) - same shape/logic as GET /api/users/me/fixtures, just
// parameterized to any playerId rather than the logged-in account's own, and
// admin-only. Includes every status (not just upcoming) since an admin might
// specifically be looking for a `disputed` or `pending_confirmation` match to
// resolve.
app.get('/api/admin/players/:playerId/fixtures', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const playerId = req.params.playerId;
  // League Managers (not just Overall Admins) can use Game Adjustments, but
  // only ever see fixtures from leagues they're assigned to manage.
  const gaUser = req.auth.user;
  const canSeeLeague = (league) => gaUser.isAdmin || (!!league && Array.isArray(league.managerUserIds) && league.managerUserIds.includes(gaUser.id));
  const myTeamIds = db.teams.filter((t) => t.playerIds.includes(playerId)).map((t) => t.id);
  const myPairingIds = db.pairings.filter((p) => p.playerIds.includes(playerId)).map((p) => p.id);

  const fixtures = db.fixtures.filter((f) => {
    if (!canSeeLeague(db.leagues.find((l) => l.id === f.leagueId))) return false;
    if (f.homePlayerId === playerId || f.awayPlayerId === playerId) return true;
    if (myTeamIds.includes(f.homeTeamId) || myTeamIds.includes(f.awayTeamId)) return true;
    if (myPairingIds.includes(f.homePlayerId) || myPairingIds.includes(f.awayPlayerId)) return true;
    if (f.legs) return f.legs.some((l) => l.homePlayerId === playerId || l.awayPlayerId === playerId);
    return false;
  });

  const enriched = fixtures.map((f) => {
    const division = db.divisions.find((d) => d.id === f.divisionId);
    const league = db.leagues.find((l) => l.id === f.leagueId);
    const isTeams = !!f.legs;
    const isDoubles = division?.entryType === 'doubles';
    const opponentId = isTeams
      ? (myTeamIds.includes(f.homeTeamId) ? f.awayTeamId : f.homeTeamId)
      : isDoubles
        ? (myPairingIds.includes(f.homePlayerId) ? f.awayPlayerId : f.homePlayerId)
        : (f.homePlayerId === playerId ? f.awayPlayerId : f.homePlayerId);
    const opponentName = isTeams
      ? db.teams.find((t) => t.id === opponentId)?.name
      : isDoubles
        ? db.pairings.find((p) => p.id === opponentId)?.name
        : db.players.find((p) => p.id === opponentId)?.name;
    return {
      id: f.id,
      leagueName: league?.name,
      divisionName: division?.name,
      round: f.round,
      status: f.status,
      scoreLabel: isTeams ? `${f.homeLegsWon}-${f.awayLegsWon} legs` : `${f.homeFrameScore}-${f.awayFrameScore} frames`,
      scheduledDate: f.scheduledDate || null,
      opponentName: opponentName || 'TBD',
    };
  });

  enriched.sort((a, b) => (b.scheduledDate || '').localeCompare(a.scheduledDate || '') || b.round - a.round);
  res.json(enriched);
}));

// Powers the Game Adjustments page's "Needs Attention" list - every
// pending_confirmation/disputed result across the whole app, so an admin can
// jump straight to resolving one without first knowing (and searching for)
// which player it involves. Scans both fixture-level status (singles/
// doubles) and leg-level status (team fixtures, since an individual leg can
// be disputed while the overall team match is still in_progress).
app.get('/api/admin/fixtures/needs-attention', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const NEEDS_ATTENTION = ['pending_confirmation', 'disputed'];
  const results = [];
  // League Managers only see results from leagues they're assigned to manage.
  const gaUser = req.auth.user;

  for (const f of db.fixtures) {
    const division = db.divisions.find((d) => d.id === f.divisionId);
    const league = db.leagues.find((l) => l.id === f.leagueId);
    if (!gaUser.isAdmin && !(league && Array.isArray(league.managerUserIds) && league.managerUserIds.includes(gaUser.id))) continue;

    if (f.legs) {
      const homeTeam = db.teams.find((t) => t.id === f.homeTeamId);
      const awayTeam = db.teams.find((t) => t.id === f.awayTeamId);
      for (const leg of f.legs) {
        if (!NEEDS_ATTENTION.includes(leg.status)) continue;
        results.push({
          fixtureId: f.id,
          legNumber: leg.legNumber,
          leagueName: league?.name,
          divisionName: division?.name,
          round: f.round,
          status: leg.status,
          label: `${homeTeam ? homeTeam.name : 'TBD'} vs ${awayTeam ? awayTeam.name : 'TBD'} — Leg ${leg.legNumber}`,
          scoreLabel: `${leg.homeFrameScore}-${leg.awayFrameScore} frames`,
          disputeReason: leg.disputeReason || null,
          noShowClaim: leg.noShowClaim || null,
        });
      }
      continue;
    }

    if (!NEEDS_ATTENTION.includes(f.status)) continue;
    const isDoubles = division?.entryType === 'doubles';
    const homeName = isDoubles
      ? db.pairings.find((p) => p.id === f.homePlayerId)?.name
      : db.players.find((p) => p.id === f.homePlayerId)?.name;
    const awayName = isDoubles
      ? db.pairings.find((p) => p.id === f.awayPlayerId)?.name
      : db.players.find((p) => p.id === f.awayPlayerId)?.name;
    results.push({
      fixtureId: f.id,
      legNumber: null,
      leagueName: league?.name,
      divisionName: division?.name,
      round: f.round,
      status: f.status,
      label: `${homeName || 'TBD'} vs ${awayName || 'TBD'}`,
      scoreLabel: `${f.homeFrameScore}-${f.awayFrameScore} frames`,
      disputeReason: f.disputeReason || null,
      noShowClaim: f.noShowClaim || null,
    });
  }

  const STATUS_ORDER = { disputed: 0, pending_confirmation: 1 };
  results.sort((a, b) =>
    STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
    (a.leagueName || '').localeCompare(b.leagueName || '') ||
    a.round - b.round
  );
  res.json(results);
}));

// Powers the "Waiting for the second player to accept" card on the Admin
// Portal and League Manager Portal: every singles/doubles result (and team
// leg) sitting at pending_confirmation where a side hasn't confirmed yet, so
// an Overall Admin or the league's Manager can accept it on that player's
// behalf (POST .../confirm-result accepts for them - see canConfirmOnBehalf).
// Scoped like needs-attention above: League Managers only see leagues they
// manage. The card hides itself when this returns an empty list.
app.get('/api/admin/fixtures/awaiting-acceptance', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const user = req.auth.user;
  const results = [];
  const userName = (id) => {
    const u = id ? db.users.find((x) => x.id === id) : null;
    return u ? `${u.firstName} ${u.lastName}`.trim() : null;
  };
  for (const f of db.fixtures) {
    if (!canConfirmOnBehalf(db, user, f)) continue;
    const division = db.divisions.find((d) => d.id === f.divisionId);
    const league = db.leagues.find((l) => l.id === f.leagueId);

    if (f.legs) {
      const homeTeam = db.teams.find((t) => t.id === f.homeTeamId);
      const awayTeam = db.teams.find((t) => t.id === f.awayTeamId);
      for (const leg of f.legs) {
        if (leg.status !== 'pending_confirmation') continue;
        if (leg.homeConfirmed && leg.awayConfirmed) continue;
        const homeName = entrantName(db, null, leg.homePlayerId);
        const awayName = entrantName(db, null, leg.awayPlayerId);
        results.push({
          fixtureId: f.id,
          legNumber: leg.legNumber,
          leagueName: league?.name,
          divisionName: division?.name,
          round: f.round,
          label: `${homeTeam ? homeTeam.name : 'TBD'} vs ${awayTeam ? awayTeam.name : 'TBD'} — Leg ${leg.legNumber} (${homeName} v ${awayName})`,
          scoreLabel: `${leg.homeFrameScore}-${leg.awayFrameScore} frames`,
          waitingOn: [!leg.homeConfirmed && homeName, !leg.awayConfirmed && awayName].filter(Boolean),
          submittedAt: leg.resultSubmittedAt || null,
          submittedBy: userName(leg.resultSubmittedBy),
        });
      }
      continue;
    }

    if (f.status !== 'pending_confirmation') continue;
    if (f.homeConfirmed && f.awayConfirmed) continue;
    const homeName = entrantName(db, division, f.homePlayerId);
    const awayName = entrantName(db, division, f.awayPlayerId);
    results.push({
      fixtureId: f.id,
      legNumber: null,
      leagueName: league?.name,
      divisionName: division?.name,
      round: f.round,
      label: `${homeName} vs ${awayName}`,
      scoreLabel: `${f.homeFrameScore}-${f.awayFrameScore} frames`,
      waitingOn: [!f.homeConfirmed && homeName, !f.awayConfirmed && awayName].filter(Boolean),
      submittedAt: f.resultSubmittedAt || null,
      submittedBy: userName(f.resultSubmittedBy),
    });
  }
  // Oldest submission first - the one that's been waiting longest.
  results.sort((x, y) => {
    if (!x.submittedAt && !y.submittedAt) return 0;
    if (!x.submittedAt) return 1;
    if (!y.submittedAt) return -1;
    return x.submittedAt.localeCompare(y.submittedAt);
  });
  res.json(results);
}));

// Powers the Admin Portal's "Issue / Bug Tracker" section - a read-only
// mirror of the project's GitHub Issues (github.com/MBaileyWebsiteDesign/
// Cue-Sense-League-Management/issues), admin-only. The repo is public, so
// this deliberately doesn't need a GitHub token - it hits the same
// unauthenticated REST endpoint anyone could call, just server-side to
// avoid a browser CORS request and keep the repo name in one place. A
// short in-memory cache keeps repeat page loads from tripping GitHub's
// ~60-requests/hour unauthenticated rate limit; it's process-local and
// simply resets on every deploy/restart. Deliberately NOT wrapped in
// asyncRoute - that helper only catches synchronous throws (see its
// definition above), not a rejected promise from an async handler, so
// this handler manages its own fetch/catch and error response instead.
const GITHUB_ISSUES_REPO = 'MBaileyWebsiteDesign/Cue-Sense-League-Management';
const GITHUB_ISSUES_CACHE_MS = 60 * 1000;
let githubIssuesCache = { at: 0, data: null };

// Was admin-only (/api/admin/github-issues); the Issues / Bugs / Features
// page it backs (see client/src/pages/IssuesBugsFeatures.jsx) is now
// visible to every logged-in account, not just admins - see the Feature /
// Requests routes just below it for the other half of that page.
app.get('/api/github-issues', requireAuth, (req, res) => {
  const now = Date.now();
  if (githubIssuesCache.data && now - githubIssuesCache.at < GITHUB_ISSUES_CACHE_MS) {
    res.json(githubIssuesCache.data);
    return;
  }

  const githubHeaders = { Accept: 'application/vnd.github+json', 'User-Agent': 'cue-sense-pool-management' };
  // Optional: set a GITHUB_ISSUES_TOKEN Fly secret to raise the rate limit
  // from GitHub's unauthenticated 60/hour (shared across everything on the
  // host's egress IP - trivial to exhaust) to 5000/hour. Any token works,
  // even one with no special scopes, since this only ever reads a public
  // repo's issues. Falls back to unauthenticated if the secret isn't set.
  if (process.env.GITHUB_ISSUES_TOKEN) {
    githubHeaders.Authorization = `Bearer ${process.env.GITHUB_ISSUES_TOKEN}`;
  }

  fetch(
    `https://api.github.com/repos/${GITHUB_ISSUES_REPO}/issues?state=all&per_page=100&sort=updated&direction=desc`,
    { headers: githubHeaders }
  )
    .then(async (ghRes) => {
      if (!ghRes.ok) {
        res.status(502).json({ error: `GitHub returned ${ghRes.status} fetching issues - try again shortly.` });
        return;
      }
      const raw = await ghRes.json();
      // The Issues API returns pull requests too - a PR is an issue with a
      // `pull_request` key present; filter those out so this only shows
      // real issues.
      const issues = raw
        .filter((item) => !item.pull_request)
        .map((item) => ({
          number: item.number,
          title: item.title,
          state: item.state,
          htmlUrl: item.html_url,
          labels: (item.labels || []).map((l) =>
            typeof l === 'string' ? { name: l, color: '888888' } : { name: l.name, color: l.color }
          ),
          commentCount: item.comments,
          createdAt: item.created_at,
          updatedAt: item.updated_at,
          author: item.user?.login || null,
        }));
      githubIssuesCache = { at: now, data: issues };
      res.json(issues);
    })
    .catch((err) => {
      res.status(502).json({ error: `Couldn't reach GitHub: ${err.message}` });
    });
});

// Feature / Requests: the other half of the Issues / Bugs / Features page -
// a lightweight in-app alternative to filing a GitHub issue, open to any
// logged-in account (player, League Manager or Overall Admin) rather than
// just admins. Every submission is ALSO filed as a real GitHub Issue
// labeled "Enhancement" (see createGithubIssueForFeatureRequest just below)
// so the project's GitHub tracker stays the single place engineering work
// gets triaged from, while the in-app form stays friendly to people who
// don't have (or want) a GitHub account. Requires a
// GITHUB_FEATURE_REQUEST_TOKEN Fly secret with Issues read/write access to
// this repo - a fine-grained PAT scoped to just this repo with "Issues:
// Read and write" is enough. Without that secret set, requests still save
// and show up in-app exactly as before; they just won't also become a
// GitHub issue (a warning is logged so this is easy to notice).
const GITHUB_FEATURE_REQUEST_LABEL = 'Enhancement';

function createGithubIssueForFeatureRequest(request) {
  const token = process.env.GITHUB_FEATURE_REQUEST_TOKEN;
  if (!token) {
    console.warn(`GITHUB_FEATURE_REQUEST_TOKEN not set - feature request ${request.id} was saved in-app only, not filed on GitHub`);
    return Promise.resolve(null);
  }

  return fetch(`https://api.github.com/repos/${GITHUB_ISSUES_REPO}/issues`, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'cue-sense-pool-management',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      title: request.title,
      body: `${request.description}\n\n---\nSubmitted in-app by ${request.createdByName} via the Feature / Requests page.`,
      labels: [GITHUB_FEATURE_REQUEST_LABEL],
    }),
  })
    .then(async (ghRes) => {
      if (!ghRes.ok) {
        const errText = await ghRes.text().catch(() => '');
        console.error(`GitHub issue creation failed (${ghRes.status}) for feature request ${request.id}: ${errText}`);
        return null;
      }
      const issue = await ghRes.json();
      return { number: issue.number, htmlUrl: issue.html_url };
    })
    .catch((err) => {
      console.error(`Couldn't reach GitHub to file feature request ${request.id} as an issue: ${err.message}`);
      return null;
    });
}

app.get('/api/feature-requests', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const requests = [...db.featureRequests].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json(requests);
}));

app.post('/api/feature-requests', requireAuth, asyncRoute(async (req, res) => {
  const title = (req.body.title || '').trim();
  const description = (req.body.description || '').trim();
  if (!title) throw new ApiError(400, 'A short title is required');
  if (title.length > 200) throw new ApiError(400, 'Title must be 200 characters or fewer');
  if (!description) throw new ApiError(400, 'Details are required');
  if (description.length > 4000) throw new ApiError(400, 'Description must be 4000 characters or fewer');

  const db = readDb();
  const request = {
    id: uuid(),
    title,
    description,
    createdAt: new Date().toISOString(),
    createdByUserId: req.auth.user.id,
    createdByName: `${req.auth.user.firstName} ${req.auth.user.lastName}`.trim(),
    githubIssueNumber: null,
    githubIssueUrl: null,
  };
  db.featureRequests.push(request);
  writeDb(db);

  // Best-effort: also file this as a GitHub issue. createGithubIssueForFeatureRequest
  // never rejects (it catches its own errors and resolves null), so a GitHub-side
  // problem here can never block or fail the in-app submission above, which is
  // already saved by this point regardless of what happens next.
  const issue = await createGithubIssueForFeatureRequest(request);
  if (issue) {
    const latest = readDb();
    const saved = latest.featureRequests.find((r) => r.id === request.id);
    if (saved) {
      saved.githubIssueNumber = issue.number;
      saved.githubIssueUrl = issue.htmlUrl;
      writeDb(latest);
      request.githubIssueNumber = issue.number;
      request.githubIssueUrl = issue.htmlUrl;
    }
  }

  res.status(201).json(request);
}));

// Moderation (e.g. removing a duplicate or spam submission) stays
// admin-only, unlike reading/submitting requests.
app.delete('/api/feature-requests/:id', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const before = db.featureRequests.length;
  db.featureRequests = db.featureRequests.filter((r) => r.id !== req.params.id);
  if (db.featureRequests.length === before) throw new ApiError(404, 'Feature request not found');
  writeDb(db);
  res.status(204).end();
}));

// ---------- Guides ----------
// Admin-uploaded reference documents (PDF/Word) - see client/src/pages/
// Guides.jsx. Each guide carries its own "visibility" flags for which
// account type(s) can see it (player, captain, leagueManager, admin - every
// account is at least a "player" for this purpose, same convention as
// PlayerPortal.jsx). Only an Overall Admin can upload, edit, or remove a
// guide; everyone else gets a filtered, view-only list/download. The file
// itself is streamed straight to disk under DATA_DIR/guides (the same
// persistent volume db.json lives on - see db.js's DATA_DIR) rather than
// stored inline in db.json, since PDFs/Word docs are binary and can be
// large; db.json only ever holds each guide's metadata.
const GUIDES_DIR = path.join(DATA_DIR, 'guides');
if (!existsSync(GUIDES_DIR)) mkdirSync(GUIDES_DIR, { recursive: true });

const GUIDE_ROLES = ['player', 'captain', 'leagueManager', 'admin'];
// Deliberately narrow (per Matt's choice) - matches the Player/League
// Manager/Admin Guide.docx files already in this project. Checked by
// extension, not just multer's reported mimetype, since that's supplied by
// the browser and easy to spoof either way - the extension is what ends up
// on the downloaded file too.
const GUIDE_EXTENSIONS = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  // Demo/how-to videos - played in-page on the Guides screen.
  '.mp4': 'video/mp4',
};

const guideStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, GUIDES_DIR),
  // Never trust the browser-supplied original filename for the on-disk
  // name (path traversal, collisions) - a fresh uuid plus the validated
  // extension is all storage needs; the real name is kept separately as
  // originalFileName for display/download.
  filename: (req, file, cb) => cb(null, `${uuid()}${path.extname(file.originalname).toLowerCase()}`),
});
// No file-size limit is set here (Matt's explicit choice, despite the
// app's general single-JSON-file-database scale sensitivity noted
// elsewhere in this file) - diskStorage streams straight to disk rather
// than buffering in memory, so an unusually large PDF doesn't blow up
// server memory the way multer's default memoryStorage would.
const uploadGuideFile = multer({
  storage: guideStorage,
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!GUIDE_EXTENSIONS[ext]) {
      cb(new ApiError(400, 'Only PDF, Word (.doc, .docx) or MP4 video (.mp4) files can be uploaded as a Guide'));
      return;
    }
    cb(null, true);
  },
});

function userGuideRoles(user) {
  const roles = ['player'];
  if (user.isCaptain) roles.push('captain');
  if (user.isLeagueManager) roles.push('leagueManager');
  if (user.isAdmin) roles.push('admin');
  return roles;
}

// An Overall Admin can always see/download every guide (needed to manage
// visibility on one that isn't flagged for admins themselves); everyone
// else needs at least one of their own roles ticked on the guide.
function guideVisibleToUser(guide, user) {
  if (user.isAdmin) return true;
  return userGuideRoles(user).some((role) => guide.visibility[role]);
}

// Never send storedFileName (the on-disk name) to the client - downloads
// go through the id-based route below instead, same as every other
// admin-only-detail/public-shape split in this file.
function publicGuide(guide) {
  return {
    id: guide.id,
    title: guide.title,
    description: guide.description,
    originalFileName: guide.originalFileName,
    mimeType: guide.mimeType,
    size: guide.size,
    visibility: guide.visibility,
    uploadedByName: guide.uploadedByName,
    createdAt: guide.createdAt,
    updatedAt: guide.updatedAt,
  };
}

function parseGuideVisibility(input) {
  const source = input && typeof input === 'object' ? input : {};
  const visibility = {};
  for (const role of GUIDE_ROLES) visibility[role] = !!source[role];
  return visibility;
}

app.get('/api/guides', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const user = req.auth.user;
  // Admins manage the full set (including a guide not currently flagged
  // for admins) - everyone else only ever sees what applies to them.
  const guides = user.isAdmin ? db.guides : db.guides.filter((g) => guideVisibleToUser(g, user));
  guides.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json(guides.map(publicGuide));
}));

app.post('/api/guides', requireAdmin, uploadGuideFile.single('file'), asyncRoute((req, res) => {
  // Validation failures below all clean up the file multer already wrote
  // to disk before erroring, so a rejected upload never leaves an orphan
  // file behind.
  const cleanupAndThrow = (status, message) => {
    if (req.file) {
      try { unlinkSync(req.file.path); } catch (err) { console.error(`Couldn't clean up rejected guide upload: ${err.message}`); }
    }
    throw new ApiError(status, message);
  };

  if (!req.file) throw new ApiError(400, 'A PDF, Word document or MP4 video is required');

  const title = (req.body.title || '').trim();
  if (!title) cleanupAndThrow(400, 'A title is required');
  if (title.length > 200) cleanupAndThrow(400, 'Title must be 200 characters or fewer');

  const description = (req.body.description || '').trim();
  if (description.length > 2000) cleanupAndThrow(400, 'Description must be 2000 characters or fewer');

  let visibilityInput;
  try {
    visibilityInput = req.body.visibility ? JSON.parse(req.body.visibility) : {};
  } catch {
    cleanupAndThrow(400, 'Invalid visibility data');
  }
  const visibility = parseGuideVisibility(visibilityInput);
  if (!GUIDE_ROLES.some((role) => visibility[role])) {
    cleanupAndThrow(400, 'Choose at least one account type who can view this guide');
  }

  const db = readDb();
  const guide = {
    id: uuid(),
    title,
    description,
    storedFileName: req.file.filename,
    originalFileName: req.file.originalname,
    mimeType: GUIDE_EXTENSIONS[path.extname(req.file.originalname).toLowerCase()] || req.file.mimetype,
    size: req.file.size,
    visibility,
    uploadedByUserId: req.auth.user.id,
    uploadedByName: `${req.auth.user.firstName} ${req.auth.user.lastName}`.trim(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  db.guides.push(guide);
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'guide.upload',
    targetType: 'guide',
    targetId: guide.id,
    details: `Uploaded guide "${title}" (${req.file.originalname})`,
  });
  writeDb(db);

  res.status(201).json(publicGuide(guide));
}));

app.patch('/api/guides/:id', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const guide = db.guides.find((g) => g.id === req.params.id);
  if (!guide) throw new ApiError(404, 'Guide not found');

  if (req.body.title !== undefined) {
    const title = String(req.body.title).trim();
    if (!title) throw new ApiError(400, 'A title is required');
    if (title.length > 200) throw new ApiError(400, 'Title must be 200 characters or fewer');
    guide.title = title;
  }
  if (req.body.description !== undefined) {
    const description = String(req.body.description).trim();
    if (description.length > 2000) throw new ApiError(400, 'Description must be 2000 characters or fewer');
    guide.description = description;
  }
  if (req.body.visibility !== undefined) {
    const visibility = parseGuideVisibility(req.body.visibility);
    if (!GUIDE_ROLES.some((role) => visibility[role])) {
      throw new ApiError(400, 'Choose at least one account type who can view this guide');
    }
    guide.visibility = visibility;
  }
  guide.updatedAt = new Date().toISOString();

  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'guide.update',
    targetType: 'guide',
    targetId: guide.id,
    details: `Updated guide "${guide.title}"`,
  });
  writeDb(db);

  res.json(publicGuide(guide));
}));

app.delete('/api/guides/:id', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const guide = db.guides.find((g) => g.id === req.params.id);
  if (!guide) throw new ApiError(404, 'Guide not found');

  db.guides = db.guides.filter((g) => g.id !== guide.id);
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'guide.delete',
    targetType: 'guide',
    targetId: guide.id,
    details: `Removed guide "${guide.title}"`,
  });
  writeDb(db);

  const filePath = path.join(GUIDES_DIR, guide.storedFileName);
  if (existsSync(filePath)) {
    try { unlinkSync(filePath); } catch (err) { console.error(`Couldn't delete guide file ${filePath}: ${err.message}`); }
  }

  res.status(204).end();
}));

app.get('/api/guides/:id/download', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const guide = db.guides.find((g) => g.id === req.params.id);
  if (!guide) throw new ApiError(404, 'Guide not found');
  if (!guideVisibleToUser(guide, req.auth.user)) throw new ApiError(403, "You don't have access to this guide");

  const filePath = path.join(GUIDES_DIR, guide.storedFileName);
  if (!existsSync(filePath)) throw new ApiError(404, 'Guide file is missing');

  res.download(filePath, guide.originalFileName);
}));

// Who may change a singles division's roster (add a registered player,
// quick-add a walk-in, remove a player): an Overall Admin, a League
// Manager of the division's league, or the creator of their own Ad Hoc
// game (same isOwnAdHocGame test as DELETE /api/divisions/:id and
// canControlFixture). Before 2026-09-23 these routes had no access check,
// so any caller could edit any division's roster before fixtures existed.
function assertCanEditRoster(req, db, division) {
  const league = db.leagues.find((l) => l.id === division.leagueId);
  const isOwnAdHocGame = !!(
    league?.isAdHocPool &&
    division.createdByUserId &&
    division.createdByUserId === req.auth.userId
  );
  if (!isOwnAdHocGame) assertLeagueAccess(req, league);
}

// Late entrants for a Standard League (round_robin_single / round_robin_double,
// singles only), added 2026-10-16. Once fixtures are drawn, a player (or a
// walk-in via Quick Add) can still be added: every existing fixture is left
// exactly as it is, and the newcomer's games against everyone already in the
// division are appended as NEW rounds after the current last round (one game
// per round; double leg adds the return games too, home/away swapped). The new
// rounds are NOT added to visibleRounds, so they stay hidden from players until
// released in Manage Fixtures. If the division has a gap between rounds and the
// last round has a date, the new rounds continue that spacing.
function isRoundRobinLateEntryOpen(division) {
  return !!division &&
    !!division.fixturesGenerated &&
    division.entryType === 'singles' &&
    (division.scheduling === 'round_robin_single' || division.scheduling === 'round_robin_double') &&
    division.status !== 'completed';
}

function appendRoundRobinLateEntrantFixtures(db, league, division, newPlayerId, opponentIds) {
  const existing = db.fixtures.filter((f) => f.divisionId === division.id);
  const lastRound = existing.reduce((m, f) => Math.max(m, f.round || 0), 0);
  const dated = existing.find((f) => f.round === lastRound && f.scheduledDate);
  const gap = Number(division.gapDays) || 0;
  const legs = division.scheduling === 'round_robin_double' ? 2 : 1;
  let round = lastRound;
  for (let leg = 1; leg <= legs; leg += 1) {
    for (const opponentId of opponentIds) {
      round += 1;
      const fixture = makeSinglesFixture({ league, division, round });
      fixture.homePlayerId = leg === 1 ? newPlayerId : opponentId;
      fixture.awayPlayerId = leg === 1 ? opponentId : newPlayerId;
      if (dated && gap) {
        const date = new Date(`${dated.scheduledDate}T00:00:00`);
        date.setDate(date.getDate() + (round - lastRound) * gap);
        fixture.scheduledDate = date.toISOString().slice(0, 10);
      }
      db.fixtures.push(fixture);
    }
  }
  return { firstRound: lastRound + 1, lastRound: round, fixtureCount: opponentIds.length * legs };
}

app.post('/api/divisions/:id/players', requireAuth, asyncRoute((req, res) => {
  const { playerId } = req.body;
  if (!playerId) throw new ApiError(400, 'playerId is required');

  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  assertCanEditRoster(req, db, division);
  if (division.entryType !== 'singles') {
    throw new ApiError(400, `This is a ${division.entryType} division - add players to a ${division.entryType === 'teams' ? 'team' : 'pairing'} instead`);
  }
  const lateRoundRobin = isRoundRobinLateEntryOpen(division);
  if (division.fixturesGenerated && !lateRoundRobin) {
    throw new ApiError(400, 'Cannot add players after fixtures have been generated for this division');
  }
  if (division.scheduling === FREE_PLAY && division.playerIds.length >= 2) {
    throw new ApiError(400, 'Free Play is a 2-player match - remove a player before adding a different one');
  }

  const player = registeredPlayers(db).find((p) => p.id === playerId);
  if (!player) throw new ApiError(400, 'Only registered, active users can be added as players - pick a name from the list');
  assertPaymentCleared(db, division, player.id);
  let lateEntry = null;
  if (!division.playerIds.includes(player.id)) {
    const opponentIds = [...division.playerIds];
    division.playerIds.push(player.id);
    if (lateRoundRobin) {
      const league = db.leagues.find((l) => l.id === division.leagueId);
      lateEntry = appendRoundRobinLateEntrantFixtures(db, league, division, player.id, opponentIds);
      recordAudit(db, {
        actor: `${req.auth.user.firstName} ${req.auth.user.lastName}`.trim(),
        action: 'division.late_entrant_round_robin',
        targetType: 'division',
        targetId: division.id,
        details: `Added late entrant ${player.name} to "${division.name}" - ${lateEntry.fixtureCount} new fixture(s) in rounds ${lateEntry.firstRound}-${lateEntry.lastRound}, hidden until released`,
      });
    }
  }
  writeDb(db);
  const hydrated = hydrateDivision(db, division);
  res.status(201).json(lateEntry ? { ...hydrated, lateEntry } : hydrated);
}));

app.delete('/api/divisions/:id/players/:playerId', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  assertCanEditRoster(req, db, division);
  if (division.fixturesGenerated) {
    throw new ApiError(400, 'Cannot remove players after fixtures have been generated for this division');
  }
  division.playerIds = division.playerIds.filter((id) => id !== req.params.playerId);
  // League Interests (Matt, 2026-10-17): accepting an interest marks it 'assigned'.
  // If the player is then taken out of their division and is in no other division
  // of this league, put the interest back to 'pending' so it shows on the League
  // Interests page again (it used to stay 'assigned' and vanish from that page).
  const stillInLeague = db.divisions.some((d) => d.leagueId === division.leagueId && d.playerIds.includes(req.params.playerId));
  if (!stillInLeague) {
    for (const interest of db.leagueInterests) {
      if (interest.leagueId === division.leagueId && interest.playerId === req.params.playerId && interest.status === 'assigned') {
        interest.status = 'pending';
        interest.decidedAt = null;
        interest.decidedBy = null;
      }
    }
  }
  writeDb(db);
  res.json(hydrateDivision(db, division));
}));

// ---------- Open divisions: browse + join requests (NQT) ----------
// "Is Open" divisions (see POST /api/leagues/:leagueId/divisions above) are
// discoverable by any logged-in player and can be requested rather than
// added directly by an admin/League Manager. A request just queues up -
// approving it is the same effect as an admin adding the player directly
// (division.playerIds.push), rejecting it just closes the request out with
// no side effects. Singles-only for now, same scope as Quick Add (walk-in)
// and the late-entrant flow.

// Every open, still-active singles division across every league, for a
// player to browse and request. Doesn't need requireAnyAdmin - any
// logged-in account can see what's open, the gate is on requesting/
// approving, not browsing.
app.get('/api/open-divisions', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const myPlayerId = req.auth.user.playerId;
  const result = db.divisions
    .filter((d) => d.isOpen && d.status !== 'completed' && d.entryType === 'singles')
    .map((d) => {
      const league = db.leagues.find((l) => l.id === d.leagueId);
      const alreadyIn = myPlayerId ? d.playerIds.includes(myPlayerId) : false;
      const pendingRequest = myPlayerId
        ? db.joinRequests.find((r) => r.divisionId === d.id && r.playerId === myPlayerId && r.status === 'pending')
        : null;
      return {
        divisionId: d.id,
        divisionName: d.name,
        leagueId: d.leagueId,
        leagueName: league?.name || 'Unknown league',
        playerCount: d.playerIds.length,
        fixturesGenerated: d.fixturesGenerated,
        alreadyIn,
        requestStatus: alreadyIn ? 'member' : pendingRequest ? 'pending' : null,
      };
    });
  res.json(result);
}));

// A logged-in player requests to join one open division. One pending
// request per (player, division) at a time - re-requesting after a
// rejection is allowed (a League Manager may reconsider), but not while
// one is already pending.
app.post('/api/divisions/:id/join-requests', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  if (!division.isOpen) throw new ApiError(400, 'This division is not open for join requests');
  if (division.entryType !== 'singles') throw new ApiError(400, 'Only singles divisions accept join requests right now');
  const playerId = req.auth.user.playerId;
  if (!playerId) throw new ApiError(400, 'Your account has no linked player profile yet - contact an admin');
  if (division.playerIds.includes(playerId)) throw new ApiError(400, "You're already in this division");
  const existing = db.joinRequests.find((r) => r.divisionId === division.id && r.playerId === playerId && r.status === 'pending');
  if (existing) throw new ApiError(400, 'You already have a pending request for this division');

  const request = {
    id: uuid(),
    divisionId: division.id,
    playerId,
    userId: req.auth.user.id,
    status: 'pending',
    createdAt: new Date().toISOString(),
    decidedAt: null,
    decidedBy: null,
  };
  db.joinRequests.push(request);
  writeDb(db);
  res.status(201).json(request);
}));

// Pending join requests across every division in one league, for that
// league's "Admin: Manage this League" -> Join Requests subsection -
// League Manager (scoped to their assigned league) or Overall Admin, same
// access pattern as everything else on that panel.
app.get('/api/leagues/:id/join-requests', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');
  assertLeagueAccess(req, league);
  const divisionIds = new Set(db.divisions.filter((d) => d.leagueId === league.id).map((d) => d.id));
  const result = db.joinRequests
    .filter((r) => r.status === 'pending' && divisionIds.has(r.divisionId))
    .map((r) => {
      const division = db.divisions.find((d) => d.id === r.divisionId);
      const player = db.players.find((p) => p.id === r.playerId);
      return {
        id: r.id,
        divisionId: r.divisionId,
        divisionName: division?.name || 'Unknown division',
        playerId: r.playerId,
        playerName: player?.name || 'Unknown player',
        createdAt: r.createdAt,
      };
    });
  res.json(result);
}));

app.post('/api/join-requests/:id/approve', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const request = db.joinRequests.find((r) => r.id === req.params.id);
  if (!request) throw new ApiError(404, 'Join request not found');
  if (request.status !== 'pending') throw new ApiError(400, 'This request has already been decided');
  const division = db.divisions.find((d) => d.id === request.divisionId);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  assertLeagueAccess(req, league);
  if (division.fixturesGenerated) {
    throw new ApiError(400, 'Cannot add players after fixtures have been generated for this division');
  }
  assertPaymentCleared(db, division, request.playerId);
  if (!division.playerIds.includes(request.playerId)) {
    division.playerIds.push(request.playerId);
  }
  request.status = 'approved';
  request.decidedAt = new Date().toISOString();
  request.decidedBy = req.adminSession.label;
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'join_request.approve',
    targetType: 'division',
    targetId: division.id,
    details: `Approved join request from player ${request.playerId} for division "${division.name}"`,
  });
  writeDb(db);
  res.json(hydrateDivision(db, division));
}));

app.post('/api/join-requests/:id/reject', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const request = db.joinRequests.find((r) => r.id === req.params.id);
  if (!request) throw new ApiError(404, 'Join request not found');
  if (request.status !== 'pending') throw new ApiError(400, 'This request has already been decided');
  const division = db.divisions.find((d) => d.id === request.divisionId);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  assertLeagueAccess(req, league);
  request.status = 'rejected';
  request.decidedAt = new Date().toISOString();
  request.decidedBy = req.adminSession.label;
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'join_request.reject',
    targetType: 'division',
    targetId: division.id,
    details: `Rejected join request from player ${request.playerId} for division "${division.name}"`,
  });
  writeDb(db);
  res.json({ rejected: true, requestId: request.id });
}));

// ---------- Open leagues: browse + interest registration ----------
// League-level equivalent of the "Open divisions" block above. A division
// with "Is Open" set is joinable directly (approving a request adds the
// player straight to that division's roster) - but a league itself has no
// roster of its own, so opening a *league* just lets a player register
// interest in it generally. A League Manager then works through the list
// of interested players whenever they're ready and splits them across
// whichever division(s) they choose, in bulk or one at a time, via POST
// /api/league-interests/bulk-assign below - e.g. 10 players register
// interest in "League 1", the League Manager later puts 5 in Division 1
// and 5 in Division 5 in two clicks each.

// Every league open for interest registration, for a player to browse and
// register against - deliberately public (no login required) as well as
// usable while logged in, so the same list can back both the "Open
// Leagues" browse page and the league-choice dropdown on the account
// registration form itself, before that account exists.
app.get('/api/open-leagues', optionalAuth, asyncRoute((req, res) => {
  const db = readDb();
  const myPlayerId = req.auth?.user?.playerId || null;
  const result = db.leagues
    .filter((l) => l.isOpenForRegistration)
    // Venue-restricted leagues are hidden from anyone not registered at that
    // venue, including logged-out visitors (Matt 2026-10-01).
    .filter((l) => canJoinLeagueVenue(req.auth?.user, l))
    .map((l) => {
      const divisions = db.divisions.filter((d) => d.leagueId === l.id);
      const alreadyRegistered = myPlayerId
        ? db.leagueInterests.some((r) => r.leagueId === l.id && r.playerId === myPlayerId && r.status !== 'declined')
        : false;
      const pendingInterest = myPlayerId
        ? db.leagueInterests.find((r) => r.leagueId === l.id && r.playerId === myPlayerId && r.status === 'pending')
        : null;
      return {
        leagueId: l.id,
        leagueName: l.name,
        sport: l.sport,
        venueName: venueNameOf(db, l.venueId),
        divisionCount: divisions.length,
        // So the public "Open Leagues" browse page can say up front whether
        // joining costs anything, and how much, before a player registers
        // interest - same amount/currency the Payment Wall panel uses.
        payment: {
          required: !!(l.payment && l.payment.required),
          amount: l.payment ? l.payment.amount : 0,
          currency: l.payment ? l.payment.currency : 'GBP',
        },
        // Per-division game style, so a browsing player can see what they'd
        // actually be signing up for (singles/doubles/triples/teams, race
        // length, and bracket/round-robin format) before registering
        // interest in the league as a whole.
        divisions: divisions.map((d) => ({
          name: d.name,
          entryType: d.entryType,
          raceTo: d.raceTo,
          legsPerMatch: d.legsPerMatch,
          pairingSize: d.pairingSize,
          scheduling: d.scheduling,
          startingLives: d.startingLives,
        })),
        alreadyRegistered,
        requestStatus: alreadyRegistered ? (pendingInterest ? 'pending' : 'assigned') : null,
      };
    });
  res.json(result);
}));

// A logged-in player registers interest in one open league (not a specific
// division - see the block comment above). One pending interest per
// (player, league) at a time; re-registering after a decline is allowed,
// same rule as division join requests.
app.post('/api/leagues/:id/interests', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');
  if (!league.isOpenForRegistration) throw new ApiError(400, 'This league is not open for interest registration');
  if (!canJoinLeagueVenue(req.auth.user, league)) {
    throw new ApiError(403, `This league is only open to players registered at ${venueNameOf(db, league.venueId) || 'its venue'}`);
  }
  const playerId = req.auth.user.playerId;
  if (!playerId) throw new ApiError(400, 'Your account has no linked player profile yet - contact an admin');
  const existing = db.leagueInterests.find((r) => r.leagueId === league.id && r.playerId === playerId && r.status === 'pending');
  if (existing) throw new ApiError(400, 'You already have a pending interest registration for this league');

  const request = {
    id: uuid(),
    leagueId: league.id,
    playerId,
    userId: req.auth.user.id,
    status: 'pending',
    createdAt: new Date().toISOString(),
    decidedAt: null,
    decidedBy: null,
  };
  db.leagueInterests.push(request);
  writeDb(db);
  res.status(201).json(request);
}));

// Pending league-interest registrations for one league, for that league's
// "Admin: Manage this League" -> League Interests subsection - same access
// pattern as GET /api/leagues/:id/join-requests. Each row also carries the
// requester's payment-wall status (paymentStatus - null if this league has
// no payment wall) so the client can offer inline Confirm/Waive/Reset
// controls right here instead of a separate players list - see the old GET
// /api/leagues/:id/payments above, which this superseded for that purpose.
app.get('/api/leagues/:id/league-interests', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');
  assertLeagueAccess(req, league);
  const result = db.leagueInterests
    // Pending ones, plus 'assigned' ones so players already added (or added and
    // since removed) still show here with a label (Matt, 2026-10-17).
    .filter((r) => (r.status === 'pending' || r.status === 'assigned') && r.leagueId === league.id)
    .map((r) => {
      const player = db.players.find((p) => p.id === r.playerId);
      const inDiv = db.divisions.find((d) => d.leagueId === league.id && d.playerIds.includes(r.playerId));
      let paymentStatus = null;
      if (league.payment?.required) {
        const paymentRecord = db.leaguePayments.find((p) => p.leagueId === league.id && p.playerId === r.playerId);
        paymentStatus = paymentRecord ? paymentRecord.status : 'unpaid';
      }
      return {
        id: r.id,
        leagueId: r.leagueId,
        playerId: r.playerId,
        playerName: player?.name || 'Unknown player',
        createdAt: r.createdAt,
        paymentStatus,
        status: r.status,
        inDivision: !!inDiv,
        divisionName: inDiv ? inDiv.name : null,
        // Payment-email history (Matt, 2026-10-24): latest send, how many sent, first send.
        paymentEmailSentAt: r.paymentEmailSentAt || null,
        paymentEmailCount: r.paymentEmailCount || (r.paymentEmailSentAt ? 1 : 0),
        paymentEmailFirstSentAt: r.paymentEmailFirstSentAt || r.paymentEmailSentAt || null,
      };
    });
  res.json(result);
}));

// Closes a league-interest registration out with no side effects - the
// league-level equivalent of POST /api/join-requests/:id/reject. There's no
// single-record "approve" (see bulk-assign below for the actual add-to-
// division action) since accepting interest only makes sense alongside
// picking which division to put the player in.
app.post('/api/league-interests/:id/decline', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const request = db.leagueInterests.find((r) => r.id === req.params.id);
  if (!request) throw new ApiError(404, 'League interest registration not found');
  if (request.status !== 'pending') throw new ApiError(400, 'This registration has already been decided');
  const league = db.leagues.find((l) => l.id === request.leagueId);
  if (!league) throw new ApiError(404, 'League not found');
  assertLeagueAccess(req, league);
  request.status = 'declined';
  request.decidedAt = new Date().toISOString();
  request.decidedBy = req.adminSession.label;
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'league_interest.decline',
    targetType: 'league',
    targetId: league.id,
    details: `Declined league interest registration from player ${request.playerId} for "${league.name}"`,
  });
  writeDb(db);
  res.json({ declined: true, requestId: request.id });
}));

// Takes a batch of pending league-interest registrations and adds every
// player in it to one chosen division in the same league, in one call -
// e.g. 10 players register interest in "League 1", the League Manager
// later selects 5 of them and this division, then the other 5 and that
// division. Same rules as adding a player to a division directly (POST
// /api/divisions/:id/players): singles-only, locked out once fixtures have
// been generated, payment wall still applies per player. A player already
// in the division, or whose payment isn't cleared, doesn't silently fail
// the whole batch - each one is resolved independently and the response
// reports what happened to each.
app.post('/api/league-interests/bulk-assign', requireAnyAdmin, asyncRoute((req, res) => {
  const { interestIds, divisionId } = req.body || {};
  if (!Array.isArray(interestIds) || interestIds.length === 0) {
    throw new ApiError(400, 'interestIds must be a non-empty array');
  }
  if (!divisionId) throw new ApiError(400, 'divisionId is required');

  const db = readDb();
  const division = db.divisions.find((d) => d.id === divisionId);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  if (!league) throw new ApiError(404, 'League not found');
  assertLeagueAccess(req, league);
  if (division.entryType !== 'singles') {
    throw new ApiError(400, `This is a ${division.entryType} division - league interests can only be bulk-assigned into a singles division`);
  }
  if (division.fixturesGenerated) {
    throw new ApiError(400, 'Cannot add players after fixtures have been generated for this division');
  }

  const results = [];
  for (const interestId of interestIds) {
    const request = db.leagueInterests.find((r) => r.id === interestId);
    if (!request) {
      results.push({ interestId, ok: false, error: 'League interest registration not found' });
      continue;
    }
    if (request.leagueId !== league.id) {
      results.push({ interestId, ok: false, error: 'This interest registration is for a different league' });
      continue;
    }
    // An 'assigned' interest whose player is in no division of this league any
    // more (removed since) can be added again.
    const reAddable = request.status === 'assigned'
      && !db.divisions.some((d) => d.leagueId === league.id && d.playerIds.includes(request.playerId));
    if (request.status !== 'pending' && !reAddable) {
      results.push({ interestId, ok: false, error: 'This registration has already been decided' });
      continue;
    }
    try {
      assertPaymentCleared(db, division, request.playerId);
    } catch (err) {
      results.push({ interestId, ok: false, error: err.message });
      continue;
    }
    if (!division.playerIds.includes(request.playerId)) {
      division.playerIds.push(request.playerId);
    }
    request.status = 'assigned';
    request.decidedAt = new Date().toISOString();
    request.decidedBy = req.adminSession.label;
    results.push({ interestId, ok: true, playerId: request.playerId });
  }

  const assignedCount = results.filter((r) => r.ok).length;
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'league_interest.bulk_assign',
    targetType: 'division',
    targetId: division.id,
    details: `Bulk-assigned ${assignedCount} player(s) from league interest registrations into "${division.name}"`,
  });

  writeDb(db);
  res.json({ division: hydrateDivision(db, division), results });
}));

// Staging-only test data (Matt, 2026-11-20): adds N made-up players, each with a pending
// league interest, so the "Automatically manage divisions" draw can be tried without real
// players. Refused unless the request came in on the dev-app (staging) hostname, so it can
// never run on production even though the code is shared. The test accounts have no real
// email and cannot log in (same as walk-ins) and are marked isTestData. If the league has an
// entry fee their payment is marked waived so they can be placed straight away.
const TEST_FIRST_NAMES = ['Alex', 'Jamie', 'Sam', 'Chris', 'Taylor', 'Morgan', 'Jordan', 'Casey', 'Riley', 'Drew', 'Robin', 'Charlie'];
const TEST_LAST_NAMES = ['Archer', 'Bishop', 'Carver', 'Dalton', 'Everett', 'Fisher', 'Granger', 'Holloway', 'Ingram', 'Jennings', 'Kendall', 'Lawson'];
app.post('/api/leagues/:id/seed-test-interests', requireAnyAdmin, asyncRoute((req, res) => {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase();
  if (!host.startsWith('dev-app.')) {
    throw new ApiError(403, 'Test players can only be added on the staging site (dev-app.cuesense.co.uk)');
  }
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');
  assertLeagueAccess(req, league);
  const count = Math.min(Math.max(parseInt(req.body?.count, 10) || 30, 1), 100);
  const takenNames = new Set(db.players.map((p) => String(p.name || '').toLowerCase()));
  const pick = (list) => list[Math.floor(Math.random() * list.length)];
  const names = [];
  let guard = 0;
  while (names.length < count && guard < 5000) {
    guard += 1;
    const firstName = pick(TEST_FIRST_NAMES);
    const lastName = pick(TEST_LAST_NAMES);
    const full = `${firstName} ${lastName}`;
    if (takenNames.has(full.toLowerCase())) continue;
    takenNames.add(full.toLowerCase());
    const user = createUserAccount(db, {
      firstName,
      lastName,
      email: `test-player-${uuid()}@no-login.cuesense`,
      passwordHash: hashPassword(generateTempPassword()),
      teamName: 'Unassigned',
    });
    user.isTestData = true;
    db.leagueInterests.push({
      id: uuid(),
      leagueId: league.id,
      playerId: user.playerId,
      userId: user.id,
      status: 'pending',
      createdAt: new Date().toISOString(),
      decidedAt: null,
      decidedBy: null,
      isTestData: true,
    });
    if (league.payment && league.payment.required) {
      db.leaguePayments.push({
        id: uuid(),
        leagueId: league.id,
        playerId: user.playerId,
        status: 'waived',
        amount: league.payment.amount,
        currency: league.payment.currency,
        confirmedBy: 'Test data',
        confirmedAt: new Date().toISOString(),
        notes: 'Test player',
      });
    }
    names.push(full);
  }
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'league_interest.seed_test_players',
    targetType: 'league',
    targetId: league.id,
    details: `Added ${names.length} test player(s) with pending interest in "${league.name}" (staging only)`,
  });
  writeDb(db);
  res.status(201).json({ created: names.length, names });
}));
// ---- Teams (team divisions only) ----

// Seats a late entrant into a still-open reserved bye box (see
// MAX_RESERVED_BYE_COUNT), converting it into a genuine two-sided match -
// from this point on it's indistinguishable from any other round-1
// fixture. Called by quick-add-player below when a reserved slot exists.
function claimReservedFixtureSlot(division, fixture, playerId) {
  if (division.entryType === 'teams') {
    fixture.awayTeamId = playerId;
  } else {
    fixture.awayPlayerId = playerId;
  }
  fixture.reserved = false;
  fixture.byeSlot = null;
}

// Admin-only "quick add" for a walk-in who's never used CueSense before -
// a front-desk-friendly alternative to POST /api/divisions/:id/players,
// which only accepts an existing registered playerId. Takes just a name
// and creates a minimal account behind the scenes (synthetic, unguessable
// email + random password - this person never needs to log in; an admin
// can turn it into a real account later from Admin > Users if they want
// one), then adds them to the division roster.
//
// Same lockout as the ordinary add-player route for everything EXCEPT a
// knockout division with an open reserved bye slot (see
// MAX_RESERVED_BYE_COUNT) - that one case is exactly what reserved slots
// exist for: a genuine day-of late entrant claims the slot instead of
// being turned away. Every other case is unchanged: once fixtures have
// been generated, no more players can be added via any route. Team and
// doubles divisions aren't supported here yet - only singles.
app.post('/api/divisions/:id/quick-add-player', requireAuth, asyncRoute((req, res) => {
  const { firstName, lastName } = req.body || {};
  if (!firstName || !firstName.trim()) throw new ApiError(400, 'First name is required');

  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  assertCanEditRoster(req, db, division);
  if (division.entryType !== 'singles') {
    throw new ApiError(400, 'Quick-add is only available for singles divisions right now');
  }
  if (division.scheduling === FREE_PLAY && division.playerIds.length >= 2) {
    throw new ApiError(400, 'Free Play is a 2-player match - remove a player before adding a different one');
  }
  const isKnockout = division.scheduling === 'knockout_single_elim' || DOUBLE_ELIM_TYPES.includes(division.scheduling);
  let reservedFixture = null;
  const lateRoundRobin = isRoundRobinLateEntryOpen(division);
  if (division.fixturesGenerated && !lateRoundRobin) {
    if (isKnockout) {
      reservedFixture = db.fixtures.find((f) => f.divisionId === division.id && f.reserved && f.status !== 'completed');
    }
    if (!reservedFixture) {
      throw new ApiError(
        400,
        isKnockout
          ? 'No reserved late-entrant slot is open for this division right now'
          : 'Cannot add players after fixtures have been generated for this division'
      );
    }
  }
  const league = db.leagues.find((l) => l.id === division.leagueId);

  const tempPassword = generateTempPassword();
  const syntheticEmail = `walkin-${uuid()}@no-login.cuesense`;
  const user = createUserAccount(db, {
    firstName: firstName.trim(),
    lastName: lastName ? lastName.trim() : '',
    email: syntheticEmail,
    passwordHash: hashPassword(tempPassword),
    teamName: 'Unassigned',
  });
  const newPlayerId = user.playerId;

  const lateOpponentIds = [...division.playerIds];
  if (!division.playerIds.includes(newPlayerId)) division.playerIds.push(newPlayerId);
  if (reservedFixture) claimReservedFixtureSlot(division, reservedFixture, newPlayerId);
  const lateEntry = lateRoundRobin
    ? appendRoundRobinLateEntrantFixtures(db, league, division, newPlayerId, lateOpponentIds)
    : null;

  // Same "don't hard-block, just flag it" approach as the season wizard's
  // CSV import (see POST /api/admin/seasons/:leagueId/import-players) - a
  // walk-in who hasn't paid yet shouldn't be refused a spot in the draw,
  // but the league's Payments tab needs to know they owe the entry fee.
  if (league && league.payment && league.payment.required) {
    const existing = db.leaguePayments.find((p) => p.leagueId === league.id && p.playerId === newPlayerId);
    if (!existing) {
      db.leaguePayments.push({
        id: uuid(),
        leagueId: league.id,
        playerId: newPlayerId,
        status: 'unpaid',
        amount: league.payment.amount,
        currency: league.payment.currency,
        confirmedBy: null,
        confirmedAt: null,
        notes: '',
      });
    }
  }

  recordAudit(db, {
    actor: `${req.auth.user.firstName} ${req.auth.user.lastName}`.trim(),
    action: reservedFixture || lateEntry ? 'division.quick_add_late_entrant' : 'division.quick_add_player',
    targetType: 'division',
    targetId: division.id,
    details: reservedFixture
      ? `Quick-added late entrant ${user.firstName} ${user.lastName} to "${division.name}" - claimed a reserved bracket slot`
      : lateEntry
        ? `Quick-added late entrant ${user.firstName} ${user.lastName} to "${division.name}" - ${lateEntry.fixtureCount} new fixture(s) in rounds ${lateEntry.firstRound}-${lateEntry.lastRound}, hidden until released`
        : `Quick-added ${user.firstName} ${user.lastName} to "${division.name}"`,
  });

  writeDb(db);
  res.status(201).json({
    division: hydrateDivision(db, division),
    player: { id: newPlayerId, name: `${user.firstName} ${user.lastName}` },
    outcome: { method: reservedFixture ? 'reserved-slot' : lateEntry ? 'late-round-robin' : 'added', ...(lateEntry || {}) },
  });
}));

// Admin-only: force-releases any still-open reserved bye slots (see
// MAX_RESERVED_BYE_COUNT) in a knockout division, resolving each one as an
// ordinary bye - the seeded entrant advances automatically, exactly like
// any bye the app has always known how to handle (resolveByeIfNeeded).
// Call this once no more late entrants are expected for the division; it's
// a safe no-op if nothing is currently reserved (e.g. everything was
// already claimed, or the division has no reserved slots at all).
app.post('/api/divisions/:id/close-late-entry', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  assertLeagueAccess(req, league);

  const reservedFixtures = db.fixtures.filter((f) => f.divisionId === division.id && f.reserved);
  reservedFixtures.forEach((fixture) => {
    fixture.reserved = false;
    resolveByeIfNeeded(db, division, fixture);
  });

  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'division.close_late_entry',
    targetType: 'division',
    targetId: division.id,
    details: `Closed late entry for "${division.name}" - released ${reservedFixtures.length} unclaimed reserved slot(s)`,
  });

  writeDb(db);
  res.json({ division: hydrateDivision(db, division), releasedCount: reservedFixtures.length });
}));

// ---- Teams (team divisions only) ----

app.post('/api/divisions/:id/teams', asyncRoute((req, res) => {
  const { name } = req.body;
  if (!name || !name.trim()) throw new ApiError(400, 'Team name is required');

  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  if (division.entryType !== 'teams') throw new ApiError(400, 'This is a singles division - add players directly instead');
  if (division.fixturesGenerated) {
    throw new ApiError(400, 'Cannot add teams after fixtures have been generated for this division');
  }

  const team = { id: uuid(), divisionId: division.id, name: name.trim(), playerIds: [] };
  db.teams.push(team);
  division.teamIds.push(team.id);
  writeDb(db);
  res.status(201).json(hydrateDivision(db, division));
}));

app.delete('/api/divisions/:id/teams/:teamId', asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  if (division.fixturesGenerated) {
    throw new ApiError(400, 'Cannot remove teams after fixtures have been generated for this division');
  }
  division.teamIds = division.teamIds.filter((id) => id !== req.params.teamId);
  writeDb(db);
  res.json(hydrateDivision(db, division));
}));

app.post('/api/teams/:teamId/players', asyncRoute((req, res) => {
  const { playerId } = req.body;
  if (!playerId) throw new ApiError(400, 'playerId is required');

  const db = readDb();
  const team = db.teams.find((t) => t.id === req.params.teamId);
  if (!team) throw new ApiError(404, 'Team not found');
  const division = db.divisions.find((d) => d.id === team.divisionId);
  if (division.fixturesGenerated) {
    throw new ApiError(400, 'Cannot add players once fixtures have been generated for this division');
  }

  const player = registeredPlayers(db).find((p) => p.id === playerId);
  if (!player) throw new ApiError(400, 'Only registered, active users can be added as players - pick a name from the list');
  assertPaymentCleared(db, division, player.id);
  if (!team.playerIds.includes(player.id)) {
    team.playerIds.push(player.id);
  }
  writeDb(db);
  res.status(201).json(hydrateDivision(db, division));
}));

app.delete('/api/teams/:teamId/players/:playerId', asyncRoute((req, res) => {
  const db = readDb();
  const team = db.teams.find((t) => t.id === req.params.teamId);
  if (!team) throw new ApiError(404, 'Team not found');
  const division = db.divisions.find((d) => d.id === team.divisionId);
  if (division.fixturesGenerated) {
    throw new ApiError(400, 'Cannot remove players once fixtures have been generated for this division');
  }
  team.playerIds = team.playerIds.filter((id) => id !== req.params.playerId);
  writeDb(db);
  res.json(hydrateDivision(db, division));
}));

// ---- Pairings (doubles/triples divisions only) ----
// A Pairing is 2 (doubles) or 3 (triples) named registered players who
// register together as one side - structurally the same idea as a Team (a
// named group of players), but a pairing's fixtures are scored exactly like
// a singles fixture (one continuous frame race, no legs), since
// alternate-shot doesn't split a match into separate player-vs-player
// mini-matches the way a team leg does.

app.post('/api/divisions/:id/pairings', asyncRoute((req, res) => {
  const { name } = req.body;
  if (!name || !name.trim()) throw new ApiError(400, 'Pairing name is required');

  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  if (division.entryType !== 'doubles') throw new ApiError(400, 'This is not a doubles/triples division');
  if (division.fixturesGenerated) {
    throw new ApiError(400, 'Cannot add pairings after fixtures have been generated for this division');
  }

  const pairing = { id: uuid(), divisionId: division.id, name: name.trim(), playerIds: [] };
  db.pairings.push(pairing);
  division.pairingIds.push(pairing.id);
  writeDb(db);
  res.status(201).json(hydrateDivision(db, division));
}));

app.delete('/api/divisions/:id/pairings/:pairingId', asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  if (division.fixturesGenerated) {
    throw new ApiError(400, 'Cannot remove pairings after fixtures have been generated for this division');
  }
  division.pairingIds = division.pairingIds.filter((id) => id !== req.params.pairingId);
  writeDb(db);
  res.json(hydrateDivision(db, division));
}));

app.post('/api/pairings/:pairingId/players', asyncRoute((req, res) => {
  const { playerId } = req.body;
  if (!playerId) throw new ApiError(400, 'playerId is required');

  const db = readDb();
  const pairing = db.pairings.find((p) => p.id === req.params.pairingId);
  if (!pairing) throw new ApiError(404, 'Pairing not found');
  const division = db.divisions.find((d) => d.id === pairing.divisionId);
  if (division.fixturesGenerated) {
    throw new ApiError(400, 'Cannot add players once fixtures have been generated for this division');
  }
  if (pairing.playerIds.length >= division.pairingSize) {
    throw new ApiError(400, `This pairing already has the maximum of ${division.pairingSize} player(s)`);
  }

  const player = registeredPlayers(db).find((p) => p.id === playerId);
  if (!player) throw new ApiError(400, 'Only registered, active users can be added as players - pick a name from the list');
  assertPaymentCleared(db, division, player.id);
  if (!pairing.playerIds.includes(player.id)) {
    pairing.playerIds.push(player.id);
  }
  writeDb(db);
  res.status(201).json(hydrateDivision(db, division));
}));

app.delete('/api/pairings/:pairingId/players/:playerId', asyncRoute((req, res) => {
  const db = readDb();
  const pairing = db.pairings.find((p) => p.id === req.params.pairingId);
  if (!pairing) throw new ApiError(404, 'Pairing not found');
  const division = db.divisions.find((d) => d.id === pairing.divisionId);
  if (division.fixturesGenerated) {
    throw new ApiError(400, 'Cannot remove players once fixtures have been generated for this division');
  }
  pairing.playerIds = pairing.playerIds.filter((id) => id !== req.params.playerId);
  writeDb(db);
  res.json(hydrateDivision(db, division));
}));

// Manual seed ordering: buildBracketRounds/buildDoubleElimBracket pair
// entrants in whatever order division.playerIds/teamIds/pairingIds happens
// to be in (see services/bracket.js - "no real seeding... sort entrantIds
// before calling this"), so reordering that array *is* how a knockout
// bracket's seeding is actually controlled. Seed-from-groups (above)
// already produces a sensible order automatically (top finishers per
// feeder group, group by group); this lets an admin fine-tune that order,
// or set entirely manual seeding for a standalone knockout built by adding
// entrants directly - before fixtures are generated. Works for any entry
// type (singles/teams/doubles), since it's just reordering whichever ID
// array the division uses.
app.post('/api/divisions/:id/reorder-entrants', requireAnyAdmin, asyncRoute((req, res) => {
  const { order } = req.body || {};
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  assertLeagueAccess(req, league);
  if (division.fixturesGenerated) {
    throw new ApiError(400, 'Cannot reorder entrants after fixtures have been generated for this division');
  }
  if (!Array.isArray(order) || order.length === 0) {
    throw new ApiError(400, 'order must be a non-empty array of entrant IDs');
  }

  const field = division.entryType === 'teams' ? 'teamIds' : division.entryType === 'doubles' ? 'pairingIds' : 'playerIds';
  const current = division[field];
  const sameMembers =
    order.length === current.length &&
    new Set(order).size === current.length &&
    order.every((id) => current.includes(id));
  if (!sameMembers) {
    throw new ApiError(400, 'order must contain exactly the same entrants the division currently has, each exactly once');
  }

  division[field] = order;
  writeDb(db);
  res.json(hydrateDivision(db, division));
}));

// ---- Fixture generation (branches on entryType x scheduling) ----

function makeSinglesFixture({ league, division, round }) {
  return {
    id: uuid(),
    leagueId: league.id,
    divisionId: division.id,
    round,
    scheduledDate: null,
    // Table scheduling (see POST /api/fixtures/:id/schedule) - tableId
    // refers to an entry in the league's own `tables` list.
    tableId: null,
    scheduledTime: null,
    // Match timer (elapsed running clock, see /timer/start|pause|reset) and
    // shot clock (per-shot countdown, see /shot-clock/start|stop) - both
    // idle until a captain/admin starts them during live play.
    timer: { startedAt: null, elapsedSeconds: 0, running: false },
    shotClock: { durationSeconds: 60, startedAt: null, running: false },
    homePlayerId: null,
    awayPlayerId: null,
    raceTo: division.raceTo,
    frames: [],
    homeFrameScore: 0,
    awayFrameScore: 0,
    status: 'scheduled', // scheduled -> in_progress -> completed
    winnerPlayerId: null,
    nextFixtureId: null,
    nextFixtureSlot: null,
    // Knockout only: set to 'home' or 'away' when this fixture structurally
    // can never receive an entrant on that side (a bye, from a round whose
    // survivor count was odd - see buildBracketRounds/generateKnockoutFixtures).
    // null for every non-knockout fixture and every genuine two-sided
    // knockout fixture.
    byeSlot: null,
    // Knockout only: true for a round-1 bye box deliberately held open for
    // a day-of late entrant (see MAX_RESERVED_BYE_COUNT) instead of being
    // auto-resolved at generation time like an ordinary bye. Cleared to
    // false the moment it's claimed (claim-reserved-slot below) or when an
    // admin closes late entry for the division (close-late-entry below) -
    // resolveByeIfNeeded skips any fixture while this is still true.
    reserved: false,
    // Double-elimination only (bracketRole stays 'single' for round robin and
    // single-elimination fixtures, which don't use any of the fields below).
    bracketRole: 'single', // 'single' | 'winners' | 'losers' | 'grand_final' | 'grand_final_reset'
    loserNextFixtureId: null, // where this fixture's LOSER drops to in the losers bracket (winners-bracket fixtures only)
    loserNextFixtureSlot: null,
    resetFixtureId: null, // set on a completed grand_final fixture once a bracket-reset decider has been created
  };
}

function makeTeamFixture({ league, division, round }) {
  const legs = Array.from({ length: division.legsPerMatch }, (_, i) => ({
    legNumber: i + 1,
    homePlayerId: null,
    awayPlayerId: null,
    raceTo: division.raceTo,
    frames: [],
    homeFrameScore: 0,
    awayFrameScore: 0,
    status: 'pending', // pending (not nominated) -> scheduled -> in_progress -> completed
    winnerPlayerId: null,
  }));
  return {
    id: uuid(),
    leagueId: league.id,
    divisionId: division.id,
    round,
    scheduledDate: null,
    tableId: null,
    scheduledTime: null,
    timer: { startedAt: null, elapsedSeconds: 0, running: false },
    shotClock: { durationSeconds: 60, startedAt: null, running: false },
    homeTeamId: null,
    awayTeamId: null,
    legs,
    homeLegsWon: 0,
    awayLegsWon: 0,
    status: 'scheduled', // scheduled -> in_progress -> completed
    winnerTeamId: null,
    nextFixtureId: null,
    nextFixtureSlot: null,
    // See makeSinglesFixture's byeSlot comment - same meaning here.
    byeSlot: null,
    // See makeSinglesFixture's reserved comment - same meaning here (teams
    // knockout brackets can carry reserved boxes too, they just have no
    // claim route today - an unclaimed one just falls back to an ordinary
    // bye at close-late-entry, same as any other division).
    reserved: false,
    bracketRole: 'single',
    loserNextFixtureId: null,
    loserNextFixtureSlot: null,
    resetFixtureId: null,
  };
}

function generateRoundRobinFixtures({ db, league, division, entrantIds }) {
  const makeFixture = division.entryType === 'teams' ? makeTeamFixture : makeSinglesFixture;
  const rounds = division.scheduling === 'round_robin_double'
    ? generateRoundRobinDouble(entrantIds)
    : generateRoundRobin(entrantIds);
  rounds.forEach((pairs, roundIndex) => {
    pairs.forEach(([a, b]) => {
      const fixture = makeFixture({ league, division, round: roundIndex + 1 });
      if (division.entryType === 'teams') {
        fixture.homeTeamId = a;
        fixture.awayTeamId = b;
      } else {
        fixture.homePlayerId = a;
        fixture.awayPlayerId = b;
      }
      db.fixtures.push(fixture);
    });
  });
}

// Marks a bye fixture (one side missing) as an automatic win, and propagates
// the winner into the next round straight away. A no-op for a fixture still
// held open as a reserved late-entrant slot (see MAX_RESERVED_BYE_COUNT) -
// that one only resolves via claim-reserved-slot or close-late-entry below.
function resolveByeIfNeeded(db, division, fixture) {
  if (fixture.reserved) return;
  if (division.entryType === 'teams') {
    if (fixture.homeTeamId && fixture.awayTeamId) return;
    const winnerTeamId = fixture.homeTeamId || fixture.awayTeamId;
    if (!winnerTeamId) return; // shouldn't happen, but don't crash on a fully-empty fixture
    fixture.status = 'completed';
    fixture.winnerTeamId = winnerTeamId;
    propagateWinner(db, division, fixture, winnerTeamId);
  } else {
    if (fixture.homePlayerId && fixture.awayPlayerId) return;
    const winnerPlayerId = fixture.homePlayerId || fixture.awayPlayerId;
    if (!winnerPlayerId) return;
    fixture.status = 'completed';
    fixture.winnerPlayerId = winnerPlayerId;
    propagateWinner(db, division, fixture, winnerPlayerId);
  }
}

// Checks whether two entrants (player IDs, or team IDs for a teams
// division) have already played a completed fixture against each other in
// this division - the source of truth avoidRematchOnPlacement below uses
// to decide whether a would-be pairing is actually a repeat.
function haveAlreadyPlayed(db, division, aId, bId) {
  if (!aId || !bId) return false;
  const isTeams = division.entryType === 'teams';
  return db.fixtures.some((f) => {
    if (f.divisionId !== division.id || f.status !== 'completed') return false;
    const home = isTeams ? f.homeTeamId : f.homePlayerId;
    const away = isTeams ? f.awayTeamId : f.awayPlayerId;
    return (home === aId && away === bId) || (home === bId && away === aId);
  });
}

// Whether `entrantId` has already been awarded ANY bye in this division -
// round 1's natural/reserved one or a later-round structural one (see
// buildBracketRounds/buildDoubleElimBracket). A bye fixture is
// indistinguishable in the data from any other completed fixture except
// that one side was never filled in (resolveByeIfNeeded deliberately
// leaves the empty side null rather than backfilling it), so that's what
// this checks for - used by avoidRepeatByeOnPlacement below to stop the
// same entrant collecting a second bye while someone else in the draw
// hasn't had one yet.
//
// excludeFixtureId must be passed as the very fixture currently being
// resolved (see avoidRepeatByeOnPlacement's call site) - resolveByeIfNeeded
// marks a bye fixture 'completed' *before* calling propagateWinner, so by
// the time this runs, that fixture already satisfies every criterion below
// for the entrant who just received it. Without excluding it, an entrant's
// first-ever bye is mistaken for prior history of their own still-in-
// progress placement and incorrectly treated as a repeat - most easily
// reproduced whenever a round 1 bye's winner advances straight into a
// round 2 box that's itself a structural bye (e.g. a fresh 9-entrant
// double-elim division, no late entrants involved at all).
function hasHadBye(db, division, entrantId, excludeFixtureId) {
  if (!entrantId) return false;
  const isTeams = division.entryType === 'teams';
  return db.fixtures.some((f) => {
    if (f.id === excludeFixtureId) return false;
    if (f.divisionId !== division.id || f.status !== 'completed') return false;
    const home = isTeams ? f.homeTeamId : f.homePlayerId;
    const away = isTeams ? f.awayTeamId : f.awayPlayerId;
    if (home !== entrantId && away !== entrantId) return false;
    return !home || !away;
  });
}

// Double-elimination rematch avoidance, shared by propagateWinner (losers-
// bracket-internal advancement) and propagateLoser (a winners-bracket
// loser dropping into the losers bracket).
//
// Most losers-bracket placements can never repeat an earlier pairing by
// construction: two winners-bracket losers arriving in the same "entry"
// round always come from two different winners-round-1 matches (so never
// played each other), and two fresh losers paired off against each other
// in the "leftover" portion of a merge round both come from winners
// matches still in progress this round (so, per single-elimination-tree
// properties, can't have met yet either) - see buildDoubleElimBracket's
// comments. The one spot this isn't true: a merge round's box also seats
// an *already-waiting* losers-bracket survivor, whose route through the
// bracket is entirely independent of whoever the incoming entrant is -
// there's nothing structural stopping those two from having played each
// other already. Likewise, once that survivor's own box was decided by an
// earlier swap (see below), later losers-bracket-internal consolidation
// rounds inherit the same risk.
//
// So: before seating `entrantId` into `fixture[idField]`/`fixture[slotField]`,
// check whether whoever already occupies that destination's other slot is
// someone `entrantId` has already played. If so, look for a sibling
// fixture - same round, same bracketRole, not yet completed, wired via the
// same id/slot field pair (to EITHER slot - see occupantAt, which works
// out each sibling's own "other slot" instead of assuming it matches this
// fixture's, so a 'home'-wired sibling and an 'away'-wired one are equally
// valid swap partners) - and swap the two fixtures' routing so each one's
// *eventual* winner/loser lands somewhere rematch-free instead. This only
// ever repoints not-yet-decided assignments, so it's always safe to do
// (and redo, on a result correction) right up until each one's result
// actually lands. If no rematch-free sibling exists, the placement goes
// ahead as originally wired - not every case can be avoided (see the docs
// on this feature).
//
// Widened from an earlier version that only considered siblings wired to
// the *same* target slot as this fixture. That halved the usable sibling
// pool for no real reason (the swap itself is slot-safe either way - it
// always exchanges a fixture's id/slot pair together) and was responsible
// for real missed rematches in production: with only same-slot siblings
// eligible, it's common for all of them to already be decided and routed
// by the time a problem pairing is detected, leaving nothing left to swap
// with.
// FIX (2026-08-14, see claude/double-elim-rematch-fix-2026-08-14.md): the
// swap above - reroute an unclaimed same-round sibling's wiring instead of
// this fixture's own - was the only mitigation this function had. It only
// works when another fixture in the SAME round + bracketRole hasn't
// completed yet and still has a live outbound route to trade. Simulating
// thousands of tournaments showed that in every recorded failure that pool
// was already empty - overwhelmingly in the losers bracket, whose later
// rounds routinely shrink to just one or two fixtures, so by the time the
// second half of a pairing completes there is nothing left in that round to
// swap wiring with. No amount of searching harder within "this round's
// unclaimed routes" fixes that - there's genuinely nothing there.
//
// So: when that first attempt finds no eligible sibling, fall back to a
// second, independent mitigation that doesn't depend on unclaimed routing
// at all. Look at the OTHER boxes in the destination's own round (same
// bracketRole) that haven't started play yet (no frames recorded, not
// completed, not a bye box). If one of them already holds an occupant who
// (a) hasn't played `entrantId` and (b) wouldn't hand dest's existing
// occupant a rematch either, swap the two ALREADY-PLACED occupants
// directly - `entrantId` goes there, that box's occupant comes here. This
// never touches any fixture's routing (idField/slotField), only the two
// fixtures' own player-slot fields, so it cannot create or duplicate a
// routing target (the historical PR #40 failure mode this whole area has to
// stay careful around). The caller is told via the return value that
// placement was handled directly, so it must skip its own normal
// assignment into `dest`.
//
// Like the routing-swap above, this remains a best-effort mitigation, not a
// guarantee: many losers-bracket rounds shrink to a single box with no
// sibling box to trade with either, and no swap of any kind can help there.
function avoidRematchOnPlacement(db, division, fixture, idField, slotField, entrantId) {
  const targetId = fixture[idField];
  const targetSlot = fixture[slotField];
  if (!targetId || !entrantId) return false;
  const dest = db.fixtures.find((f) => f.id === targetId);
  if (!dest) return false;
  const isTeams = division.entryType === 'teams';
  const otherSlotOf = (slot) => (slot === 'home' ? 'away' : 'home');
  const playerField = (slot) => (isTeams
    ? (slot === 'home' ? 'homeTeamId' : 'awayTeamId')
    : (slot === 'home' ? 'homePlayerId' : 'awayPlayerId'));
  const readSlot = (fx, slot) => fx[playerField(slot)];
  const occupant = readSlot(dest, otherSlotOf(targetSlot));
  if (!occupant || !haveAlreadyPlayed(db, division, entrantId, occupant)) return false;

  const siblings = db.fixtures.filter((f) =>
    f.id !== fixture.id &&
    f.divisionId === fixture.divisionId &&
    f.bracketRole === fixture.bracketRole &&
    f.round === fixture.round &&
    f.status !== 'completed' &&
    f[idField]
  );
  // Each sibling's own "other slot" is relative to ITS OWN slotField, not
  // this fixture's targetSlot - a sibling wired to 'away' fills the 'away'
  // side of its destination, so the slot worth checking there is 'home'.
  const occupantAt = (fx) => {
    const d = db.fixtures.find((x) => x.id === fx[idField]);
    return d ? readSlot(d, otherSlotOf(fx[slotField])) : null;
  };
  const pick =
    siblings.find((f) => !occupantAt(f)) ||
    siblings.find((f) => {
      const o = occupantAt(f);
      return o && !haveAlreadyPlayed(db, division, entrantId, o);
    });
  if (pick) {
    const ours = { id: fixture[idField], slot: fixture[slotField] };
    fixture[idField] = pick[idField];
    fixture[slotField] = pick[slotField];
    pick[idField] = ours.id;
    pick[slotField] = ours.slot;
    return false;
  }

  // CHAIN SEARCH (2026-08-14, fourth pass - replaces the single-hop
  // alt-box swap above; see
  // claude/double-elim-rematch-chain-search-2026-08-14.md for the
  // dedicated rematch-only test run that motivated this and the before/
  // after numbers). The single-hop swap could only resolve a conflict by
  // trading entrantId directly with ONE other occupant. That fails
  // whenever the only occupants immediately available are each themselves
  // incompatible with either side - a case a longer chain of swaps can
  // often still resolve (move A into dest, which frees up A's old seat for
  // B, which frees up B's old seat for entrantId, and so on). This is a
  // backtracking search for an augmenting path of any length over every
  // not-yet-started, non-bye box in the same bracketRole (any round, same
  // scope PR #44 already widened to) that currently holds at least one
  // occupant - a box still waiting on its own second feeder is just as
  // valid a source to pull a replacement from as a fully-decided pair,
  // since its still-empty side simply carries no compatibility constraint
  // yet. Verified correct in isolation against a constructed 3-hop
  // scenario before shipping. Like every fallback in this area, it only
  // ever rewrites already-placed occupants' own player-slot fields - never
  // any routing field - so it carries the same PR #40 safety guarantee.
  const pool = db.fixtures.filter((f) =>
    f.id !== dest.id &&
    f.divisionId === dest.divisionId &&
    f.bracketRole === dest.bracketRole &&
    f.status !== 'completed' &&
    !f.byeSlot &&
    (!f.frames || f.frames.length === 0) &&
    (readSlot(f, 'home') || readSlot(f, 'away'))
  );

  // Try to seat `personId` into (fx, slot), whose other slot may already
  // hold a fixed occupant (or be empty - no constraint). If personId fits,
  // done. Otherwise, look for some other pool box holding a compatible
  // replacement, and recursively find a home for personId where THAT
  // replacement came from - forming a chain of any length. `visited` stops
  // any box being used twice in the same search.
  function placeInChain(fx, slot, personId, visited) {
    const otherSlot = otherSlotOf(slot);
    const fixedOccupant = readSlot(fx, otherSlot);
    if (!fixedOccupant || !haveAlreadyPlayed(db, division, personId, fixedOccupant)) {
      return [{ fixtureId: fx.id, slot, value: personId }];
    }
    for (const cand of pool) {
      if (visited.has(cand.id) || cand.id === fx.id) continue;
      for (const candSlot of ['home', 'away']) {
        const candValue = readSlot(cand, candSlot);
        if (!candValue || candValue === personId) continue;
        if (haveAlreadyPlayed(db, division, candValue, fixedOccupant)) continue;
        visited.add(cand.id);
        const rest = placeInChain(cand, candSlot, personId, visited);
        if (rest !== null) {
          return [{ fixtureId: fx.id, slot, value: candValue }, ...rest];
        }
        visited.delete(cand.id);
      }
    }
    return null;
  }

  const chainMoves = placeInChain(dest, targetSlot, entrantId, new Set([dest.id]));
  if (chainMoves) {
    for (const m of chainMoves) {
      const fx = m.fixtureId === dest.id ? dest : db.fixtures.find((f) => f.id === m.fixtureId);
      fx[playerField(m.slot)] = m.value;
    }
    return true; // handled directly - caller must skip its normal assignment
  }

  return false;
}

// Bye-fairness - the structural-bye counterpart to avoidRematchOnPlacement
// above, same swap mechanism, different question. Bye placement (see
// buildBracketRounds/buildDoubleElimBracket) is decided purely by whether a
// round's box count is odd, with no memory of who's already had one; and
// because a round's last box always feeds the next round's last box (see
// generateKnockoutFixtures/generateDoubleElimFixtures's linking loops), an
// entrant who lands in that corner - most commonly whoever got round 1's
// bye in the first place - can structurally end up there again in a later
// round, and again after that, while someone else in the draw has had
// none at all.
//
// Before seating `entrantId` into a destination that turns out to be a bye
// box, check whether they've already had one; if so, look for a
// not-yet-decided sibling (same round, same bracketRole) whose own
// destination is a genuine two-sided fixture, and swap into that instead,
// so the bye goes to someone who hasn't had one yet. If no such sibling
// exists, the placement goes ahead as originally wired - like
// avoidRematchOnPlacement, this is a best-effort mitigation, not a
// guarantee (it doesn't, for instance, check whether the sibling's
// eventual winner has had a bye too - that's not knowable yet). Runs after
// rematch-avoidance in propagateWinner/propagateLoser below, so a
// rematch-free placement is never given up purely to also chase
// bye-fairness.
//
// `fixture` itself counts as a prior bye when it is one (fix, 2026-08-14 -
// see claude/double-elim-bye-fix-2026-08-14.md project doc for the
// simulation that found this): hasHadBye's own exclusion of `fixture.id`
// correctly stops an entrant's first-ever bye from being mistaken for
// prior history of itself while THAT bye is what's currently resolving
// (the PR #40 false-positive) - but that exclusion also went too far: if
// `fixture` just resolved as a genuine bye for `entrantId` AND its
// destination is ALSO a bye box (round 1's bye dropping straight into a
// round 2 box that's itself structurally a bye, most commonly), there was
// no OTHER completed fixture yet to catch it against, so the entrant slid
// through with zero fairness check and picked up a guaranteed second bye
// before a single real match had been played anywhere. Every later hop in
// a longer chain was already covered (by the time round 2's bye resolves
// into round 3, round 1's bye is a separate, non-excluded fixture, so
// hasHadBye already finds it) - only this first hop was blind. Checking
// `fixture` itself alongside hasHadBye's own (unchanged) exclusion closes
// exactly that gap without touching the swap mechanism, or anything about
// why the exclusion was needed in the first place.
// FIX (2026-08-14, second pass - see claude/double-elim-test-and-fix-2026-08-14.md
// project doc for the simulation that found this): the sibling swap below was
// still the only mitigation once the blind spot above was closed, and it
// depends on a same-round sibling having a live, unclaimed route to trade -
// exactly the same dependency avoidRematchOnPlacement's own routing swap had
// (see that function's destination-round fallback, added the same day for
// the identical reason). Simulating the fixed version still found a
// meaningful residual failure rate concentrated at larger player counts, and
// tracing it showed the same cause: the sibling pool had simply run dry for
// that round.
//
// So this gets the same second fallback avoidRematchOnPlacement got: when
// the sibling-routing swap finds nothing, look at the OTHER boxes in the bye
// box's own round (same bracketRole) that are genuine two-sided fixtures
// (not a bye themselves), haven't started play yet, and already hold an
// occupant on either side. If that occupant hasn't had a bye themselves
// (don't just relocate the same problem onto someone else) and swapping them
// in wouldn't create a fresh rematch for either side, swap them directly
// with `entrantId`: the occupant takes the bye, `entrantId` takes over the
// seat they vacated. This only ever rewrites two fixtures' own player-slot
// fields - never any fixture's routing - so it can't create or duplicate a
// routing target (the PR #40 failure mode this area has to stay careful
// around). Because it places `entrantId` directly and resolves the bye it
// just handed out (mirroring what the caller's own normal-assignment path
// would have done), it returns true so the caller knows to skip that normal
// assignment.
function avoidRepeatByeOnPlacement(db, division, fixture, idField, slotField, entrantId) {
  const targetId = fixture[idField];
  const targetSlot = fixture[slotField];
  if (!targetId || !entrantId) return false;
  const dest = db.fixtures.find((f) => f.id === targetId);
  if (!dest || !dest.byeSlot) return false; // destination isn't a bye box - nothing to protect against
  const isTeams = division.entryType === 'teams';
  const playerField = (slot) => (isTeams
    ? (slot === 'home' ? 'homeTeamId' : 'awayTeamId')
    : (slot === 'home' ? 'homePlayerId' : 'awayPlayerId'));
  const otherSlotOf = (slot) => (slot === 'home' ? 'away' : 'home');
  const fixtureIsOwnBye = (() => {
    if (fixture.status !== 'completed') return false;
    const home = isTeams ? fixture.homeTeamId : fixture.homePlayerId;
    const away = isTeams ? fixture.awayTeamId : fixture.awayPlayerId;
    if (home !== entrantId && away !== entrantId) return false;
    return !home || !away;
  })();
  if (!fixtureIsOwnBye && !hasHadBye(db, division, entrantId, fixture.id)) return false; // this entrant's first bye, if it is one - fine

  const siblings = db.fixtures.filter((f) =>
    f.id !== fixture.id &&
    f.divisionId === fixture.divisionId &&
    f.bracketRole === fixture.bracketRole &&
    f.round === fixture.round &&
    f.status !== 'completed' &&
    f[idField]
  );
  const pick = siblings.find((f) => {
    const d = db.fixtures.find((x) => x.id === f[idField]);
    return d && !d.byeSlot;
  });
  if (pick) {
    const ours = { id: fixture[idField], slot: fixture[slotField] };
    fixture[idField] = pick[idField];
    fixture[slotField] = pick[slotField];
    pick[idField] = ours.id;
    pick[slotField] = ours.slot;
    return false;
  }

  // WIDENED - see the matching comment in avoidRematchOnPlacement's own
  // altBoxes block above (same fix, same day, same rationale): dropped the
  // `f.round === dest.round` restriction so this can swap with a
  // not-yet-started box anywhere in the same bracketRole, not just the
  // same round. Still only ever touches player-slot fields, never routing,
  // so it's exactly as safe widened as it was narrow.
  const altBoxes = db.fixtures.filter((f) =>
    f.id !== dest.id &&
    f.divisionId === dest.divisionId &&
    f.bracketRole === dest.bracketRole &&
    f.status !== 'completed' &&
    !f.byeSlot &&
    (!f.frames || f.frames.length === 0)
  );
  for (const alt of altBoxes) {
    for (const slot of ['home', 'away']) {
      const altOccupant = alt[playerField(slot)];
      if (!altOccupant || altOccupant === entrantId) continue;
      if (hasHadBye(db, division, altOccupant, alt.id)) continue; // don't just relocate the problem to someone else
      const altOtherOccupant = alt[playerField(otherSlotOf(slot))];
      if (altOtherOccupant && haveAlreadyPlayed(db, division, altOtherOccupant, entrantId)) continue; // don't fix a bye by creating a rematch

      dest[playerField(targetSlot)] = altOccupant;
      alt[playerField(slot)] = entrantId;
      resolveByeIfNeeded(db, division, dest);
      return true;
    }
  }

  return false;
}

function propagateWinner(db, division, fixture, winnerId) {
  if (!fixture.nextFixtureId) return;
  let handled = false;
  if (fixture.bracketRole === 'losers') {
    handled = avoidRematchOnPlacement(db, division, fixture, 'nextFixtureId', 'nextFixtureSlot', winnerId);
  }
  // Bye-fairness applies regardless of bracketRole (unlike rematch-
  // avoidance just above) - a winners-bracket round can land the same
  // entrant in a structural bye box twice over just as easily as the
  // losers bracket can (see avoidRepeatByeOnPlacement's doc comment). A
  // no-op whenever the destination isn't actually a bye box.
  const byeHandled = avoidRepeatByeOnPlacement(db, division, fixture, 'nextFixtureId', 'nextFixtureSlot', winnerId);
  // Either avoidRematchOnPlacement's or avoidRepeatByeOnPlacement's own
  // destination-round fallback (both 2026-08-14) can place `winnerId`
  // directly into its destination itself, when it does so it hands back
  // true - skip the normal assignment below so it isn't immediately
  // overwritten back into the seat the fallback just moved them out of.
  if (handled || byeHandled) return;
  const next = db.fixtures.find((f) => f.id === fixture.nextFixtureId);
  if (!next) return;
  if (division.entryType === 'teams') {
    if (fixture.nextFixtureSlot === 'home') next.homeTeamId = winnerId;
    else next.awayTeamId = winnerId;
  } else if (fixture.nextFixtureSlot === 'home') {
    next.homePlayerId = winnerId;
  } else {
    next.awayPlayerId = winnerId;
  }
  // `next` might structurally never receive a second entrant - see
  // generateKnockoutFixtures, which marks byeSlot on any fixture created
  // from a round whose survivor count was odd (so its last box only ever
  // gets one real feeder). If so, the slot we just filled is next's only
  // real entrant, so it's already decided - resolve it immediately and
  // keep propagating, rather than waiting for a match that will never be
  // played. A genuine two-sided fixture (byeSlot left null) is left alone
  // here: an empty side there just means "the other semi-final hasn't been
  // played yet", not a bye - filling one side of a real fixture must never
  // auto-declare a winner.
  if (next.byeSlot) resolveByeIfNeeded(db, division, next);
}

// Double-elimination only: sends the LOSER of a winners-bracket fixture down
// into its assigned losers-bracket slot. Mirrors propagateWinner, but writes
// loserNextFixtureId/loserNextFixtureSlot instead, and is a no-op for
// anything that isn't a winners-bracket fixture (losers-bracket fixtures
// eliminate their loser outright - there's nowhere further for them to go).
function propagateLoser(db, division, fixture, loserId) {
  if (fixture.bracketRole !== 'winners' || !fixture.loserNextFixtureId || !loserId) return;
  const handled = avoidRematchOnPlacement(db, division, fixture, 'loserNextFixtureId', 'loserNextFixtureSlot', loserId);
  const byeHandled = avoidRepeatByeOnPlacement(db, division, fixture, 'loserNextFixtureId', 'loserNextFixtureSlot', loserId);
  // See propagateWinner's matching comment - either fallback may already
  // have seated `loserId` itself.
  if (handled || byeHandled) return;
  const dest = db.fixtures.find((f) => f.id === fixture.loserNextFixtureId);
  if (!dest) return;
  if (division.entryType === 'teams') {
    if (fixture.loserNextFixtureSlot === 'home') dest.homeTeamId = loserId;
    else dest.awayTeamId = loserId;
  } else if (fixture.loserNextFixtureSlot === 'home') {
    dest.homePlayerId = loserId;
  } else {
    dest.awayPlayerId = loserId;
  }
  // See propagateWinner's byeSlot comment - the losers-bracket destination
  // might structurally never receive a second entrant either (a losers
  // bracket round can have its own bye box when its real-match count is
  // odd - see buildDoubleElimBracket/generateDoubleElimFixtures). Resolve
  // it immediately and keep the chain going if so.
  if (dest.byeSlot) resolveByeIfNeeded(db, division, dest);
}

// Double-elimination only: the losers-bracket champion enters the Grand
// Final with one life already spent, while the winners-bracket champion has
// none - so if the losers-bracket entrant (always seeded into the "away"
// slot - see generateDoubleElimFixtures) wins the Grand Final, the two
// entrants are level (one loss each) and must play a single decider
// ("bracket reset") to settle the title. If the winners-bracket entrant
// (home) wins outright, the tournament is over. Safe to call after any
// completion of a grand_final fixture - it's a no-op once a reset has
// already been created, or if the home side won.
function checkGrandFinalReset(db, division, fixture) {
  // ADEK is specified as a SINGLE Grand Final with no reset: one match
  // decides it, and the winners-bracket finalist gets no second life.
  if (division.scheduling === ADEK) return;
  if (fixture.bracketRole !== 'grand_final' || fixture.status !== 'completed' || fixture.resetFixtureId) return;
  const isTeams = division.entryType === 'teams';
  const winnerId = isTeams ? fixture.winnerTeamId : fixture.winnerPlayerId;
  const awayId = isTeams ? fixture.awayTeamId : fixture.awayPlayerId;
  if (!winnerId || winnerId !== awayId) return; // home (winners-bracket side) won outright, or no winner yet

  const league = db.leagues.find((l) => l.id === division.leagueId);
  const makeFixture = isTeams ? makeTeamFixture : makeSinglesFixture;
  const reset = makeFixture({ league, division, round: fixture.round + 1 });
  reset.bracketRole = 'grand_final_reset';
  if (isTeams) {
    reset.homeTeamId = fixture.homeTeamId;
    reset.awayTeamId = fixture.awayTeamId;
  } else {
    reset.homePlayerId = fixture.homePlayerId;
    reset.awayPlayerId = fixture.awayPlayerId;
  }
  db.fixtures.push(reset);
  fixture.resetFixtureId = reset.id;
}

function generateKnockoutFixtures({ db, league, division, entrantIds }) {
  const makeFixture = division.entryType === 'teams' ? makeTeamFixture : makeSinglesFixture;
  const reservedCount = reservedByeCountFor(entrantIds.length);
  // rounds[0] has real entrants (nulls = ordinary byes, RESERVED_SLOT =
  // reserved late-entrant byes - see MAX_RESERVED_BYE_COUNT); later rounds
  // are just counts.
  const bracketRounds = buildBracketRounds(entrantIds, { reservedCount });

  const fixturesByRound = bracketRounds.map((pairs, roundIndex) =>
    pairs.map(() => makeFixture({ league, division, round: roundIndex + 1 }))
  );

  // Link each fixture to the one its winner advances to. When a round has
  // an odd number of boxes, its last box (index count-1, always even)
  // maps alone into the next round's last box's 'home' slot - nothing ever
  // maps to that box's 'away' slot, so it's marked byeSlot: 'away' below
  // and resolves itself automatically the moment its one real feeder
  // concludes (see propagateWinner).
  for (let round = 0; round < fixturesByRound.length - 1; round++) {
    const thisRound = fixturesByRound[round];
    const nextRound = fixturesByRound[round + 1];
    thisRound.forEach((fixture, i) => {
      const next = nextRound[Math.floor(i / 2)];
      fixture.nextFixtureId = next.id;
      fixture.nextFixtureSlot = i % 2 === 0 ? 'home' : 'away';
    });
    if (thisRound.length % 2 === 1) {
      nextRound[nextRound.length - 1].byeSlot = 'away';
    }
  }

  // Seed round 1 with the real entrants (marking its own bye box, if any -
  // same byeSlot field every later round uses, so propagateWinner only
  // needs one code path regardless of which round a bye falls in). A
  // RESERVED_SLOT second slot marks a box as a reserved late-entrant bye
  // (see MAX_RESERVED_BYE_COUNT) rather than an ordinary one - same shape,
  // but left unresolved below instead of auto-advancing immediately.
  bracketRounds[0].forEach(([a, b], i) => {
    const fixture = fixturesByRound[0][i];
    const isReserved = b === RESERVED_SLOT;
    const awayValue = isReserved ? null : b;
    if (b === null || isReserved) fixture.byeSlot = 'away';
    if (isReserved) fixture.reserved = true;
    if (division.entryType === 'teams') {
      fixture.homeTeamId = a;
      fixture.awayTeamId = awayValue;
    } else {
      fixture.homePlayerId = a;
      fixture.awayPlayerId = awayValue;
    }
  });

  const allFixtures = fixturesByRound.flat();
  allFixtures.forEach((f) => db.fixtures.push(f));
  // Resolve any non-reserved byes now that every fixture (and its
  // next-round link) exists - resolveByeIfNeeded itself skips anything
  // still marked reserved.
  fixturesByRound[0].forEach((fixture) => resolveByeIfNeeded(db, division, fixture));
}

// Double-elimination fixture generation. Builds three pieces - a winners
// bracket (identical construction to generateKnockoutFixtures, since
// buildDoubleElimBracket requires a power-of-two entrant count so there are
// never any byes to resolve), a losers bracket that receives each winners
// round's losers via loserNextFixtureId/loserNextFixtureSlot, and a Grand
// Final between the two brackets' champions. A potential bracket-reset
// decider is NOT created here - see checkGrandFinalReset, which creates it
// on demand once the Grand Final result is known.
function generateDoubleElimFixtures({ db, league, division, entrantIds }) {
  const makeFixture = division.entryType === 'teams' ? makeTeamFixture : makeSinglesFixture;
  const reservedCount = reservedByeCountFor(entrantIds.length);
  const { winnersRounds, losersRounds } = buildDoubleElimBracket(entrantIds, { reservedCount });

  // ---- Winners bracket ----
  const wbByRound = winnersRounds.map((pairs, roundIndex) =>
    pairs.map(() => {
      const f = makeFixture({ league, division, round: roundIndex + 1 });
      f.bracketRole = 'winners';
      return f;
    })
  );
  // Same linking as generateKnockoutFixtures - a non-power-of-two field can
  // still give the winners bracket a bye in a round after the first (see
  // buildBracketRounds), so mark byeSlot the same way here too.
  for (let round = 0; round < wbByRound.length - 1; round++) {
    const thisRound = wbByRound[round];
    const nextRound = wbByRound[round + 1];
    thisRound.forEach((fixture, i) => {
      const next = nextRound[Math.floor(i / 2)];
      fixture.nextFixtureId = next.id;
      fixture.nextFixtureSlot = i % 2 === 0 ? 'home' : 'away';
    });
    if (thisRound.length % 2 === 1) {
      nextRound[nextRound.length - 1].byeSlot = 'away';
    }
  }
  // Reserved-slot handling mirrors generateKnockoutFixtures - see its
  // comment above the equivalent block.
  winnersRounds[0].forEach(([a, b], i) => {
    const fixture = wbByRound[0][i];
    const isReserved = b === RESERVED_SLOT;
    const awayValue = isReserved ? null : b;
    if (b === null || isReserved) fixture.byeSlot = 'away';
    if (isReserved) fixture.reserved = true;
    if (division.entryType === 'teams') {
      fixture.homeTeamId = a;
      fixture.awayTeamId = awayValue;
    } else {
      fixture.homePlayerId = a;
      fixture.awayPlayerId = awayValue;
    }
  });

  // ---- Losers bracket ----
  // "LB round" here is numbered separately from winners-bracket rounds - the
  // frontend labels these distinctly (see DivisionDetail.jsx) rather than
  // conflating them with the `round` number, which is only used for the
  // date-spacing logic below.
  const lbByRound = losersRounds.map((round, roundIndex) =>
    Array.from({ length: round.boxCount }, () => {
      const f = makeFixture({ league, division, round: wbByRound.length + roundIndex + 1 });
      f.bracketRole = 'losers';
      return f;
    })
  );
  // A round with an odd real-match count leaves one box with only ever one
  // real feeder (whichever winners-bracket loser or losers-bracket survivor
  // ends up wired to it below) - mark it byeSlot the same way winners-
  // bracket byes are marked, always the round's last box.
  losersRounds.forEach((round, i) => {
    if (round.hasBye) lbByRound[i][lbByRound[i].length - 1].byeSlot = 'away';
  });
  // Link each losers-bracket round's winner forward to the next LB round.
  for (let round = 0; round < lbByRound.length - 1; round++) {
    const current = lbByRound[round];
    const next = lbByRound[round + 1];
    const nextIsMergeRound = losersRounds[round + 1].feedsFromWinnersRound !== null;
    current.forEach((fixture, i) => {
      if (nextIsMergeRound) {
        // 1:1 - this survivor takes the "home" slot of its own next-round
        // fixture; the "away" slot is filled by a fresh winners-bracket
        // loser (wired below).
        fixture.nextFixtureId = next[i].id;
        fixture.nextFixtureSlot = 'home';
      } else {
        // Pure consolidation - pairs of adjacent survivors play each other.
        const target = next[Math.floor(i / 2)];
        fixture.nextFixtureId = target.id;
        fixture.nextFixtureSlot = i % 2 === 0 ? 'home' : 'away';
      }
    });
  }
  // Wire each winners round's losers into their losers-bracket destination.
  losersRounds.forEach((lbRound, lbRoundIndex) => {
    if (lbRound.feedsFromWinnersRound === null) return;
    // A bye box in the source winners round never produces a loser (nobody
    // played), so it's excluded here - only real-match boxes feed the
    // losers bracket.
    const wbSourceFixtures = wbByRound[lbRound.feedsFromWinnersRound].filter((f) => !f.byeSlot);
    const lbDestFixtures = lbByRound[lbRoundIndex];
    wbSourceFixtures.forEach((fixture, i) => {
      let dest, slot;
      if (lbRoundIndex === 0) {
        // Entry round - the very first losers pair straight up against each
        // other, two winners-round losers per losers-bracket match.
        dest = lbDestFixtures[Math.floor(i / 2)];
        slot = i % 2 === 0 ? 'home' : 'away';
      } else if (i < lbRound.crossMatches) {
        // Cross-match portion - fills the "away" slot of an already-wired
        // 1:1 fixture (the "home" slot is an existing LB survivor, wired
        // above).
        dest = lbDestFixtures[i];
        slot = 'away';
      } else {
        // Leftover portion - not enough waiting LB survivors to pair
        // against every new loser, so these extras pair off among
        // themselves in their own boxes (after the cross-match ones).
        const j = i - lbRound.crossMatches;
        dest = lbDestFixtures[lbRound.crossMatches + Math.floor(j / 2)];
        slot = j % 2 === 0 ? 'home' : 'away';
      }
      fixture.loserNextFixtureId = dest.id;
      fixture.loserNextFixtureSlot = slot;
    });
  });

  // ---- Grand Final ----
  // By convention the winners-bracket champion always lands in the "home"
  // slot and the losers-bracket champion in "away" - checkGrandFinalReset
  // relies on this to know which side needs to win twice.
  const wbFinal = wbByRound[wbByRound.length - 1][0];
  const lbFinal = lbByRound[lbByRound.length - 1][0];
  const grandFinal = makeFixture({ league, division, round: wbByRound.length + lbByRound.length + 1 });
  grandFinal.bracketRole = 'grand_final';
  wbFinal.nextFixtureId = grandFinal.id;
  wbFinal.nextFixtureSlot = 'home';
  lbFinal.nextFixtureId = grandFinal.id;
  lbFinal.nextFixtureSlot = 'away';

  const allFixtures = [...wbByRound.flat(), ...lbByRound.flat(), grandFinal];
  allFixtures.forEach((f) => db.fixtures.push(f));
  // Resolve any non-reserved winners-bracket round-1 byes now that every
  // fixture (and its next-round link) exists - mirrors
  // generateKnockoutFixtures. An odd entrant count gives one ordinary bye
  // here; MAX_RESERVED_BYE_COUNT can add several more, deliberately left
  // unresolved (resolveByeIfNeeded skips anything still marked reserved).
  // Every later-round bye (winners or losers bracket) cascade-resolves
  // automatically via propagateWinner/propagateLoser as earlier fixtures
  // complete.
  wbByRound[0].forEach((fixture) => resolveByeIfNeeded(db, division, fixture));
}

// ---- "Adaptive Double Elimination Knockout" (ADEK) ----
// (division.scheduling === ADEK)
//
// Round-at-a-time double elimination. Generation creates ROUND 1 ONLY; every
// later round is computed by appendAdaptiveRoundsIfDue() once the round
// before it has finished, from the results that actually happened. The
// pairing logic itself lives in services/adaptiveDoubleElim.js and is pure -
// no db, no randomness, no clock - so the next round is a deterministic
// function of (entrant order, completed rounds). That is what makes it safe
// to recompute from the fixture table on any request: the same history always
// yields the same round, so a repeated call can never produce a different
// draw.
//
// Fixture shape, and why it deliberately opts out of the placement engine:
//   * bracketRole is 'winners' | 'losers' | 'grand_final', same as every
//     other double-elim format, so champion detection, the public bracket
//     endpoint and the overlay all work unchanged.
//   * nextFixtureId / loserNextFixtureId / resetFixtureId are left null.
//     propagateWinner returns immediately without one, so avoidRematchOn-
//     Placement and avoidRepeatByeOnPlacement never run - correct, because
//     ADEK has already chosen a rematch-free pairing itself and a reactive
//     swap could only undo that.
//   * a bye is stored as its own completed fixture with byeSlot set, so it is
//     visible in the bracket and, more importantly, so the bye is part of the
//     recorded history the next round is computed from.
//   * `round` is a single sequence across both brackets (1, 2, 3...), because
//     unlike a pre-built bracket only one bracket plays in any given round.

function adaptiveEntrantIds(division) {
  if (division.entryType === 'teams') return division.teamIds || [];
  if (division.entryType === 'doubles') return division.pairingIds || [];
  return division.playerIds || [];
}

// Rebuild the completed-round history the pairing engine needs, straight from
// the fixture table. Returns complete:false the moment it hits a round that
// is still being played, which is also the signal "do not append anything".
function adaptiveHistory(division, fixtures) {
  const isTeams = division.entryType === 'teams';
  const HOME = isTeams ? 'homeTeamId' : 'homePlayerId';
  const AWAY = isTeams ? 'awayTeamId' : 'awayPlayerId';
  const WINNER = isTeams ? 'winnerTeamId' : 'winnerPlayerId';
  const byRound = new Map();
  for (const f of fixtures) {
    if (!byRound.has(f.round)) byRound.set(f.round, []);
    byRound.get(f.round).push(f);
  }
  const history = [];
  for (const round of [...byRound.keys()].sort((a, b) => a - b)) {
    const inRound = byRound.get(round);
    if (inRound.some((f) => f.status !== 'completed' || f.closedEarly)) {
      return { history, complete: false };
    }
    const matches = [];
    const byes = [];
    for (const f of inRound) {
      if (f.byeSlot) {
        const who = f[HOME] || f[AWAY];
        if (!who) return { history, complete: false };
        byes.push(who);
      } else {
        if (!f[HOME] || !f[AWAY] || !f[WINNER]) return { history, complete: false };
        matches.push({ a: f[HOME], b: f[AWAY], winner: f[WINNER] });
      }
    }
    const real = inRound.find((f) => !f.byeSlot) || inRound[0];
    history.push({ bracket: real.bracketRole, matches, byes });
  }
  return { history, complete: true };
}

// Build and push the next round. Returns true if anything was added.
function appendAdaptiveRound(db, league, division, fixtures) {
  const { history, complete } = adaptiveHistory(division, fixtures);
  if (!complete) return false;
  let round;
  try {
    round = adaptiveNextRound(adaptiveEntrantIds(division), history);
  } catch (err) {
    // A pairing failure must never take a page down with it. The division
    // simply stops advancing and an admin sees the outstanding round is
    // missing, which is recoverable; a 500 on every poll is not.
    console.error('ADEK: could not compute next round for division', division.id, err);
    return false;
  }
  if (!round || !round.matches.length) return false;

  const roundNo = fixtures.length ? Math.max(...fixtures.map((f) => f.round)) + 1 : 1;
  const isTeams = division.entryType === 'teams';
  const makeFixture = isTeams ? makeTeamFixture : makeSinglesFixture;
  const created = [];

  // The engine names its own rounds, and that name is the authoritative
  // record of whether a match is one of the three where a rematch is
  // permitted (Winners Final / Losers Final / Grand Final). Stamping it on
  // the fixture means the rule is inspectable in the data rather than
  // re-inferred - by the UI, by a report, or by anyone auditing a division.
  for (const [a, b] of round.matches) {
    const f = makeFixture({ league, division, round: roundNo });
    f.bracketRole = round.bracket;
    f.roundLabel = round.label;
    f.roundKind = round.kind;
    if (isTeams) { f.homeTeamId = a; f.awayTeamId = b; } else { f.homePlayerId = a; f.awayPlayerId = b; }
    created.push(f);
  }
  for (const entrantId of round.byes) {
    const f = makeFixture({ league, division, round: roundNo });
    f.bracketRole = round.bracket;
    f.roundLabel = round.label;
    f.roundKind = round.kind;
    f.byeSlot = 'away';
    f.status = 'completed';
    if (isTeams) { f.homeTeamId = entrantId; f.winnerTeamId = entrantId; } else { f.homePlayerId = entrantId; f.winnerPlayerId = entrantId; }
    created.push(f);
  }

  // Dates: carry the previous round's date forward by the division's gap.
  // assignScheduledDates only ever runs at generation time and needs a
  // startDate that isn't persisted, so later rounds date themselves.
  if (division.gapDays && roundNo > 1) {
    const prev = fixtures
      .filter((f) => f.round === roundNo - 1 && f.scheduledDate)
      .map((f) => f.scheduledDate)
      .sort();
    if (prev.length) {
      const d = new Date(`${prev[0]}T00:00:00`);
      d.setDate(d.getDate() + Number(division.gapDays));
      const iso = d.toISOString().slice(0, 10);
      created.forEach((f) => { f.scheduledDate = iso; });
    }
  }

  // Visibility: markAllRoundsVisible is a snapshot taken at generation time,
  // so a round invented later would be invisible to every non-admin - players
  // would never see their own match. Inherit the previous round's visibility,
  // which is the closest thing to the admin's expressed intent.
  if (roundNo === 1 || isRoundVisible(division, roundNo - 1)) {
    if (!Array.isArray(division.visibleRounds)) division.visibleRounds = [];
    if (!division.visibleRounds.includes(roundNo)) {
      division.visibleRounds = [...division.visibleRounds, roundNo].sort((a, b) => a - b);
      syncReleaseStamps(division);
    }
  }

  created.forEach((f) => db.fixtures.push(f));
  return true;
}

// Called at the top of hydrateDivision, which already runs at the end of
// every route that can complete a fixture (plus every plain GET) - the same
// central hook recordChampionIfDivisionComplete uses, and for the same
// reason: there is no single fixture-completion funnel to hook instead.
// Every guard below is cheap and the common case (a round still in play)
// bails on the first scan, so this is a no-op on virtually every request.
function appendAdaptiveRoundsIfDue(db, division) {
  if (!division || division.scheduling !== ADEK) return false;
  if (!division.fixturesGenerated) return false;
  if (division.status === 'completed') return false;
  const fixtures = db.fixtures.filter((f) => f.divisionId === division.id);
  if (fixtures.length === 0) return false;
  if (fixtures.some((f) => f.status !== 'completed')) return false;   // round still being played
  if (fixtures.some((f) => f.closedEarly)) return false;              // division was force-closed
  if (fixtures.some((f) => f.bracketRole === 'grand_final')) return false; // champion decided
  const league = db.leagues.find((l) => l.id === division.leagueId);
  if (!league) return false;
  return appendAdaptiveRound(db, league, division, fixtures);
}

function generateAdaptiveDoubleElimFixtures({ db, league, division, entrantIds }) {
  // Round 1 and nothing else - the rest of the event does not exist yet, and
  // that is the entire point of the format.
  appendAdaptiveRound(db, league, division, []);
  void entrantIds;
}

// ---- "Pre Configured Double Elimination Knockout" fixture generation ----
// (division.scheduling === 'knockout_double_elim_pcdek')
//
// IMPORTANT - read before touching this function or its rematch policy:
// this format was originally specced as a library of 50 hand-authored,
// per-entrant-count (1-50) bracket "templates" that would guarantee - not
// just minimize - that no two players ever meet twice before the Grand
// Final/Grand Final Reset, each one exhaustively validated against every
// possible sequence of winners/losers before being allowed into the
// library. That guarantee is proven mathematically impossible for a fixed
// (non-adaptive) match-routing graph, for essentially every entrant count
// above 2 - re-derived independently for this feature (a clean pigeonhole
// argument: whichever losers-bracket box a winners-bracket dropout is
// routed into, there is always at least one outcome branch where the only
// available same-loss-count opponent there is someone they already beat,
// because the routing has to be fixed in advance while the actual identity
// of who's "safe" to pair them with depends on match results that haven't
// happened yet) - and it matches, exactly, what this project's own prior
// research already found twice on 2026-08-14: the Ally Knockout
// bipartite-matching proof (claude/ally-knockout-2026-08-14.md - "impossible
// to guarantee...for most entrant counts") and the Pre-Configured Knockout
// spreadsheet analysis (claude/pre-configured-knockout-spreadsheet-analysis-2026-08-14.md
// - the industry-standard "Superior seeding" algorithm, the same one used by
// brackets-manager.js and Vertex42's templates, still produced a pre-final
// rematch in 49.55% of 23,500 simulated tournaments). Building 50 templates
// that claim to pass exhaustive zero-violation validation would mean either
// faking that result or silently weakening the rule - neither acceptable.
//
// So this format is real, but scoped honestly: "pre configured" means each
// entrant count's bracket SHAPE (round/box counts, bye placement, losers-
// bracket merge structure) is a fully deterministic structural template -
// see pcdekTemplateSummary() below, and buildDoubleElimBracket() in
// services/bracket.js which actually derives it - rather than a bracket
// dynamically invented ad hoc. It is not a hand-authored, independently
// "validated" template per player count; it's the same deterministic
// derivation every double-elim format here already uses, exposed as its
// own inspectable template. On top of that shape, this uses the single
// most effective losers-bracket wiring technique already proven in this
// codebase - outside-in "mirrored" topology (mirrors structurally-close
// dropouts to opposite ends of the next round instead of pairing
// neighbours) - plus the full reactive rematch/bye-fairness safety net
// every double-elim format here shares (avoidRematchOnPlacement's multi-hop chain search,
// avoidRepeatByeOnPlacement), which applies automatically to any fixture
// with bracketRole 'winners'/'losers' via propagateWinner/propagateLoser,
// regardless of scheduling type - nothing PCDEK-specific needed there.
// rematchPolicy for this format is GRAND_FINAL_ONLY-*preferred*: the
// generator and the runtime placement engine both actively work to
// avoid every rematch before the Grand Final/Grand Final Reset, and in
// practice succeed far more often than not (see the offline stress-test
// numbers in claude/pcdek-format-2026-08-15.md), but - like every other
// double-elim format in this codebase - cannot guarantee it in every
// branch. Do not present this format to users as a hard guarantee.
//
// Otherwise identical to generateDoubleElimFixtures in every other respect
// (reserved-bye handling, Grand Final wiring, no power-of-two padding).
// Late-entrant mid-tournament bracket rebuild is NOT supported for this
// format - it remains exclusive to 'knockout_double_elim'. That feature is
// unrelated to bracket topology/rematch-avoidance and duplicating its
// ~300 lines of reroster/rebuild logic was out of scope for this change.
function generatePCDEKFixtures({ db, league, division, entrantIds }) {
  const makeFixture = division.entryType === 'teams' ? makeTeamFixture : makeSinglesFixture;
  const reservedCount = reservedByeCountFor(entrantIds.length);
  const { winnersRounds, losersRounds } = buildDoubleElimBracket(entrantIds, { reservedCount });

  // ---- Winners bracket ---- (identical to generateDoubleElimFixtures)
  const wbByRound = winnersRounds.map((pairs, roundIndex) =>
    pairs.map(() => {
      const f = makeFixture({ league, division, round: roundIndex + 1 });
      f.bracketRole = 'winners';
      return f;
    })
  );
  for (let round = 0; round < wbByRound.length - 1; round++) {
    const thisRound = wbByRound[round];
    const nextRound = wbByRound[round + 1];
    thisRound.forEach((fixture, i) => {
      const next = nextRound[Math.floor(i / 2)];
      fixture.nextFixtureId = next.id;
      fixture.nextFixtureSlot = i % 2 === 0 ? 'home' : 'away';
    });
    if (thisRound.length % 2 === 1) {
      nextRound[nextRound.length - 1].byeSlot = 'away';
    }
  }
  winnersRounds[0].forEach(([a, b], i) => {
    const fixture = wbByRound[0][i];
    const isReserved = b === RESERVED_SLOT;
    const awayValue = isReserved ? null : b;
    if (b === null || isReserved) fixture.byeSlot = 'away';
    if (isReserved) fixture.reserved = true;
    if (division.entryType === 'teams') {
      fixture.homeTeamId = a;
      fixture.awayTeamId = awayValue;
    } else {
      fixture.homePlayerId = a;
      fixture.awayPlayerId = awayValue;
    }
  });

  // ---- Losers bracket ---- (mirrored topology - see the comment above
  // this function for why outside-in mirroring beats sequential/adjacent
  // pairing)
  const lbByRound = losersRounds.map((round, roundIndex) =>
    Array.from({ length: round.boxCount }, () => {
      const f = makeFixture({ league, division, round: wbByRound.length + roundIndex + 1 });
      f.bracketRole = 'losers';
      return f;
    })
  );
  losersRounds.forEach((round, i) => {
    if (round.hasBye) lbByRound[i][lbByRound[i].length - 1].byeSlot = 'away';
  });
  for (let round = 0; round < lbByRound.length - 1; round++) {
    const current = lbByRound[round];
    const next = lbByRound[round + 1];
    const nextIsMergeRound = losersRounds[round + 1].feedsFromWinnersRound !== null;
    if (nextIsMergeRound) {
      current.forEach((fixture, i) => {
        fixture.nextFixtureId = next[i].id;
        fixture.nextFixtureSlot = 'home';
      });
    } else {
      const n = current.length;
      const pairCount = Math.floor(n / 2);
      for (let p = 0; p < pairCount; p++) {
        const home = current[p];
        const away = current[n - 1 - p];
        const target = next[p];
        home.nextFixtureId = target.id;
        home.nextFixtureSlot = 'home';
        away.nextFixtureId = target.id;
        away.nextFixtureSlot = 'away';
      }
      if (n % 2 === 1) {
        const mid = current[pairCount];
        const target = next[pairCount];
        mid.nextFixtureId = target.id;
        mid.nextFixtureSlot = 'home';
      }
    }
  }
  losersRounds.forEach((lbRound, lbRoundIndex) => {
    if (lbRound.feedsFromWinnersRound === null) return;
    const wbSourceFixtures = wbByRound[lbRound.feedsFromWinnersRound].filter((f) => !f.byeSlot);
    const lbDestFixtures = lbByRound[lbRoundIndex];
    const n = wbSourceFixtures.length;

    if (lbRoundIndex === 0) {
      const pairCount = Math.floor(n / 2);
      for (let p = 0; p < pairCount; p++) {
        const home = wbSourceFixtures[p];
        const away = wbSourceFixtures[n - 1 - p];
        const dest = lbDestFixtures[p];
        home.loserNextFixtureId = dest.id;
        home.loserNextFixtureSlot = 'home';
        away.loserNextFixtureId = dest.id;
        away.loserNextFixtureSlot = 'away';
      }
      if (n % 2 === 1) {
        const mid = wbSourceFixtures[pairCount];
        const dest = lbDestFixtures[pairCount];
        mid.loserNextFixtureId = dest.id;
        mid.loserNextFixtureSlot = 'home';
      }
    } else {
      const crossN = lbRound.crossMatches;
      for (let i = 0; i < crossN; i++) {
        const fixture = wbSourceFixtures[i];
        const dest = lbDestFixtures[crossN - 1 - i];
        fixture.loserNextFixtureId = dest.id;
        fixture.loserNextFixtureSlot = 'away';
      }
      const leftoverCount = n - crossN;
      const leftoverPairCount = Math.floor(leftoverCount / 2);
      for (let p = 0; p < leftoverPairCount; p++) {
        const home = wbSourceFixtures[crossN + p];
        const away = wbSourceFixtures[crossN + leftoverCount - 1 - p];
        const dest = lbDestFixtures[crossN + p];
        home.loserNextFixtureId = dest.id;
        home.loserNextFixtureSlot = 'home';
        away.loserNextFixtureId = dest.id;
        away.loserNextFixtureSlot = 'away';
      }
      if (leftoverCount % 2 === 1) {
        const mid = wbSourceFixtures[crossN + leftoverPairCount];
        const dest = lbDestFixtures[crossN + leftoverPairCount];
        mid.loserNextFixtureId = dest.id;
        mid.loserNextFixtureSlot = 'home';
      }
    }
  });

  // ---- Grand Final ---- (identical to generateDoubleElimFixtures)
  const wbFinal = wbByRound[wbByRound.length - 1][0];
  const lbFinal = lbByRound[lbByRound.length - 1][0];
  const grandFinal = makeFixture({ league, division, round: wbByRound.length + lbByRound.length + 1 });
  grandFinal.bracketRole = 'grand_final';
  wbFinal.nextFixtureId = grandFinal.id;
  wbFinal.nextFixtureSlot = 'home';
  lbFinal.nextFixtureId = grandFinal.id;
  lbFinal.nextFixtureSlot = 'away';

  const allFixtures = [...wbByRound.flat(), ...lbByRound.flat(), grandFinal];
  allFixtures.forEach((f) => db.fixtures.push(f));
  wbByRound[0].forEach((fixture) => resolveByeIfNeeded(db, division, fixture));
}

// Read-only structural summary of the PCDEK bracket "template" for a given
// player count (1-50), computed on demand from buildDoubleElimBracket
// rather than looked up from any hand-authored per-count table - see the
// big comment above generatePCDEKFixtures for why there's no such table.
// Used by GET /api/game-formats/pcdek/:playerCount so the client can show
// "what the bracket for N players looks like" (round counts, bye count,
// estimated games) before any division/entrants exist, without pretending
// each count has its own independently-validated design. playerCount === 1
// and 2 are handled as explicit special cases (see section 22 of the brief
// this format was built from) rather than forced through
// buildDoubleElimBracket, which requires 4+ entrants: 1 player is already
// champion with zero matches; 2 players need exactly one match, with no
// meaningful losers-bracket game to invent just to look like a "real" DE
// bracket; 3 players is the smallest count buildDoubleElimBracket doesn't
// support either, so it gets the same minimum-real-games treatment by hand
// (2 winners-bracket rounds feeding a 1-box losers bracket).
function pcdekTemplateSummary(playerCount) {
  const n = Math.max(1, Math.min(50, Math.round(Number(playerCount) || 0)));
  const templateId = `PCDEK-${String(n).padStart(2, '0')}`;
  const base = {
    templateId,
    formatId: 'knockout_double_elim_pcdek',
    formatName: 'Pre Configured Double Elimination Knockout',
    playerCount: n,
    rematchPolicy: 'GRAND_FINAL_ONLY_PREFERRED',
  };
  if (n === 1) {
    return { ...base, winnersBracketRounds: 0, losersBracketRounds: 0, estimatedGames: 0, note: 'A single player is champion immediately - no matches required.' };
  }
  if (n === 2) {
    return { ...base, winnersBracketRounds: 1, losersBracketRounds: 0, estimatedGames: 1, note: 'One match decides the champion outright - no losers-bracket game is meaningful with only 2 players.' };
  }
  if (n === 3) {
    return {
      ...base,
      winnersBracketRounds: 2,
      losersBracketRounds: 1,
      estimatedGames: 4,
      note: 'Smallest count with a genuine winners/losers-bracket split; below buildDoubleElimBracket\'s 4-entrant minimum so this shape is fixed by hand.',
    };
  }
  const reservedCount = reservedByeCountFor(n);
  const entrantIds = Array.from({ length: n }, (_, i) => `SEED-${String(i + 1).padStart(2, '0')}`);
  const { winnersRounds, losersRounds } = buildDoubleElimBracket(entrantIds, { reservedCount });
  const byeCount =
    winnersRounds.reduce((sum, round) => sum + round.filter(([, b]) => b === null || b === RESERVED_SLOT).length, 0) +
    losersRounds.filter((r) => r.hasBye).length;
  return {
    ...base,
    winnersBracketRounds: winnersRounds.length,
    losersBracketRounds: losersRounds.length,
    byeCount,
    estimatedGames: 2 * n - 2,
    note: 'Bracket shape (rounds/bye placement) is deterministically derived from player count, not independently hand-authored - see generatePCDEKFixtures\'s doc comment.',
  };
}

// ---- Late entry: unlock the roster and rebuild the bracket ----
//
// Alternative to the reserved-bye-slot approach above (currently switched
// off - see MAX_RESERVED_BYE_COUNT) for a double-elimination knockout
// division: rather than pre-committing speculative empty slots at
// generation time, add the late entrant(s) to the roster for real and
// rebuild exactly as much of the bracket as their arrival actually changes.
// Usable up through the point where round 1 of the winners bracket has
// results on it but nothing past round 1 does (see
// isDivisionBracketReadyForLateEntrantRebuild) - round 1's *composition*
// (who plays whom) never changes for a box that's kept as-is, so any result
// already recorded there is safe to keep and simply replay forward onto the
// freshly rebuilt round 2+/losers-bracket tree (see the replay step at the
// end of this route). Round 2 onward has no such guarantee - which players
// even reach round 2 depends on round-1 boxes a late entrant can reshape -
// so the moment anything past round 1 has a real result, this refuses:
// there'd be no way to regenerate that part of the bracket without a real
// chance of silently discarding it.
//
// Round 1 is handled by hand (never by re-running buildDoubleElimBracket)
// because that function picks its round-1 bye at random on every call when
// the entrant count is odd - calling it again here could reassign the bye
// to a completely different, already-paired entrant instead of the one
// player actually left over. Reconciliation instead: keep every existing
// round-1 real match exactly as it is (result and all); if a round-1 bye
// currently exists, its holder plus the arriving player(s) form a "pending
// pool" (bye-holder first, then new arrivals in the order they're added);
// pair the pool off two at a time, reusing the existing bye fixture's row
// for the first pair so it converts from an automatic walkover into a real
// match without changing its identity; append any further pairs (and, if
// the pool is odd, one final single-occupant bye box) as brand new round-1
// fixtures. That new-fixtures-appended-after-the-existing-ones ordering is
// the "branch at the bottom" - everything before it is untouched.
//
// Everything from round 2 onward - the rest of the winners bracket, the
// entire losers bracket, and the Grand Final - depends on the *exact*
// number of losers each winners round produces, which a late entrant can
// change in ways that ripple much further than round 1 (see the project
// notes this was modelled against). None of that is allowed to have a real
// result on it yet, so rather than trying to patch it in place, it's
// archived wholesale and rebuilt fresh from the finished round-1 shape,
// reusing the same linking logic generateDoubleElimFixtures uses - and then
// any round-1 results are replayed onto it.
function isDivisionBracketReadyForLateEntrantRebuild(db, division) {
  const fixtures = db.fixtures.filter((f) => f.divisionId === division.id);
  if (fixtures.length === 0) return false;
  // A fixture can legitimately already be `completed` here if it's a
  // structural bye (byeSlot set - one side was never populated) - that
  // resolves itself automatically the moment fixtures are generated or
  // reconciled (see resolveByeIfNeeded), and that's exactly the structural
  // state this route exists to unwind, not a real result.
  //
  // Round 1 of the winners bracket is allowed to already carry real
  // results - see the replay step at the end of the late-entrants route
  // below, which re-runs propagateWinner/propagateLoser for every decided
  // round-1 match against the freshly rebuilt round 2+/losers-bracket tree,
  // exactly as if an admin had just clicked "select winner" on each one
  // again. That's safe because a *kept* round-1 box's composition (who
  // plays whom) never changes when the entrant count grows - only what its
  // winner goes on to face next does, and the rebuild below regenerates
  // that next step from scratch anyway.
  //
  // Nothing past round 1 gets the same treatment. Round 2 onward is
  // archived and rebuilt wholesale (see rebuildDoubleElimFromRound1), and
  // *which* players even reach round 2 depends on round-1 boxes whose
  // composition a late entrant can change - so a round 2+ pairing that
  // already produced a real result has no guarantee of recurring in the
  // reshaped bracket. Once anything past round 1 has a recorded winner,
  // this still has to refuse - that's what makes archiving and rebuilding
  // everything past round 1 provably lossless. resetFixtureId can only
  // ever be set after a real Grand Final result (always well past round 1),
  // so its presence is an extra tripwire in case this is ever called
  // somewhere the other checks wouldn't catch.
  return fixtures.every((f) => {
    if (f.byeSlot) return true;
    if (f.round === 1 && f.bracketRole === 'winners') return true;
    return f.frames.length === 0 && f.winnerPlayerId == null && f.status !== 'completed' && !f.resetFixtureId;
  });
}

// Builds winners-bracket rounds 2+, the whole losers bracket, and the Grand
// Final from a already-finished round-1 fixture list, exactly mirroring the
// linking logic in generateDoubleElimFixtures's second half - see that
// function's comments for what each step is doing; this is the same thing,
// just driven from a caller-supplied round 1 instead of building one from
// entrantIds. `wbRound1Fixtures` fixtures are used as-is (not recreated);
// everything this function creates is pushed onto db.fixtures directly.
function rebuildDoubleElimFromRound1({ db, league, division, wbRound1Fixtures }) {
  const makeFixture = makeSinglesFixture; // late-entrant rebuild is singles-only for now (see the route below)
  const reservedCount = reservedByeCountFor(division.playerIds.length);
  const { winnersRounds, losersRounds } = buildDoubleElimBracket(division.playerIds, { reservedCount });

  if (winnersRounds[0].length !== wbRound1Fixtures.length) {
    // Defensive only - the route below constructs wbRound1Fixtures so its
    // length always matches ceil(newEntrantCount / 2), which is exactly
    // what buildDoubleElimBracket computes for round 1 too.
    throw new ApiError(500, 'Internal error: reconciled round 1 does not match the expected bracket shape for this entrant count');
  }

  // ---- Winners bracket rounds 2+ ----
  const wbByRound = [wbRound1Fixtures];
  for (let r = 1; r < winnersRounds.length; r++) {
    wbByRound.push(
      winnersRounds[r].map(() => {
        const f = makeFixture({ league, division, round: r + 1 });
        f.bracketRole = 'winners';
        return f;
      })
    );
  }
  for (let round = 0; round < wbByRound.length - 1; round++) {
    const thisRound = wbByRound[round];
    const nextRound = wbByRound[round + 1];
    thisRound.forEach((fixture, i) => {
      const next = nextRound[Math.floor(i / 2)];
      fixture.nextFixtureId = next.id;
      fixture.nextFixtureSlot = i % 2 === 0 ? 'home' : 'away';
    });
    if (thisRound.length % 2 === 1) {
      nextRound[nextRound.length - 1].byeSlot = 'away';
    }
  }

  // ---- Losers bracket ----
  const lbByRound = losersRounds.map((round, roundIndex) =>
    Array.from({ length: round.boxCount }, () => {
      const f = makeFixture({ league, division, round: wbByRound.length + roundIndex + 1 });
      f.bracketRole = 'losers';
      return f;
    })
  );
  losersRounds.forEach((round, i) => {
    if (round.hasBye) lbByRound[i][lbByRound[i].length - 1].byeSlot = 'away';
  });
  for (let round = 0; round < lbByRound.length - 1; round++) {
    const current = lbByRound[round];
    const next = lbByRound[round + 1];
    const nextIsMergeRound = losersRounds[round + 1].feedsFromWinnersRound !== null;
    current.forEach((fixture, i) => {
      if (nextIsMergeRound) {
        fixture.nextFixtureId = next[i].id;
        fixture.nextFixtureSlot = 'home';
      } else {
        const target = next[Math.floor(i / 2)];
        fixture.nextFixtureId = target.id;
        fixture.nextFixtureSlot = i % 2 === 0 ? 'home' : 'away';
      }
    });
  }
  losersRounds.forEach((lbRound, lbRoundIndex) => {
    if (lbRound.feedsFromWinnersRound === null) return;
    const wbSourceFixtures = wbByRound[lbRound.feedsFromWinnersRound].filter((f) => !f.byeSlot);
    const lbDestFixtures = lbByRound[lbRoundIndex];
    wbSourceFixtures.forEach((fixture, i) => {
      let dest, slot;
      if (lbRoundIndex === 0) {
        dest = lbDestFixtures[Math.floor(i / 2)];
        slot = i % 2 === 0 ? 'home' : 'away';
      } else if (i < lbRound.crossMatches) {
        dest = lbDestFixtures[i];
        slot = 'away';
      } else {
        const j = i - lbRound.crossMatches;
        dest = lbDestFixtures[lbRound.crossMatches + Math.floor(j / 2)];
        slot = j % 2 === 0 ? 'home' : 'away';
      }
      fixture.loserNextFixtureId = dest.id;
      fixture.loserNextFixtureSlot = slot;
    });
  });

  // ---- Grand Final ----
  const wbFinal = wbByRound[wbByRound.length - 1][0];
  const lbFinal = lbByRound[lbByRound.length - 1][0];
  const grandFinal = makeFixture({ league, division, round: wbByRound.length + lbByRound.length + 1 });
  grandFinal.bracketRole = 'grand_final';
  wbFinal.nextFixtureId = grandFinal.id;
  wbFinal.nextFixtureSlot = 'home';
  lbFinal.nextFixtureId = grandFinal.id;
  lbFinal.nextFixtureSlot = 'away';

  const newFixtures = [...wbByRound.slice(1).flat(), ...lbByRound.flat(), grandFinal];
  newFixtures.forEach((f) => db.fixtures.push(f));
}

// Admin-only: adds one or more registered players to an already-generated
// double-elimination singles division and rebuilds the bracket around them,
// in place of turning them away or relying on a reserved slot. Only allowed
// while isDivisionBracketReadyForLateEntrantRebuild holds - see that
// function and the design note above rebuildDoubleElimFromRound1 for why.
// Every fixture this replaces is archived (db.archivedFixtures), never
// deleted outright.
app.post('/api/divisions/:id/late-entrants', requireAnyAdmin, asyncRoute((req, res) => {
  const { playerIds } = req.body || {};
  if (!Array.isArray(playerIds) || playerIds.length === 0) {
    throw new ApiError(400, 'playerIds (a non-empty array) is required');
  }
  if (new Set(playerIds).size !== playerIds.length) {
    throw new ApiError(400, 'The same player was listed more than once');
  }

  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  assertLeagueAccess(req, league);

  if (division.scheduling !== 'knockout_double_elim') {
    // Pre Configured Double Elimination Knockout (knockout_double_elim_pcdek)
    // and Adaptive Double Elimination Knockout (ADEK) deliberately aren't
    // supported here yet - the rebuild below (rebuildDoubleElimFromRound1)
    // is written directly against this format's own bracket-shape
    // assumptions; extending it to the others too is a real follow-up task,
    // not something safe to silently alias.
    throw new ApiError(400, 'Adding a late entrant and rebuilding the bracket is currently only available for double-elimination knockout divisions');
  }
  if (division.entryType !== 'singles') {
    throw new ApiError(400, 'Adding a late entrant and rebuilding the bracket is currently only available for singles divisions');
  }
  if (!division.fixturesGenerated) {
    throw new ApiError(400, 'Generate fixtures for this division first');
  }
  if (!isDivisionBracketReadyForLateEntrantRebuild(db, division)) {
    throw new ApiError(
      400,
      'This can only rebuild the bracket while round 1 is the furthest point any result has reached - once round 2 or the losers bracket has a recorded result, the bracket shape beyond round 1 can no longer be safely regenerated. Use Quick Add / a reserved slot instead, if one is open.'
    );
  }

  const newPlayers = playerIds.map((id) => {
    const player = registeredPlayers(db).find((p) => p.id === id);
    if (!player) throw new ApiError(400, `Player ${id} is not a registered, active user`);
    if (division.playerIds.includes(id)) throw new ApiError(400, `${player.name} is already in this division`);
    assertPaymentCleared(db, division, id);
    return player;
  });

  newPlayers.forEach((p) => division.playerIds.push(p.id));

  // ---- Reconcile round 1 (see the design note above) ----
  const existingR1 = db.fixtures.filter((f) => f.divisionId === division.id && f.round === 1 && f.bracketRole === 'winners');
  if (existingR1.some((f) => f.reserved)) {
    throw new ApiError(400, 'This division has an open reserved slot - close late entry (or have it claimed) before using this instead');
  }
  const byeBox = existingR1.find((f) => f.byeSlot === 'away') || null;
  if (byeBox && byeBox.frames.length > 0) {
    // Shouldn't be reachable in normal use (a walkover never gets scored),
    // but if it somehow happened, recycling this box below would silently
    // throw those frames away - refuse instead of guessing.
    throw new ApiError(500, 'Internal error: this division\'s round-1 bye box has frames recorded on it, which should never happen - contact support before retrying');
  }
  const realBoxesInOrder = existingR1.filter((f) => f !== byeBox);

  const pendingPool = [...(byeBox ? [byeBox.homePlayerId] : []), ...newPlayers.map((p) => p.id)];
  const wbRound1Fixtures = [...realBoxesInOrder];
  let i = 0;
  if (byeBox) {
    // byeBox was auto-resolved as a walkover the moment it was created (see
    // resolveByeIfNeeded) - status 'completed', a winner already recorded,
    // and that win already propagated forward. All of that is about to be
    // undone: it's becoming a genuine, unplayed two-sided match, so it has
    // to go back to looking like one - otherwise it reads as "already
    // played" and nothing (this route's own propagation below, or anyone
    // just browsing the bracket) will know to treat it as live again.
    byeBox.awayPlayerId = pendingPool[1];
    byeBox.byeSlot = null;
    byeBox.status = 'scheduled';
    byeBox.winnerPlayerId = null;
    byeBox.frames = [];
    byeBox.homeFrameScore = 0;
    byeBox.awayFrameScore = 0;
    wbRound1Fixtures.push(byeBox);
    i = 2;
  }
  for (; i < pendingPool.length; i += 2) {
    const f = makeSinglesFixture({ league, division, round: 1 });
    f.bracketRole = 'winners';
    f.homePlayerId = pendingPool[i];
    if (pendingPool[i + 1] !== undefined) {
      f.awayPlayerId = pendingPool[i + 1];
    } else {
      f.byeSlot = 'away';
    }
    db.fixtures.push(f);
    wbRound1Fixtures.push(f);
  }

  // ---- Archive everything downstream of round 1, then rebuild it fresh ----
  const keepIds = new Set(wbRound1Fixtures.map((f) => f.id));
  const toArchive = db.fixtures.filter((f) => f.divisionId === division.id && !keepIds.has(f.id));
  const archivedReason = `Bracket rebuilt to add late entrant(s): ${newPlayers.map((p) => p.name).join(', ')}`;
  toArchive.forEach((f) => {
    db.archivedFixtures.push({ ...f, archivedAt: new Date().toISOString(), archivedReason });
  });
  const archiveIds = new Set(toArchive.map((f) => f.id));
  db.fixtures = db.fixtures.filter((f) => !archiveIds.has(f.id));

  rebuildDoubleElimFromRound1({ db, league, division, wbRound1Fixtures });

  // Resolve any round-1 bye now that its downstream chain exists again -
  // mirrors the equivalent step at the end of generateDoubleElimFixtures.
  wbRound1Fixtures.filter((f) => f.byeSlot === 'away').forEach((f) => resolveByeIfNeeded(db, division, f));

  // ---- Replay any already-decided round-1 results onto the rebuilt tree ----
  // realBoxesInOrder are the round-1 boxes that existed before this request
  // and were kept exactly as they were (see the design note above) - any of
  // them may already be completed with a real winner (recorded via score
  // entry, or via the "select winner directly" admin override). Their
  // composition hasn't changed, but rebuildDoubleElimFromRound1 just gave
  // them a brand new, blank downstream to feed into - so push each result
  // forward again, exactly as if an admin had just clicked "select winner"
  // on it a second time against the new tree. propagateWinner/
  // propagateLoser handle everything from here, including cascading through
  // any newly-created structural byes further down (see resolveByeIfNeeded
  // calls inside them).
  const decidedRound1Boxes = realBoxesInOrder.filter((f) => f.status === 'completed' && f.winnerPlayerId);
  decidedRound1Boxes.forEach((f) => {
    const loserId = f.winnerPlayerId === f.homePlayerId ? f.awayPlayerId : f.homePlayerId;
    propagateWinner(db, division, f, f.winnerPlayerId);
    propagateLoser(db, division, f, loserId);
  });

  if (league && league.payment && league.payment.required) {
    newPlayers.forEach((p) => {
      const existing = db.leaguePayments.find((pay) => pay.leagueId === league.id && pay.playerId === p.id);
      if (!existing) {
        db.leaguePayments.push({
          id: uuid(),
          leagueId: league.id,
          playerId: p.id,
          status: 'unpaid',
          amount: league.payment.amount,
          currency: league.payment.currency,
          confirmedBy: null,
          confirmedAt: null,
          notes: '',
        });
      }
    });
  }

  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'division.add_late_entrants_rebuild_bracket',
    targetType: 'division',
    targetId: division.id,
    details: `${archivedReason} in "${division.name}" - archived ${toArchive.length} fixture(s), rebuilt the bracket around ${division.playerIds.length} total entrants, and replayed ${decidedRound1Boxes.length} already-decided round-1 result(s) onto it`,
  });

  writeDb(db);
  res.status(201).json({
    division: hydrateDivision(db, division),
    archivedFixtureCount: toArchive.length,
    replayedResultCount: decidedRound1Boxes.length,
    addedPlayers: newPlayers.map((p) => ({ id: p.id, name: p.name })),
  });
}));

// Assigns a `scheduledDate` (YYYY-MM-DD) to every fixture in a division,
// spacing rounds `gapDays` apart starting at `startDate` - this is what the
// season wizard's "gap between games" step controls. Not used for knockout
// divisions with byes in a way that's aware of walkover timing; it just
// spaces round N at startDate + (N-1)*gapDays, which is the right behaviour
// for round robin (every division the wizard creates) and a reasonable
// default for knockout too.
function assignScheduledDates(db, division, startDate, gapDays) {
  if (!startDate || !gapDays) return;
  const base = new Date(`${startDate}T00:00:00`);
  const fixtures = db.fixtures.filter((f) => f.divisionId === division.id);
  for (const fixture of fixtures) {
    const date = new Date(base);
    date.setDate(date.getDate() + (fixture.round - 1) * Number(gapDays));
    fixture.scheduledDate = date.toISOString().slice(0, 10);
  }
}

// Multi-stage competitions: rather than one Division trying to model "groups
// then a knockout" internally, a group stage is just ordinary round-robin
// Divisions and the knockout stage is another ordinary Division - this
// endpoint is the one new piece, letting an admin auto-populate a
// not-yet-generated division's roster from the top N finishers of one or
// more other divisions' standings, instead of adding entrants one at a
// time. Every other route (generate-fixtures, scoring, standings) works
// completely unchanged on the resulting division - it's just a division
// whose roster happens to have been filled by group results instead of by
// hand.
app.post('/api/divisions/:id/seed-from-groups', requireAnyAdmin, asyncRoute((req, res) => {
  const { sources } = req.body || {};
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  assertLeagueAccess(req, league);
  if (division.fixturesGenerated) {
    throw new ApiError(400, 'Cannot seed entrants after fixtures have been generated for this division');
  }
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new ApiError(400, 'sources must be a non-empty array of { divisionId, count }');
  }

  const entrantList = division.entryType === 'teams'
    ? division.teamIds
    : division.entryType === 'doubles'
      ? division.pairingIds
      : division.playerIds;

  const seedSummary = [];
  for (const source of sources) {
    const { divisionId, count } = source || {};
    if (!divisionId || !Number.isInteger(Number(count)) || Number(count) < 1) {
      throw new ApiError(400, 'Each source needs a divisionId and a positive whole-number count');
    }
    const sourceDivision = db.divisions.find((d) => d.id === divisionId);
    if (!sourceDivision) throw new ApiError(404, `Source division ${divisionId} not found`);
    if (sourceDivision.id === division.id) throw new ApiError(400, 'A division cannot be seeded from itself');
    if (sourceDivision.entryType !== division.entryType) {
      throw new ApiError(
        400,
        `Source division "${sourceDivision.name}" is a ${sourceDivision.entryType} division - can't seed a ${division.entryType} division from it`
      );
    }

    // Reuses the exact same standings computation every division page
    // already shows, so "top N" here always matches what the admin sees on
    // the group's own standings table.
    const hydratedSource = hydrateDivision(db, sourceDivision);
    const idField = division.entryType === 'teams' ? 'teamId' : 'playerId';
    const rankedIds = hydratedSource.standings.map((row) => row[idField]);
    const take = rankedIds.slice(0, Number(count));

    let added = 0;
    for (const entrantId of take) {
      if (!entrantList.includes(entrantId)) {
        entrantList.push(entrantId);
        added += 1;
      }
    }
    seedSummary.push({
      divisionId: sourceDivision.id,
      divisionName: sourceDivision.name,
      requested: Number(count),
      available: rankedIds.length,
      added,
    });
  }

  writeDb(db);
  res.status(201).json({ ...hydrateDivision(db, division), seedSummary });
}));

function markAllRoundsVisible(db, division) {
  const rounds = new Set(db.fixtures.filter((f) => f.divisionId === division.id).map((f) => f.round));
  division.visibleRounds = Array.from(rounds).sort((a, b) => a - b);
  syncReleaseStamps(division);
}

app.post('/api/divisions/:id/generate-fixtures', asyncRoute((req, res) => {
  const { startDate, gapDays, visibleByDefault } = req.body || {};
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  if (KILLER_TYPES.includes(division.scheduling)) {
    throw new ApiError(400, 'Killer Classic and Cards Killer divisions don\'t generate fixtures - use POST /api/divisions/:id/killer/start instead');
  }
  if (division.fixturesGenerated) {
    throw new ApiError(400, 'Fixtures have already been generated for this division');
  }

  const entrantIds = division.entryType === 'teams'
    ? division.teamIds
    : division.entryType === 'doubles'
      ? division.pairingIds
      : division.playerIds;
  const entrantLabel = division.entryType === 'teams' ? 'teams' : division.entryType === 'doubles' ? 'pairings' : 'players';
  if (entrantIds.length < 2) {
    throw new ApiError(400, `A division needs at least 2 ${entrantLabel} before fixtures can be generated`);
  }
  if (division.scheduling === FREE_PLAY && entrantIds.length !== 2) {
    throw new ApiError(400, `Free Play is a 2-player match - this division has ${entrantIds.length}.`);
  }
  if (division.entryType === 'doubles') {
    const incomplete = db.pairings.filter(
      (p) => division.pairingIds.includes(p.id) && p.playerIds.length !== division.pairingSize
    );
    if (incomplete.length > 0) {
      throw new ApiError(
        400,
        `Every pairing needs exactly ${division.pairingSize} player(s) before fixtures can be generated - ` +
          `incomplete: ${incomplete.map((p) => p.name).join(', ')}`
      );
    }
  }

  if (division.scheduling === 'knockout_single_elim') {
    generateKnockoutFixtures({ db, league, division, entrantIds });
  } else if (division.scheduling === 'knockout_double_elim') {
    if (entrantIds.length < 4) {
      throw new ApiError(
        400,
        `Double elimination needs at least 4 ${entrantLabel} - you have ${entrantIds.length}.`
      );
    }
    generateDoubleElimFixtures({ db, league, division, entrantIds });
  } else if (division.scheduling === 'knockout_double_elim_pcdek') {
    if (entrantIds.length < 4) {
      throw new ApiError(
        400,
        `Pre Configured Double Elimination Knockout needs at least 4 ${entrantLabel} - you have ${entrantIds.length}.`
      );
    }
    generatePCDEKFixtures({ db, league, division, entrantIds });
  } else if (division.scheduling === ADEK) {
    if (entrantIds.length < 2) {
      throw new ApiError(
        400,
        `Adaptive Double Elimination Knockout needs at least 2 ${entrantLabel} - you have ${entrantIds.length}.`
      );
    }
    generateAdaptiveDoubleElimFixtures({ db, league, division, entrantIds });
  } else {
    generateRoundRobinFixtures({ db, league, division, entrantIds });
  }

  if (startDate && gapDays) {
    division.gapDays = Number(gapDays);
    assignScheduledDates(db, division, startDate, gapDays);
  }

  if (visibleByDefault) markAllRoundsVisible(db, division);
  division.fixturesGenerated = true;
  writeDb(db);
  res.status(201).json(hydrateDivision(db, division));
}));

// Powers the admin "Manage Fixtures" page: release (or re-hide) one round of
// a division's fixtures to/from players. Deliberately per-round rather than
// an all-or-nothing flag, since the whole point is a week-by-week reveal
// (release Round 1, then Round 2 the following week, and so on) rather than
// publishing the whole season's fixtures up front - see isRoundVisible above
// for what this actually gates.
app.post('/api/divisions/:id/rounds/:round/visibility', requireAnyAdmin, asyncRoute((req, res) => {
  const { visible } = req.body || {};
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  assertLeagueAccess(req, league);
  const round = Number(req.params.round);
  if (!Number.isInteger(round)) throw new ApiError(400, 'round must be a whole number');
  const roundExists = db.fixtures.some((f) => f.divisionId === division.id && f.round === round);
  if (!roundExists) throw new ApiError(404, 'No fixtures found for this round in this division');

  if (!Array.isArray(division.visibleRounds)) division.visibleRounds = [];
  if (visible) {
    if (!division.visibleRounds.includes(round)) division.visibleRounds.push(round);
  } else {
    division.visibleRounds = division.visibleRounds.filter((r) => r !== round);
  }
  syncReleaseStamps(division);
  recordAudit(db, {
    actor: req.adminSession.label,
    action: visible ? 'division.round_release' : 'division.round_hide',
    targetType: 'division',
    targetId: division.id,
    details: `Round ${round} ${visible ? 'released to players' : 'hidden from players'} (${division.name})`,
  });
  writeDb(db);
  res.json(hydrateDivision(db, division));
}));

// Convenience for correcting a division where rounds ended up visible before
// an admin was ready - e.g. legacy data saved before fixtures started
// defaulting to hidden. Resets straight to "nothing released" in one request
// instead of clicking "Hide from Players" round by round.
app.post('/api/divisions/:id/hide-all-rounds', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  assertLeagueAccess(req, league);
  const hadVisibleRounds = Array.isArray(division.visibleRounds) && division.visibleRounds.length > 0;
  division.visibleRounds = [];
  syncReleaseStamps(division);
  if (hadVisibleRounds) {
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'division.hide_all_rounds',
      targetType: 'division',
      targetId: division.id,
      details: `Hid all rounds from players (${division.name})`,
    });
  }
  writeDb(db);
  res.json(hydrateDivision(db, division));
}));

// ---------- Fixtures / frame scoring (singles) ----------

// League Manager contact details for a fixture's league (name + email), used by
// the client's "result disputed" banner so a player knows who to contact.
function leagueManagerContacts(db, fixture) {
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  const league = db.leagues.find((l) => l.id === (fixture.leagueId || division?.leagueId));
  if (!league || !Array.isArray(league.managerUserIds)) return [];
  return league.managerUserIds
    .map((id) => db.users.find((u) => u.id === id))
    .filter((u) => u && u.email)
    .map((u) => ({ name: `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email, email: u.email }));
}

app.get('/api/fixtures/:id', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  const divisionName = division ? division.name : null;
  // A non-admin can't see a fixture in a round that hasn't been released yet
  // - not even by guessing/bookmarking its direct URL - so this reports the
  // same 404 as a genuinely missing fixture rather than a 403 that would
  // confirm one exists.
  if (!req.auth.user.isAdmin && !isRoundVisible(division, fixture.round)) {
    throw new ApiError(404, 'Fixture not found');
  }

  if (division.entryType === 'teams') {
    const withPlayers = (team) => (team ? { ...team, players: db.players.filter((p) => team.playerIds.includes(p.id)) } : null);
    const homeTeam = withPlayers(db.teams.find((t) => t.id === fixture.homeTeamId));
    const awayTeam = withPlayers(db.teams.find((t) => t.id === fixture.awayTeamId));
    const legs = fixture.legs.map((leg) => ({
      ...leg,
      homePlayer: leg.homePlayerId ? db.players.find((p) => p.id === leg.homePlayerId) : null,
      awayPlayer: leg.awayPlayerId ? db.players.find((p) => p.id === leg.awayPlayerId) : null,
    }));
    return res.json({ ...fixture, ...fixtureAccessInfo(db, req.auth.user, fixture), divisionName, leagueManagers: leagueManagerContacts(db, fixture), legs, homeTeam, awayTeam, bothEntrantsKnown: !!(fixture.homeTeamId && fixture.awayTeamId) });
  }

  if (division.entryType === 'doubles') {
    const withPlayers = (pairing) => (pairing ? { ...pairing, players: db.players.filter((p) => pairing.playerIds.includes(p.id)) } : null);
    const homePairing = withPlayers(db.pairings.find((p) => p.id === fixture.homePlayerId));
    const awayPairing = withPlayers(db.pairings.find((p) => p.id === fixture.awayPlayerId));
    return res.json({ ...fixture, ...fixtureAccessInfo(db, req.auth.user, fixture), divisionName, leagueManagers: leagueManagerContacts(db, fixture), homePairing, awayPairing, bothEntrantsKnown: !!(fixture.homePlayerId && fixture.awayPlayerId) });
  }

  const homePlayer = fixture.homePlayerId ? db.players.find((p) => p.id === fixture.homePlayerId) : null;
  const awayPlayer = fixture.awayPlayerId ? db.players.find((p) => p.id === fixture.awayPlayerId) : null;
  res.json({ ...fixture, ...fixtureAccessInfo(db, req.auth.user, fixture), divisionName, leagueManagers: leagueManagerContacts(db, fixture), homePlayer, awayPlayer, bothEntrantsKnown: !!(fixture.homePlayerId && fixture.awayPlayerId) });
}));

// ---------- Who may control a fixture ----------
// Scoring, timers, shot clock, table info, alternative breaking, undo,
// leg nominations and submitting a result are limited to: an Overall Admin,
// a League Manager of the fixture's league, a player/team member actually in
// the fixture, the creator of an Ad Hoc game, or an account the fixture's
// participants (or an admin) have named as its referee (fixture.refereeUserIds).
// Everyone else is view-only - enforced here, not just hidden in the UI.
function canControlFixture(db, user, fixture, { allowReferee = true } = {}) {
  if (!user || !fixture) return false;
  if (user.isAdmin) return true;
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  const league = db.leagues.find((l) => l.id === (fixture.leagueId || division?.leagueId));
  if (user.isLeagueManager && league && Array.isArray(league.managerUserIds) && league.managerUserIds.includes(user.id)) return true;
  if (allowReferee && Array.isArray(fixture.refereeUserIds) && fixture.refereeUserIds.includes(user.id)) return true;
  if (league?.isAdHocPool && division?.createdByUserId && division.createdByUserId === user.id) return true;
  if (!user.playerId || !division) return false;
  if (division.entryType === 'teams') {
    const home = fixture.homeTeamId ? db.teams.find((t) => t.id === fixture.homeTeamId) : null;
    const away = fixture.awayTeamId ? db.teams.find((t) => t.id === fixture.awayTeamId) : null;
    return !!((home && home.playerIds.includes(user.playerId)) || (away && away.playerIds.includes(user.playerId)));
  }
  return isHomeEntrant(db, division, fixture, user.playerId) || isAwayEntrant(db, division, fixture, user.playerId);
}

// Overall Admins and the League Manager(s) of a fixture's league may accept
// (confirm) a submitted result on behalf of the player(s) who haven't yet -
// same power Overall Admins already had on POST .../confirm-result.
function canConfirmOnBehalf(db, user, fixture) {
  if (!user || !fixture) return false;
  if (user.isAdmin) return true;
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  const league = db.leagues.find((l) => l.id === (fixture.leagueId || division?.leagueId));
  return !!(user.isLeagueManager && league && Array.isArray(league.managerUserIds) && league.managerUserIds.includes(user.id));
}

// Display name of a fixture side: a doubles pairing or a player.
function entrantName(db, division, id) {
  if (!id) return 'TBD';
  if (division?.entryType === 'doubles') return db.pairings.find((p) => p.id === id)?.name || 'TBD';
  return db.players.find((p) => p.id === id)?.name || 'TBD';
}

function assertCanControlFixture(req, db, fixture) {
  if (!canControlFixture(db, req.auth.user, fixture)) {
    throw new ApiError(403, 'Only a player in this fixture, its referee, or an admin/league manager can control this match');
  }
}

function fixtureAccessInfo(db, user, fixture) {
  const refereeUsers = (fixture.refereeUserIds || [])
    .map((id) => db.users.find((u) => u.id === id))
    .filter(Boolean)
    .map((u) => ({ id: u.id, name: `${u.firstName} ${u.lastName}`.trim() }));
  return {
    canControl: canControlFixture(db, user, fixture),
    canManageReferees: canControlFixture(db, user, fixture, { allowReferee: false }),
    canConfirmForPlayers: canConfirmOnBehalf(db, user, fixture),
    refereeUsers,
  };
}

// Referee candidates (2026-09-23): active accounts flagged isReferee (Manage
// Users) who play in - directly, via a team roster or a doubles pairing - or
// manage the fixture's league. Ad hoc games have no real league, so every
// flagged referee is offered there. The fixture's own entrants and anyone
// already refereeing it are left out.
function refereeCandidatesFor(db, fixture) {
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  const league = db.leagues.find((l) => l.id === (fixture.leagueId || division?.leagueId));
  const flagged = db.users.filter((u) => u.isReferee && u.status !== 'suspended');
  const inFixture = new Set();
  const addEntrant = (id) => {
    if (!id) return;
    inFixture.add(id);
    const pairing = db.pairings.find((p) => p.id === id);
    if (pairing) pairing.playerIds.forEach((pid) => inFixture.add(pid));
  };
  addEntrant(fixture.homePlayerId);
  addEntrant(fixture.awayPlayerId);
  for (const teamId of [fixture.homeTeamId, fixture.awayTeamId]) {
    const team = teamId ? db.teams.find((t) => t.id === teamId) : null;
    if (team) team.playerIds.forEach((pid) => inFixture.add(pid));
  }
  const already = new Set(fixture.refereeUserIds || []);
  let eligible;
  if (!league || league.isAdHocPool) {
    eligible = flagged;
  } else {
    const leagueDivisions = db.divisions.filter((d) => d.leagueId === league.id);
    const leaguePlayerIds = new Set();
    for (const d of leagueDivisions) {
      (d.playerIds || []).forEach((pid) => leaguePlayerIds.add(pid));
      for (const teamId of d.teamIds || []) {
        const team = db.teams.find((t) => t.id === teamId);
        if (team) team.playerIds.forEach((pid) => leaguePlayerIds.add(pid));
      }
      for (const pairingId of d.pairingIds || []) {
        const pairing = db.pairings.find((p) => p.id === pairingId);
        if (pairing) pairing.playerIds.forEach((pid) => leaguePlayerIds.add(pid));
      }
    }
    const managers = new Set(league.managerUserIds || []);
    eligible = flagged.filter((u) => managers.has(u.id) || (u.playerId && leaguePlayerIds.has(u.playerId)));
  }
  return eligible
    .filter((u) => !already.has(u.id) && !(u.playerId && inFixture.has(u.playerId)))
    .map((u) => ({ id: u.id, name: `${u.firstName} ${u.lastName}`.trim() }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

app.get('/api/fixtures/:id/referee-candidates', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  if (!canControlFixture(db, req.auth.user, fixture, { allowReferee: false })) {
    throw new ApiError(403, 'Only a player in this fixture, or an admin/league manager, can name a referee');
  }
  res.json({ candidates: refereeCandidatesFor(db, fixture) });
}));

// Name a referee: { userId } picked from the referee-candidates dropdown
// (the fixture page's only UI since 2026-09-23), or the older { email } form,
// kept for API compatibility.
app.post('/api/fixtures/:id/referee', requireAuth, asyncRoute((req, res) => {
  const body = req.body || {};
  const userId = String(body.userId || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  if (!userId && !email) throw new ApiError(400, 'userId or email is required');
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  if (!canControlFixture(db, req.auth.user, fixture, { allowReferee: false })) {
    throw new ApiError(403, 'Only a player in this fixture, or an admin/league manager, can name a referee');
  }
  let target;
  if (userId) {
    if (!refereeCandidatesFor(db, fixture).some((c) => c.id === userId)) {
      throw new ApiError(400, 'That account is not a flagged referee available for this match');
    }
    target = db.users.find((u) => u.id === userId);
  } else {
    target = db.users.find((u) => u.email.toLowerCase() === email && u.status !== 'suspended');
  }
  if (!target) throw new ApiError(404, 'No active account with that email');
  fixture.refereeUserIds = Array.isArray(fixture.refereeUserIds) ? fixture.refereeUserIds : [];
  if (!fixture.refereeUserIds.includes(target.id)) fixture.refereeUserIds.push(target.id);
  writeDb(db);
  res.json({ ...fixtureAccessInfo(db, req.auth.user, fixture) });
}));

app.delete('/api/fixtures/:id/referee/:userId', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  if (!canControlFixture(db, req.auth.user, fixture, { allowReferee: false })) {
    throw new ApiError(403, 'Only a player in this fixture, or an admin/league manager, can remove a referee');
  }
  fixture.refereeUserIds = (fixture.refereeUserIds || []).filter((id) => id !== req.params.userId);
  writeDb(db);
  res.json({ ...fixtureAccessInfo(db, req.auth.user, fixture) });
}));

app.post('/api/fixtures/:id/schedule', requireAnyAdmin, asyncRoute((req, res) => {
  const { tableId, scheduledDate, scheduledTime } = req.body || {};
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  const league = db.leagues.find((l) => l.id === fixture.leagueId);
  assertLeagueAccess(req, league);

  // tableId is nullable (explicitly passing null/omitting clears it); if
  // provided and non-null, it must belong to this fixture's own league.
  if (tableId !== undefined && tableId !== null) {
    const table = league.tables.find((t) => t.id === tableId);
    if (!table) throw new ApiError(400, 'That table does not exist in this fixture\'s league');
  }

  const nextTableId = tableId === undefined ? fixture.tableId : tableId;
  const nextDate = scheduledDate === undefined ? fixture.scheduledDate : scheduledDate;
  const nextTime = scheduledTime === undefined ? fixture.scheduledTime : scheduledTime;

  // Double-booking check: another fixture can't already be on the same
  // table at the same date+time. Only meaningful once all three are set.
  if (nextTableId && nextDate && nextTime) {
    const clash = db.fixtures.find(
      (f) =>
        f.id !== fixture.id &&
        f.tableId === nextTableId &&
        f.scheduledDate === nextDate &&
        f.scheduledTime === nextTime
    );
    if (clash) {
      throw new ApiError(409, 'That table is already booked for another fixture at that date and time');
    }
  }

  fixture.tableId = nextTableId;
  fixture.scheduledDate = nextDate;
  fixture.scheduledTime = nextTime;
  writeDb(db);
  res.json(fixture);
}));

// ---------- Match timer & shot clock ----------
// A match timer (elapsed running clock for the whole fixture) and a shot
// clock (a per-shot countdown a captain/admin restarts before each shot) -
// both live directly on the fixture so they're visible to anyone viewing it
// (including the public overlay/arena display) without any extra state.
// Open to any logged-in account (same as frame scoring) rather than
// restricted to the two entrants, since whoever's refereeing the table is
// often not one of the players themselves.

app.post('/api/fixtures/:id/timer/start', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  assertCanControlFixture(req, db, fixture);
  if (!fixture.timer.running) {
    fixture.timer.running = true;
    fixture.timer.startedAt = new Date().toISOString();
  }
  writeDb(db);
  res.json(fixture);
}));

app.post('/api/fixtures/:id/timer/pause', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  assertCanControlFixture(req, db, fixture);
  if (fixture.timer.running && fixture.timer.startedAt) {
    const elapsed = (Date.now() - new Date(fixture.timer.startedAt).getTime()) / 1000;
    fixture.timer.elapsedSeconds += Math.max(0, elapsed);
  }
  fixture.timer.running = false;
  fixture.timer.startedAt = null;
  writeDb(db);
  res.json(fixture);
}));

app.post('/api/fixtures/:id/timer/reset', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  assertCanControlFixture(req, db, fixture);
  fixture.timer = { startedAt: null, elapsedSeconds: 0, running: false };
  writeDb(db);
  res.json(fixture);
}));

app.post('/api/fixtures/:id/shot-clock/start', requireAuth, asyncRoute((req, res) => {
  const { durationSeconds } = req.body || {};
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  assertCanControlFixture(req, db, fixture);
  if (durationSeconds !== undefined) {
    if (!Number.isInteger(Number(durationSeconds)) || Number(durationSeconds) < 5) {
      throw new ApiError(400, 'durationSeconds must be a whole number of at least 5 seconds');
    }
    fixture.shotClock.durationSeconds = Number(durationSeconds);
  }
  fixture.shotClock.startedAt = new Date().toISOString();
  fixture.shotClock.running = true;
  writeDb(db);
  res.json(fixture);
}));

app.post('/api/fixtures/:id/shot-clock/stop', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  assertCanControlFixture(req, db, fixture);
  fixture.shotClock.running = false;
  fixture.shotClock.startedAt = null;
  writeDb(db);
  res.json(fixture);
}));

// Optional table number + venue tag for whichever physical table this match
// is being played on - purely descriptive, entered from the Live Match
// Controls card. Stamped onto every frame recorded from here on (both the
// singles frames route and the team-fixture leg frames route below), so a
// player's table record (buildPlayerProfile) can tell them which tables
// they tend to win or lose on. Fixture-level rather than per-leg, so it
// covers every leg of a team fixture too. Purely informational - doesn't
// affect standings, points, or scoring in any way.
app.post('/api/fixtures/:id/alternative-breaking', requireAuth, asyncRoute((req, res) => {
  const { enabled } = req.body || {};
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  assertCanControlFixture(req, db, fixture);
  // Toggles whether the breaker for each frame from here on is derived
  // automatically (alternating from whoever broke last) rather than left to
  // a manual Break click - see POST .../frames below for the alternation
  // logic itself. Purely a scoring-flow switch; doesn't touch past frames.
  fixture.alternativeBreaking = !!enabled;
  writeDb(db);
  res.json(fixture);
}));

app.post('/api/fixtures/:id/table-info', requireAuth, asyncRoute((req, res) => {
  const { table, venue } = req.body || {};
  if (table !== undefined && table !== null && typeof table !== 'string') {
    throw new ApiError(400, 'table must be a string');
  }
  if (venue !== undefined && venue !== null && typeof venue !== 'string') {
    throw new ApiError(400, 'venue must be a string');
  }
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  assertCanControlFixture(req, db, fixture);
  fixture.table = typeof table === 'string' ? (table.trim().slice(0, 60) || undefined) : undefined;
  fixture.venue = typeof venue === 'string' ? (venue.trim().slice(0, 80) || undefined) : undefined;
  writeDb(db);
  res.json(fixture);
}));

app.post('/api/fixtures/:id/frames', requireAuth, asyncRoute((req, res) => {
  const { winnerPlayerId, method, breaker, clientRequestId } = req.body;
  // Optional BND (Break and Dish) / RND (Reverse Break and Dish) tag on the
  // frame - the winner is recorded exactly as any other frame win, just
  // tagged for frame history, player stats (buildPlayerProfile) and
  // division standings (computeStandings) to pick up separately.
  if (method !== undefined && method !== null && method !== 'bnd' && method !== 'rnd') {
    throw new ApiError(400, "method must be 'bnd', 'rnd', or omitted");
  }
  // Optional record of which player won the lag and broke to start this
  // frame - purely informational (shown in frame history), doesn't affect
  // scoring, and isn't required to match the frame's winner.
  if (breaker !== undefined && breaker !== null && typeof breaker !== 'string') {
    throw new ApiError(400, 'breaker must be a player id, or omitted');
  }
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  assertCanControlFixture(req, db, fixture);
  // Idempotency: a retried request (the client's connection dropped before
  // it saw the original response, so it doesn't know whether the frame was
  // actually recorded) carries the same clientRequestId as the attempt that
  // may have already succeeded. If a frame with this id already exists,
  // this is that retry - return the current state as a no-op rather than
  // double-record the frame. Checked before any other validation so a
  // genuine replay always succeeds even if match state has since moved on
  // (e.g. the race target was reached by this very frame).
  if (clientRequestId) {
    const alreadyRecorded = fixture.frames.find((f) => f.clientRequestId === clientRequestId);
    if (alreadyRecorded) {
      res.json(fixture);
      return;
    }
  }
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  if (!req.auth.user.isAdmin && !isRoundVisible(division, fixture.round)) {
    throw new ApiError(403, "This round hasn't been released to players yet");
  }
  if (division.entryType === 'teams') {
    throw new ApiError(400, 'This is a team fixture - record frames against a specific leg instead');
  }
  if (!fixture.homePlayerId || !fixture.awayPlayerId) {
    throw new ApiError(400, 'Both players for this fixture are not yet known - waiting on an earlier round');
  }
  if (fixture.status === 'completed') {
    throw new ApiError(400, `Match is already complete (${fixture.homeFrameScore}-${fixture.awayFrameScore}). Undo a frame to make corrections.`);
  }
  if (fixture.status === 'pending_confirmation') {
    throw new ApiError(400, 'This result has already been submitted and is awaiting confirmation from the other side.');
  }
  if (fixture.status === 'disputed') {
    throw new ApiError(400, 'This result is disputed - an admin needs to resolve it (Game Adjustments) before more frames can be recorded.');
  }
  if (![fixture.homePlayerId, fixture.awayPlayerId].includes(winnerPlayerId)) {
    throw new ApiError(400, 'winnerPlayerId must be one of the two players in this fixture');
  }
  if (breaker != null && ![fixture.homePlayerId, fixture.awayPlayerId].includes(breaker)) {
    throw new ApiError(400, 'breaker must be one of the two players in this fixture');
  }
  // fixture.raceTo is null for Free Play (no frame count target) - skip this
  // check entirely rather than let `0 >= null` (true in JS) block the very
  // first frame.
  if (fixture.raceTo != null && (fixture.homeFrameScore >= fixture.raceTo || fixture.awayFrameScore >= fixture.raceTo)) {
    throw new ApiError(400, `The race target (${fixture.raceTo}) has been reached - submit the result for confirmation instead of recording another frame.`);
  }

  // Alternative breaking: once enabled, who broke each frame is derived
    // automatically rather than taken from the client - it alternates from
    // whoever broke the most recently-recorded frame (any manually-supplied
    // `breaker` is only used for the very first frame, e.g. the lag winner).
    // If no prior frame has a recorded breaker at all (enabled mid-match with
    // no lag ever logged), the home player is assumed to break first.
    let resolvedBreaker = breaker;
    if (fixture.alternativeBreaking) {
      const lastBreakerFrame = [...fixture.frames].reverse().find((f) => f.breakerPlayerId);
      if (lastBreakerFrame) {
        resolvedBreaker = lastBreakerFrame.breakerPlayerId === fixture.homePlayerId ? fixture.awayPlayerId : fixture.homePlayerId;
      } else if (!resolvedBreaker) {
        resolvedBreaker = fixture.homePlayerId;
      }
    }

    fixture.frames.push({ frameNumber: fixture.frames.length + 1, winnerPlayerId, method: method || undefined, breakerPlayerId: resolvedBreaker || undefined, table: fixture.table || undefined, venue: fixture.venue || undefined, clientRequestId: clientRequestId || undefined });
  fixture.homeFrameScore = fixture.frames.filter((f) => f.winnerPlayerId === fixture.homePlayerId).length;
  fixture.awayFrameScore = fixture.frames.filter((f) => f.winnerPlayerId === fixture.awayPlayerId).length;
  fixture.status = 'in_progress';
  // NB: no auto-complete here anymore - reaching the race target just
  // unlocks the "Submit for Confirmation" button (see POST .../submit-result
  // below). Completion now always goes through that submit -> confirm
  // handshake, so a result never counts toward standings/a bracket until the
  // away side has actually agreed to it.

  writeDb(db);
  res.json(fixture);
}));

app.delete('/api/fixtures/:id/frames/last', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  assertCanControlFixture(req, db, fixture);
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  if (!req.auth.user.isAdmin && !isRoundVisible(division, fixture.round)) {
    throw new ApiError(403, "This round hasn't been released to players yet");
  }
  if (fixture.frames.length === 0) throw new ApiError(400, 'No frames recorded yet');
  if (fixture.nextFixtureId && fixture.status === 'completed') {
    throw new ApiError(400, 'This result has already advanced a player to the next round and cannot be undone here');
  }
  if (fixture.resetFixtureId) {
    throw new ApiError(400, 'This Grand Final result already triggered a bracket-reset decider and cannot be undone here');
  }
  if (fixture.status === 'pending_confirmation' || fixture.status === 'disputed') {
    throw new ApiError(400, 'This result is awaiting confirmation or is disputed - an admin needs to reopen it (Game Adjustments) before frames can be undone');
  }

  fixture.frames.pop();
  fixture.homeFrameScore = fixture.frames.filter((f) => f.winnerPlayerId === fixture.homePlayerId).length;
  fixture.awayFrameScore = fixture.frames.filter((f) => f.winnerPlayerId === fixture.awayPlayerId).length;
  fixture.winnerPlayerId = null;
  fixture.status = fixture.frames.length === 0 ? 'scheduled' : 'in_progress';

  writeDb(db);
  res.json(fixture);
}));

// ---------- Scan a paper score card (2026-10-10, staging trial) ----------
// For matches scored on a paper card (two rows of boxes, one row per player,
// first to the race target). Two steps, so nothing is recorded until the
// person has looked at the digital version and confirmed it:
//   1. POST .../scan-score-card (multipart, field "photo"): the photo is sent
//      to a vision model, which transcribes the boxes as written. Nothing is
//      saved and the photo itself is never stored.
//   2. POST .../apply-score-card ({ frames: ['home'|'away', ...] }): the
//      reviewed frame winners, in order, are recorded as ordinary frames. The
//      fixture is then 'in_progress' and the normal Submit -> confirm/dispute
//      handshake takes over, so a scanned card never skips it.
// Singles/doubles only for now (team legs aren't covered), and only into a
// match with no frames recorded yet.
const SCORE_CARD_PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const SCORE_CARD_MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
const scoreCardPhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (!SCORE_CARD_PHOTO_TYPES.includes(file.mimetype)) {
      cb(new ApiError(400, 'Please upload a JPEG, PNG or WebP photo'));
      return;
    }
    cb(null, true);
  },
});

function receiveScoreCardPhoto(req, res, next) {
  scoreCardPhotoUpload.single('photo')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof ApiError) return next(err);
    next(new ApiError(400, err.code === 'LIMIT_FILE_SIZE' ? 'That photo is too large (8MB max)' : 'Could not read the uploaded photo'));
  });
}

function assertScoreCardAllowed(req, db, fixture) {
  assertCanControlFixture(req, db, fixture);
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  if (!req.auth.user.isAdmin && !isRoundVisible(division, fixture.round)) {
    throw new ApiError(403, "This round hasn't been released to players yet");
  }
  if (division.entryType === 'teams') {
    throw new ApiError(400, 'Score card scanning is only available for singles and doubles matches for now');
  }
  if (fixture.raceTo == null) {
    throw new ApiError(400, 'Free Play has no frame target, so a score card cannot be scanned for it');
  }
  if (!fixture.homePlayerId || !fixture.awayPlayerId) {
    throw new ApiError(400, 'Both players for this fixture are not yet known - waiting on an earlier round');
  }
  if (['completed', 'pending_confirmation', 'disputed'].includes(fixture.status)) {
    throw new ApiError(400, 'This result has already been submitted, so a score card cannot be loaded into it');
  }
  if (fixture.frames.length > 0) {
    throw new ApiError(400, 'Frames have already been recorded for this match - a score card can only be loaded into a match with no frames yet');
  }
}

async function readScoreCardWithVision({ buffer, mediaType, homeName, awayName, raceTo }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new ApiError(503, 'Score card scanning is not switched on for this server yet (ANTHROPIC_API_KEY is not set).');
  }
  const maxBoxes = raceTo * 2 - 1;
  const prompt = [
    `This is a photo of a paper pool league score card for one match (first to ${raceTo} frames wins).`,
    `The card has two rows, one per player. The player's name is written at the start of each row, followed by a grid of boxes (up to ${maxBoxes} per row) that hold the frame scores written by hand.`,
    `The match is expected to be between "${homeName}" and "${awayName}" - use that only to help you read the names; transcribe the names as actually written.`,
    'Transcribe exactly what is written in every box of each row, left to right, WITHOUT interpreting or correcting it: a digit as that digit, a tick or other mark as "x", an empty box as "", and anything you cannot read confidently as "?". Never invent values and never fill a blank box from the other row.',
    'If the photo is not a score card of this layout, return empty boxes for both rows and say so in notes.',
    'Reply with JSON only, no other text, in exactly this shape: {"rows":[{"name":"<name written on the first row>","boxes":["..."]},{"name":"<name written on the second row>","boxes":["..."]}],"notes":"<one short sentence on anything unclear, or empty>"}',
  ].join('\n');

  let response;
  try {
    response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: SCORE_CARD_MODEL,
        max_tokens: 1000,
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: mediaType, data: buffer.toString('base64') } },
            { type: 'text', text: prompt },
          ],
        }],
      }),
      signal: AbortSignal.timeout(45000),
    });
  } catch (err) {
    console.error(`Score card scan: request to the vision service failed (${err.name}: ${err.message})`);
    throw new ApiError(504, 'The scan service did not respond in time - please try again');
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    console.error(`Score card scan: vision service returned ${response.status}: ${detail.slice(0, 300)}`);
    throw new ApiError(502, 'The scan service could not read this photo - please try again, or enter the frames by hand');
  }
  const data = await response.json().catch(() => ({}));
  const text = (Array.isArray(data.content) ? data.content : []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  let parsed = null;
  try { parsed = JSON.parse(jsonMatch ? jsonMatch[0] : ''); } catch { parsed = null; }
  if (!parsed || !Array.isArray(parsed.rows) || parsed.rows.length !== 2) {
    throw new ApiError(502, 'The scan could not be read - please retake the photo (flat, well lit, whole card in frame)');
  }
  const rows = parsed.rows.map((r) => ({
    name: typeof r?.name === 'string' ? r.name.slice(0, 80) : '',
    boxes: (Array.isArray(r?.boxes) ? r.boxes : []).slice(0, maxBoxes).map((b) => (b == null ? '' : String(b).trim().slice(0, 4))),
  }));
  return { rows, notes: typeof parsed.notes === 'string' ? parsed.notes.slice(0, 300) : '' };
}

// Not wrapped in asyncRoute: that helper only catches synchronous throws,
// and this handler awaits an external call, so errors go to next() here.
app.post('/api/fixtures/:id/scan-score-card', requireAuth, receiveScoreCardPhoto, async (req, res, next) => {
  try {
    const db = readDb();
    const fixture = db.fixtures.find((f) => f.id === req.params.id);
    if (!fixture) throw new ApiError(404, 'Fixture not found');
    assertScoreCardAllowed(req, db, fixture);
    if (!req.file) throw new ApiError(400, 'No photo was uploaded');
    const clean = (v) => String(v || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
    const result = await readScoreCardWithVision({
      buffer: req.file.buffer,
      mediaType: req.file.mimetype,
      homeName: clean(req.body?.homeName) || 'Player 1',
      awayName: clean(req.body?.awayName) || 'Player 2',
      raceTo: fixture.raceTo,
    });
    res.json({ ...result, raceTo: fixture.raceTo, maxBoxes: fixture.raceTo * 2 - 1 });
  } catch (err) {
    next(err);
  }
});

app.post('/api/fixtures/:id/apply-score-card', requireAuth, asyncRoute((req, res) => {
  const { frames } = req.body || {};
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  assertScoreCardAllowed(req, db, fixture);
  const raceTo = fixture.raceTo;
  if (!Array.isArray(frames) || frames.length === 0 || frames.length > raceTo * 2 - 1) {
    throw new ApiError(400, `frames must be a list of 1 to ${raceTo * 2 - 1} frame winners`);
  }
  let home = 0;
  let away = 0;
  frames.forEach((winner, i) => {
    if (winner !== 'home' && winner !== 'away') throw new ApiError(400, "Each frame winner must be 'home' or 'away'");
    if (home >= raceTo || away >= raceTo) {
      throw new ApiError(400, `Frame ${i + 1} comes after a side already reached the race target (${raceTo})`);
    }
    if (winner === 'home') home += 1; else away += 1;
  });
  if (home < raceTo && away < raceTo) {
    throw new ApiError(400, `Neither side reaches the race target (${raceTo}) on this card`);
  }
  frames.forEach((winner) => {
    fixture.frames.push({
      frameNumber: fixture.frames.length + 1,
      winnerPlayerId: winner === 'home' ? fixture.homePlayerId : fixture.awayPlayerId,
      table: fixture.table || undefined,
      venue: fixture.venue || undefined,
      fromScoreCard: true,
    });
  });
  fixture.homeFrameScore = home;
  fixture.awayFrameScore = away;
  fixture.status = 'in_progress';
  fixture.scoreCardAppliedBy = req.auth.user.id;
  fixture.scoreCardAppliedAt = new Date().toISOString();
  writeDb(db);
  res.json(fixture);
}));

// ---------- Result confirmation (singles/doubles) ----------
// Recording frames alone no longer finishes a match: once a side reaches the
// race target, whoever's entering scores clicks "Submit for Confirmation"
// (POST .../submit-result), which moves the fixture to `pending_confirmation`
// without yet touching standings or bracket propagation (both only ever look
// at `status === 'completed'` fixtures, so a pending result simply doesn't
// count yet). BOTH sides then have to independently confirm it (tracked via
// homeConfirmed/awayConfirmed) before it finalizes exactly the way
// frame-based auto-completion used to - either side can instead dispute it
// at any point while it's pending, which locks the fixture as `disputed`
// until an admin resolves it via a direct score override or by reopening it
// for more frames (Game Adjustments, see below).
function isAwayEntrant(db, division, fixture, playerId) {
  if (!playerId) return false;
  if (division.entryType === 'doubles') {
    const pairing = db.pairings.find((p) => p.id === fixture.awayPlayerId);
    return !!pairing && pairing.playerIds.includes(playerId);
  }
  return fixture.awayPlayerId === playerId;
}

function isHomeEntrant(db, division, fixture, playerId) {
  if (!playerId) return false;
  if (division.entryType === 'doubles') {
    const pairing = db.pairings.find((p) => p.id === fixture.homePlayerId);
    return !!pairing && pairing.playerIds.includes(playerId);
  }
  return fixture.homePlayerId === playerId;
}

app.post('/api/fixtures/:id/submit-result', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  assertCanControlFixture(req, db, fixture);
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  if (!req.auth.user.isAdmin && !isRoundVisible(division, fixture.round)) {
    throw new ApiError(403, "This round hasn't been released to players yet");
  }
  if (division.entryType === 'teams') throw new ApiError(400, 'This is a team fixture - submit each leg individually');
  if (fixture.status !== 'in_progress') throw new ApiError(400, 'Only an in-progress match can be submitted for confirmation');

  // Free Play has no race target - either player can finish the match
  // themselves at any point, and it completes right away rather than waiting
  // on the other side to also confirm (see the FREE_PLAY comment above
  // createDivision). Level scores finish as a draw: winnerPlayerId stays null,
  // which standings/career stats already treat as a void (played, no win/loss).
  if (division.scheduling === FREE_PLAY) {
    const drawn = fixture.homeFrameScore === fixture.awayFrameScore;
    fixture.winnerPlayerId = drawn ? null : (fixture.homeFrameScore > fixture.awayFrameScore ? fixture.homePlayerId : fixture.awayPlayerId);
    fixture.status = 'completed';
    fixture.homeConfirmed = true;
    fixture.awayConfirmed = true;
    fixture.resultSubmittedAt = new Date().toISOString();
    fixture.resultSubmittedBy = req.auth.user.id;
    if (!drawn) {
      propagateWinner(db, division, fixture, fixture.winnerPlayerId);
      const loserPlayerId = fixture.winnerPlayerId === fixture.homePlayerId ? fixture.awayPlayerId : fixture.homePlayerId;
      propagateLoser(db, division, fixture, loserPlayerId);
      checkGrandFinalReset(db, division, fixture);
    }
    writeDb(db);
    return res.json(fixture);
  }

  if (fixture.homeFrameScore < fixture.raceTo && fixture.awayFrameScore < fixture.raceTo) {
    throw new ApiError(400, `Neither side has reached the race target (${fixture.raceTo}) yet`);
  }

  fixture.winnerPlayerId = fixture.homeFrameScore >= fixture.raceTo ? fixture.homePlayerId : fixture.awayPlayerId;
  fixture.status = 'pending_confirmation';
  fixture.homeConfirmed = false;
  fixture.awayConfirmed = false;
  fixture.resultSubmittedAt = new Date().toISOString();
  fixture.resultSubmittedBy = req.auth.user.id;
  writeDb(db);
  const resultLabel = `${entrantName(db, division, fixture.homePlayerId)} ${fixture.homeFrameScore}-${fixture.awayFrameScore} ${entrantName(db, division, fixture.awayPlayerId)}`;
  for (const u of db.users) {
    if (!u.playerId || u.id === req.auth.user.id) continue;
    if (!isHomeEntrant(db, division, fixture, u.playerId) && !isAwayEntrant(db, division, fixture, u.playerId)) continue;
    pushToUser(u.id, {
      title: 'Result waiting for your confirmation',
      body: `${resultLabel} - tap to confirm`,
      url: `/fixtures/${fixture.id}`,
      tag: `confirm-${fixture.id}`,
      badgeCount: notificationCounts(db, u).total,
    });
  }
  res.json(fixture);
}));

app.post('/api/fixtures/:id/confirm-result', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  // Overall Admins and this league's Managers can accept for the players.
  const staff = canConfirmOnBehalf(db, req.auth.user, fixture);
  if (!staff && !isRoundVisible(division, fixture.round)) {
    throw new ApiError(403, "This round hasn't been released to players yet");
  }
  if (fixture.status !== 'pending_confirmation') throw new ApiError(400, 'This result is not awaiting confirmation');
  const isHome = isHomeEntrant(db, division, fixture, req.auth.user.playerId);
  const isAway = isAwayEntrant(db, division, fixture, req.auth.user.playerId);
  if (!staff && !isHome && !isAway) {
    throw new ApiError(403, 'Only a player in this fixture (or an admin / League Manager) can confirm this result');
  }

  if (staff) {
    const homeName = entrantName(db, division, fixture.homePlayerId);
    const awayName = entrantName(db, division, fixture.awayPlayerId);
    const onBehalfOf = [];
    if (!fixture.homeConfirmed && !isHome) onBehalfOf.push(homeName);
    if (!fixture.awayConfirmed && !isAway) onBehalfOf.push(awayName);
    if (onBehalfOf.length) {
      recordAudit(db, {
        actor: `${req.auth.user.firstName} ${req.auth.user.lastName}`.trim(),
        action: 'fixture.confirm_on_behalf',
        targetType: 'fixture',
        targetId: fixture.id,
        details: `Accepted the submitted result (${homeName} ${fixture.homeFrameScore}-${fixture.awayFrameScore} ${awayName}) on behalf of ${onBehalfOf.join(' and ')}`,
      });
    }
    fixture.homeConfirmed = true;
    fixture.awayConfirmed = true;
  } else {
    if (isHome) fixture.homeConfirmed = true;
    if (isAway) fixture.awayConfirmed = true;
  }

  if (fixture.homeConfirmed && fixture.awayConfirmed) {
    fixture.status = 'completed';
    propagateWinner(db, division, fixture, fixture.winnerPlayerId);
    const loserPlayerId = fixture.winnerPlayerId === fixture.homePlayerId ? fixture.awayPlayerId : fixture.homePlayerId;
    propagateLoser(db, division, fixture, loserPlayerId);
    checkGrandFinalReset(db, division, fixture);
  }
  writeDb(db);
  res.json(fixture);
}));

app.post('/api/fixtures/:id/dispute-result', requireAuth, asyncRoute((req, res) => {
  const { reason } = req.body || {};
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  if (!req.auth.user.isAdmin && !isRoundVisible(division, fixture.round)) {
    throw new ApiError(403, "This round hasn't been released to players yet");
  }
  if (fixture.status !== 'pending_confirmation') throw new ApiError(400, 'This result is not awaiting confirmation');
  const isHome = isHomeEntrant(db, division, fixture, req.auth.user.playerId);
  const isAway = isAwayEntrant(db, division, fixture, req.auth.user.playerId);
  if (!req.auth.user.isAdmin && !isHome && !isAway) {
    throw new ApiError(403, 'Only a player in this fixture (or an admin) can dispute this result');
  }
  if (!reason || !reason.trim()) {
    throw new ApiError(400, 'A reason is required when disputing a result');
  }

  fixture.status = 'disputed';
  fixture.winnerPlayerId = null;
  fixture.disputeReason = reason.trim();
  writeDb(db);
  res.json(fixture);
}));

app.post('/api/fixtures/:id/reopen', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  const league = db.leagues.find((l) => l.id === fixture.leagueId);
  assertLeagueAccess(req, league);
  if (!['pending_confirmation', 'disputed'].includes(fixture.status)) {
    throw new ApiError(400, 'Only a pending or disputed result can be reopened');
  }
  fixture.status = 'in_progress';
  fixture.winnerPlayerId = null;
  fixture.disputeReason = null;
  fixture.homeConfirmed = false;
  fixture.awayConfirmed = false;
  fixture.noShowClaim = null;
  recordAudit(db, {
    actor: req.adminSession.label, action: 'fixture.reopen', targetType: 'fixture', targetId: fixture.id,
    details: 'Reopened a pending/disputed result for further scoring',
  });
  writeDb(db);
  res.json(fixture);
}));

// ---------- Non-contactable / No-Show claims (singles/doubles + team legs) ----------
// Lets a player report their opponent as non-contactable / a no-show. Filing
// a claim doesn't finalize anything by itself - it just parks the fixture
// (or leg) as `disputed` with a `noShowClaim` marker, so it surfaces in the
// same admin queue as an ordinary scoring dispute (GET
// /api/admin/fixtures/needs-attention, shown on Game Adjustments as "Games
// disputed and Non-contactable/No Show") but tagged distinctly so an admin
// can action it with one click (POST .../no-show/authorize below) instead of
// the generic score-override form. Authorizing awards the reporting player a
// game win recorded as a 0-0 frame score, exactly as requested - standings
// only ever look at winnerPlayerId (see server/src/services/standings.js),
// so a 0-0 frame score with a real winner is fully compatible with the table.
app.post('/api/fixtures/:id/no-show', requireAuth, asyncRoute((req, res) => {
  const { legNumber } = req.body || {};
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  if (!req.auth.user.isAdmin && !isRoundVisible(division, fixture.round)) {
    throw new ApiError(403, "This round hasn't been released to players yet");
  }
  const claimantName = `${req.auth.user.firstName} ${req.auth.user.lastName}`;

  if (legNumber !== undefined && legNumber !== null) {
    const { leg } = findTeamFixtureAndLeg(db, req.params.id, legNumber);
    if (!['scheduled', 'in_progress'].includes(leg.status)) {
      throw new ApiError(400, 'Only a leg with both players nominated, that has not yet been submitted, can be reported as a no-show');
    }
    const isHome = !!req.auth.user.playerId && leg.homePlayerId === req.auth.user.playerId;
    const isAway = !!req.auth.user.playerId && leg.awayPlayerId === req.auth.user.playerId;
    if (!req.auth.user.isAdmin && !isHome && !isAway) {
      throw new ApiError(403, 'Only a nominated player in this leg (or an admin) can report a no-show');
    }
    const winnerPlayerId = isHome ? leg.homePlayerId : leg.awayPlayerId;
    leg.status = 'disputed';
    leg.winnerPlayerId = null;
    leg.disputeReason = `${claimantName} reported the opponent as non-contactable / a no-show, and is claiming a 0-0 walkover win.`;
    leg.noShowClaim = {
      claimedBy: req.auth.user.id,
      claimedByName: claimantName,
      claimedSide: isHome ? 'home' : 'away',
      winnerPlayerId,
      at: new Date().toISOString(),
    };
    recomputeTeamFixture(db, division, fixture);
    writeDb(db);
    return res.json(fixture);
  }

  if (division.entryType === 'teams') {
    throw new ApiError(400, 'This is a team fixture - report a no-show against the specific leg');
  }
  if (!['scheduled', 'in_progress'].includes(fixture.status)) {
    throw new ApiError(400, 'Only a match that has not yet been submitted can be reported as a no-show');
  }
  const isHome = isHomeEntrant(db, division, fixture, req.auth.user.playerId);
  const isAway = isAwayEntrant(db, division, fixture, req.auth.user.playerId);
  if (!req.auth.user.isAdmin && !isHome && !isAway) {
    throw new ApiError(403, 'Only a player in this fixture (or an admin) can report a no-show');
  }
  const winnerPlayerId = isHome ? fixture.homePlayerId : fixture.awayPlayerId;
  fixture.status = 'disputed';
  fixture.winnerPlayerId = null;
  fixture.disputeReason = `${claimantName} reported the opponent as non-contactable / a no-show, and is claiming a 0-0 walkover win.`;
  fixture.noShowClaim = {
    claimedBy: req.auth.user.id,
    claimedByName: claimantName,
    claimedSide: isHome ? 'home' : 'away',
    winnerPlayerId,
    at: new Date().toISOString(),
  };
  writeDb(db);
  res.json(fixture);
}));

app.post('/api/fixtures/:id/no-show/authorize', requireAnyAdmin, asyncRoute((req, res) => {
  const { legNumber } = req.body || {};
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  const league = db.leagues.find((l) => l.id === fixture.leagueId);
  assertLeagueAccess(req, league);

  if (legNumber !== undefined && legNumber !== null) {
    const { leg } = findTeamFixtureAndLeg(db, req.params.id, legNumber);
    if (!leg.noShowClaim) throw new ApiError(400, 'This leg has no no-show claim to authorise');
    leg.homeFrameScore = 0;
    leg.awayFrameScore = 0;
    leg.frames = [];
    leg.winnerPlayerId = leg.noShowClaim.winnerPlayerId;
    leg.status = 'completed';
    leg.disputeReason = null;
    recomputeTeamFixture(db, division, fixture);
    recordAudit(db, {
      actor: req.adminSession.label, action: 'fixture.no_show_authorized', targetType: 'fixture', targetId: fixture.id,
      details: `Authorised a non-contactable/no-show 0-0 walkover win for ${leg.noShowClaim.claimedByName} on Leg ${leg.legNumber}`,
    });
    writeDb(db);
    return res.json(fixture);
  }

  if (!fixture.noShowClaim) throw new ApiError(400, 'This fixture has no no-show claim to authorise');
  fixture.homeFrameScore = 0;
  fixture.awayFrameScore = 0;
  fixture.frames = [];
  fixture.winnerPlayerId = fixture.noShowClaim.winnerPlayerId;
  fixture.status = 'completed';
  fixture.disputeReason = null;
  fixture.adminOverride = { at: new Date().toISOString(), by: req.adminSession.label };
  propagateWinner(db, division, fixture, fixture.winnerPlayerId);
  const loserPlayerId = fixture.winnerPlayerId === fixture.homePlayerId ? fixture.awayPlayerId : fixture.homePlayerId;
  propagateLoser(db, division, fixture, loserPlayerId);
  checkGrandFinalReset(db, division, fixture);
  recordAudit(db, {
    actor: req.adminSession.label, action: 'fixture.no_show_authorized', targetType: 'fixture', targetId: fixture.id,
    details: `Authorised a non-contactable/no-show 0-0 walkover win for ${fixture.noShowClaim.claimedByName}`,
  });
  writeDb(db);
  res.json(fixture);
}));

// ---------- Fixtures / leg scoring (teams) ----------
// A team match is decided the moment one side has won a majority of
// `legsPerMatch` legs (mirrors the singles "race to N" behaviour - once
// decided, no further legs are scored). With an odd legsPerMatch this always
// produces a winner; an even legsPerMatch can end level, which is recorded
// as a drawn team match once every leg is complete. A drawn knockout match
// has no winner to advance - use an odd legsPerMatch for knockout team
// divisions to guarantee one.

function recomputeTeamFixture(db, division, fixture) {
  const homeLegsWon = fixture.legs.filter((l) => l.status === 'completed' && l.winnerPlayerId === l.homePlayerId).length;
  const awayLegsWon = fixture.legs.filter((l) => l.status === 'completed' && l.winnerPlayerId === l.awayPlayerId).length;
  fixture.homeLegsWon = homeLegsWon;
  fixture.awayLegsWon = awayLegsWon;

  const totalLegs = fixture.legs.length;
  const majority = Math.floor(totalLegs / 2) + 1;
  const allLegsDone = fixture.legs.every((l) => l.status === 'completed');
  const wasCompleted = fixture.status === 'completed';

  if (homeLegsWon >= majority) {
    fixture.status = 'completed';
    fixture.winnerTeamId = fixture.homeTeamId;
  } else if (awayLegsWon >= majority) {
    fixture.status = 'completed';
    fixture.winnerTeamId = fixture.awayTeamId;
  } else if (allLegsDone) {
    fixture.status = 'completed';
    fixture.winnerTeamId = homeLegsWon === awayLegsWon ? null : (homeLegsWon > awayLegsWon ? fixture.homeTeamId : fixture.awayTeamId);
  } else {
    fixture.status = fixture.legs.some((l) => l.status !== 'pending') ? 'in_progress' : 'scheduled';
    fixture.winnerTeamId = null;
  }

  if (!wasCompleted && fixture.status === 'completed' && fixture.winnerTeamId) {
    propagateWinner(db, division, fixture, fixture.winnerTeamId);
    const loserTeamId = fixture.winnerTeamId === fixture.homeTeamId ? fixture.awayTeamId : fixture.homeTeamId;
    propagateLoser(db, division, fixture, loserTeamId);
    checkGrandFinalReset(db, division, fixture);
  }
}

function findTeamFixtureAndLeg(db, fixtureId, legNumber) {
  const fixture = db.fixtures.find((f) => f.id === fixtureId);
  if (!fixture || !fixture.legs) throw new ApiError(404, 'Team fixture not found');
  const leg = fixture.legs.find((l) => l.legNumber === Number(legNumber));
  if (!leg) throw new ApiError(404, 'Leg not found');
  return { fixture, leg };
}

app.post('/api/fixtures/:id/legs/:legNumber/nominate', requireAuth, asyncRoute((req, res) => {
  const { homePlayerId, awayPlayerId } = req.body;
  const db = readDb();
  const { fixture, leg } = findTeamFixtureAndLeg(db, req.params.id, req.params.legNumber);
  assertCanControlFixture(req, db, fixture);
  const nominateDivision = db.divisions.find((d) => d.id === fixture.divisionId);
  if (!req.auth.user.isAdmin && !isRoundVisible(nominateDivision, fixture.round)) {
    throw new ApiError(403, "This round hasn't been released to players yet");
  }
  if (!fixture.homeTeamId || !fixture.awayTeamId) {
    throw new ApiError(400, 'Both teams for this fixture are not yet known - waiting on an earlier round');
  }
  if (leg.status !== 'pending') {
    throw new ApiError(400, 'This leg already has nominated players - undo its frames first to change them');
  }

  const homeTeam = db.teams.find((t) => t.id === fixture.homeTeamId);
  const awayTeam = db.teams.find((t) => t.id === fixture.awayTeamId);
  if (!homeTeam.playerIds.includes(homePlayerId)) throw new ApiError(400, 'Home player is not registered to the home team');
  if (!awayTeam.playerIds.includes(awayPlayerId)) throw new ApiError(400, 'Away player is not registered to the away team');

  leg.homePlayerId = homePlayerId;
  leg.awayPlayerId = awayPlayerId;
  leg.status = 'scheduled';
  writeDb(db);
  res.json(fixture);
}));

app.post('/api/fixtures/:id/legs/:legNumber/alternative-breaking', requireAuth, asyncRoute((req, res) => {
  const { enabled } = req.body || {};
  const db = readDb();
  const { fixture, leg } = findTeamFixtureAndLeg(db, req.params.id, req.params.legNumber);
  assertCanControlFixture(req, db, fixture);
  // See the matching singles-fixture route above for what this does.
  leg.alternativeBreaking = !!enabled;
  writeDb(db);
  res.json(fixture);
}));

app.post('/api/fixtures/:id/legs/:legNumber/frames', requireAuth, asyncRoute((req, res) => {
  const { winnerPlayerId, method, breaker, clientRequestId } = req.body;
  // See the matching singles frames route above for what `method` (BND/RND) does.
  if (method !== undefined && method !== null && method !== 'bnd' && method !== 'rnd') {
    throw new ApiError(400, "method must be 'bnd', 'rnd', or omitted");
  }
  // See the matching singles frames route above for what `breaker` does.
  if (breaker !== undefined && breaker !== null && typeof breaker !== 'string') {
    throw new ApiError(400, 'breaker must be a player id, or omitted');
  }
  const db = readDb();
  const { fixture, leg } = findTeamFixtureAndLeg(db, req.params.id, req.params.legNumber);
  assertCanControlFixture(req, db, fixture);
  // Idempotency: see the matching check in the singles frames route above -
  // same reasoning, scoped to this leg's own frames.
  if (clientRequestId) {
    const alreadyRecorded = leg.frames.find((f) => f.clientRequestId === clientRequestId);
    if (alreadyRecorded) {
      res.json(fixture);
      return;
    }
  }
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  if (!req.auth.user.isAdmin && !isRoundVisible(division, fixture.round)) {
    throw new ApiError(403, "This round hasn't been released to players yet");
  }
  if (fixture.status === 'completed') throw new ApiError(400, 'This team match is already decided');
  if (leg.status === 'pending') throw new ApiError(400, 'Nominate both players for this leg before recording frames');
  if (leg.status === 'completed') {
    throw new ApiError(400, `This leg is already complete (${leg.homeFrameScore}-${leg.awayFrameScore}). Undo a frame to make corrections.`);
  }
  if (leg.status === 'pending_confirmation') {
    throw new ApiError(400, "This leg's result has already been submitted and is awaiting confirmation from the away side.");
  }
  if (leg.status === 'disputed') {
    throw new ApiError(400, "This leg's result is disputed - an admin needs to resolve it (Game Adjustments) before more frames can be recorded.");
  }
  if (![leg.homePlayerId, leg.awayPlayerId].includes(winnerPlayerId)) {
    throw new ApiError(400, 'winnerPlayerId must be one of the two nominated players for this leg');
  }
  if (breaker != null && ![leg.homePlayerId, leg.awayPlayerId].includes(breaker)) {
    throw new ApiError(400, 'breaker must be one of the two nominated players for this leg');
  }
  if (leg.homeFrameScore >= leg.raceTo || leg.awayFrameScore >= leg.raceTo) {
    throw new ApiError(400, `This leg's race target (${leg.raceTo}) has been reached - submit the result for confirmation instead of recording another frame.`);
  }

  // See the matching singles frames route above for what alternative
    // breaking does - same logic, scoped to this leg's own frames/players.
    let resolvedBreaker = breaker;
    if (leg.alternativeBreaking) {
      const lastBreakerFrame = [...leg.frames].reverse().find((f) => f.breakerPlayerId);
      if (lastBreakerFrame) {
        resolvedBreaker = lastBreakerFrame.breakerPlayerId === leg.homePlayerId ? leg.awayPlayerId : leg.homePlayerId;
      } else if (!resolvedBreaker) {
        resolvedBreaker = leg.homePlayerId;
      }
    }

    leg.frames.push({ frameNumber: leg.frames.length + 1, winnerPlayerId, method: method || undefined, breakerPlayerId: resolvedBreaker || undefined, table: fixture.table || undefined, venue: fixture.venue || undefined, clientRequestId: clientRequestId || undefined });
  leg.homeFrameScore = leg.frames.filter((f) => f.winnerPlayerId === leg.homePlayerId).length;
  leg.awayFrameScore = leg.frames.filter((f) => f.winnerPlayerId === leg.awayPlayerId).length;
  leg.status = 'in_progress';
  // Same submit -> confirm handshake as singles fixtures (see the "Result
  // confirmation" section below the singles frame routes) - reaching the
  // race target here just unlocks "Submit for Confirmation" on this leg.

  recomputeTeamFixture(db, division, fixture);
  writeDb(db);
  res.json(fixture);
}));

app.delete('/api/fixtures/:id/legs/:legNumber/frames/last', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const { fixture, leg } = findTeamFixtureAndLeg(db, req.params.id, req.params.legNumber);
  assertCanControlFixture(req, db, fixture);
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  if (!req.auth.user.isAdmin && !isRoundVisible(division, fixture.round)) {
    throw new ApiError(403, "This round hasn't been released to players yet");
  }
  if (leg.frames.length === 0) throw new ApiError(400, 'No frames recorded yet for this leg');
  if (fixture.nextFixtureId && fixture.status === 'completed') {
    throw new ApiError(400, 'This result has already advanced a team to the next round and cannot be undone here');
  }
  if (fixture.resetFixtureId) {
    throw new ApiError(400, 'This Grand Final result already triggered a bracket-reset decider and cannot be undone here');
  }
  if (leg.status === 'pending_confirmation' || leg.status === 'disputed') {
    throw new ApiError(400, "This leg's result is awaiting confirmation or is disputed - an admin needs to reopen it (Game Adjustments) before frames can be undone");
  }

  leg.frames.pop();
  leg.homeFrameScore = leg.frames.filter((f) => f.winnerPlayerId === leg.homePlayerId).length;
  leg.awayFrameScore = leg.frames.filter((f) => f.winnerPlayerId === leg.awayPlayerId).length;
  leg.winnerPlayerId = null;
  leg.status = leg.frames.length === 0 ? 'scheduled' : 'in_progress';

  recomputeTeamFixture(db, division, fixture);
  writeDb(db);
  res.json(fixture);
}));

// Same submit/confirm/dispute/reopen handshake as singles fixtures, scoped
// to one leg - see the singles "Result confirmation" section above for the
// full design notes. recomputeTeamFixture only ever tallies legs with
// status 'completed', so a pending/disputed leg simply doesn't count toward
// the team match yet, same as a pending singles fixture doesn't count
// toward standings.
app.post('/api/fixtures/:id/legs/:legNumber/submit-result', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const { fixture, leg } = findTeamFixtureAndLeg(db, req.params.id, req.params.legNumber);
  assertCanControlFixture(req, db, fixture);
  const submitDivision = db.divisions.find((d) => d.id === fixture.divisionId);
  if (!req.auth.user.isAdmin && !isRoundVisible(submitDivision, fixture.round)) {
    throw new ApiError(403, "This round hasn't been released to players yet");
  }
  if (leg.status !== 'in_progress') throw new ApiError(400, 'Only an in-progress leg can be submitted for confirmation');
  if (leg.homeFrameScore < leg.raceTo && leg.awayFrameScore < leg.raceTo) {
    throw new ApiError(400, `Neither side has reached this leg's race target (${leg.raceTo}) yet`);
  }
  leg.winnerPlayerId = leg.homeFrameScore >= leg.raceTo ? leg.homePlayerId : leg.awayPlayerId;
  leg.status = 'pending_confirmation';
  leg.homeConfirmed = false;
  leg.awayConfirmed = false;
  writeDb(db);
  const legLabel = `${entrantName(db, null, leg.homePlayerId)} ${leg.homeFrameScore}-${leg.awayFrameScore} ${entrantName(db, null, leg.awayPlayerId)}`;
  for (const u of db.users) {
    if (!u.playerId || u.id === req.auth.user.id) continue;
    if (u.playerId !== leg.homePlayerId && u.playerId !== leg.awayPlayerId) continue;
    pushToUser(u.id, {
      title: 'Result waiting for your confirmation',
      body: `${legLabel} - tap to confirm`,
      url: `/fixtures/${fixture.id}`,
      tag: `confirm-${fixture.id}-${leg.legNumber}`,
      badgeCount: notificationCounts(db, u).total,
    });
  }
  res.json(fixture);
}));

app.post('/api/fixtures/:id/legs/:legNumber/confirm-result', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const { fixture, leg } = findTeamFixtureAndLeg(db, req.params.id, req.params.legNumber);
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  const staff = canConfirmOnBehalf(db, req.auth.user, fixture);
  if (!staff && !isRoundVisible(division, fixture.round)) {
    throw new ApiError(403, "This round hasn't been released to players yet");
  }
  if (leg.status !== 'pending_confirmation') throw new ApiError(400, "This leg's result is not awaiting confirmation");
  const isHome = !!req.auth.user.playerId && leg.homePlayerId === req.auth.user.playerId;
  const isAway = !!req.auth.user.playerId && leg.awayPlayerId === req.auth.user.playerId;
  if (!staff && !isHome && !isAway) {
    throw new ApiError(403, 'Only a nominated player in this leg (or an admin / League Manager) can confirm this leg');
  }
  if (staff) {
    const homeName = entrantName(db, null, leg.homePlayerId);
    const awayName = entrantName(db, null, leg.awayPlayerId);
    const onBehalfOf = [];
    if (!leg.homeConfirmed && !isHome) onBehalfOf.push(homeName);
    if (!leg.awayConfirmed && !isAway) onBehalfOf.push(awayName);
    if (onBehalfOf.length) {
      recordAudit(db, {
        actor: `${req.auth.user.firstName} ${req.auth.user.lastName}`.trim(),
        action: 'fixture.confirm_on_behalf',
        targetType: 'fixture',
        targetId: fixture.id,
        details: `Accepted the submitted result for leg ${leg.legNumber} (${homeName} ${leg.homeFrameScore}-${leg.awayFrameScore} ${awayName}) on behalf of ${onBehalfOf.join(' and ')}`,
      });
    }
    leg.homeConfirmed = true;
    leg.awayConfirmed = true;
  } else {
    if (isHome) leg.homeConfirmed = true;
    if (isAway) leg.awayConfirmed = true;
  }
  if (leg.homeConfirmed && leg.awayConfirmed) {
    leg.status = 'completed';
  }
  recomputeTeamFixture(db, division, fixture);
  writeDb(db);
  res.json(fixture);
}));

app.post('/api/fixtures/:id/legs/:legNumber/dispute-result', requireAuth, asyncRoute((req, res) => {
  const { reason } = req.body || {};
  const db = readDb();
  const { fixture, leg } = findTeamFixtureAndLeg(db, req.params.id, req.params.legNumber);
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  if (!req.auth.user.isAdmin && !isRoundVisible(division, fixture.round)) {
    throw new ApiError(403, "This round hasn't been released to players yet");
  }
  if (leg.status !== 'pending_confirmation') throw new ApiError(400, "This leg's result is not awaiting confirmation");
  const isHome = !!req.auth.user.playerId && leg.homePlayerId === req.auth.user.playerId;
  const isAway = !!req.auth.user.playerId && leg.awayPlayerId === req.auth.user.playerId;
  if (!req.auth.user.isAdmin && !isHome && !isAway) {
    throw new ApiError(403, 'Only a nominated player in this leg (or an admin) can dispute this leg');
  }
  if (!reason || !reason.trim()) {
    throw new ApiError(400, 'A reason is required when disputing a result');
  }
  leg.status = 'disputed';
  leg.winnerPlayerId = null;
  leg.disputeReason = reason.trim();
  recomputeTeamFixture(db, division, fixture);
  writeDb(db);
  res.json(fixture);
}));

app.post('/api/fixtures/:id/legs/:legNumber/reopen', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const { fixture, leg } = findTeamFixtureAndLeg(db, req.params.id, req.params.legNumber);
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  const league = db.leagues.find((l) => l.id === fixture.leagueId);
  assertLeagueAccess(req, league);
  if (!['pending_confirmation', 'disputed'].includes(leg.status)) {
    throw new ApiError(400, 'Only a pending or disputed leg can be reopened');
  }
  leg.status = 'in_progress';
  leg.winnerPlayerId = null;
  leg.disputeReason = null;
  leg.homeConfirmed = false;
  leg.awayConfirmed = false;
  leg.noShowClaim = null;
  recomputeTeamFixture(db, division, fixture);
  recordAudit(db, {
    actor: req.adminSession.label, action: 'fixture.leg_reopen', targetType: 'fixture', targetId: fixture.id,
    details: `Reopened Leg ${leg.legNumber} for further scoring`,
  });
  writeDb(db);
  res.json(fixture);
}));

// ---------- Public: stream overlay (OBS browser source) ----------
// A read-only, unauthenticated summary of one fixture's live score, meant to
// be loaded directly as an OBS "Browser Source" URL - OBS has no way to send
// a login token, so this can't sit behind requireAuth the way
// GET /api/fixtures/:id does. Deliberately public and deliberately narrow:
// it returns just enough to draw a
// scoreboard graphic (entrant names, scores, race/legs target, status), not
// the full fixture record (frame-by-frame history, ids, admin-override
// metadata) that the authenticated fixture endpoint exposes. Works for
// singles, teams, and doubles/triples fixtures alike by normalizing all
// three into the same { home, away } shape up front, so the frontend
// overlay page doesn't need to know which entryType it's rendering.
const OVERLAY_BRACKET_ROLE_LABEL = {
  winners: 'Winners Bracket',
  losers: 'Losers Bracket',
  grand_final: 'Grand Final',
  grand_final_reset: 'Grand Final - Bracket Reset',
};

function buildOverlayFixture(db, division, league, fixture) {
  const isTeams = division.entryType === 'teams';
  const isDoubles = division.entryType === 'doubles';
  const roundLabel = fixture.bracketRole && fixture.bracketRole !== 'single'
    ? (OVERLAY_BRACKET_ROLE_LABEL[fixture.bracketRole] || `Round ${fixture.round}`)
    : `Round ${fixture.round}`;

  let home;
  let away;
  let raceTo = null;
  let legsTotal = null;
  let winner = null;
  let bothEntrantsKnown;

  if (isTeams) {
    const homeTeam = fixture.homeTeamId ? db.teams.find((t) => t.id === fixture.homeTeamId) : null;
    const awayTeam = fixture.awayTeamId ? db.teams.find((t) => t.id === fixture.awayTeamId) : null;
    home = { name: homeTeam ? homeTeam.name : 'TBD', subLabel: null, score: fixture.homeLegsWon };
    away = { name: awayTeam ? awayTeam.name : 'TBD', subLabel: null, score: fixture.awayLegsWon };
    legsTotal = fixture.legs.length;
    bothEntrantsKnown = !!(fixture.homeTeamId && fixture.awayTeamId);
    if (fixture.status === 'completed') {
      winner = fixture.winnerTeamId === null ? 'draw' : (fixture.winnerTeamId === fixture.homeTeamId ? 'home' : 'away');
    }
  } else if (isDoubles) {
    const nameOfPairing = (pairing) => (pairing
      ? { name: pairing.name, subLabel: db.players.filter((p) => pairing.playerIds.includes(p.id)).map((p) => p.name).join(' & ') }
      : { name: 'TBD', subLabel: null });
    const homePairing = fixture.homePlayerId ? db.pairings.find((p) => p.id === fixture.homePlayerId) : null;
    const awayPairing = fixture.awayPlayerId ? db.pairings.find((p) => p.id === fixture.awayPlayerId) : null;
    home = { ...nameOfPairing(homePairing), score: fixture.homeFrameScore };
    away = { ...nameOfPairing(awayPairing), score: fixture.awayFrameScore };
    raceTo = fixture.raceTo;
    bothEntrantsKnown = !!(fixture.homePlayerId && fixture.awayPlayerId);
    if (fixture.status === 'completed') {
      // null means the fixture was force-completed 0-0 by an admin closing
      // the division/league early (closeOutstandingFixtures) rather than
      // actually decided.
      winner = fixture.winnerPlayerId === null ? 'draw' : (fixture.winnerPlayerId === fixture.homePlayerId ? 'home' : 'away');
    }
  } else {
    const homePlayer = fixture.homePlayerId ? db.players.find((p) => p.id === fixture.homePlayerId) : null;
    const awayPlayer = fixture.awayPlayerId ? db.players.find((p) => p.id === fixture.awayPlayerId) : null;
    home = { name: homePlayer ? homePlayer.name : 'TBD', subLabel: null, score: fixture.homeFrameScore };
    away = { name: awayPlayer ? awayPlayer.name : 'TBD', subLabel: null, score: fixture.awayFrameScore };
    raceTo = fixture.raceTo;
    bothEntrantsKnown = !!(fixture.homePlayerId && fixture.awayPlayerId);
    if (fixture.status === 'completed') {
      winner = fixture.winnerPlayerId === null ? 'draw' : (fixture.winnerPlayerId === fixture.homePlayerId ? 'home' : 'away');
    }
  }

  return {
    fixtureId: fixture.id,
    leagueName: league ? league.name : null,
    divisionName: division ? division.name : null,
    roundLabel,
    entryType: division.entryType,
    status: fixture.status,
    bothEntrantsKnown,
    home,
    away,
    raceTo,
    legsTotal,
    winner,
  };
}

app.get('/api/overlay/fixtures/:id', asyncRoute((req, res) => {
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  const league = db.leagues.find((l) => l.id === fixture.leagueId);
  res.json(buildOverlayFixture(db, division, league, fixture));
}));

// ---------- Public: Arena big-display view ----------
// A read-only, unauthenticated board meant for a TV/monitor at the venue -
// same "no login token available" reasoning as the OBS overlay above, just
// showing the whole league's table schedule for today instead of one
// fixture. Groups today's fixtures by table (using buildOverlayFixture for
// each one, so the shapes stay consistent with the OBS overlay), plus a
// short list of the most recently completed results.
app.get('/api/overlay/leagues/:id/arena', asyncRoute((req, res) => {
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');

  const today = new Date().toISOString().slice(0, 10);
  const leagueFixtures = db.fixtures.filter((f) => f.leagueId === league.id);
  const divisionsById = new Map(db.divisions.map((d) => [d.id, d]));

  const withOverlay = (fixture) => {
    const division = divisionsById.get(fixture.divisionId);
    if (!division) return null;
    return {
      ...buildOverlayFixture(db, division, league, fixture),
      tableId: fixture.tableId,
      scheduledDate: fixture.scheduledDate,
      scheduledTime: fixture.scheduledTime,
    };
  };

  const todaysFixtures = leagueFixtures
    .filter((f) => f.status !== 'completed' && (f.scheduledDate === today || f.status === 'in_progress'))
    .map(withOverlay)
    .filter(Boolean);

  const recentResults = leagueFixtures
    .filter((f) => f.status === 'completed')
    .sort((a, b) => new Date(b.scheduledDate || 0) - new Date(a.scheduledDate || 0))
    .slice(0, 8)
    .map(withOverlay)
    .filter(Boolean);

  const tables = league.tables.map((table) => ({
    ...table,
    fixture: todaysFixtures.find((f) => f.tableId === table.id) || null,
  }));
  const unscheduled = todaysFixtures.filter((f) => !f.tableId);

  res.json({
    leagueId: league.id,
    leagueName: league.name,
    generatedAt: new Date().toISOString(),
    tables,
    unscheduled,
    recentResults,
  });
}));

// ---------- Public: League Table & League Fixtures (embeddable pages) ----------
// Two more read-only, unauthenticated endpoints, same reasoning as the OBS
// overlay and Arena board above (no login available to the visitor), but
// aimed at being embedded (e.g. an <iframe>) on another site rather than an
// OBS scene or a venue TV - a running "League Table" and "League Fixtures"
// view of a whole league. Standings reuse hydrateDivision unmodified (same
// numbers a logged-in player would see - standings aren't gated by round
// visibility, see the comment on GET /api/divisions/:id above), but the
// fixture list *is* filtered by isRoundVisible, same as a non-admin account
// gets on the division page - a public embed must never show a round before
// an admin has released it, or "Manage Fixtures" round-release stops
// meaning anything.

app.get('/api/public/leagues/:id/table', asyncRoute((req, res) => {
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');

  const divisions = db.divisions
    .filter((d) => d.leagueId === league.id)
    .sort((a, b) => a.order - b.order)
    .map((division) => {
      const hydrated = hydrateDivision(db, division);
      return {
        divisionId: division.id,
        divisionName: division.name,
        entryType: division.entryType,
        scheduling: division.scheduling,
        status: division.status || 'active',
        standings: hydrated.standings,
      };
    });

  res.json({
    leagueId: league.id,
    leagueName: league.name,
    generatedAt: new Date().toISOString(),
    divisions,
  });
}));

function buildPublicFixture(db, division, league, fixture) {
  if (!division) return null;
  return {
    ...buildOverlayFixture(db, division, league, fixture),
    divisionId: division.id,
    round: fixture.round,
    scheduledDate: fixture.scheduledDate,
    scheduledTime: fixture.scheduledTime,
  };
}

app.get('/api/public/leagues/:id/fixtures', asyncRoute((req, res) => {
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');

  const divisionsById = new Map(db.divisions.filter((d) => d.leagueId === league.id).map((d) => [d.id, d]));

  const fixtures = db.fixtures
    .filter((f) => f.leagueId === league.id)
    .filter((f) => isRoundVisible(divisionsById.get(f.divisionId), f.round))
    .map((f) => buildPublicFixture(db, divisionsById.get(f.divisionId), league, f))
    .filter(Boolean)
    .sort((a, b) => {
      // Anything still to be decided sorts first (soonest scheduled date
      // first, unscheduled fixtures last within that group); completed
      // fixtures (including ones force-completed 0-0 by close-early - see
      // fixture.closedEarly) sort after, most recent first.
      const aDone = a.status === 'completed';
      const bDone = b.status === 'completed';
      if (aDone !== bDone) return aDone ? 1 : -1;
      if (aDone) return new Date(b.scheduledDate || 0) - new Date(a.scheduledDate || 0);
      if (!a.scheduledDate && !b.scheduledDate) return 0;
      if (!a.scheduledDate) return 1;
      if (!b.scheduledDate) return -1;
      return new Date(a.scheduledDate) - new Date(b.scheduledDate);
    });

  res.json({
    leagueId: league.id,
    leagueName: league.name,
    generatedAt: new Date().toISOString(),
    fixtures,
  });
}));

// ---------- Public: League Interests (embeddable, read-only) ----------
// A public, unauthenticated view of who has registered interest in a
// league - name + whether their entry fee is paid, nothing else (no
// player ids, no admin actions). Same reasoning as the League
// Table/Fixtures endpoints above (no login available to the visitor), but
// scoped to League Interests rather than standings/fixtures. Includes both
// 'pending' and 'assigned' registrations (anyone who registered and hasn't
// been declined) - unlike the admin-only GET /api/leagues/:id/league-
// interests above, which is pending-only because it's a to-do list for
// bulk-assign. `paid` is a simple boolean (confirmed or waived both count
// as paid) rather than exposing the internal unpaid/confirmed/waived
// wording; it's only meaningful when `paymentRequired` is true.
app.get('/api/public/leagues/:id/interests', asyncRoute((req, res) => {
  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.id);
  if (!league) throw new ApiError(404, 'League not found');

  const paymentRequired = !!(league.payment && league.payment.required);
  const interests = db.leagueInterests
    .filter((r) => r.leagueId === league.id && r.status !== 'declined')
    .map((r) => {
      const player = db.players.find((p) => p.id === r.playerId);
      let paid = null;
      if (paymentRequired) {
        const paymentRecord = db.leaguePayments.find((p) => p.leagueId === league.id && p.playerId === r.playerId);
        paid = !!paymentRecord && (paymentRecord.status === 'confirmed' || paymentRecord.status === 'waived');
      }
      return {
        playerName: player?.name || 'Unknown player',
        paid,
      };
    })
    .sort((a, b) => a.playerName.localeCompare(b.playerName));

  res.json({
    leagueId: league.id,
    leagueName: league.name,
    generatedAt: new Date().toISOString(),
    paymentRequired,
    interests,
  });
}));

// ---------- Public: Division Table & Division Fixtures (embeddable pages) ----------
// Same reasoning/pattern as the League Table/Fixtures endpoints above, but
// scoped to a single division rather than every division in a league - for
// embedding one division's standings/fixtures on its own page elsewhere
// (e.g. a dedicated "Division 3" page on another site), rather than a whole
// league's worth of divisions on one embed.

app.get('/api/public/divisions/:id/table', asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  const hydrated = hydrateDivision(db, division);

  res.json({
    divisionId: division.id,
    divisionName: division.name,
    leagueId: division.leagueId,
    leagueName: league ? league.name : null,
    entryType: division.entryType,
    scheduling: division.scheduling,
    status: division.status || 'active',
    generatedAt: new Date().toISOString(),
    standings: hydrated.standings,
  });
}));

app.get('/api/public/divisions/:id/fixtures', asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);

  const fixtures = db.fixtures
    .filter((f) => f.divisionId === division.id)
    .filter((f) => isRoundVisible(division, f.round))
    .map((f) => buildPublicFixture(db, division, league, f))
    .filter(Boolean)
    .sort((a, b) => {
      const aDone = a.status === 'completed';
      const bDone = b.status === 'completed';
      if (aDone !== bDone) return aDone ? 1 : -1;
      if (aDone) return new Date(b.scheduledDate || 0) - new Date(a.scheduledDate || 0);
      if (!a.scheduledDate && !b.scheduledDate) return 0;
      if (!a.scheduledDate) return 1;
      if (!b.scheduledDate) return -1;
      return new Date(a.scheduledDate) - new Date(b.scheduledDate);
    });

  res.json({
    divisionId: division.id,
    divisionName: division.name,
    leagueId: division.leagueId,
    leagueName: league ? league.name : null,
    generatedAt: new Date().toISOString(),
    fixtures,
  });
}));

// ---------- Public: Division Bracket (embeddable page) ----------
// A read-only, unauthenticated view of one single-elimination knockout
// division's bracket - same "no login available to an embedded page"
// reasoning as the League Table/Fixtures endpoints above, and built the
// same way: reuse buildOverlayFixture (already computes entrant names,
// scores, bothEntrantsKnown and who won) rather than re-deriving any of
// that, and respect isRoundVisible so an embed can never show a round
// before an admin has released it. Supports both single- and
// double-elimination knockout divisions (round robin's flat standings
// table doesn't fit either chart shape, so anything else still gets a 400)
// - which shape the client should render is told apart by the `scheduling`
// field in the response, since single-elimination's chart needs `matches`
// grouped by a flat `round` plus `totalRounds`, while double-elimination's
// needs each match's `bracketRole`/`nextFixtureId`/`loserNextFixtureId`/
// `resetFixtureId` links instead (see DoubleElimBracketChart.jsx - unlike
// the authenticated division page, this is the only place that chart is
// ever handed those links without also being logged in, so they're
// deliberately included here even though the rest of this endpoint is
// otherwise a deliberately trimmed-down public view).
function buildPublicBracketMatch(db, division, league, fixture) {
  const overlay = buildOverlayFixture(db, division, league, fixture);
  return {
    id: fixture.id,
    round: fixture.round,
    home: overlay.home,
    away: overlay.away,
    status: overlay.status,
    bothEntrantsKnown: overlay.bothEntrantsKnown,
    winnerSide: overlay.winner === 'home' || overlay.winner === 'away' ? overlay.winner : null,
    closedEarly: !!fixture.closedEarly,
  };
}

function buildPublicDoubleElimMatch(db, division, league, fixture) {
  const isTeams = division.entryType === 'teams';
  return {
    ...buildPublicBracketMatch(db, division, league, fixture),
    bracketRole: fixture.bracketRole,
    nextFixtureId: fixture.nextFixtureId || null,
    loserNextFixtureId: fixture.loserNextFixtureId || null,
    resetFixtureId: fixture.resetFixtureId || null,
    // ADEK only - see appendAdaptiveRound. Null for every other format,
    // which names its rounds from bracket position instead.
    roundLabel: fixture.roundLabel || null,
    roundKind: fixture.roundKind || null,
    byeSlot: fixture.byeSlot || null,
    // ADEK's public chart (AdaptiveBracketChart.jsx) has no fixture-to-fixture
    // links to draw from (see that file's header comment) - it reconstructs
    // the bracket tree after the fact by tracing which match each entrant
    // most recently appeared in, which needs their raw id, not just their
    // display name. Every other double-elim format ignores these two fields.
    homeId: (isTeams ? fixture.homeTeamId : fixture.homePlayerId) || null,
    awayId: (isTeams ? fixture.awayTeamId : fixture.awayPlayerId) || null,
  };
}

app.get('/api/public/divisions/:id/bracket', asyncRoute((req, res) => {
  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const isDoubleElim = DOUBLE_ELIM_TYPES.includes(division.scheduling);
  if (division.scheduling !== 'knockout_single_elim' && !isDoubleElim) {
    throw new ApiError(400, 'This endpoint only supports single- or double-elimination knockout divisions');
  }
  const league = db.leagues.find((l) => l.id === division.leagueId);
  const hydrated = hydrateDivision(db, division);

  const visibleFixtures = hydrated.fixtures.filter((f) => isRoundVisible(division, f.round));
  const matches = isDoubleElim
    ? visibleFixtures.map((f) => buildPublicDoubleElimMatch(db, division, league, f))
    : visibleFixtures.map((f) => buildPublicBracketMatch(db, division, league, f));

  res.json({
    divisionId: division.id,
    divisionName: division.name,
    leagueId: division.leagueId,
    leagueName: league ? league.name : null,
    entryType: division.entryType,
    scheduling: division.scheduling,
    status: division.status || 'active',
    totalRounds: isDoubleElim ? null : hydrated.totalRounds,
    generatedAt: new Date().toISOString(),
    matches,
  });
}));

// ---------- Admin score/game override ----------
// Lets an admin directly set a fixture's final score to correct a
// mis-recorded result, bypassing the normal frame-by-frame flow entirely.
// Deliberately blunt: it replaces the recorded frames/legs with just the
// final tally (tagged `adminOverride` so the UI can show it was hand-set
// rather than played out), rather than trying to reconstruct a plausible
// frame history. Re-propagates into the next knockout round if the winner
// changed, but refuses if that would silently overwrite a match that's
// already been played - the admin has to fix the downstream fixture first,
// so a correction can never quietly erase someone else's recorded result.
app.post('/api/fixtures/:id/override', requireAnyAdmin, asyncRoute((req, res) => {
  const { homeScore, awayScore } = req.body;
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  const league = db.leagues.find((l) => l.id === fixture.leagueId);
  assertLeagueAccess(req, league);
  const isTeams = division.entryType === 'teams';

  if (isTeams) {
    if (!fixture.homeTeamId || !fixture.awayTeamId) {
      throw new ApiError(400, 'Both teams for this fixture are not yet known');
    }
  } else if (!fixture.homePlayerId || !fixture.awayPlayerId) {
    throw new ApiError(400, 'Both players for this fixture are not yet known');
  }
  if (!Number.isInteger(homeScore) || !Number.isInteger(awayScore) || homeScore < 0 || awayScore < 0) {
    throw new ApiError(400, 'homeScore and awayScore must be non-negative whole numbers');
  }
  if (!isTeams && homeScore === awayScore) {
    throw new ApiError(400, 'This match cannot end level - set different scores for home and away');
  }

  const oldWinnerId = isTeams ? fixture.winnerTeamId : fixture.winnerPlayerId;
  const newWinnerId = homeScore === awayScore
    ? null
    : homeScore > awayScore
      ? (isTeams ? fixture.homeTeamId : fixture.homePlayerId)
      : (isTeams ? fixture.awayTeamId : fixture.awayPlayerId);

  // Decide whether this override needs to (re-)propagate into the next
  // knockout round by checking what the *destination* fixture currently
  // holds, rather than only comparing newWinnerId to this fixture's own
  // previous winner. The old comparison meant that if an earlier attempt to
  // propagate this fixture's winner never actually landed downstream (for
  // any reason), re-submitting the same correct winner would never
  // re-trigger it - the next round's slot would stay stuck empty forever,
  // since from this fixture's point of view "the winner" never changed.
  // Checking the live downstream state instead makes every override
  // self-healing: it always leaves the next fixture in sync with this one's
  // recorded winner, and still refuses (409, below) whenever doing so would
  // silently overwrite a next fixture that has already been played.
  const next = fixture.nextFixtureId ? db.fixtures.find((f) => f.id === fixture.nextFixtureId) : null;
  const nextCurrentOccupant = next
    ? (isTeams
        ? (fixture.nextFixtureSlot === 'home' ? next.homeTeamId : next.awayTeamId)
        : (fixture.nextFixtureSlot === 'home' ? next.homePlayerId : next.awayPlayerId))
    : null;
  const winnerNeedsPropagating = !!(next && newWinnerId && nextCurrentOccupant !== newWinnerId);

  if (winnerNeedsPropagating) {
    const nextHasStarted = isTeams ? next.legs.some((l) => l.status !== 'pending') : next.frames.length > 0;
    if (nextHasStarted) {
      throw new ApiError(409, 'This result has already progressed to a fixture that has started - override or reset that fixture first');
    }
  }

  if (isTeams) {
    fixture.homeLegsWon = homeScore;
    fixture.awayLegsWon = awayScore;
    fixture.winnerTeamId = newWinnerId;
    fixture.legs = fixture.legs.map((leg) => ({
      ...leg,
      homePlayerId: null,
      awayPlayerId: null,
      frames: [],
      homeFrameScore: 0,
      awayFrameScore: 0,
      status: 'pending',
      winnerPlayerId: null,
    }));
  } else {
    fixture.homeFrameScore = homeScore;
    fixture.awayFrameScore = awayScore;
    fixture.frames = [];
    fixture.winnerPlayerId = newWinnerId;
  }
  fixture.status = 'completed';
  fixture.adminOverride = { at: new Date().toISOString(), by: req.adminSession.label };
  fixture.disputeReason = null;

  if (winnerNeedsPropagating) {
    propagateWinner(db, division, fixture, newWinnerId);
  }
  if (newWinnerId) {
    // Always (re-)propagate the loser too, for the same self-healing reason
    // as above - propagateLoser is a no-op if the losers-bracket
    // destination already holds this loser, so this is always safe.
    const newLoserId = newWinnerId === (isTeams ? fixture.homeTeamId : fixture.homePlayerId)
      ? (isTeams ? fixture.awayTeamId : fixture.awayPlayerId)
      : (isTeams ? fixture.homeTeamId : fixture.homePlayerId);
    propagateLoser(db, division, fixture, newLoserId);
  }
  checkGrandFinalReset(db, division, fixture);

  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'fixture.override',
    targetType: 'fixture',
    targetId: fixture.id,
    details: `Set final score to ${homeScore}-${awayScore}`,
  });

  writeDb(db);
  res.json(fixture);
}));

// ---------- Admin: select bracket winner directly ----------
// A fast path for the admin bracket chart on the Division page: instead of
// recording frames and going through the normal submit/confirm handshake,
// an admin can click a player's (or team's) name directly and declare them
// the winner - for walk-in exhibition rounds, byes settled without playing,
// or any other case where the actual score doesn't matter. Deliberately
// restricted to fixtures that haven't been touched at all yet (status
// 'scheduled', zero frames/no leg activity) - if any score has already been
// recorded, this route refuses and the admin has to use the normal scoring
// flow or the Override Result panel instead, so a quick mis-tap can never
// silently discard real recorded frames. Recorded with an empty frame
// history and `scoreRecorded: false` (rather than a 0-0 score) so the
// bracket chart/fixture page can show "no score recorded" instead of a
// scoreline that looks like a played 0-0 match. Shares the Override
// endpoint's downstream-propagation guard above: refuses if picking this
// winner would overwrite a next-round fixture that's already started.
app.post('/api/fixtures/:id/select-winner', requireAnyAdmin, asyncRoute((req, res) => {
  const { winnerId } = req.body;
  const db = readDb();
  const fixture = db.fixtures.find((f) => f.id === req.params.id);
  if (!fixture) throw new ApiError(404, 'Fixture not found');
  const division = db.divisions.find((d) => d.id === fixture.divisionId);
  const league = db.leagues.find((l) => l.id === fixture.leagueId);
  assertLeagueAccess(req, league);
  const isTeams = division.entryType === 'teams';

  if (isTeams) {
    if (!fixture.homeTeamId || !fixture.awayTeamId) {
      throw new ApiError(400, 'Both teams for this fixture are not yet known');
    }
    if (winnerId !== fixture.homeTeamId && winnerId !== fixture.awayTeamId) {
      throw new ApiError(400, "winnerId must be one of this fixture's two teams");
    }
    if (fixture.status !== 'scheduled' || fixture.legs.some((l) => l.status !== 'pending')) {
      throw new ApiError(400, 'This fixture already has a result recorded - use score entry or the Override Result panel instead');
    }
  } else {
    if (!fixture.homePlayerId || !fixture.awayPlayerId) {
      throw new ApiError(400, 'Both players for this fixture are not yet known');
    }
    if (winnerId !== fixture.homePlayerId && winnerId !== fixture.awayPlayerId) {
      throw new ApiError(400, "winnerId must be one of this fixture's two entrants");
    }
    if (fixture.status !== 'scheduled' || fixture.frames.length > 0) {
      throw new ApiError(400, 'This fixture already has a result recorded - use score entry or the Override Result panel instead');
    }
  }

  const next = fixture.nextFixtureId ? db.fixtures.find((f) => f.id === fixture.nextFixtureId) : null;
  const nextCurrentOccupant = next
    ? (isTeams
        ? (fixture.nextFixtureSlot === 'home' ? next.homeTeamId : next.awayTeamId)
        : (fixture.nextFixtureSlot === 'home' ? next.homePlayerId : next.awayPlayerId))
    : null;
  const winnerNeedsPropagating = !!(next && nextCurrentOccupant !== winnerId);

  if (winnerNeedsPropagating) {
    const nextHasStarted = isTeams ? next.legs.some((l) => l.status !== 'pending') : next.frames.length > 0;
    if (nextHasStarted) {
      throw new ApiError(409, 'This result has already progressed to a fixture that has started - override or reset that fixture first');
    }
  }

  if (isTeams) {
    fixture.homeLegsWon = 0;
    fixture.awayLegsWon = 0;
    fixture.winnerTeamId = winnerId;
    fixture.legs = fixture.legs.map((leg) => ({
      ...leg,
      homePlayerId: null,
      awayPlayerId: null,
      frames: [],
      homeFrameScore: 0,
      awayFrameScore: 0,
      status: 'pending',
      winnerPlayerId: null,
    }));
  } else {
    fixture.homeFrameScore = 0;
    fixture.awayFrameScore = 0;
    fixture.frames = [];
    fixture.winnerPlayerId = winnerId;
  }
  fixture.status = 'completed';
  fixture.adminOverride = { at: new Date().toISOString(), by: req.adminSession.label };
  fixture.scoreRecorded = false;
  fixture.disputeReason = null;

  if (winnerNeedsPropagating) {
    propagateWinner(db, division, fixture, winnerId);
  }
  const loserId = winnerId === (isTeams ? fixture.homeTeamId : fixture.homePlayerId)
    ? (isTeams ? fixture.awayTeamId : fixture.awayPlayerId)
    : (isTeams ? fixture.homeTeamId : fixture.homePlayerId);
  propagateLoser(db, division, fixture, loserId);
  checkGrandFinalReset(db, division, fixture);

  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'fixture.winner_selected',
    targetType: 'fixture',
    targetId: fixture.id,
    details: 'Selected the winner directly from the bracket, without recording a score',
  });

  writeDb(db);
  res.json(fixture);
}));

// ---------- Admin: mid-season player substitution ----------
// Lets an admin swap a player out for a replacement in a singles division
// when someone drops out. The incoming player takes over every fixture that
// hasn't been played yet at all (status 'scheduled'); anything already
// completed, or already partway through (status 'in_progress' - some frames
// recorded), is left exactly as it is so history/stats aren't disturbed -
// those in-progress fixtures are reported back separately so the admin
// knows they still reference the outgoing player and need to be finished or
// overridden first if they should change hands too.
//
// `reason` distinguishes two situations that reassign fixtures identically
// but differ in one way: whether the outgoing player still belongs on the
// division's roster afterwards.
//   - 'substitution' (default): a like-for-like swap - the outgoing player
//     stays on the roster (their played-so-far record keeps showing in the
//     League Table and their profile); the incoming player is added
//     alongside them, not swapped in for them, since their history is a
//     separate thing.
//   - 'retirement': the outgoing player is leaving the league, not being
//     temporarily covered for. Their remaining fixtures are handed over
//     exactly the same way, but they're also removed from
//     division.playerIds, so their row disappears from the League Table
//     going forward. Matches they already completed are untouched, so
//     opponents' won/lost/frame counts from those games still stand -
//     computeStandings derives every row purely from that row's own
//     fixtures, so removing the retiree from playerIds only removes their
//     own row, it doesn't touch anyone else's numbers. Their full match
//     history still shows on their own player profile page regardless.
// There's no "reset scores and start the incoming player from zero" option
// yet - that's a bigger, separate feature if it's ever needed.
app.post('/api/divisions/:id/substitute-player', requireAnyAdmin, asyncRoute((req, res) => {
  const { outgoingPlayerId, incomingPlayerId, reason = 'substitution' } = req.body;
  if (!outgoingPlayerId || !incomingPlayerId) {
    throw new ApiError(400, 'outgoingPlayerId and incomingPlayerId are required');
  }
  if (outgoingPlayerId === incomingPlayerId) {
    throw new ApiError(400, 'The replacement must be a different player from the one dropping out');
  }
  if (!['substitution', 'retirement'].includes(reason)) {
    throw new ApiError(400, "reason must be 'substitution' or 'retirement'");
  }

  const db = readDb();
  const division = db.divisions.find((d) => d.id === req.params.id);
  if (!division) throw new ApiError(404, 'Division not found');
  const league = db.leagues.find((l) => l.id === division.leagueId);
  assertLeagueAccess(req, league);
  if (division.entryType !== 'singles') {
    throw new ApiError(400, 'Player substitution is only available for singles divisions right now');
  }
  if (!division.playerIds.includes(outgoingPlayerId)) {
    throw new ApiError(400, 'That player is not registered in this division');
  }
  if (division.playerIds.includes(incomingPlayerId)) {
    throw new ApiError(400, 'That replacement is already registered in this division');
  }

  const incoming = registeredPlayers(db).find((p) => p.id === incomingPlayerId);
  if (!incoming) throw new ApiError(400, 'Only registered, active users can be added as players - pick a name from the list');
  assertPaymentCleared(db, division, incoming.id);
  const outgoing = db.players.find((p) => p.id === outgoingPlayerId);

  const divisionFixtures = db.fixtures.filter((f) => f.divisionId === division.id);
  const swapped = [];
  const blockedInProgress = [];

  for (const fixture of divisionFixtures) {
    const isHome = fixture.homePlayerId === outgoingPlayerId;
    const isAway = fixture.awayPlayerId === outgoingPlayerId;
    if (!isHome && !isAway) continue;

    if (fixture.status === 'completed') continue; // already played - history stays as-is
    if (fixture.status === 'in_progress') {
      blockedInProgress.push({ fixtureId: fixture.id, round: fixture.round });
      continue; // has frames already recorded against the outgoing player
    }
    // status === 'scheduled': nobody has played this yet, safe to hand over
    if (isHome) fixture.homePlayerId = incomingPlayerId;
    else fixture.awayPlayerId = incomingPlayerId;
    swapped.push({ fixtureId: fixture.id, round: fixture.round });
  }

  division.playerIds.push(incomingPlayerId);
  if (reason === 'retirement') {
    division.playerIds = division.playerIds.filter((id) => id !== outgoingPlayerId);
  }
  if (!division.substitutions) division.substitutions = [];
  division.substitutions.push({
    id: uuid(),
    outgoingPlayerId,
    outgoingPlayerName: outgoing ? outgoing.name : 'Unknown player',
    incomingPlayerId,
    incomingPlayerName: incoming.name,
    reason,
    at: new Date().toISOString(),
    by: req.adminSession.label,
    fixturesSwapped: swapped.length,
  });

  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'division.substitute_player',
    targetType: 'division',
    targetId: division.id,
    details: reason === 'retirement'
      ? `${outgoing ? outgoing.name : 'A player'} retired from "${division.name}" - removed from the League Table, ${incoming.name} took over ${swapped.length} remaining fixture(s)`
      : `Swapped ${outgoing ? outgoing.name : 'a player'} out for ${incoming.name} in "${division.name}" (${swapped.length} remaining fixture(s) reassigned)`,
  });

  writeDb(db);
  res.json({ division: hydrateDivision(db, division), swapped, blockedInProgress, reason });
}));

// ---------- Players ----------

app.get('/api/players', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  res.json(db.players);
}));

app.get('/api/players/:id', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const profile = buildPlayerProfile(db, req.params.id);
  if (!profile) throw new ApiError(404, 'Player not found');
  res.json(profile);
}));

// Player profile > "Venue Visits" and "Memberships" cards (Matt,
// 2026-09-25). Visits come from db.venueVisits (card / bar tag check-ins,
// pruned after 400 days), one row per venue with a count and the last
// visit. Memberships are the account's venueMemberships entries (view
// only). Private: the player themselves and Overall Admins see every
// venue; a Venue Manager sees only the venues they manage; anyone else
// gets 403 (the page hides the cards). A roster player with no linked
// account answers { linked: false }.
app.get('/api/players/:id/venues', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const viewer = req.auth.user;
  const player = db.players.find((p) => p.id === req.params.id);
  if (!player) throw new ApiError(404, 'Player not found');
  const account = db.users.find((u) => u.playerId === player.id) || null;
  const isOwn = !!viewer.playerId && viewer.playerId === player.id;
  let allowed = null; // null = every venue
  if (!isOwn && !viewer.isAdmin) {
    if (!viewer.isVenueManager) throw new ApiError(403, 'Only the player, an admin or a Venue Manager can see this');
    allowed = new Set((db.venues || [])
      .filter((v) => Array.isArray(v.managerUserIds) && v.managerUserIds.includes(viewer.id))
      .map((v) => v.id));
  }
  if (!account) return res.json({ linked: false, visits: [], memberships: [] });
  const venueName = new Map((db.venues || []).map((v) => [v.id, v.name]));
  const inScope = (venueId) => allowed === null || allowed.has(venueId);

  const byVenue = new Map();
  for (const v of db.venueVisits || []) {
    if (v.userId !== account.id || !inScope(v.venueId)) continue;
    const row = byVenue.get(v.venueId) || { venueId: v.venueId, venueName: venueName.get(v.venueId) || 'Deleted venue', count: 0, lastAt: null, list: [] };
    row.count += 1;
    if (!row.lastAt || v.at > row.lastAt) row.lastAt = v.at;
    // Each visit for the tap-to-expand detail (Matt, 2026-09-26): when and how.
    row.list.push({ id: v.id, at: v.at, source: v.source });
    byVenue.set(v.venueId, row);
  }
  const visits = [...byVenue.values()]
    .map((row) => ({ ...row, list: row.list.sort((a, b) => (a.at < b.at ? 1 : -1)) }))
    .sort((a, b) => b.count - a.count || (a.lastAt < b.lastAt ? 1 : -1));

  // Venues with memberships switched off (2026-10-12) have no membership to show.
  const memberships = venueMembershipsOf(account)
    .filter((m) => inScope(m.venueId) && venueMembershipOn((db.venues || []).find((v) => v.id === m.venueId)))
    .map((m) => ({
      venueId: m.venueId,
      venueName: venueName.get(m.venueId) || 'Deleted venue',
      startDate: m.startDate || null,
      renewalDate: m.renewalDate || null,
    }))
    .sort((a, b) => a.venueName.localeCompare(b.venueName));

  res.json({ linked: true, visits, memberships });
}));

// ---------- Admin: user management ----------
// Everything here requires requireAdmin (isAdmin: true on the account).
// There's no protection against an admin demoting/suspending themselves in
// this v1 - keep at least one other working admin account around if you're
// experimenting with permissions.

app.get('/api/admin/users', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const q = (req.query.q || '').trim().toLowerCase();
  let users = db.users;
  if (q) {
    users = users.filter((u) =>
      `${u.firstName} ${u.lastName}`.toLowerCase().includes(q) ||
      u.email.toLowerCase().includes(q) ||
      u.teamName.toLowerCase().includes(q)
    );
  }
  users = [...users].sort((a, b) => a.lastName.localeCompare(b.lastName));
  res.json(users.map(publicUser));
}));

app.get('/api/admin/users/:id', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const user = db.users.find((u) => u.id === req.params.id);
  if (!user) throw new ApiError(404, 'User not found');
  res.json(publicUser(user));
}));

// Looks up the registered account (if any) linked to a Player roster entry -
// backs the admin "edit this player's account" panel on the player profile
// page (PlayerProfile.jsx), which needs to go from a `playerId` (the profile
// being viewed) to the `User` record that actually owns name/email/phone/etc.
// Not every Player has a linked account (older seed/demo data can have bare
// Player rows with no registered user) - `user: null` signals that case so
// the frontend can show "no registered account" instead of an edit form.
app.get('/api/admin/users/by-player/:playerId', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const user = db.users.find((u) => u.playerId === req.params.playerId) || null;
  res.json({ user: publicUser(user) });
}));

app.patch('/api/admin/users/:id', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const user = db.users.find((u) => u.id === req.params.id);
  if (!user) throw new ApiError(404, 'User not found');
  applyProfileFields(db, user, req.body);
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'user.edit',
    targetType: 'user',
    targetId: user.id,
    details: `Edited profile for ${user.firstName} ${user.lastName}`,
  });
  writeDb(db);
  res.json(publicUser(user));
}));

// Sets isAdmin/isCaptain in one call - replaces the old single-value `role`
// toggle now that an account can be both, either or neither.
app.post('/api/admin/users/:id/permissions', requireAdmin, asyncRoute((req, res) => {
  const { isAdmin, isCaptain, isLeagueManager, isVenueManager, isBarStaff, isReferee, venuePortalDefault, playerPortalDisabled } = req.body;
  const db = readDb();
  const user = db.users.find((u) => u.id === req.params.id);
  if (!user) throw new ApiError(404, 'User not found');
  const changes = [];
  // Referee flag (2026-09-23): marks an account as available to referee -
  // it then appears in the fixture page's referee dropdown for leagues it
  // plays in or manages (see GET /api/fixtures/:id/referee-candidates).
  if (isReferee !== undefined && !!isReferee !== !!user.isReferee) {
    user.isReferee = !!isReferee;
    changes.push(user.isReferee ? 'marked as referee' : 'unmarked as referee');
  }
  if (isAdmin !== undefined && !!isAdmin !== user.isAdmin) {
    user.isAdmin = !!isAdmin;
    changes.push(user.isAdmin ? 'granted admin' : 'revoked admin');
  }
  if (isCaptain !== undefined && !!isCaptain !== user.isCaptain) {
    user.isCaptain = !!isCaptain;
    changes.push(user.isCaptain ? 'marked as captain' : 'unmarked as captain');
  }
  // Revoking League Manager also strips their access to every league they
  // were assigned to, rather than leaving orphaned entries in
  // league.managerUserIds that a re-grant would silently reactivate.
  if (isLeagueManager !== undefined && !!isLeagueManager !== user.isLeagueManager) {
    user.isLeagueManager = !!isLeagueManager;
    changes.push(user.isLeagueManager ? 'granted League Manager' : 'revoked League Manager');
    if (!user.isLeagueManager) {
      for (const league of db.leagues) {
        if (Array.isArray(league.managerUserIds) && league.managerUserIds.includes(user.id)) {
          league.managerUserIds = league.managerUserIds.filter((id) => id !== user.id);
        }
      }
    }
  }
  // Same pattern as League Manager above, for Membership Management's Venue
  // Manager flag - revoking it also strips scoped access to every venue
  // they were assigned to (venue.managerUserIds), rather than leaving a
  // stale grant a re-flag would silently reactivate.
  if (isVenueManager !== undefined && !!isVenueManager !== user.isVenueManager) {
    user.isVenueManager = !!isVenueManager;
    changes.push(user.isVenueManager ? 'granted Venue Manager' : 'revoked Venue Manager');
    if (!user.isVenueManager) {
      // No longer a Venue Manager, so the "land on the portal" tick goes too.
      if (!user.isBarStaff) user.venuePortalDefault = false;
      // ...and so does "Player Portal off" (it only applies to Venue Managers).
      if (!user.isBarStaff) user.playerPortalDisabled = false;
      for (const venue of db.venues) {
        if (Array.isArray(venue.managerUserIds) && venue.managerUserIds.includes(user.id)) {
          venue.managerUserIds = venue.managerUserIds.filter((id) => id !== user.id);
        }
      }
    }
  }
  // Bar Staff flag (2026-10-10): lets the account use the Bar Staff Portal for
  // the venue(s) it is a member of (user.venueMemberships) - no separate venue
  // assignment, see assertVenueAccess in userAuth.js.
  if (isBarStaff !== undefined && !!isBarStaff !== !!user.isBarStaff) {
    user.isBarStaff = !!isBarStaff;
    changes.push(user.isBarStaff ? 'granted Bar Staff' : 'revoked Bar Staff');
    if (!user.isBarStaff && !user.isVenueManager) {
      user.venuePortalDefault = false;
      user.playerPortalDisabled = false;
    }
  }
  // Venue Manager Portal as the login landing page (2026-10-01). Only an
  // account that is a Venue Manager can have it ticked. Overall Admins always
  // land on the Admin Portal regardless (see Login.jsx).
  if (venuePortalDefault !== undefined && !!venuePortalDefault !== !!user.venuePortalDefault) {
    if (venuePortalDefault && !user.isVenueManager && !user.isBarStaff) {
      throw new ApiError(400, 'Grant Venue Manager or Bar Staff first - only they can land on a staff portal');
    }
    user.venuePortalDefault = !!venuePortalDefault;
    changes.push(user.venuePortalDefault ? 'set Venue Manager Portal as login landing page' : 'cleared Venue Manager Portal as login landing page');
  }
  // Player Portal off (2026-10-01): for a venue-manager-only account (e.g. a
  // venue's staff login) that isn't a player. Only a Venue Manager can have it
  // set; the client then hides the Player Portal link and redirects / and
  // /account to the Venue Manager Portal (see App.jsx RequirePlayerPortal).
  if (playerPortalDisabled !== undefined && !!playerPortalDisabled !== !!user.playerPortalDisabled) {
    if (playerPortalDisabled && !user.isVenueManager && !user.isBarStaff) {
      throw new ApiError(400, 'Grant Venue Manager or Bar Staff first - only they can have the Player Portal switched off');
    }
    user.playerPortalDisabled = !!playerPortalDisabled;
    changes.push(user.playerPortalDisabled ? 'switched Player Portal off' : 'switched Player Portal back on');
  }
  if (changes.length > 0) {
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'user.permissions',
      targetType: 'user',
      targetId: user.id,
      details: `${user.firstName} ${user.lastName}: ${changes.join(', ')}`,
    });
  }
  writeDb(db);
  res.json(publicUser(user));
}));

// Sets (or clears) which Venue this account belongs to - a plain data field
// on every account type (player, captain, league manager, admin), not a
// permission, so it's deliberately its own route rather than folded into
// either applyProfileFields (which POST /api/users/me also uses - Venue is
// admin-set only, never self-service) or the boolean-flag permissions route
// above. See the "---------- Venues ----------" section further down for
// how a venue is created/managed.
// Venue memberships, admin side (Matt, 2026-09-25): a player can be a
// member of several venues, each with its own optional start/end dates.
// Upsert: POST { venueId, startDate?, renewalDate? } (dates YYYY-MM-DD or
// null/''); remove: DELETE .../venue-memberships/:venueId.
app.post('/api/admin/users/:id/venue-memberships', requireAdmin, asyncRoute((req, res) => {
  const { venueId, startDate = null, renewalDate = null } = req.body || {};
  const db = readDb();
  const user = db.users.find((u) => u.id === req.params.id);
  if (!user) throw new ApiError(404, 'User not found');
  const venue = db.venues.find((v) => v.id === venueId);
  if (!venue) throw new ApiError(404, 'Venue not found');
  const start = startDate || null;
  const end = renewalDate || null;
  if ((start && !ISO_DATE_RE.test(start)) || (end && !ISO_DATE_RE.test(end))) throw new ApiError(400, 'Dates must be YYYY-MM-DD');
  const existed = !!membershipAt(user, venue.id);
  const m = ensureMembership(user, venue.id);
  const prev = { start: m.startDate, end: m.renewalDate };
  m.startDate = start;
  m.renewalDate = end;
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'user.venueMembership',
    targetType: 'user',
    targetId: user.id,
    details: existed
      ? `Set ${user.firstName} ${user.lastName}'s membership at "${venue.name}" to start=${start || 'none'}, end=${end || 'none'} (was start=${prev.start || 'none'}, end=${prev.end || 'none'})`
      : `Added ${user.firstName} ${user.lastName} to "${venue.name}" (start=${start || 'none'}, end=${end || 'none'})`,
  });
  writeDb(db);
  res.json(publicUser(user));
}));

app.delete('/api/admin/users/:id/venue-memberships/:venueId', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const user = db.users.find((u) => u.id === req.params.id);
  if (!user) throw new ApiError(404, 'User not found');
  if (membershipAt(user, req.params.venueId)) {
    const venue = db.venues.find((v) => v.id === req.params.venueId);
    removeMembership(user, req.params.venueId);
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'user.venueMembership',
      targetType: 'user',
      targetId: user.id,
      details: `Removed ${user.firstName} ${user.lastName} from "${venue ? venue.name : req.params.venueId}"`,
    });
    writeDb(db);
  } else if (pruneLeftMemberships(user).some((x) => x.venueId === req.params.venueId)) {
    // Membership details kept after the player left the venue (2026-10-08):
    // an admin can delete them before the end date.
    const venue = db.venues.find((v) => v.id === req.params.venueId);
    user.leftVenueMemberships = user.leftVenueMemberships.filter((x) => x.venueId !== req.params.venueId);
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'user.venueMembership',
      targetType: 'user',
      targetId: user.id,
      details: `Deleted ${user.firstName} ${user.lastName}'s kept membership details for "${venue ? venue.name : req.params.venueId}"`,
    });
    writeDb(db);
  }
  res.json(publicUser(user));
}));

// Replaced by the venue-memberships routes above; an old cached page that
// still calls these is told to reload rather than silently doing the wrong thing.
app.post('/api/admin/users/:id/venue', requireAdmin, (req, res) => {
  res.status(410).json({ error: 'This page is out of date - please reload it.' });
});
app.post('/api/admin/users/:id/membership-dates', requireAdmin, (req, res) => {
  res.status(410).json({ error: 'This page is out of date - please reload it.' });
});

app.post('/api/admin/users/:id/status', requireAdmin, asyncRoute((req, res) => {
  const { status } = req.body;
  if (!STATUSES.includes(status)) throw new ApiError(400, `status must be one of: ${STATUSES.join(', ')}`);
  const db = readDb();
  const user = db.users.find((u) => u.id === req.params.id);
  if (!user) throw new ApiError(404, 'User not found');
  user.status = status;
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'user.status',
    targetType: 'user',
    targetId: user.id,
    details: `Set status of ${user.firstName} ${user.lastName} to ${status}`,
  });
  writeDb(db);
  res.json(publicUser(user));
}));

app.post('/api/admin/users/:id/reset-password', requireAdmin, asyncRoute((req, res) => {
  const { newPassword } = req.body;
  if (!newPassword || newPassword.length < 8) {
    throw new ApiError(400, 'New password must be at least 8 characters');
  }
  const db = readDb();
  const user = db.users.find((u) => u.id === req.params.id);
  if (!user) throw new ApiError(404, 'User not found');
  user.passwordHash = hashPassword(newPassword);
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'user.reset_password',
    targetType: 'user',
    targetId: user.id,
    details: `Force-reset password for ${user.firstName} ${user.lastName}`,
  });
  writeDb(db);
  res.json({ ok: true });
}));

// Generates a one-time password-reset link for a user and hands it straight
// back to the admin (no SMTP/email-sending is wired up in this self-hosted
// v1 - see the README roadmap), rather than silently setting a new password
// the way "Force Password Reset" above does. The admin is expected to relay
// the link to the player themselves (text, email, WhatsApp, whatever) - the
// link is also logged server-side as a fallback if it gets lost before it's
// sent on. Tokens are single-use and expire after 1 hour; visiting the link
// takes the player to POST /api/auth/reset-password/:token, which is public
// since a lost-password player isn't logged in to prove who they are any
// other way.
app.post('/api/admin/users/:id/send-reset-link', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const user = db.users.find((u) => u.id === req.params.id);
  if (!user) throw new ApiError(404, 'User not found');

  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + 60 * 60 * 1000; // 1 hour
  db.passwordResets.push({
    id: uuid(),
    userId: user.id,
    token,
    createdAt: new Date().toISOString(),
    expiresAt,
    usedAt: null,
  });

  const origin = baseUrlFor(req);
  const resetLink = `${origin}/reset-password?token=${token}`;

  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'user.send_reset_link',
    targetType: 'user',
    targetId: user.id,
    details: `Generated a password reset link for ${user.firstName} ${user.lastName} (${user.email})`,
  });
  writeDb(db);

  // Stand-in for actually emailing the link - see README "Password reset
  // links" for why. Printed here so it's recoverable from server logs even
  // if the admin closes the tab before copying it.
  console.log(`[password reset] ${user.email}: ${resetLink}`);

  // Also email the link to the player (MailerSend). The link is still returned
  // so the admin can relay it manually if the email is skipped or fails.
  const first = user.firstName || 'there';
  sendMail({
    to: user.email,
    toName: `${user.firstName || ''} ${user.lastName || ''}`.trim() || undefined,
    subject: 'Reset your Cue Sense password',
    text: `Hi ${first},\n\nAn administrator has sent you a link to reset your Cue Sense password:\n${resetLink}\n\nThe link works once and expires in 1 hour. If you weren't expecting this, you can ignore this email.`,
    html: emailHtml('Reset your password', `<p>Hi ${escapeHtml(first)},</p><p>An administrator has sent you a link to reset your Cue Sense password.</p><p><a href="${escapeHtml(resetLink)}" style="display:inline-block;background:#166534;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Reset password</a></p><p style="color:#555;font-size:13px">The link works once and expires in 1 hour. If you weren't expecting this, you can ignore this email.</p>`),
  }).then((mail) => {
    res.json({ resetLink, expiresAt, email: user.email, emailed: mail.sent, emailError: mail.sent ? undefined : (mail.skipped ? 'Email sending is not configured' : mail.error) });
  });
}));

// Whether a user account has ever actually been used anywhere in the data -
// added to a division roster, put on a team/pairing, played in a fixture
// (singles or as a leg player on a team fixture), captured in Roll of
// Honour, or assigned as a league manager. An account that's clean on every
// one of these can be hard-deleted with nothing left dangling; one that
// isn't can't, since removing it would leave fixtures/results/roll of
// honour entries pointing at a player id that no longer resolves to
// anyone - the account should be suspended (see POST .../status) instead.
function userInUse(db, userId) {
  if (db.divisions.some((d) => d.playerIds.includes(userId))) return true;
  if (db.teams.some((t) => t.playerIds.includes(userId))) return true;
  if (db.pairings.some((p) => p.playerIds.includes(userId))) return true;
  if (db.fixtures.some((f) => {
    if (f.homePlayerId === userId || f.awayPlayerId === userId) return true;
    if (Array.isArray(f.legs) && f.legs.some((leg) => leg.homePlayerId === userId || leg.awayPlayerId === userId)) return true;
    return false;
  })) return true;
  if (db.rollOfHonour.some((r) => r.championId === userId)) return true;
  if (db.leagues.some((l) => Array.isArray(l.managerUserIds) && l.managerUserIds.includes(userId))) return true;
  return false;
}

// Bulk-deletes user accounts straight from Manage Users' tick-box selection.
// Each requested id is checked independently with userInUse above - accounts
// with any league/match history are skipped (reported back so the admin
// knows why) rather than silently ignored or force-deleted, since force-
// deleting one would leave a fixture, team roster, or Roll of Honour entry
// referencing a player id that no longer exists. Genuinely unused accounts
// (created by mistake, a duplicate, or someone who registered but was never
// added to anything) are removed outright - this is the one place a user
// account can be permanently deleted rather than just suspended.
app.post('/api/admin/users/bulk-delete', requireAdmin, asyncRoute((req, res) => {
  const { userIds } = req.body;
  if (!Array.isArray(userIds) || userIds.length === 0) {
    throw new ApiError(400, 'userIds must be a non-empty array');
  }
  const db = readDb();
  const deleted = [];
  const blocked = [];

  for (const userId of userIds) {
    const user = db.users.find((u) => u.id === userId);
    if (!user) {
      blocked.push({ id: userId, name: 'Unknown', reason: 'Account not found (already deleted?)' });
      continue;
    }
    if (userInUse(db, userId)) {
      blocked.push({
        id: userId,
        name: `${user.firstName} ${user.lastName}`,
        reason: 'Has league/match history - suspend the account instead of deleting it',
      });
      continue;
    }
    deleted.push({ id: userId, name: `${user.firstName} ${user.lastName}`, email: user.email });
  }

  if (deleted.length > 0) {
    const deletedIds = new Set(deleted.map((d) => d.id));
    db.users = db.users.filter((u) => !deletedIds.has(u.id));
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'user.bulk_delete',
      targetType: 'user',
      targetId: deleted.map((d) => d.id).join(','),
      details: `Deleted ${deleted.length} account(s): ${deleted.map((d) => `${d.name} (${d.email})`).join(', ')}`,
    });
    writeDb(db);
  }

  res.json({ deleted, blocked });
}));

// Bulk-imports user accounts straight from Manage Users, independent of any
// season or division - each row becomes a full account (generated temporary
// password handed back once, same as the Season Setup Wizard's import) with
// no roster assignment; add people to a specific division/team afterwards
// from that division's own roster page. A row whose email already matches
// an existing account is skipped (reported back, not treated as an error)
// rather than silently overwriting that account. Shares createUserAccount
// with the wizard's per-season import
// (POST /api/admin/seasons/:leagueId/import-players) - this is just a second
// entry point into the same account-creation logic for when there's no
// season context, e.g. onboarding a batch of players before deciding which
// league they'll go in.
app.post('/api/admin/users/import', requireAdmin, asyncRoute((req, res) => {
  const { rows } = req.body;
  if (!Array.isArray(rows) || rows.length === 0) throw new ApiError(400, 'rows must be a non-empty array');

  const db = readDb();
  const created = [];
  const skipped = [];
  const errors = [];

  rows.forEach((row, index) => {
    const rowNum = index + 1;
    try {
      const firstName = (row.firstName || '').trim();
      const lastName = (row.lastName || '').trim();
      const email = (row.email || '').trim();
      const teamName = (row.teamName || '').trim() || 'Unassigned';
      const classification = (row.classification || '').trim().toUpperCase() || null;
      const isAdminFlag = row.isAdmin === true || String(row.isAdmin).trim().toLowerCase() === 'true' || String(row.isAdmin).trim() === '1';
      const isCaptain = row.isCaptain === true || String(row.isCaptain).trim().toLowerCase() === 'true' || String(row.isCaptain).trim() === '1';
      const isLeagueManagerFlag = row.isLeagueManager === true || String(row.isLeagueManager).trim().toLowerCase() === 'true' || String(row.isLeagueManager).trim() === '1';

      if (!firstName) throw new Error('firstName is required');
      if (!lastName) throw new Error('lastName is required');
      if (!email) throw new Error('email is required');
      if (classification && !CLASSIFICATIONS.includes(classification)) {
        throw new Error(`classification must be one of: ${CLASSIFICATIONS.join(', ')}`);
      }

      const normalizedEmail = email.toLowerCase();
      const existing = db.users.find((u) => u.email.toLowerCase() === normalizedEmail);
      if (existing) {
        skipped.push({ row: rowNum, name: `${existing.firstName} ${existing.lastName}`, email, reason: 'an account with this email already exists' });
        return;
      }

      // NQT quick-add box (single-row imports from AdminUsers.jsx) passes an
      // explicit password instead of relying on a generated temp one - bulk
      // CSV/Excel imports never set this, so they keep the original
      // generate-and-show-once behaviour untouched.
      const explicitPassword = typeof row.password === 'string' ? row.password : '';
      if (explicitPassword && explicitPassword.length < 8) {
        throw new Error('password must be at least 8 characters');
      }
      const tempPassword = explicitPassword ? null : generateTempPassword();
      const user = createUserAccount(db, {
        firstName, lastName, email, passwordHash: hashPassword(explicitPassword || tempPassword),
        phone: (row.phone || '').trim(), teamName, classification,
        isAdmin: isAdminFlag, isCaptain, isLeagueManager: isLeagueManagerFlag,
      });
      created.push({ row: rowNum, name: `${firstName} ${lastName}`, email, tempPassword });
    } catch (err) {
      errors.push({ row: rowNum, reason: err.message });
    }
  });

  if (created.length > 0) {
    recordAudit(db, {
      actor: req.adminSession.label,
      action: 'user.bulk_import',
      targetType: 'user',
      targetId: null,
      details: `Bulk-imported ${created.length} user account(s) from Manage Users`,
    });
  }

  writeDb(db);
  // Note: a 400 here used to fire whenever every row failed validation (e.g.
  // all 14 rows missing a required column) - even though the request itself
  // was well-formed. That tripped the client's generic error handler, which
  // throws "Request failed: 400" and swallows the detailed per-row reasons
  // in `errors`/`skipped`, leaving the admin with a useless message. A
  // structurally invalid request (no rows array) is already rejected above;
  // per-row failures are a normal, successful response, not an error.
  res.status(created.length > 0 ? 201 : 200).json({ created, skipped, errors });
}));

app.get('/api/admin/audit-log', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const entries = [...db.auditLog].reverse().slice(0, 200);
  res.json(entries);
}));

// ---------- Admin: season setup wizard ----------
// Backs the 5-step "New Season" wizard in the admin portal:
//   1. name the season            -> POST /api/admin/seasons
//   2. how many leagues/players   -> (same call - leagueCount/playersPerLeague)
//   3. CSV/Excel or manual add    -> POST /api/admin/seasons/:leagueId/import-players
//   4. start/end date             -> (passed straight into step 5's call)
//   5. generate fixtures + gaps   -> POST /api/admin/seasons/:leagueId/generate
//
// A "season" isn't a new top-level entity - it reuses League (the season)
// and Division (each of the N "leagues" within it) so it gets standings,
// fixtures and scoring for free from the existing engine. CSV/Excel parsing
// itself happens client-side (see client/src/pages/AdminSeasonWizard.jsx);
// the server just receives plain row objects either way.

app.post('/api/admin/seasons', requireAdmin, asyncRoute((req, res) => {
  const { name, leagueCount, playersPerLeague, payment } = req.body;
  if (!name || !name.trim()) throw new ApiError(400, 'Season name is required');
  const count = Number(leagueCount);
  const perLeague = Number(playersPerLeague);
  if (!Number.isInteger(count) || count < 1 || count > 50) {
    throw new ApiError(400, 'Number of leagues must be a whole number between 1 and 50');
  }
  if (!Number.isInteger(perLeague) || perLeague < 2 || perLeague > 200) {
    throw new ApiError(400, 'Players per league must be a whole number between 2 and 200');
  }

  const db = readDb();
  const league = {
    id: uuid(),
    name: name.trim(),
    sport: 'English 8-Ball Pool',
    // Match format now lives on each division (see POST /api/leagues/:leagueId/divisions) -
    // the wizard just gives every division it creates the default race to 6 below.
    format: { scheduling: 'round_robin_single' },
    startDate: null,
    endDate: null,
    createdAt: new Date().toISOString(),
    // Payment wall - see normalizePaymentConfig/assertPaymentCleared above.
    payment: normalizePaymentConfig(payment),
    // Default league scoring - see services/standings.js; editable on the league page.
    scoring: { ...DEFAULT_SCORING },
  };
  db.leagues.push(league);

  const divisions = [];
  for (let i = 0; i < count; i++) {
    const division = {
      id: uuid(),
      leagueId: league.id,
      name: `League ${i + 1}`,
      order: i,
      entryType: 'singles',
      scheduling: 'round_robin_single',
      raceTo: 6,
      playerIds: [],
      teamIds: [],
      legsPerMatch: null,
      gapDays: null,
      targetPlayerCount: perLeague,
      fixturesGenerated: false,
    };
    db.divisions.push(division);
    divisions.push(division);
  }

  writeDb(db);
  res.status(201).json({ ...league, divisions });
}));

// Bulk-imports players into one season's divisions - used both for a real
// CSV/Excel upload (client parses the file, posts an array of row objects)
// and for the wizard's "add a player manually" step (posts a single-row
// array). Each row creates a brand-new account (with a generated temporary
// password handed back to the admin) unless the email already matches an
// existing account, in which case that person is just added to the
// requested division instead of being duplicated.
//
// Deliberately NOT hard-gated by assertPaymentCleared like the other four
// entrant-adding routes: a brand-new player has no leaguePayments record at
// all yet (there's nothing to have confirmed before their account exists),
// so a hard block here would make it impossible to bulk-import a fresh
// roster into a paid season in one step - the entire point of this wizard
// stage. Instead, anyone imported into a paid league who doesn't already
// have a confirmed/waived record gets an 'unpaid' one created for them (so
// they show up on the league's Payments tab) and is returned in
// `pendingPayment` below, rather than being silently skipped or blocking
// the whole import.
app.post('/api/admin/seasons/:leagueId/import-players', requireAnyAdmin, asyncRoute((req, res) => {
  const { rows } = req.body;
  if (!Array.isArray(rows) || rows.length === 0) throw new ApiError(400, 'rows must be a non-empty array');

  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.leagueId);
  if (!league) throw new ApiError(404, 'Season not found');
  assertLeagueAccess(req, league);
  const divisions = db.divisions.filter((d) => d.leagueId === league.id);
  const divisionByName = new Map(divisions.map((d) => [d.name.trim().toLowerCase(), d]));

  const created = [];
  const linkedExisting = [];
  const errors = [];
  const pendingPayment = [];

  rows.forEach((row, index) => {
    const rowNum = index + 1;
    try {
      const firstName = (row.firstName || '').trim();
      const lastName = (row.lastName || '').trim();
      const email = (row.email || '').trim();
      const teamName = (row.teamName || '').trim() || 'Unassigned';
      const classification = (row.classification || '').trim().toUpperCase() || null;
      const divisionName = (row.division || '').trim();
      const isCaptain = row.isCaptain === true || String(row.isCaptain).trim().toLowerCase() === 'true' || String(row.isCaptain).trim() === '1';

      if (!firstName) throw new Error('firstName is required');
      if (!lastName) throw new Error('lastName is required');
      if (!email) throw new Error('email is required');
      if (!divisionName) throw new Error('division is required');
      if (classification && !CLASSIFICATIONS.includes(classification)) {
        throw new Error(`classification must be one of: ${CLASSIFICATIONS.join(', ')}`);
      }
      const division = divisionByName.get(divisionName.toLowerCase());
      if (!division) {
        throw new Error(`division "${divisionName}" doesn't match any league in this season (expected one of: ${divisions.map((d) => d.name).join(', ')})`);
      }
      if (division.fixturesGenerated) {
        throw new Error(`fixtures have already been generated for "${division.name}" - can't add more players`);
      }

      const normalizedEmail = email.toLowerCase();
      let user = db.users.find((u) => u.email.toLowerCase() === normalizedEmail);
      let tempPassword = null;

      if (!user) {
        tempPassword = generateTempPassword();
        user = createUserAccount(db, {
          firstName, lastName, email, passwordHash: hashPassword(tempPassword),
          phone: (row.phone || '').trim(), teamName, classification, isCaptain,
        });
        created.push({ row: rowNum, name: `${firstName} ${lastName}`, email, division: division.name, tempPassword });
      } else {
        if (isCaptain && !user.isCaptain) user.isCaptain = true;
        linkedExisting.push({ row: rowNum, name: `${user.firstName} ${user.lastName}`, email, division: division.name });
      }

      if (!division.playerIds.includes(user.playerId)) {
        division.playerIds.push(user.playerId);
      }

      if (league.payment.required) {
        const existingPayment = db.leaguePayments.find(
          (p) => p.leagueId === league.id && p.playerId === user.playerId
        );
        if (existingPayment && ['confirmed', 'waived'].includes(existingPayment.status)) {
          // already cleared from an earlier season/import - nothing to do.
        } else if (!existingPayment) {
          db.leaguePayments.push({
            id: uuid(),
            leagueId: league.id,
            playerId: user.playerId,
            status: 'unpaid',
            amount: league.payment.amount,
            currency: league.payment.currency,
            confirmedBy: null,
            confirmedAt: null,
            notes: '',
          });
          pendingPayment.push({ row: rowNum, name: `${user.firstName} ${user.lastName}`, email: user.email, division: division.name });
        } else {
          pendingPayment.push({ row: rowNum, name: `${user.firstName} ${user.lastName}`, email: user.email, division: division.name });
        }
      }
    } catch (err) {
      errors.push({ row: rowNum, reason: err.message });
    }
  });

  writeDb(db);
  // Same fix as the standalone bulk-user import above: don't return 400 just
  // because every row failed validation (e.g. a division name that doesn't
  // match this season, or a missing column) - that's a normal response with
  // zero successes, not a malformed request, and a 400 here makes the client
  // throw a generic "Request failed: 400" instead of showing the real
  // per-row reasons in `errors`.
  res.status(created.length + linkedExisting.length > 0 ? 201 : 200).json({ created, linkedExisting, errors, pendingPayment });
}));

// Generates round-robin fixtures for every division in the season that has
// at least 2 players and hasn't been generated yet, spacing rounds
// `gapDays` apart starting at `startDate`. Also stamps the season's
// start/end dates onto the League record itself.
app.post('/api/admin/seasons/:leagueId/generate', requireAnyAdmin, asyncRoute((req, res) => {
  const { startDate, endDate, gapDays, visibleByDefault } = req.body;
  if (!startDate) throw new ApiError(400, 'startDate is required');
  if (!endDate) throw new ApiError(400, 'endDate is required');
  if (!Number.isInteger(Number(gapDays)) || Number(gapDays) < 1) {
    throw new ApiError(400, 'gapDays must be a positive whole number of days between rounds');
  }
  if (new Date(endDate) < new Date(startDate)) {
    throw new ApiError(400, 'endDate cannot be before startDate');
  }

  const db = readDb();
  const league = db.leagues.find((l) => l.id === req.params.leagueId);
  if (!league) throw new ApiError(404, 'Season not found');
  assertLeagueAccess(req, league);
  league.startDate = startDate;
  league.endDate = endDate;

  const divisions = db.divisions.filter((d) => d.leagueId === league.id);
  const generated = [];
  const skipped = [];

  for (const division of divisions) {
    if (division.fixturesGenerated) {
      skipped.push({ division: division.name, reason: 'fixtures already generated' });
      continue;
    }
    if (division.playerIds.length < 2) {
      skipped.push({ division: division.name, reason: `only ${division.playerIds.length} player(s) - needs at least 2` });
      continue;
    }
    generateRoundRobinFixtures({ db, league, division, entrantIds: division.playerIds });
    division.gapDays = Number(gapDays);
    assignScheduledDates(db, division, startDate, gapDays);
    if (visibleByDefault) markAllRoundsVisible(db, division);
    division.fixturesGenerated = true;

    const divisionFixtures = db.fixtures.filter((f) => f.divisionId === division.id);
    const lastRound = Math.max(...divisionFixtures.map((f) => f.round));
    const lastRoundDate = divisionFixtures.find((f) => f.round === lastRound)?.scheduledDate;
    generated.push({
      division: division.name,
      players: division.playerIds.length,
      rounds: lastRound,
      lastGameDate: lastRoundDate,
      fitsWithinEndDate: !lastRoundDate || lastRoundDate <= endDate,
    });
  }

  writeDb(db);
  res.status(201).json({ league: { id: league.id, name: league.name, startDate, endDate }, generated, skipped });
}));

// ---------- Roll of Honour ----------
// Every entry is recorded automatically by recordChampionIfDivisionComplete
// (see hydrateDivision above) the moment a division's last fixture
// completes - there's no manual "mark as finished" step, and nothing here
// writes to db.rollOfHonour directly.

app.get('/api/roll-of-honour', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const sorted = [...db.rollOfHonour].sort(
    (a, b) => new Date(b.recordedAt).getTime() - new Date(a.recordedAt).getTime()
  );
  res.json(sorted);
}));

// ---------- Tours / Series ----------
// A tour is just an admin-curated list of existing divisions (all sharing
// one entryType, enforced below) - the group stage/knockout divisions
// themselves are completely unaware they belong to one. See
// services/tours.js for how the aggregate ranking table is built from their
// standings.

app.get('/api/tours', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  res.json(db.tours);
}));

app.post('/api/tours', requireAdmin, asyncRoute((req, res) => {
  const { name, entryType = 'singles' } = req.body;
  if (!name || !name.trim()) throw new ApiError(400, 'Tour name is required');
  if (!['singles', 'teams', 'doubles'].includes(entryType)) {
    throw new ApiError(400, 'entryType must be "singles", "teams" or "doubles"');
  }
  const db = readDb();
  const tour = {
    id: uuid(),
    name: name.trim(),
    entryType,
    divisionIds: [],
    createdAt: new Date().toISOString(),
  };
  db.tours.push(tour);
  writeDb(db);
  res.status(201).json(tour);
}));

app.get('/api/tours/:id', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const tour = db.tours.find((t) => t.id === req.params.id);
  if (!tour) throw new ApiError(404, 'Tour not found');

  const divisions = db.divisions.filter((d) => tour.divisionIds.includes(d.id));
  const hydratedDivisions = divisions.map((d) => hydrateDivision(db, d));
  const standings = computeTourStandings(tour, hydratedDivisions);

  res.json({
    ...tour,
    divisions: hydratedDivisions.map((d) => ({
      id: d.id,
      name: d.name,
      leagueId: d.leagueId,
      leagueName: d.leagueName,
      fixturesGenerated: d.fixturesGenerated,
    })),
    standings,
  });
}));

app.delete('/api/tours/:id', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const index = db.tours.findIndex((t) => t.id === req.params.id);
  if (index === -1) throw new ApiError(404, 'Tour not found');
  db.tours.splice(index, 1);
  writeDb(db);
  res.status(204).end();
}));

app.post('/api/tours/:id/divisions', requireAdmin, asyncRoute((req, res) => {
  const { divisionId } = req.body;
  if (!divisionId) throw new ApiError(400, 'divisionId is required');
  const db = readDb();
  const tour = db.tours.find((t) => t.id === req.params.id);
  if (!tour) throw new ApiError(404, 'Tour not found');
  const division = db.divisions.find((d) => d.id === divisionId);
  if (!division) throw new ApiError(404, 'Division not found');
  if (division.entryType !== tour.entryType) {
    throw new ApiError(
      400,
      `This tour only accepts ${tour.entryType} divisions - "${division.name}" is a ${division.entryType} division`
    );
  }
  if (!tour.divisionIds.includes(divisionId)) {
    tour.divisionIds.push(divisionId);
  }
  writeDb(db);
  res.status(201).json(tour);
}));

app.delete('/api/tours/:id/divisions/:divisionId', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const tour = db.tours.find((t) => t.id === req.params.id);
  if (!tour) throw new ApiError(404, 'Tour not found');
  tour.divisionIds = tour.divisionIds.filter((id) => id !== req.params.divisionId);
  writeDb(db);
  res.json(tour);
}));

// ---------- API Keys (StreamDeck / integrations) ----------
// See userAuth.js's generateApiKeyValue/hashApiKey/loadApiKeyUser for how a
// key authenticates - once generated, a key behaves exactly like an admin
// session on every existing route (frame scoring, timer/shot-clock,
// overrides, and so on), so a StreamDeck button can be wired straight to
// any of those endpoints with the key as its bearer token. The raw key is
// only ever shown once, in the response to the POST below.

app.get('/api/api-keys', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  res.json(db.apiKeys.map(({ hash, ...rest }) => rest));
}));

app.post('/api/api-keys', requireAdmin, asyncRoute((req, res) => {
  const { label } = req.body;
  if (!label || !label.trim()) throw new ApiError(400, 'A label is required, e.g. "StreamDeck - Table 1"');
  const db = readDb();
  const rawKey = generateApiKeyValue();
  const apiKey = {
    id: uuid(),
    label: label.trim(),
    hash: hashApiKey(rawKey),
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
  };
  db.apiKeys.push(apiKey);
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'apiKey.create',
    targetType: 'apiKey',
    targetId: apiKey.id,
    details: `Created API key "${apiKey.label}"`,
  });
  writeDb(db);
  const { hash, ...publicKey } = apiKey;
  res.status(201).json({ ...publicKey, key: rawKey });
}));

app.delete('/api/api-keys/:id', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const index = db.apiKeys.findIndex((k) => k.id === req.params.id);
  if (index === -1) throw new ApiError(404, 'API key not found');
  const [removed] = db.apiKeys.splice(index, 1);
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'apiKey.revoke',
    targetType: 'apiKey',
    targetId: removed.id,
    details: `Revoked API key "${removed.label}"`,
  });
  writeDb(db);
  res.status(204).end();
}));

// ---------- Backup, restore & wipe ----------
// Overall-Admin-only (never League Manager - this touches every league at
// once, not just one a manager is scoped to). Meant to be run immediately
// before a risky upgrade/migration: export first, apply the upgrade, and if
// anything goes wrong either restore the exported file or wipe back to a
// clean slate. Nothing here is scoped by league, so it stays on
// requireAdmin directly rather than requireAnyAdmin + assertLeagueAccess.

// Downloads the entire db.json as a single file. db.js's readDb() already
// backfills any collection/field an older export predates, so re-uploading
// this file later (even after future schema changes) restores cleanly - see
// POST /api/admin/restore below.
app.get('/api/admin/backup', requireAdmin, asyncRoute((req, res) => {
  const db = readDb();
  recordAudit(db, {
    actor: req.adminSession.label,
    action: 'backup.export',
    targetType: 'system',
    targetId: 'db',
    details: `Exported a full data backup (${db.leagues.length} league(s), ${db.users.length} user(s), ${db.fixtures.length} fixture(s))`,
  });
  writeDb(db);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="cuesense-backup-${stamp}.json"`);
  res.send(JSON.stringify(db, null, 2));
}));

// Replaces everything currently in the system with the contents of a
// previously exported backup file - irreversible, and expected to be used
// right after a failed/problematic upgrade to put things back exactly as
// they were beforehand. Only sanity-checks the two most fundamental
// collections (leagues/users are arrays) rather than every field - anything
// more specific that's missing or stale gets backfilled by readDb() via
// restoreDb() below, the same way opening an old db.json would.
app.post('/api/admin/restore', requireAdmin, asyncRoute((req, res) => {
  const incoming = req.body;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    throw new ApiError(400, "That file doesn't look like a Cue Sense backup - expected a JSON object.");
  }
  if (!Array.isArray(incoming.leagues) || !Array.isArray(incoming.users)) {
    throw new ApiError(400, "That file doesn't look like a Cue Sense backup - missing leagues/users.");
  }

  const before = readDb();
  restoreDb(incoming);
  const restored = readDb(); // forces a fresh disk read + migration/backfill pass, thanks to restoreDb() dropping the cache

  recordAudit(restored, {
    actor: req.adminSession.label,
    action: 'backup.restore',
    targetType: 'system',
    targetId: 'db',
    details: `Restored from an uploaded backup, replacing ${before.leagues.length} league(s)/${before.users.length} user(s) with ${restored.leagues.length} league(s)/${restored.users.length} user(s)`,
  });
  writeDb(restored);

  res.json({
    restored: true,
    leagues: restored.leagues.length,
    users: restored.users.length,
    fixtures: restored.fixtures.length,
  });
}));

// Deletes everything, back to a completely empty system - for when there's
// no export worth restoring and the goal is a genuinely clean slate (e.g.
// clearing out test data before real use). This necessarily also deletes
// the acting admin's own account, which would otherwise lock every admin
// out with no way back in short of a redeploy - so ensureBootstrapAccounts()
// (see below, normally only run once at server startup) is re-run
// immediately after, since a wipe is functionally a fresh deploy from the
// app's point of view. That guarantees the same admin@cuesense.co.uk
// recovery account a brand-new deployment gets, rather than a bespoke
// one-off account invented just for this route.
app.post('/api/admin/wipe', requireAdmin, asyncRoute((req, res) => {
  const before = readDb();
  resetDb();
  ensureBootstrapAccounts();
  const after = readDb();

  recordAudit(after, {
    actor: req.adminSession.label,
    action: 'backup.wipe',
    targetType: 'system',
    targetId: 'db',
    details: `Wiped all data - removed ${before.leagues.length} league(s), ${before.users.length} user(s), ${before.fixtures.length} fixture(s). Recreated the standard bootstrap admin account.`,
  });
  writeDb(after);

  res.json({ wiped: true, bootstrapAdminEmail: 'admin@cuesense.co.uk' });
}));

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

// ---------- Player messaging: private 1-to-1 chat, blocking, abuse reports ----------
// Lets players arrange games inside the app instead of on Facebook.
//
// * Who can message whom: only players who share a real league (through a
//   division roster, a team or a pairing) or are members of the same
//   venue (user.venueMemberships). The hidden "Ad Hoc Games" pool league is
//   deliberately NOT counted - any player can be dropped into an ad hoc
//   game, so counting it would let anyone message anyone. Suspended
//   accounts and synthetic walk-in accounts can't be messaged.
// * Blocking: a blocked player is never told. Messages they send are still
//   stored (marked `suppressed`, so a report can show them) and still look
//   "sent" to them, but are never delivered to or counted for the blocker.
// * Reports: a player can report a conversation. The report stores a
//   snapshot of the thread and is routed to the League Manager(s) of every
//   real league the two players share, plus Overall Admins (who see every
//   report). If the pair shares no league, only Overall Admins see it.
// Collections (db.js): messages, userBlocks, messageReports.
const MESSAGE_MAX_LENGTH = 1000;
const MESSAGE_KEEP_PER_PAIR = 300;
const MESSAGE_RATE_LIMIT = 30; // messages per sender per window
const MESSAGE_RATE_WINDOW_MS = 10 * 60 * 1000;
const REPORT_SNAPSHOT_MAX = 50;

function messageDisplayName(u) {
  return `${u.firstName || ''} ${u.lastName || ''}`.trim() || 'Player';
}

function isMessageableUser(u) {
  return !!u && u.status !== 'suspended' && !/@no-login\.cuesense$/.test(u.email || '');
}

// playerId -> Set(leagueId) across every real (non ad hoc) league.
function buildPlayerLeagueMap(db) {
  const adHocLeagueIds = new Set(db.leagues.filter((l) => l.isAdHocPool).map((l) => l.id));
  const teamsById = new Map(db.teams.map((t) => [t.id, t]));
  const pairingsById = new Map(db.pairings.map((p) => [p.id, p]));
  const map = new Map();
  const add = (playerId, leagueId) => {
    if (!map.has(playerId)) map.set(playerId, new Set());
    map.get(playerId).add(leagueId);
  };
  for (const d of db.divisions) {
    if (!d.leagueId || adHocLeagueIds.has(d.leagueId)) continue;
    for (const pid of d.playerIds || []) add(pid, d.leagueId);
    for (const tid of d.teamIds || []) {
      for (const pid of teamsById.get(tid)?.playerIds || []) add(pid, d.leagueId);
    }
    for (const pid2 of d.pairingIds || []) {
      for (const pid of pairingsById.get(pid2)?.playerIds || []) add(pid, d.leagueId);
    }
  }
  return map;
}

function sharedRealLeagueIds(leagueMap, a, b) {
  if (!a.playerId || !b.playerId) return [];
  const mine = leagueMap.get(a.playerId);
  const theirs = leagueMap.get(b.playerId);
  if (!mine || !theirs) return [];
  return [...mine].filter((id) => theirs.has(id));
}

// playerId -> Set(divisionId), but restricted to divisions inside the hidden
// "Ad Hoc Games" pool. Deliberately division-granular (not league-granular
// like buildPlayerLeagueMap) - the ad hoc pool is one single shared league
// for every player on the platform, so counting it at league level would let
// anyone message anyone who's ever played any ad hoc game. Counting it at
// division level instead means two players only become eligible via this
// path if they've actually shared one specific ad hoc/head-to-head game
// together (as opponents, teammates, or a pairing).
function buildPlayerAdHocDivisionMap(db) {
  const adHocLeagueIds = new Set(db.leagues.filter((l) => l.isAdHocPool).map((l) => l.id));
  const teamsById = new Map(db.teams.map((t) => [t.id, t]));
  const pairingsById = new Map(db.pairings.map((p) => [p.id, p]));
  const map = new Map();
  const add = (playerId, divisionId) => {
    if (!map.has(playerId)) map.set(playerId, new Set());
    map.get(playerId).add(divisionId);
  };
  for (const d of db.divisions) {
    if (!d.leagueId || !adHocLeagueIds.has(d.leagueId)) continue;
    for (const pid of d.playerIds || []) add(pid, d.id);
    for (const tid of d.teamIds || []) {
      for (const pid of teamsById.get(tid)?.playerIds || []) add(pid, d.id);
    }
    for (const pid2 of d.pairingIds || []) {
      for (const pid of pairingsById.get(pid2)?.playerIds || []) add(pid, d.id);
    }
  }
  return map;
}

function sharedAdHocDivisionIds(adHocMap, a, b) {
  if (!a.playerId || !b.playerId) return [];
  const mine = adHocMap.get(a.playerId);
  const theirs = adHocMap.get(b.playerId);
  if (!mine || !theirs) return [];
  return [...mine].filter((id) => theirs.has(id));
}

function canMessageUser(leagueMap, adHocMap, me, other) {
  if (!other || me.id === other.id || !isMessageableUser(other)) return false;
  if (userVenueIds(me).some((id) => membershipAt(other, id))) return true;
  if (sharedRealLeagueIds(leagueMap, me, other).length > 0) return true;
  return sharedAdHocDivisionIds(adHocMap, me, other).length > 0;
}

const isUserBlocked = (db, blockerId, blockedId) =>
  db.userBlocks.some((b) => b.blockerUserId === blockerId && b.blockedUserId === blockedId);

const messagesBetween = (db, a, b) =>
  db.messages.filter(
    (m) => (m.fromUserId === a && m.toUserId === b) || (m.fromUserId === b && m.toUserId === a)
  );

// What `viewerId` may see: everything they sent, plus anything sent to them
// that wasn't suppressed by a block.
const visibleToViewer = (m, viewerId) => m.fromUserId === viewerId || !m.suppressed;

function findMessageTarget(db, userId) {
  const other = db.users.find((u) => u.id === userId);
  if (!other) throw new ApiError(404, 'Player not found');
  return other;
}

app.get('/api/messages/summary', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const me = req.auth.user;
  const blocked = new Set(db.userBlocks.filter((b) => b.blockerUserId === me.id).map((b) => b.blockedUserId));
  const unread = db.messages.filter(
    (m) => m.toUserId === me.id && !m.readAt && !m.suppressed && !blocked.has(m.fromUserId)
  ).length;
  res.json({ unread });
}));

app.get('/api/messages/threads', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const me = req.auth.user;
  const blocked = new Set(db.userBlocks.filter((b) => b.blockerUserId === me.id).map((b) => b.blockedUserId));
  const byOther = new Map();
  for (const m of db.messages) {
    if (m.fromUserId !== me.id && m.toUserId !== me.id) continue;
    if (!visibleToViewer(m, me.id)) continue;
    const otherId = m.fromUserId === me.id ? m.toUserId : m.fromUserId;
    let t = byOther.get(otherId);
    if (!t) {
      t = { userId: otherId, last: null, unread: 0 };
      byOther.set(otherId, t);
    }
    if (!t.last || m.createdAt > t.last.createdAt) t.last = m;
    if (m.toUserId === me.id && !m.readAt && !blocked.has(otherId)) t.unread += 1;
  }
  const threads = [...byOther.values()]
    .map((t) => {
      const other = db.users.find((u) => u.id === t.userId);
      return {
        userId: t.userId,
        name: other ? messageDisplayName(other) : 'Former player',
        lastMessage: t.last.body.slice(0, 120),
        lastMessageAt: t.last.createdAt,
        lastFromMe: t.last.fromUserId === me.id,
        unread: t.unread,
        blockedByMe: blocked.has(t.userId),
      };
    })
    .sort((a, b) => (a.lastMessageAt < b.lastMessageAt ? 1 : -1));
  res.json(threads);
}));

// Players the caller is allowed to start a conversation with.
app.get('/api/messages/contacts', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const me = req.auth.user;
  const q = String(req.query.q || '').trim().toLowerCase();
  const leagueMap = buildPlayerLeagueMap(db);
  const adHocMap = buildPlayerAdHocDivisionMap(db);
  const leagueNames = new Map(db.leagues.map((l) => [l.id, l.name]));
  const divisionNames = new Map(db.divisions.map((d) => [d.id, d.name]));
  const blocked = new Set(db.userBlocks.filter((b) => b.blockerUserId === me.id).map((b) => b.blockedUserId));
  const venueNames = new Map(db.venues.map((v) => [v.id, v.name]));
  const myVenueIds = userVenueIds(me);
  const contacts = [];
  for (const u of db.users) {
    if (blocked.has(u.id) || !canMessageUser(leagueMap, adHocMap, me, u)) continue;
    const name = messageDisplayName(u);
    if (q && !name.toLowerCase().includes(q)) continue;
    const shared = sharedRealLeagueIds(leagueMap, me, u).map((id) => leagueNames.get(id)).filter(Boolean);
    const sharedAdHoc = sharedAdHocDivisionIds(adHocMap, me, u).map((id) => divisionNames.get(id)).filter(Boolean);
    const sharedVenues = myVenueIds.filter((id) => membershipAt(u, id)).map((id) => venueNames.get(id)).filter(Boolean);
    contacts.push({
      userId: u.id,
      name,
      via: [...shared, ...sharedAdHoc, ...sharedVenues].join(', '),
    });
  }
  contacts.sort((a, b) => a.name.localeCompare(b.name));
  res.json(contacts.slice(0, 200));
}));

app.get('/api/messages/with/:userId', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const me = req.auth.user;
  const other = findMessageTarget(db, req.params.userId);
  const leagueMap = buildPlayerLeagueMap(db);
  const adHocMap = buildPlayerAdHocDivisionMap(db);
  const blockedByMe = isUserBlocked(db, me.id, other.id);
  const visible = messagesBetween(db, me.id, other.id).filter((m) => visibleToViewer(m, me.id));
  const now = new Date().toISOString();
  let changed = false;
  for (const m of visible) {
    if (m.toUserId === me.id && !m.readAt) {
      const stored = db.messages.find((x) => x.id === m.id);
      stored.readAt = now;
      changed = true;
    }
  }
  if (changed) writeDb(db);
  res.json({
    other: { userId: other.id, name: messageDisplayName(other) },
    blockedByMe,
    canSend: !blockedByMe && canMessageUser(leagueMap, adHocMap, me, other),
    messages: visible
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
      .map((m) => ({ id: m.id, mine: m.fromUserId === me.id, body: m.body, createdAt: m.createdAt })),
  });
}));

app.post('/api/messages/with/:userId', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const me = req.auth.user;
  const other = findMessageTarget(db, req.params.userId);
  const body = String(req.body?.body ?? '').trim();
  if (!body) throw new ApiError(400, 'Message cannot be empty');
  if (body.length > MESSAGE_MAX_LENGTH) {
    throw new ApiError(400, `Message is too long (max ${MESSAGE_MAX_LENGTH} characters)`);
  }
  const leagueMap = buildPlayerLeagueMap(db);
  const adHocMap = buildPlayerAdHocDivisionMap(db);
  if (!canMessageUser(leagueMap, adHocMap, me, other)) {
    throw new ApiError(403, 'You can only message players you share a league, venue, or ad hoc/head-to-head game with');
  }
  if (isUserBlocked(db, me.id, other.id)) {
    throw new ApiError(403, 'You have blocked this player - unblock them to send a message');
  }
  const windowStart = Date.now() - MESSAGE_RATE_WINDOW_MS;
  const recent = db.messages.filter((m) => m.fromUserId === me.id && Date.parse(m.createdAt) > windowStart).length;
  if (recent >= MESSAGE_RATE_LIMIT) {
    throw new ApiError(429, 'You are sending messages too quickly - please wait a few minutes');
  }
  const message = {
    id: uuid(),
    fromUserId: me.id,
    toUserId: other.id,
    body,
    createdAt: new Date().toISOString(),
    readAt: null,
    // Recipient has blocked the sender: kept (for reports) but never delivered.
    suppressed: isUserBlocked(db, other.id, me.id),
  };
  // Email alert: only if not blocked, recipient hasn't opted out, and the sender
  // has no earlier unread message to them (so a burst of messages = one email).
  const alreadyAlerted = db.messages.some(
    (m) => m.fromUserId === me.id && m.toUserId === other.id && !m.readAt && !m.suppressed
  );
  const notifyByEmail = !message.suppressed && other.emailMessageAlerts !== false && !alreadyAlerted;
  db.messages.push(message);
  // Keep the single JSON file from growing without bound: only the most
  // recent MESSAGE_KEEP_PER_PAIR messages per pair are retained.
  const pair = messagesBetween(db, me.id, other.id).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  if (pair.length > MESSAGE_KEEP_PER_PAIR) {
    const drop = new Set(pair.slice(MESSAGE_KEEP_PER_PAIR).map((m) => m.id));
    db.messages = db.messages.filter((m) => !drop.has(m.id));
  }
  writeDb(db);
  if (notifyByEmail) {
    const link = `${baseUrlFor(req)}/messages/${me.id}`;
    const from = messageDisplayName(me);
    sendMail({
      to: other.email,
      toName: messageDisplayName(other),
      subject: `${from} sent you a message on Cue Sense`,
      text: `Hi ${other.firstName || 'there'},\n\n${from} sent you a message on Cue Sense. Read and reply here:\n${link}\n\nYou can turn these emails off on the Messages page.`,
      html: emailHtml('New message', `<p>Hi ${escapeHtml(other.firstName || 'there')},</p><p><strong>${escapeHtml(from)}</strong> sent you a message on Cue Sense.</p><p><a href="${escapeHtml(link)}" style="display:inline-block;background:#166534;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Read and reply</a></p><p style="color:#555;font-size:13px">You can turn these emails off on the Messages page.</p>`),
    });
  }
  if (!message.suppressed) {
    pushToUser(other.id, {
      title: messageDisplayName(me),
      body: 'sent you a message',
      url: `/messages/${me.id}`,
      tag: `msg-${me.id}`,
      badgeCount: notificationCounts(db, other).total,
    });
  }
  res.status(201).json({ id: message.id, mine: true, body: message.body, createdAt: message.createdAt });
}));

// ---------- Push notifications + app-icon badge ----------
// Players opt in per device from the Messages page ("Push notifications").
// Subscriptions live in db.pushSubscriptions; keys in DATA_DIR/vapid.json.
const VAPID = loadVapid(DATA_DIR);
const PUSH_SUBJECT = 'https://app.cuesense.co.uk';
const MAX_PUSH_DEVICES_PER_USER = 10;

// Unread messages + results waiting for this player's confirmation - the number
// shown on the app icon and the in-app dot.
function notificationCounts(db, user) {
  const blocked = new Set(db.userBlocks.filter((b) => b.blockerUserId === user.id).map((b) => b.blockedUserId));
  const messages = db.messages.filter(
    (m) => m.toUserId === user.id && !m.readAt && !m.suppressed && !blocked.has(m.fromUserId)
  ).length;
  const confirmations = pendingConfirmationsFor(db, user).length;
  const games = dueGamesForUser(db, user, isRoundVisible).length;
  return { messages, confirmations, games, total: messages + confirmations + games };
}

// Fire-and-forget: never lets a push problem affect the request that caused it.
// Returns one result per device ({ host, status } or { host, error }) so the
// "Send test notification" button can show what the push service answered.
async function pushToUser(userId, payload) {
  const results = [];
  try {
    const subs = (readDb().pushSubscriptions || []).filter((s) => s.userId === userId);
    if (!subs.length) return results;
    const gone = new Set();
    await Promise.all(subs.map(async (s) => {
      let host = 'unknown';
      try { host = new URL(s.endpoint).host; } catch { /* keep unknown */ }
      try {
        const status = await sendWebPush(VAPID, s, payload, { subject: PUSH_SUBJECT });
        if (status < 200 || status >= 300) console.error(`Push rejected by ${host}: HTTP ${status}`);
        if (status === 404 || status === 410) gone.add(s.endpoint);
        results.push({ host, status });
      } catch (err) {
        console.error(`Push send failed (${host}): ${err.message}`);
        results.push({ host, error: err.message });
      }
    }));
    if (gone.size) {
      const db = readDb();
      db.pushSubscriptions = (db.pushSubscriptions || []).filter((s) => !gone.has(s.endpoint));
      writeDb(db);
    }
  } catch (err) {
    console.error(`Push failed: ${err.message}`);
  }
  return results;
}

app.get('/api/push/config', requireAuth, (req, res) => res.json({ publicKey: VAPID.publicKey }));

// Sends a test push to every device the signed-in user has switched push on for,
// and reports what each push service answered (201 = accepted for delivery).
app.post('/api/push/test', requireAuth, (req, res, next) => (async () => {
  const user = req.auth.user;
  const devices = (readDb().pushSubscriptions || []).filter((s) => s.userId === user.id).length;
  if (!devices) return res.json({ devices: 0, results: [] });
  const results = await pushToUser(user.id, {
    title: 'Cue Sense test notification',
    body: 'If you can see this, push notifications are working on this phone.',
    url: '/messages',
    tag: 'push-test',
    badgeCount: notificationCounts(readDb(), user).total,
  });
  res.json({ devices, results });
})().catch(next));

app.get('/api/notifications/summary', requireAuth, asyncRoute((req, res) => {
  res.json(notificationCounts(readDb(), req.auth.user));
}));

app.post('/api/push/subscribe', requireAuth, asyncRoute((req, res) => {
  const sub = req.body?.subscription;
  const endpoint = sub?.endpoint;
  const p256dh = sub?.keys?.p256dh;
  const auth = sub?.keys?.auth;
  if (typeof endpoint !== 'string' || !/^https:\/\//.test(endpoint) || endpoint.length > 1000
    || typeof p256dh !== 'string' || typeof auth !== 'string' || p256dh.length > 200 || auth.length > 100) {
    throw new ApiError(400, 'Invalid push subscription');
  }
  const db = readDb();
  db.pushSubscriptions = db.pushSubscriptions || [];
  const existing = db.pushSubscriptions.find((s) => s.endpoint === endpoint);
  if (existing) {
    existing.userId = req.auth.user.id;
    existing.keys = { p256dh, auth };
  } else {
    db.pushSubscriptions.push({ id: uuid(), userId: req.auth.user.id, endpoint, keys: { p256dh, auth }, createdAt: new Date().toISOString() });
    const mine = db.pushSubscriptions.filter((s) => s.userId === req.auth.user.id);
    if (mine.length > MAX_PUSH_DEVICES_PER_USER) {
      const drop = new Set(mine.slice(0, mine.length - MAX_PUSH_DEVICES_PER_USER).map((s) => s.id));
      db.pushSubscriptions = db.pushSubscriptions.filter((s) => !drop.has(s.id));
    }
  }
  writeDb(db);
  res.json({ ok: true });
}));

app.post('/api/push/unsubscribe', requireAuth, asyncRoute((req, res) => {
  const endpoint = req.body?.endpoint;
  const db = readDb();
  db.pushSubscriptions = (db.pushSubscriptions || []).filter((s) => !(s.endpoint === endpoint && s.userId === req.auth.user.id));
  writeDb(db);
  res.json({ ok: true });
}));

// Per-player switch for the new-message emails (default on).
app.get('/api/messages/email-preference', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const u = db.users.find((x) => x.id === req.auth.user.id);
  res.json({ emailMessageAlerts: u?.emailMessageAlerts !== false });
}));

app.post('/api/messages/email-preference', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const u = db.users.find((x) => x.id === req.auth.user.id);
  if (!u) throw new ApiError(404, 'User not found');
  u.emailMessageAlerts = !!req.body?.emailMessageAlerts;
  writeDb(db);
  res.json({ emailMessageAlerts: u.emailMessageAlerts });
}));

app.get('/api/messages/blocks', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const me = req.auth.user;
  res.json(
    db.userBlocks
      .filter((b) => b.blockerUserId === me.id)
      .map((b) => {
        const u = db.users.find((x) => x.id === b.blockedUserId);
        return { userId: b.blockedUserId, name: u ? messageDisplayName(u) : 'Former player', createdAt: b.createdAt };
      })
  );
}));

app.post('/api/messages/blocks/:userId', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const me = req.auth.user;
  const other = findMessageTarget(db, req.params.userId);
  if (other.id === me.id) throw new ApiError(400, 'You cannot block yourself');
  if (!isUserBlocked(db, me.id, other.id)) {
    db.userBlocks.push({ id: uuid(), blockerUserId: me.id, blockedUserId: other.id, createdAt: new Date().toISOString() });
    writeDb(db);
  }
  res.json({ ok: true });
}));

app.delete('/api/messages/blocks/:userId', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const me = req.auth.user;
  db.userBlocks = db.userBlocks.filter((b) => !(b.blockerUserId === me.id && b.blockedUserId === req.params.userId));
  writeDb(db);
  res.json({ ok: true });
}));

// Report abuse - see the section comment at the top for who receives it.
app.post('/api/messages/reports', requireAuth, asyncRoute((req, res) => {
  const db = readDb();
  const me = req.auth.user;
  const other = findMessageTarget(db, String(req.body?.userId || ''));
  if (other.id === me.id) throw new ApiError(400, 'You cannot report yourself');
  const reason = String(req.body?.reason ?? '').trim();
  if (!reason) throw new ApiError(400, 'Please describe what happened');
  if (reason.length > MESSAGE_MAX_LENGTH) throw new ApiError(400, `Reason is too long (max ${MESSAGE_MAX_LENGTH} characters)`);
  const leagueMap = buildPlayerLeagueMap(db);
  const leagueIds = sharedRealLeagueIds(leagueMap, me, other);
  const leagueNames = new Map(db.leagues.map((l) => [l.id, l.name]));
  const snapshot = messagesBetween(db, me.id, other.id)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
    .slice(-REPORT_SNAPSHOT_MAX)
    .map((m) => ({
      fromUserId: m.fromUserId,
      fromName: messageDisplayName(db.users.find((u) => u.id === m.fromUserId) || {}),
      body: m.body,
      createdAt: m.createdAt,
    }));
  const report = {
    id: uuid(),
    reporterUserId: me.id,
    reporterName: messageDisplayName(me),
    reportedUserId: other.id,
    reportedName: messageDisplayName(other),
    reason,
    snapshot,
    leagueIds,
    leagueNames: leagueIds.map((id) => leagueNames.get(id)).filter(Boolean),
    status: 'open',
    createdAt: new Date().toISOString(),
    handledAt: null,
    handledBy: null,
    note: '',
  };
  db.messageReports.push(report);
  writeDb(db);
  // Email every Overall Admin and the League Manager(s) of the shared leagues.
  const recipientIds = new Set();
  db.users.forEach((u) => { if (u.isAdmin) recipientIds.add(u.id); });
  db.leagues.filter((l) => leagueIds.includes(l.id)).forEach((l) => (l.managerUserIds || []).forEach((id) => recipientIds.add(id)));
  recipientIds.delete(me.id);
  const reportsLink = `${baseUrlFor(req)}/message-reports`;
  const shortReason = reason.length > 300 ? `${reason.slice(0, 300)}...` : reason;
  for (const id of recipientIds) {
    const r = db.users.find((u) => u.id === id);
    if (!r || r.status === 'suspended' || !isMessageableUser(r)) continue;
    sendMail({
      to: r.email,
      toName: messageDisplayName(r),
      subject: 'A player has reported a conversation on Cue Sense',
      text: `${report.reporterName} reported a conversation with ${report.reportedName}${report.leagueNames.length ? ` (${report.leagueNames.join(', ')})` : ''}.\n\nReason: ${shortReason}\n\nReview it here:\n${reportsLink}`,
      html: emailHtml('Conversation reported', `<p><strong>${escapeHtml(report.reporterName)}</strong> reported a conversation with <strong>${escapeHtml(report.reportedName)}</strong>${report.leagueNames.length ? ` (${escapeHtml(report.leagueNames.join(', '))})` : ''}.</p><p style="background:#f3f4f6;padding:10px;border-radius:6px;white-space:pre-wrap">${escapeHtml(shortReason)}</p><p><a href="${escapeHtml(reportsLink)}" style="display:inline-block;background:#166534;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Review report</a></p>`),
    });
  }
  res.status(201).json({ id: report.id });
}));

// Reports a given League Manager / Admin may see: Overall Admins see all;
// a League Manager only sees reports tagged with a league they manage.
function reportsVisibleTo(db, user) {
  if (user.isAdmin) return db.messageReports;
  const managed = new Set(db.leagues.filter((l) => (l.managerUserIds || []).includes(user.id)).map((l) => l.id));
  return db.messageReports.filter((r) => (r.leagueIds || []).some((id) => managed.has(id)));
}

app.get('/api/message-reports/summary', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  res.json({ open: reportsVisibleTo(db, req.auth.user).filter((r) => r.status === 'open').length });
}));

app.get('/api/message-reports', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  res.json(
    reportsVisibleTo(db, req.auth.user)
      .slice()
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
  );
}));

app.post('/api/message-reports/:id/handle', requireAnyAdmin, asyncRoute((req, res) => {
  const db = readDb();
  const report = reportsVisibleTo(db, req.auth.user).find((r) => r.id === req.params.id);
  if (!report) throw new ApiError(404, 'Report not found');
  const stored = db.messageReports.find((r) => r.id === report.id);
  const reopen = req.body?.status === 'open';
  stored.status = reopen ? 'open' : 'handled';
  stored.note = String(req.body?.note ?? stored.note ?? '').slice(0, MESSAGE_MAX_LENGTH);
  stored.handledAt = reopen ? null : new Date().toISOString();
  stored.handledBy = reopen ? null : req.adminSession.label;
  recordAudit(db, {
    actor: req.adminSession.label,
    action: reopen ? 'messageReport.reopen' : 'messageReport.handle',
    targetType: 'messageReport',
    targetId: stored.id,
    details: `${reopen ? 'Reopened' : 'Marked handled'} message report about ${stored.reportedName}`,
  });
  writeDb(db);
  res.json(stored);
}));

// ---------- Serve the built React client, if present ----------
// (`npm run build` in /client produces /client/dist; when present we serve
// it here so the whole app runs from a single `npm start` on one port. In
// local development, run the Vite dev server separately instead - see
// README - so you get hot reload.)
if (existsSync(CLIENT_DIST)) {
  // Vite fingerprints every JS/CSS filename under dist/assets/ with a
  // content hash, so those specific files never change under a given
  // filename - safe to tell the browser to cache them for a full year.
  // This is a separate, more specific static mount so it doesn't affect
  // index.html or the other unhashed files (favicon.png, logo.png) served
  // by the general static mount below, which keep the normal short/no
  // caching so a new deploy is always picked up.
  app.use('/assets', express.static(path.join(CLIENT_DIST, 'assets'), { maxAge: '1y', immutable: true }));
  app.use(express.static(CLIENT_DIST));
  app.get(/^\/(?!api).*/, (req, res) => {
    res.sendFile(path.join(CLIENT_DIST, 'index.html'));
  });
}

// ---------- Error handling ----------

app.use((err, req, res, next) => {
  const status = err instanceof ApiError ? err.status : 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: err.message || 'Internal server error' });
});

// ---------- Bootstrap accounts ----------
// Ensures two known accounts exist every time the server boots (a fresh
// deploy, a restart, a new environment) - idempotent, so once both exist
// this is just a couple of cheap reads on every subsequent boot. A temp
// password is only ever set at creation time - if an account already
// exists, whatever password is on it (including one the owner has since
// changed via the normal change-password flow) is left untouched, so a
// redeploy can never silently reset a real password back to the default.
//
// admin@cuesense.co.uk is the one account guaranteed to always be an
// admin - the break-glass login if every other admin account is ever
// suspended or demoted by mistake. This is enforced every boot (granted
// back if it's ever found not-admin), the same way the old bootstrap
// account used to be.
//
// matt.bailey1985@gmail.com is a normal default player account and is
// explicitly NOT an admin - enforced the other way every boot, so it can
// never end up admin again by accident (an old backup, a manual mistake).
// It's still guaranteed to exist, just as a player only.
function ensureBootstrapAccounts() {
  const db = readDb();
  let changed = false;

  const adminEmail = 'admin@cuesense.co.uk';
  const normalizedAdminEmail = adminEmail.toLowerCase();
  let admin = db.users.find((u) => u.email.toLowerCase() === normalizedAdminEmail);
  if (admin) {
    if (!admin.isAdmin) {
      admin.isAdmin = true;
      changed = true;
      console.log(`Bootstrap: granted admin to existing account ${adminEmail}`);
    }
  } else {
    admin = createUserAccount(db, {
      firstName: 'Admin',
      lastName: 'Cue Sense',
      email: adminEmail,
      passwordHash: hashPassword('CueSense12!@'),
      phone: '',
      teamName: '',
      classification: null,
      isAdmin: true,
      isCaptain: false,
    });
    changed = true;
    console.log(`Bootstrap: created admin account ${adminEmail}`);
  }

  const playerEmail = 'matt.bailey1985@gmail.com';
  const normalizedPlayerEmail = playerEmail.toLowerCase();
  let player = db.users.find((u) => u.email.toLowerCase() === normalizedPlayerEmail);
  if (player) {
    if (player.isAdmin) {
      player.isAdmin = false;
      changed = true;
      console.log(`Bootstrap: removed admin from ${playerEmail} - player only now`);
    }
  } else {
    player = createUserAccount(db, {
      firstName: 'Matt',
      lastName: 'Bailey',
      email: playerEmail,
      passwordHash: hashPassword('CueSense12!@'),
      phone: '',
      teamName: '',
      classification: null,
      isAdmin: false,
      isCaptain: false,
    });
    changed = true;
    console.log(`Bootstrap: created player account ${playerEmail}`);
  }

  if (changed) writeDb(db);
}
ensureBootstrapAccounts();

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`Cue Sense API listening on http://localhost:${PORT}`);
});
