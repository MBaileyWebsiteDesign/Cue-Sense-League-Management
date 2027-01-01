// Fortnightly "you have games to play" reminders (Matt, 2026-12-31).
//
//  - Per league switch: league.fixtureReminders.enabled, off by default. Overall
//    Admins and that league's League Managers can change it. It can't be switched
//    on until an Overall Admin has sent the test email on this app.
//  - The venue has its own switch too (venue.fixtureRemindersEnabled): for a league
//    linked to a venue, BOTH must be on. A league with no venue only needs its own.
//  - A game is "due" when it is unplayed and in a round released to players, and
//    either its date has passed or falls in the next 14 days, or (no date) its round
//    was released 14 or more days ago. Release times: division.roundReleasedAt.
//  - Each player gets at most one email (plus a push, if they turned push on) per
//    league every 14 days, and only while they have a due game.
//  - The Fly.io machine sleeps when idle, so the job checks shortly after start-up
//    and every 15 minutes while awake, sending 09:00-20:00 UK time only.
//  - Real sends happen on the live Fly.io app only; the test works everywhere.
//  - The same "due" list drives the red dot / app badge and the Player Portal card.

import { escapeHtml } from './mailer.js';
import { TEST_RECIPIENT, isPlaceholderEmail } from './venueEmails.js';

const WINDOW_DAYS = 14;
const EVERY_DAYS = 14;
const SEND_FROM_HOUR_UK = 9;
const SEND_BEFORE_HOUR_UK = 20;
const CHECK_EVERY_MS = 15 * 60 * 1000;
const FIRST_CHECK_DELAY_MS = 45 * 1000;
const MAX_FAILURES = 3;
const RETRY_AFTER_MS = 6 * 60 * 60 * 1000;
const OPEN = ['scheduled', 'in_progress'];

const ukDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(d);
const ukHour = (d) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hour12: false }).format(d)) % 24;
const dayNumber = (iso) => { const [y, m, d] = iso.split('-').map(Number); return Date.UTC(y, m - 1, d) / 86400000; };
const niceDate = (iso) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(`${iso}T12:00:00Z`));
const fullName = (u) => `${u?.firstName || ''} ${u?.lastName || ''}`.trim();
const appBase = () => (process.env.APP_BASE_URL || 'https://app.cuesense.co.uk').replace(/\/+$/, '');

function sendingAllowedHere() {
  const app = process.env.FLY_APP_NAME;
  return !!app && !/staging/i.test(app);
}

const venueOf = (db, league) => (league.venueId ? (db.venues || []).find((v) => v.id === league.venueId) : null);
const venueOn = (db, league) => !league.venueId || venueOf(db, league)?.fixtureRemindersEnabled === true;
const leagueOn = (league) => !!league && !league.isAdHocPool && league.fixtureReminders?.enabled === true;
const isOn = (db, league) => leagueOn(league) && venueOn(db, league);

// Keeps division.roundReleasedAt in step with division.visibleRounds: stamps newly
// released rounds and forgets hidden ones. Returns true if anything changed.
export function syncReleaseStamps(division, at = new Date().toISOString()) {
  const visible = Array.isArray(division.visibleRounds) ? division.visibleRounds : [];
  const stamps = division.roundReleasedAt || {};
  let changed = false;
  for (const r of visible) if (!stamps[r]) { stamps[r] = at; changed = true; }
  for (const r of Object.keys(stamps)) if (!visible.includes(Number(r))) { delete stamps[r]; changed = true; }
  if (changed) division.roundReleasedAt = stamps;
  return changed;
}

// Rounds released before stamping existed: use the audit log's release entry if it
// is still there (the log is capped), otherwise count from now.
export function backfillReleaseStamps(db, now = new Date()) {
  let changed = false;
  for (const division of db.divisions) {
    for (const r of division.visibleRounds || []) {
      if (division.roundReleasedAt?.[r]) continue;
      const entry = (db.auditLog || [])
        .filter((a) => a.action === 'division.round_release' && a.targetId === division.id && String(a.details || '').startsWith(`Round ${r} released`))
        .map((a) => a.at).sort().pop();
      if (!entry) continue;
      division.roundReleasedAt = { ...(division.roundReleasedAt || {}), [r]: entry };
      changed = true;
    }
    if (syncReleaseStamps(division, now.toISOString())) changed = true;
  }
  return changed;
}

// The two sides of a fixture as lists of player ids.
function sides(db, division, f) {
  if (f.legs) {
    const team = (id) => db.teams.find((t) => t.id === id)?.playerIds || [];
    return [team(f.homeTeamId), team(f.awayTeamId)];
  }
  if (division.entryType === 'doubles') {
    const pair = (id) => db.pairings.find((p) => p.id === id)?.playerIds || [];
    return [pair(f.homePlayerId), pair(f.awayPlayerId)];
  }
  return [f.homePlayerId ? [f.homePlayerId] : [], f.awayPlayerId ? [f.awayPlayerId] : []];
}

// Unplayed games in released rounds for the given leagues, with both sides known.
function openGames(db, leagueIds, isRoundVisible) {
  const divisions = new Map(db.divisions.map((d) => [d.id, d]));
  const out = [];
  for (const f of db.fixtures) {
    if (!leagueIds.has(f.leagueId) || !OPEN.includes(f.status)) continue;
    const division = divisions.get(f.divisionId);
    if (!division || !isRoundVisible(division, f.round)) continue;
    const [home, away] = sides(db, division, f);
    if (!home.length || !away.length) continue;
    out.push({ f, division, home, away });
  }
  return out;
}

const addDays = (iso, n) => new Date((dayNumber(iso) + n) * 86400000).toISOString().slice(0, 10);
// The date a game counts as due: its own date, else 14 days after its round was released.
function dueDate(f, division) {
  if (f.scheduledDate) return f.scheduledDate;
  const released = division.roundReleasedAt?.[f.round];
  return released ? addDays(ukDate(new Date(released)), WINDOW_DAYS) : null;
}
// Dated games are flagged up to 14 days ahead; undated ones only once the 14 days are up.
function isDue(f, division, today) {
  const date = dueDate(f, division);
  if (!date) return false;
  return dayNumber(date) - dayNumber(today) <= (f.scheduledDate ? WINDOW_DAYS : 0);
}

// Team match: once the player has been nominated and all their legs are in, they're done.
function playerStillToPlay(f, playerId) {
  if (!f.legs) return true;
  const mine = f.legs.filter((l) => l.homePlayerId === playerId || l.awayPlayerId === playerId);
  return !mine.length || mine.some((l) => OPEN.includes(l.status) || l.status === 'pending');
}

// playerId -> [games due], with who to message about each one.
function dueByPlayer(db, leagueIds, isRoundVisible, today) {
  const leagues = new Map(db.leagues.map((l) => [l.id, l]));
  const userByPlayer = new Map(db.users.filter((u) => u.playerId).map((u) => [u.playerId, u]));
  const playerName = (id) => db.players.find((p) => p.id === id)?.name || 'Player';
  const out = new Map();
  for (const { f, division, home, away } of openGames(db, leagueIds, isRoundVisible)) {
    if (!isDue(f, division, today)) continue;
    const date = dueDate(f, division);
    for (const [mine, theirs] of [[home, away], [away, home]]) {
      for (const playerId of mine) {
        if (!playerStillToPlay(f, playerId)) continue;
        let opponentIds = theirs;
        if (f.legs) {
          const nominated = f.legs
            .filter((l) => l.status !== 'completed' && (l.homePlayerId === playerId || l.awayPlayerId === playerId))
            .map((l) => (l.homePlayerId === playerId ? l.awayPlayerId : l.homePlayerId))
            .filter(Boolean);
          if (nominated.length) opponentIds = [...new Set(nominated)];
        }
        const me = userByPlayer.get(playerId);
        const opponents = opponentIds.map((id) => {
          const u = userByPlayer.get(id);
          const reachable = !!u && u.status !== 'suspended' && !/@no-login\.cuesense$/.test(u.email || '')
            && !db.userBlocks.some((b) => b.blockerUserId === me?.id && b.blockedUserId === u.id);
          return { name: playerName(id), userId: reachable ? u.id : null };
        });
        const teamId = f.legs ? (mine === home ? f.awayTeamId : f.homeTeamId) : null;
        if (!out.has(playerId)) out.set(playerId, []);
        out.get(playerId).push({
          fixtureId: f.id,
          leagueId: f.leagueId,
          leagueName: leagues.get(f.leagueId)?.name || 'League',
          divisionName: division.name,
          round: f.round,
          date,
          overdue: !f.scheduledDate || date < today,
          undated: !f.scheduledDate,
          opponentName: f.legs ? (db.teams.find((t) => t.id === teamId)?.name || 'Team') : opponents.map((o) => o.name).join(' & '),
          opponents,
        });
      }
    }
  }
  for (const list of out.values()) list.sort((a, b) => a.date.localeCompare(b.date));
  return out;
}

const enabledLeagueIds = (db) => new Set(db.leagues.filter((l) => isOn(db, l)).map((l) => l.id));

export function dueGamesForUser(db, user, isRoundVisible, now = new Date()) {
  if (!user?.playerId) return [];
  const ids = enabledLeagueIds(db);
  if (!ids.size) return [];
  return dueByPlayer(db, ids, isRoundVisible, ukDate(now)).get(user.playerId) || [];
}

export function fixtureReminderEmail({ firstName, leagueName, games }) {
  const base = appBase();
  const many = games.length > 1;
  const subject = `${leagueName}: you have ${many ? `${games.length} games` : 'a game'} to play`;
  const chat = (o) => `${base}/messages/${o.userId}`;
  const when = (g) => `${g.undated ? 'overdue since' : g.overdue ? 'was due' : 'due'} ${niceDate(g.date)}`;
  const text = [
    `Hi ${firstName || 'there'},`,
    '',
    `You have ${many ? 'games' : 'a game'} to play in the ${leagueName}. Message your opponent to arrange a time.`,
    '',
    ...games.flatMap((g) => [
      `vs ${g.opponentName} (${g.divisionName}, round ${g.round}) - ${when(g)}`,
      ...g.opponents.filter((o) => o.userId).map((o) => `Message ${o.name}: ${chat(o)}`),
      '',
    ]),
    `See your games: ${base}/account`,
    '',
    leagueName,
    'Please do not reply to this email.',
  ].join('\n');
  const button = (href, label, bg) => `<a href="${escapeHtml(href)}" style="display:inline-block;background:${bg};color:#ffffff;padding:10px 16px;border-radius:6px;text-decoration:none;font-weight:bold;margin:6px 6px 0 0;">${escapeHtml(label)}</a>`;
  const cards = games.map((g) => `<div style="border:1px solid #e5e7eb;border-left:5px solid ${g.overdue ? '#dc2626' : '#166534'};border-radius:8px;padding:12px 14px;margin:0 0 12px;">
<strong style="font-size:16px;">vs ${escapeHtml(g.opponentName)}</strong><br>
<span style="color:#6b7280;font-size:13px;">${escapeHtml(g.divisionName)} &middot; round ${g.round} &middot; ${escapeHtml(when(g))}</span><br>
${g.opponents.map((o) => (o.userId ? button(chat(o), `Message ${o.name}`, '#166534') : `<span style="font-size:13px;color:#6b7280;">${escapeHtml(o.name)} can't be messaged in Cue Sense. </span>`)).join('')}
</div>`).join('');
  const html = `<!doctype html><html lang="en"><body style="margin:0;padding:0;background:#eef1f6;">
<div style="max-width:600px;margin:0 auto;padding:20px 12px;font-family:Arial,Helvetica,sans-serif;color:#111827;">
<div style="background:#14532d;color:#ffffff;padding:18px 20px;border-radius:10px 10px 0 0;border-bottom:4px solid #d4a017;font-size:18px;font-weight:bold;">${escapeHtml(leagueName)}</div>
<div style="background:#ffffff;padding:20px;border-radius:0 0 10px 10px;font-size:15px;line-height:1.5;">
<p style="margin:0 0 14px;">Hi ${escapeHtml(firstName || 'there')},</p>
<p style="margin:0 0 16px;">You have ${many ? 'games' : 'a game'} to play. Message your opponent to arrange a time.</p>
${cards}
<p style="margin:14px 0 0;">${button(`${base}/account`, 'See your games', '#111827')}</p>
<p style="margin:16px 0 0;font-size:12px;color:#6b7280;">Sent every two weeks while you have a game due. Please do not reply to this email.</p>
</div></div></body></html>`;
  return { subject, text, html };
}

let running = false;

export async function runFixtureRemindersOnce(deps, now = new Date()) {
  const { readDb, writeDb, sendMail, canEmail, pushToUser, badgeCountFor, isRoundVisible, recordAudit } = deps;
  const summary = { skipped: null, sent: 0, failed: 0, pushOnly: 0 };
  if (!sendingAllowedHere()) return { ...summary, skipped: 'not-production' };
  const hour = ukHour(now);
  if (hour < SEND_FROM_HOUR_UK || hour >= SEND_BEFORE_HOUR_UK) return { ...summary, skipped: 'outside-hours' };
  if (running) return { ...summary, skipped: 'already-running' };
  running = true;
  try {
    const today = ukDate(now);
    const start = readDb();
    for (const leagueId of enabledLeagueIds(start)) {
      for (const playerId of dueByPlayer(start, new Set([leagueId]), isRoundVisible, today).keys()) {
        // Re-read for each player: a result or a switch-off may have landed.
        const db = readDb();
        const league = db.leagues.find((l) => l.id === leagueId);
        const user = db.users.find((u) => u.playerId === playerId);
        if (!isOn(db, league) || !user || user.status === 'suspended') continue;
        const games = dueByPlayer(db, new Set([leagueId]), isRoundVisible, today).get(playerId);
        if (!games) continue;
        db.fixtureReminderLog = db.fixtureReminderLog || [];
        let log = db.fixtureReminderLog.find((r) => r.leagueId === leagueId && r.userId === user.id);
        if (log?.sentAt && dayNumber(today) - dayNumber(ukDate(new Date(log.sentAt))) < EVERY_DAYS) continue;
        if (log?.failedAt) {
          const wait = (log.failures || 0) >= MAX_FAILURES ? EVERY_DAYS * 86400000 : RETRY_AFTER_MS;
          if (now - new Date(log.failedAt) < wait) continue;
        }
        if (!log) { log = { leagueId, userId: user.id }; db.fixtureReminderLog.push(log); }
        const previous = log.sentAt || null;
        const retry = !!log.failedAt;
        log.sentAt = now.toISOString();
        writeDb(db); // claim first, so it can never be sent twice

        if (!retry) {
          pushToUser(user.id, {
            title: games.length > 1 ? `You have ${games.length} games to play` : 'You have a game to play',
            body: `${games.length > 1 ? 'Next: ' : ''}vs ${games[0].opponentName} - ${league.name}`,
            url: '/account',
            tag: `games-${leagueId}`,
            badgeCount: badgeCountFor(db, user),
          });
        }
        if (!canEmail(user) || isPlaceholderEmail(user.email)) { summary.pushOnly += 1; continue; }
        const msg = fixtureReminderEmail({ firstName: user.firstName, leagueName: league.name, games });
        let result;
        try {
          result = await sendMail({ to: user.email, toName: fullName(user) || undefined, ...msg });
        } catch (err) {
          result = { sent: false, error: err?.message };
        }
        const db2 = readDb();
        const log2 = (db2.fixtureReminderLog || []).find((r) => r.leagueId === leagueId && r.userId === user.id);
        if (result?.sent) {
          summary.sent += 1;
          if (log2) { log2.emailedAt = now.toISOString(); log2.failures = 0; delete log2.failedAt; }
          try {
            recordAudit(db2, { actor: 'system', action: 'league.fixtureReminderSent', targetType: 'user', targetId: user.id, details: `Sent "${msg.subject}" to ${fullName(user)}` });
          } catch { /* audit is best-effort */ }
        } else {
          summary.failed += 1;
          if (log2) { log2.sentAt = previous; log2.failures = (log2.failures || 0) + 1; log2.failedAt = now.toISOString(); }
          console.warn('Fixture reminder failed:', result?.error);
        }
        writeDb(db2);
      }
    }
    if (summary.sent || summary.failed) console.log(`Fixture reminders: ${summary.sent} sent, ${summary.failed} failed`);
    return summary;
  } finally {
    running = false;
  }
}

export function registerFixtureReminders(app, deps) {
  const { requireAuth, requireAdmin, requireAnyAdmin, requireVenueManager, assertLeagueAccess, assertVenueAccess, asyncRoute, ApiError, readDb, writeDb, sendMail, isRoundVisible, recordAudit } = deps;

  const startup = readDb();
  if (backfillReleaseStamps(startup)) writeDb(startup);

  app.post('/api/venue-manager/venues/:id/fixture-reminders', requireVenueManager, asyncRoute((req, res) => {
    const { enabled } = req.body || {};
    if (typeof enabled !== 'boolean') throw new ApiError(400, 'enabled must be true or false');
    const db = readDb();
    const venue = db.venues.find((v) => v.id === req.params.id);
    if (!venue) throw new ApiError(404, 'Venue not found');
    assertVenueAccess(req, venue);
    venue.fixtureRemindersEnabled = enabled;
    recordAudit(db, { actor: req.adminSession.label, action: 'venue.fixtureReminders', targetType: 'venue', targetId: venue.id, details: `Turned game reminder emails ${enabled ? 'on' : 'off'} for "${venue.name}"` });
    writeDb(db);
    res.json({ fixtureRemindersEnabled: enabled });
  }));

  const findLeague = (db, id) => {
    const league = db.leagues.find((l) => l.id === id);
    if (!league || league.isAdHocPool) throw new ApiError(404, 'League not found');
    return league;
  };

  // Released games with no date that are still inside their 14 days.
  const waiting = (db, ids) => {
    const today = ukDate(new Date());
    const dates = openGames(db, ids, isRoundVisible)
      .filter((g) => !g.f.scheduledDate && !isDue(g.f, g.division, today))
      .map((g) => dueDate(g.f, g.division)).filter(Boolean).sort();
    return { waitingGames: dates.length, nextDueDate: dates[0] || null };
  };

  const status = (db, league) => {
    const ids = new Set([league.id]);
    const due = dueByPlayer(db, ids, isRoundVisible, ukDate(new Date()));
    const games = new Set([...due.values()].flat().map((g) => g.fixtureId));
    const sent = (db.fixtureReminderLog || []).filter((r) => r.leagueId === league.id && r.emailedAt);
    return {
      enabled: leagueOn(league),
      venueName: venueOf(db, league)?.name || null,
      venueOn: venueOn(db, league),
      tested: !!db.fixtureReminderTestedAt,
      testRecipient: TEST_RECIPIENT,
      sendsHere: sendingAllowedHere(),
      playersDue: due.size,
      gamesDue: games.size,
      ...waiting(db, ids),
      playersEmailed: sent.length,
      lastSentAt: sent.map((r) => r.emailedAt).sort().pop() || null,
    };
  };

  app.get('/api/players/me/due-games', requireAuth, asyncRoute((req, res) => {
    res.json(dueGamesForUser(readDb(), req.auth.user, isRoundVisible));
  }));

  app.get('/api/leagues/:leagueId/fixture-reminders', requireAnyAdmin, asyncRoute((req, res) => {
    const db = readDb();
    const league = findLeague(db, req.params.leagueId);
    assertLeagueAccess(req, league);
    res.json(status(db, league));
  }));

  app.put('/api/leagues/:leagueId/fixture-reminders', requireAnyAdmin, asyncRoute((req, res) => {
    const db = readDb();
    const league = findLeague(db, req.params.leagueId);
    assertLeagueAccess(req, league);
    const enabled = req.body?.enabled === true;
    if (enabled && !db.fixtureReminderTestedAt) throw new ApiError(400, 'An Overall Admin needs to send the test email first');
    league.fixtureReminders = { enabled, updatedAt: new Date().toISOString() };
    recordAudit(db, { actor: req.auth.user.email, action: 'league.fixtureReminders', targetType: 'league', targetId: league.id, details: `Turned fixture reminder emails ${enabled ? 'on' : 'off'} for ${league.name}` });
    writeDb(db);
    res.json(status(db, league));
  }));

  app.post('/api/leagues/:leagueId/fixture-reminders/test', requireAdmin, (req, res, next) => (async () => {
    const league = findLeague(readDb(), req.params.leagueId);
    const game = (days, round, name) => ({
      divisionName: 'Division 1', round, date: ukDate(new Date(Date.now() + days * 86400000)), overdue: days < 0,
      opponentName: name, opponents: [{ name, userId: req.auth.user.id }],
    });
    const msg = fixtureReminderEmail({ firstName: 'Sam', leagueName: league.name, games: [game(-4, 2, 'Alex Example'), game(9, 3, 'Jo Example')] });
    const result = await sendMail({ to: TEST_RECIPIENT, ...msg, subject: `[TEST] ${msg.subject}` });
    const db = readDb();
    if (result?.sent) { db.fixtureReminderTestedAt = new Date().toISOString(); writeDb(db); }
    res.json({ sent: !!result?.sent, error: result?.error || null, ...status(db, findLeague(db, league.id)) });
  })().catch(next));
}

export function startFixtureReminderJob(deps) {
  if (!sendingAllowedHere()) return;
  const tick = () => runFixtureRemindersOnce(deps).catch((err) => console.warn('Fixture reminder job error:', err?.message));
  setTimeout(tick, FIRST_CHECK_DELAY_MS).unref();
  setInterval(tick, CHECK_EVERY_MS).unref();
}
