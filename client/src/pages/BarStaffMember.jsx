// Bar Staff copy of VenueMember.jsx (2026-10-10) - uses barStaffApi (/api/bar-staff/*).
import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useSetBreadcrumbs } from '../BreadcrumbContext.jsx';
import { barStaffApi as api } from '../api.js';

// Venue Manager Portal > Tap to check in > Today's check-ins > a player's
// name. Shows that player's membership at this venue (not their playing
// stats) with Add 1 month / Add 1 year buttons, their recent visits here and
// linked cards. Date rule (server, POST /api/venue-manager/players/:id/renew):
// an active membership is extended from its end date; an ended one, one with
// no dates, or no membership at all starts today.
function formatDateUK(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
  return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
}
function ukDateTime(iso) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(iso)).replace(/\//g, '-');
}

const STATUS = {
  active: { cls: 'ci-self-green', title: 'Membership active', text: (m) => `Runs to ${formatDateUK(m.renewalDate)}.` },
  expired: { cls: 'ci-self-red', title: 'Membership ended', text: (m) => `Ended on ${formatDateUK(m.renewalDate)}.` },
  'no-dates': { cls: 'ci-self-amber', title: 'No membership dates', text: () => 'Registered here, but no membership dates have been set.' },
  'not-member': { cls: 'ci-self-red', title: 'Not a member here', text: () => 'Not a member of this venue yet.' },
};

const PLANS = [
  { months: 1, label: 'Add 1 month', cls: 'btn-renew-yellow' },
  { months: 12, label: 'Add 1 year', cls: 'btn-renew-green' },
];

export default function BarStaffMember() {
  const { userId } = useParams();
  const [params] = useSearchParams();
  const venueId = params.get('venueId') || '';
  useSetBreadcrumbs([{ label: 'Home', to: '/' }, { label: 'Bar Staff Portal', to: '/bar-staff' }, { label: 'Membership' }]);
  return <BarStaffMemberView userId={userId} venueId={venueId} />;
}

// The screen itself, also shown as a pop-up over the Bar Staff Portal when a player
// checks in or signs up from the venue's code (Matt, 2026-12-02, same as the Venue
// Manager Portal) - then `onClose` is given and the back arrow becomes a close button.
// `badge` is an optional line above the name ("Just checked in", etc.).
export function BarStaffMemberView({ userId, venueId, onClose = null, badge = '' }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(0); // months being added
  const [armed, setArmed] = useState(0); // months waiting for the confirm tap
  const [notice, setNotice] = useState('');
  const [editing, setEditing] = useState(false);
  const [startVal, setStartVal] = useState('');
  const [endVal, setEndVal] = useState('');
  const [saving, setSaving] = useState(false);

  const load = () => api.getVenueMember(venueId, userId).then(setData).catch((e) => setError(e.message));
  useEffect(() => {
    if (!venueId) { setError('No venue was chosen - go back to the Bar Staff Portal and try again.'); return; }
    load();
  }, [venueId, userId]);

  const add = (months) => {
    if (armed !== months) { setArmed(months); return; }
    setArmed(0); setBusy(months); setError(''); setNotice('');
    api.renewVenuePlayer(venueId, userId, months)
      .then((u) => {
        setNotice(`${months === 12 ? '1 year' : '1 month'} added. Membership now ${formatDateUK(u.membershipStartDate)} to ${formatDateUK(u.membershipRenewalDate)}.`);
        return load();
      })
      .catch((e) => setError(e.message))
      .finally(() => setBusy(0));
  };

  // Edit dates: opens two date boxes pre-filled with the current start and end.
  const openEdit = () => {
    const cur = (data && data.player && data.player.membership) || {};
    setStartVal(cur.startDate || ''); setEndVal(cur.renewalDate || '');
    setError(''); setNotice(''); setArmed(0); setEditing(true);
  };
  const saveDates = () => {
    if (!startVal || !endVal) { setError('Enter both a start date and an end date.'); return; }
    if (endVal < startVal) { setError('The end date cannot be before the start date.'); return; }
    setSaving(true); setError(''); setNotice('');
    api.setVenuePlayerDates(venueId, userId, startVal, endVal)
      .then((u) => {
        setEditing(false);
        setNotice(`Dates saved. Membership now ${formatDateUK(u.membershipStartDate)} to ${formatDateUK(u.membershipRenewalDate)}.`);
        return load();
      })
      .catch((e) => setError(e.message))
      .finally(() => setSaving(false));
  };

  const [joining, setJoining] = useState(false);
  const [armJoin, setArmJoin] = useState(false);
  const addToVenue = () => {
    if (!armJoin) { setArmJoin(true); return; }
    setArmJoin(false); setJoining(true); setError(''); setNotice('');
    api.addPlayerToVenue(venueId, userId)
      .then(() => { setNotice(`Added to ${data.venueName}. They're now in Registered players, with no membership dates yet.`); return load(); })
      .catch((e) => setError(e.message))
      .finally(() => setJoining(false));
  };

  const p = data && data.player;
  const m = (p && p.membership) || {};
  const st = p ? (STATUS[p.membershipStatus] || STATUS['not-member']) : null;
  const willExtend = p && p.membershipStatus === 'active';
  // Venue has switched memberships off: no status, dates or plans, just the player.
  const memberOn = !data || data.membershipEnabled !== false;

  return (
    <div className={onClose ? 'vmm-pop-body' : 'sx-page'}>
      <div className="au-head">
        {onClose ? (
          <button type="button" className="msg-icon-btn" onClick={onClose} aria-label="Close">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </button>
        ) : (
          <Link to="/bar-staff" className="msg-icon-btn" aria-label="Back to the Bar Staff Portal">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
          </Link>
        )}
        <span className="vm-title">
          {badge && <span className="vmm-pop-badge">{badge}</span>}
          <h1>{p ? `${p.firstName} ${p.lastName}` : 'Membership'}</h1>
          {data && <span className="muted">{data.venueName}</span>}
        </span>
      </div>

      {error && <p className="error">{error}</p>}
      {!data && !error && <p>Loading…</p>}

      {p && (
        <>
          <section className="card sx-card vm-panel">
            <div className="vm-panel-body vmm-body">
              <p className="muted vm-small vmm-email">{p.email}</p>
              {p.status === 'suspended' && <p><span className="status status-disputed">suspended account</span></p>}
              {(memberOn || p.membershipStatus === 'not-member') && (
                <div className={`ci-self-status ${st.cls}`}>
                  <strong>{st.title}</strong>
                  <span>{memberOn ? st.text(m) : 'Not registered at this venue yet.'}</span>
                </div>
              )}
              <dl className="vmm-dates">
                {memberOn && <div><dt>Start</dt><dd>{formatDateUK(m.startDate) || '—'}</dd></div>}
                {memberOn && <div><dt>End</dt><dd>{formatDateUK(m.renewalDate) || '—'}</dd></div>}
                <div><dt>Visits here</dt><dd>{p.visitCount}</dd></div>
              </dl>

              {notice && <p className="vm-wi-notice" role="status">{notice}</p>}
              {p.membershipStatus === 'not-member' && (
                <div className="vmm-join">
                  <button type="button" className={`btn ${armJoin ? 'btn-primary' : ''} cs-btn-block`} disabled={joining || !!busy} onClick={addToVenue}>
                    {joining ? 'Adding…' : armJoin ? 'Tap again to confirm' : `Add to ${data.venueName}`}
                  </button>
                  <p className="muted vm-small">{memberOn ? 'Adds them to this venue\'s Registered players with no membership dates. Use Add 1 month or Add 1 year below when they pay.' : 'Adds them to this venue\'s Registered players.'}</p>
                </div>
              )}
              {memberOn && <div className="vmm-plans">
                {PLANS.map((plan) => (
                  <button
                    key={plan.months}
                    type="button"
                    className={`btn ${armed === plan.months ? 'btn-primary' : plan.cls}`}
                    disabled={!!busy}
                    onClick={() => add(plan.months)}
                  >
                    {busy === plan.months ? 'Adding…' : armed === plan.months ? `Tap again to confirm` : plan.label}
                  </button>
                ))}
              </div>}
              {memberOn && (p.membershipStatus !== 'not-member' || editing) ? (
                editing ? (
                  <div className="vmm-edit">
                    <div className="vmm-edit-fields">
                      <label>Start<input type="date" value={startVal} onChange={(e) => setStartVal(e.target.value)} disabled={saving} /></label>
                      <label>End<input type="date" value={endVal} onChange={(e) => setEndVal(e.target.value)} disabled={saving} /></label>
                    </div>
                    <div className="vmm-edit-actions">
                      <button type="button" className="btn btn-primary" disabled={saving} onClick={saveDates}>{saving ? 'Saving…' : 'Save dates'}</button>
                      <button type="button" className="btn" disabled={saving} onClick={() => setEditing(false)}>Cancel</button>
                    </div>
                    <p className="muted vm-small">Sets the dates exactly as entered - it doesn't add to the current end date or charge the player.</p>
                  </div>
                ) : (
                  <button type="button" className="btn vmm-edit-toggle" disabled={!!busy} onClick={openEdit}>Edit dates</button>
                )
              ) : null}
              {memberOn && <p className="muted vm-small">
                {willExtend
                  ? `Adds to the current end date (${formatDateUK(m.renewalDate)}).`
                  : 'Starts today.'}
                {' '}Take payment first - adding it here doesn't charge the player.
              </p>}
              {p.playerId && <p className="vm-small"><Link to={`/players/${p.playerId}`}>View playing stats</Link></p>}
            </div>
          </section>

          <section className="card sx-card vm-panel">
            <div className="vm-bk-band"><span className="vm-bk-band-title"><h2>Recent visits</h2></span></div>
            <div className="vm-panel-body">
              {data.visits.length === 0 ? <p className="muted vm-small">No visits logged here yet.</p> : (
                <ul className="ci-today">
                  {data.visits.map((v) => (
                    <li key={v.id} className="vmm-visit">
                      <span className="ci-time">{ukDateTime(v.at)}</span>
                      <span className="muted vm-small">{v.source === 'tag' ? 'Bar tag' : 'Card'}</span>
                    </li>
                  ))}
                </ul>
              )}
              <p className="muted vm-small vmm-cards">
                Linked cards: {p.cards.length ? p.cards.map((c) => c.uid).join(', ') : 'none'}
              </p>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
