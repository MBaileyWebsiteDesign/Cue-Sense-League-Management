import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.js';

// "Table bookings" card on the main Venue Manager page for venues on Cue Sense
// table booking (Matt, 2027-01-01). Today and future bookings by day, with
// cancel. Adding walk-ins / blocks and the settings stay on Venue Summary.
const DAY_STEP = 5;
const KIND_CHIP = { walkin: 'Walk-in', guest: 'Website', block: 'Blocked' };
const dayHeading = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' });

// Tables blocked together (same time and note) show as one row.
function toRows(items) {
  const rows = [];
  const blocks = new Map();
  for (const b of items) {
    const key = b.kind === 'block' ? `${b.startTime}|${b.endTime}|${b.who}` : b.id;
    if (blocks.has(key)) { blocks.get(key).items.push(b); continue; }
    const row = { key: `${b.day}|${key}`, first: b, items: [b] };
    blocks.set(key, row);
    rows.push(row);
  }
  return rows;
}

export default function UpcomingTableBookings({ venueId }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [armed, setArmed] = useState(null);
  const [busy, setBusy] = useState(null);
  const [daysShown, setDaysShown] = useState(DAY_STEP);

  const load = () => {
    setLoading(true);
    return api.getVenueUpcomingTableBookings(venueId)
      .then((r) => { setData(r); setError(''); })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    if (typeof api.getVenueUpcomingTableBookings !== 'function') return undefined;
    setData(null);
    setDaysShown(DAY_STEP);
    load();
    const t = setInterval(() => { if (!document.hidden) load(); }, 60000);
    const onVisible = () => { if (!document.hidden) load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVisible); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [venueId]);

  useEffect(() => {
    if (!armed) return undefined;
    const t = setTimeout(() => setArmed(null), 5000);
    return () => clearTimeout(t);
  }, [armed]);

  const cancel = async (row) => {
    if (armed !== row.key) { setArmed(row.key); return; }
    setArmed(null);
    setBusy(row.key);
    let failed = '';
    for (const b of row.items) {
      try { await api.cancelVenueTableBooking(b.id); } catch (e) { failed = e.message; }
    }
    await load();
    if (failed) setError(failed);
    setBusy(null);
  };

  if (!data) return error ? <p className="error">{error}</p> : null;
  if (data.wixLinked || (!data.enabled && !data.switched && data.bookings.length === 0)) return null;

  const groups = [];
  for (const b of data.bookings) {
    const last = groups[groups.length - 1];
    if (last && last.day === b.day) last.items.push(b);
    else groups.push({ day: b.day, items: [b] });
  }
  const summary = `/venue-manager/summary?venueId=${encodeURIComponent(venueId)}`;

  return (
    <section className="sx-card vm-bookings">
      <div className="vm-bk-band">
        <span className="vm-bk-band-title">
          <h2>Table bookings</h2>
          <span className="vm-bk-count" aria-label={`${data.bookings.length} bookings`}>{data.bookings.length}</span>
        </span>
        <button type="button" className="btn vm-bk-refresh" onClick={load} disabled={loading}>
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>
      <div className="vm-bk-body">
        {error && <p className="error">{error}</p>}
        {!data.enabled && <p className="muted">Table booking is switched off. <Link to={summary}>Turn it on in Venue Summary</Link>.</p>}
        {data.bookings.length === 0 ? (
          <p className="vm-bk-empty">No bookings today or coming up.</p>
        ) : groups.slice(0, daysShown).map((g) => (
          <div key={g.day} className="vm-bk-day">
            <h3 className="vm-bk-day-head">{dayHeading(g.day)}</h3>
            <ul className="vm-bk-list">
              {toRows(g.items).map((row) => {
                const b = row.first;
                const isBlock = b.kind === 'block';
                const table = row.items.length > 1 ? `${row.items.length} tables` : b.table;
                return (
                  <li key={row.key} className={`vm-bk ${isBlock ? 'vm-bk-block' : 'vm-bk-confirmed'}`}>
                    <span className="vm-bk-time"><strong>{b.startTime}</strong><span>to {b.endTime}</span></span>
                    <span className="vm-bk-main"><strong>{table}</strong><span>{b.who}</span></span>
                    <span className="vm-bk-chips">
                      {KIND_CHIP[b.kind] && <span className="vm-bk-walkin">{KIND_CHIP[b.kind]}</span>}
                      <button
                        type="button"
                        className={`vm-bk-cancel${armed === row.key ? ' vm-bk-cancel-armed' : ''}`}
                        onClick={() => cancel(row)}
                        disabled={busy === row.key}
                        aria-label={`${isBlock ? 'Unblock' : 'Cancel'} ${table} at ${b.startTime}`}
                      >
                        {busy === row.key ? 'Working…' : armed === row.key ? 'Tap to confirm' : isBlock ? 'Unblock' : 'Cancel'}
                      </button>
                    </span>
                    {armed === row.key && (b.kind === 'player' || b.kind === 'guest') && (
                      <span className="vm-bk-cancel-hint">{b.who} will be emailed, if we have an address.</span>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
        {groups.length > daysShown && (
          <button type="button" className="btn vm-bk-more" onClick={() => setDaysShown((n) => n + DAY_STEP)}>Show more</button>
        )}
        <p className="muted vm-small"><Link to={summary}>Add a walk-in or block a table</Link></p>
      </div>
    </section>
  );
}
