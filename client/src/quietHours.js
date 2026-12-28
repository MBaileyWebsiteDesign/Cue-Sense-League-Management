// Overnight quiet hours for the display pages (Matt, 2026-12-28).
//
// The public boards (Arena, league/division tables and fixtures, bracket,
// interests, venue menu, OBS overlay) are made to be left open on a TV or
// embedded on another site, so they keep asking the server for updates all
// night. Every request wakes the Fly.io machine, which then can't stop to
// save money. Between 00:00 and 07:00 UK time nothing changes in a league,
// so these pages stop asking: the board keeps showing what it last loaded
// and picks up again on its own at 07:00. A page opened during quiet hours
// still loads once, so it never shows an empty screen.
//
// To change the hours, edit QUIET_START_HOUR / QUIET_END_HOUR (UK time,
// 24-hour clock; START must be before END).

export const QUIET_START_HOUR = 0;
export const QUIET_END_HOUR = 7;

const ukClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
  hourCycle: 'h23',
});

function ukTime(now) {
  const parts = {};
  for (const p of ukClock.formatToParts(now)) parts[p.type] = Number(p.value);
  return { h: parts.hour || 0, m: parts.minute || 0, s: parts.second || 0 };
}

// True between QUIET_START_HOUR and QUIET_END_HOUR, UK time.
export function isQuietHours(now = new Date()) {
  const { h } = ukTime(now);
  return h >= QUIET_START_HOUR && h < QUIET_END_HOUR;
}

// How long to wait before the next update: the page's normal interval in
// the daytime, or until QUIET_END_HOUR (plus a little spread so a room full
// of screens doesn't all ask at the same second) during quiet hours.
export function nextPollDelay(normalMs, now = new Date()) {
  if (!isQuietHours(now)) return normalMs;
  const { h, m, s } = ukTime(now);
  let ms = ((QUIET_END_HOUR - h) * 3600 - m * 60 - s) * 1000;
  // On the nights the clocks change the UK clock skips or repeats an hour,
  // so nudge the wake-up time by an hour if it wouldn't land on QUIET_END_HOUR.
  const wakeHour = ukTime(new Date(now.getTime() + ms)).h;
  if (wakeHour > QUIET_END_HOUR) ms -= 3600000;
  else if (wakeHour < QUIET_END_HOUR) ms += 3600000;
  return ms + Math.floor(Math.random() * 60000);
}
