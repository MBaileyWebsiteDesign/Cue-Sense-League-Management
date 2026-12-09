import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.js';
import VenueTableCounts from '../components/VenueTableCounts.jsx';
import DailyJobsManager from '../components/DailyJobsManager.jsx';
import { useSetBreadcrumbs } from '../BreadcrumbContext.jsx';

// Membership Management - Overall-Admin-only. First pass: create/rename/
// delete Venues, and grant/revoke Venue Manager access to them. Assigning a
// specific account's own Venue happens from that account's own edit page
// (Admin Portal -> Manage Users -> pick a user), same place every other
// per-account field/flag is set - see AdminUserEdit.jsx.
//
// This is deliberately a placeholder-shaped first pass, per Matt's request
// to "start there and see what it looks like" - membership plan types,
// pricing, and a way to actually set/edit a player's renewal date are all
// follow-ups once this shape is confirmed. See claude/membership-management-
// venue-manager-2026-09-17.md for the full write-up.
//
// Mobile layout (2026-09-23): compact header, one card per venue with a
// member-count chip, manager rows with a remove button, a tick-box picker
// for adding managers, and Rename/Delete tucked into a collapsed "Venue
// settings" section. Same API calls as before.

function initialsOf(u) {
  return `${(u.firstName || '')[0] || ''}${(u.lastName || '')[0] || ''}`.toUpperCase() || '?';
}

function CreateVenueForm({ onCreated, setError }) {
  const [name, setName] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const onSubmit = async (e) => {
    e.preventDefault();
    if (!name.trim()) return;
    setError('');
    setSubmitting(true);
    try {
      await api.createVenue(name.trim());
      setName('');
      onCreated();
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form className="mm-add-form" onSubmit={onSubmit}>
      <input
        className="mm-input"
        aria-label="New venue name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="New venue name"
        required
      />
      <button className="btn btn-primary" type="submit" disabled={submitting || !name.trim()}>
        {submitting ? 'Adding…' : 'Add venue'}
      </button>
    </form>
  );
}

function RenameVenueForm({ venue, onSaved, setError }) {
  const [name, setName] = useState(venue.name);
  const [submitting, setSubmitting] = useState(false);
  const dirty = name.trim() && name.trim() !== venue.name;

  const onSubmit = async (e) => {
    e.preventDefault();
    if (!dirty) return;
    setError('');
    setSubmitting(true);
    try {
      const updated = await api.renameVenue(venue.id, name.trim());
      onSaved(updated);
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form className="mm-rename" onSubmit={onSubmit}>
      <label className="mm-label" htmlFor={`rename-${venue.id}`}>Venue name</label>
      <div className="mm-add-form">
        <input id={`rename-${venue.id}`} className="mm-input" value={name} onChange={(e) => setName(e.target.value)} required />
        <button className="btn" type="submit" disabled={!dirty || submitting}>
          {submitting ? 'Saving…' : 'Rename'}
        </button>
      </div>
    </form>
  );
}

function VenueManagersPanel({ venue, users, onChange, setError }) {
  const [selectedIds, setSelectedIds] = useState([]);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);

  const managers = users.filter((u) => (venue.managerUserIds || []).includes(u.id));
  const eligible = users.filter((u) => u.isVenueManager && !(venue.managerUserIds || []).includes(u.id));
  const anyFlagged = users.some((u) => u.isVenueManager);

  const toggle = (id) => setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  // Grants each ticked account in turn - same single-account
  // POST /api/venues/:id/managers call the old dropdown made, once per pick.
  const onAdd = async () => {
    if (selectedIds.length === 0) return;
    setBusy(true);
    setError('');
    try {
      for (const id of selectedIds) {
        // eslint-disable-next-line no-await-in-loop
        await api.addVenueManager(venue.id, id);
      }
      setSelectedIds([]);
      setAdding(false);
      onChange();
    } catch (err) {
      setError(err.message);
      onChange();
    } finally {
      setBusy(false);
    }
  };

  const onRemove = async (m) => {
    if (!window.confirm(`Remove ${m.firstName} ${m.lastName}'s Venue Manager access to ${venue.name}?`)) return;
    setBusy(true);
    setError('');
    try {
      await api.removeVenueManager(venue.id, m.id);
      onChange();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mm-managers">
      <div className="mm-sub-head">
        <h3>Venue managers</h3>
        <span className="muted">{managers.length}</span>
      </div>
      {managers.length === 0 ? (
        <p className="muted mm-small">No Venue Managers assigned yet.</p>
      ) : (
        <ul className="mm-rows">
          {managers.map((m) => (
            <li key={m.id}>
              <span className="dv-avatar" aria-hidden="true">{initialsOf(m)}</span>
              <span className="mm-row-main">
                <strong>{m.firstName} {m.lastName}</strong>
                <span className="muted">{m.email}</span>
              </span>
              <button
                type="button"
                className="ah-remove"
                disabled={busy}
                onClick={() => onRemove(m)}
                aria-label={`Remove ${m.firstName} ${m.lastName}'s access`}
              >
                &times;
              </button>
            </li>
          ))}
        </ul>
      )}

      {eligible.length > 0 && (
        <div className="ah-walkin">
          <button type="button" className="ah-walkin-toggle" aria-expanded={adding} onClick={() => setAdding((o) => !o)}>
            <span>Add a venue manager</span>
            <span aria-hidden="true">{adding ? '−' : '+'}</span>
          </button>
          {adding && (
            <div className="mm-pick">
              <ul className="ll-manager-list">
                {eligible.map((u) => (
                  <li key={u.id}>
                    <label className="ll-manager-row">
                      <input type="checkbox" checked={selectedIds.includes(u.id)} onChange={() => toggle(u.id)} />
                      <span className="ll-manager-text">
                        <strong>{u.firstName} {u.lastName}</strong>
                        <span className="muted">{u.email}</span>
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
              <button className="btn btn-brand-green cs-btn-block" type="button" disabled={busy || selectedIds.length === 0} onClick={onAdd}>
                {busy ? 'Granting…' : selectedIds.length > 1 ? `Grant access to ${selectedIds.length}` : 'Grant access'}
              </button>
            </div>
          )}
        </div>
      )}

      {eligible.length === 0 && (
        <p className="muted mm-small">
          {anyFlagged
            ? 'Everyone flagged as Venue Manager is already assigned here.'
            : 'No accounts are flagged as Venue Manager yet - grant that flag from '}
          {!anyFlagged && <Link to="/admin/users">Manage Users</Link>}
          {!anyFlagged && ' first.'}
        </p>
      )}
    </div>
  );
}

// Bar check-in tag (moved here from the Venue Manager "Checked in" card,
// 2026-10-06). The link goes on an NFC sticker at the bar; a logged-in player
// taps it with their own phone (iPhone or Android) and is checked in. See
// client/src/pages/CheckIn.jsx. Same API calls as before.
const NFC_SUPPORTED = typeof window !== 'undefined' && 'NDEFReader' in window;

function BarTagPanel({ venueId }) {
  const [tag, setTag] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [armRotate, setArmRotate] = useState(false);

  const load = (rotate = false) => {
    setBusy(true); setError(''); setMsg('');
    api.getCheckinTag(venueId, rotate)
      .then((t) => { setTag(t); if (rotate) setMsg('New link made. Write it to the bar tag - the old tag no longer works.'); })
      .catch((e) => setError(e.message))
      .finally(() => setBusy(false));
  };
  const copy = () => {
    if (navigator.clipboard) navigator.clipboard.writeText(tag.url).then(() => setMsg('Link copied.'), () => setError('Could not copy - select the link and copy it.'));
  };
  const write = async () => {
    setError(''); setMsg('Hold the NFC sticker on the back of this phone…');
    try {
      await new window.NDEFReader().write({ records: [{ recordType: 'url', data: tag.url }] });
      setMsg('Tag written. Test it by tapping it with a phone that is logged in.');
    } catch (err) {
      setMsg('');
      setError(`Could not write the tag${err && err.message ? `: ${err.message}` : ''}. Blank NTAG stickers work best; locked tags can't be written.`);
    }
  };

  return (
    <details className="ci-tag" onToggle={(e) => { if (e.currentTarget.open && !tag && !busy) load(); }}>
      <summary>Bar check-in tag (players tap with their own phone)</summary>
      <p className="muted vm-small">
        Put an NFC sticker on the bar with this link on it. A player taps it with their phone (iPhone or Android),
        the link opens, and they're checked in with their own account. Players can't renew from there - they'll be asked to see the bar staff.
      </p>
      {error && <p className="error vm-small">{error}</p>}
      {msg && <p className="vm-wi-notice" role="status">{msg}</p>}
      {!tag ? <p className="vm-small">{busy ? 'Loading…' : ''}</p> : (
        <>
          <p className="ci-link"><code>{tag.url}</code></p>
          <div className="ci-actions">
            {NFC_SUPPORTED && <button type="button" className="btn btn-primary" onClick={write} disabled={busy}>Write to NFC tag</button>}
            <button type="button" className="btn" onClick={copy} disabled={busy}>Copy link</button>
            <button
              type="button"
              className={`btn ${armRotate ? 'btn-danger' : ''}`}
              disabled={busy}
              onClick={() => { if (armRotate) { setArmRotate(false); load(true); } else setArmRotate(true); }}
            >
              {armRotate ? 'Tap again - old tag will stop working' : 'Make a new link'}
            </button>
          </div>
          {!NFC_SUPPORTED && <p className="muted vm-small">To write the sticker from here, open this page in Chrome on an Android phone. Or copy the link into any NFC writing app.</p>}
        </>
      )}
    </details>
  );
}

function VenueCard({ venue, users, onChange, setError }) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [jobsOpen, setJobsOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [membershipOn, setMembershipOn] = useState(venue.membershipEnabled !== false);
  const [savingMembership, setSavingMembership] = useState(false);
  const [sub, setSub] = useState(venue.subscription || { paid: true });
  const [savingPaid, setSavingPaid] = useState(false);
  const [marketingOn, setMarketingOn] = useState(venue.marketingReviewEnabled === true);
  const [savingMarketing, setSavingMarketing] = useState(false);
  const [tableCounts, setTableCounts] = useState(venue.tableCounts || {});
  const registeredCount = users.filter((u) => (u.venueMemberships || []).some((m) => m.venueId === venue.id)).length;

  const changeMembership = async (next) => {
    setSavingMembership(true);
    setError('');
    try {
      const r = await api.setVenueMembership(venue.id, next);
      setMembershipOn(r.membershipEnabled !== false);
    } catch (err) {
      setError(err.message);
    } finally {
      setSavingMembership(false);
    }
  };

  const changePaid = async (next) => {
    setSavingPaid(true);
    setError('');
    try {
      const r = await api.setVenuePaid(venue.id, next);
      setSub(r.subscription || { paid: r.paid !== false });
    } catch (err) {
      setError(err.message);
    } finally {
      setSavingPaid(false);
    }
  };

  const changeMarketing = async (next) => {
    setSavingMarketing(true);
    setError('');
    try {
      const r = await api.setVenueMarketingReview(venue.id, next);
      setMarketingOn(r.marketingReviewEnabled === true);
    } catch (err) {
      setError(err.message);
    } finally {
      setSavingMarketing(false);
    }
  };

  const onDelete = async () => {
    if (!window.confirm(`Delete venue "${venue.name}"? This can't be undone.`)) return;
    setDeleting(true);
    setError('');
    try {
      await api.deleteVenue(venue.id);
      onChange();
    } catch (err) {
      setError(err.message);
      setDeleting(false);
    }
  };

  return (
    <section className="card mm-venue">
      <div className="mm-venue-head">
        <span className="mm-venue-icon" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 21h18" /><path d="M5 21V8l7-5 7 5v13" /><path d="M10 21v-6h4v6" /></svg>
        </span>
        <h2>{venue.name}</h2>
        <span className="ol-chip">{registeredCount} member{registeredCount === 1 ? '' : 's'}</span>
        {!sub.paid && (
          <span className="ol-chip" style={sub.locked ? { background: '#fdecea', color: '#7a1c12' } : { background: '#fff6dc', color: '#6b4e00' }}>
            {sub.locked ? 'Locked' : `${sub.daysLeft} day${sub.daysLeft === 1 ? '' : 's'} left`}
          </span>
        )}
      </div>

      <VenueManagersPanel venue={venue} users={users} onChange={onChange} setError={setError} />

      <BarTagPanel venueId={venue.id} />

      <div className="mm-settings">
        <button type="button" className="ah-walkin-toggle mm-settings-toggle" aria-expanded={jobsOpen} onClick={() => setJobsOpen((o) => !o)}>
          <span>Daily jobs pop-up</span>
          <span aria-hidden="true">{jobsOpen ? '\u2212' : '+'}</span>
        </button>
        {jobsOpen && (
          <div className="mm-settings-body">
            <DailyJobsManager venueId={venue.id} venueName={venue.name} />
          </div>
        )}
      </div>

      <div className="mm-settings">
        <button type="button" className="ah-walkin-toggle mm-settings-toggle" aria-expanded={settingsOpen} onClick={() => setSettingsOpen((o) => !o)}>
          <span>Venue settings</span>
          <span aria-hidden="true">{settingsOpen ? '−' : '+'}</span>
        </button>
        {settingsOpen && (
          <div className="mm-settings-body">
            <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-start', gap: 10, margin: '0 0 12px', fontSize: '0.9rem', fontWeight: 600, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={membershipOn}
                disabled={savingMembership}
                onChange={(e) => changeMembership(e.target.checked)}
                style={{ width: 22, height: 22, minHeight: 0, margin: 0, padding: 0, flex: '0 0 auto', accentColor: 'var(--primary)' }}
              />
              <span>This venue has memberships</span>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-start', gap: 10, margin: '0 0 6px', fontSize: '0.9rem', fontWeight: 600, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={sub.paid !== false}
                disabled={savingPaid}
                onChange={(e) => changePaid(e.target.checked)}
                style={{ width: 22, height: 22, minHeight: 0, margin: 0, padding: 0, flex: '0 0 auto', accentColor: 'var(--primary)' }}
              />
              <span>Paid (subscription active)</span>
            </label>
            <p className="muted vm-small" style={{ margin: '0 0 12px' }}>
              {sub.paid !== false
                ? 'Untick to start a 30-day countdown; after that the venue\'s Venue Manager and Bar Staff portals are locked. No data is deleted.'
                : sub.locked
                  ? 'Portals locked. Tick Paid to unlock them straight away.'
                  : `Unpaid since ${new Date(sub.unpaidSince).toLocaleDateString('en-GB')} - portals lock in ${sub.daysLeft} day${sub.daysLeft === 1 ? '' : 's'}.`}
            </p>
            <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-start', gap: 10, margin: '0 0 6px', fontSize: '0.9rem', fontWeight: 600, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={marketingOn}
                disabled={savingMarketing}
                onChange={(e) => changeMarketing(e.target.checked)}
                style={{ width: 22, height: 22, minHeight: 0, margin: 0, padding: 0, flex: '0 0 auto', accentColor: 'var(--primary)' }}
              />
              <span>Marketing review</span>
            </label>
            <p className="muted vm-small" style={{ margin: '0 0 12px' }}>
              Shows a Marketing review page to this venue's Venue Manager only. Overall Admins and Bar Staff never see it.
            </p>
            <h3 style={{ margin: '4px 0 6px', fontSize: '0.95rem' }}>Tables</h3>
            <VenueTableCounts venueId={venue.id} counts={tableCounts} onSaved={setTableCounts} />
            <div style={{ height: 14 }} />
            <RenameVenueForm venue={venue} onSaved={onChange} setError={setError} />
            <button className="btn btn-danger cs-btn-block" type="button" disabled={deleting} onClick={onDelete}>
              {deleting ? 'Deleting…' : 'Delete venue'}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

export default function MembershipManagement() {
  const [venues, setVenues] = useState(null);
  const [users, setUsers] = useState([]);
  const [error, setError] = useState('');

  useSetBreadcrumbs([{ label: 'Home', to: '/' }, { label: 'Admin', to: '/admin' }, { label: 'Venue Management' }]);

  const load = () => {
    Promise.all([api.getVenues(), api.adminListUsers('')])
      .then(([v, u]) => {
        setVenues(v);
        setUsers(u);
      })
      .catch((e) => setError(e.message));
  };

  useEffect(() => {
    load();
  }, []);

  return (
    <div className="mm-page">
      <div className="au-head">
        <Link to="/admin" className="msg-icon-btn" aria-label="Back to Admin Portal">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
        </Link>
        <h1>Venue Management</h1>
        {venues && <span className="muted au-total">{venues.length} venue{venues.length === 1 ? '' : 's'}</span>}
      </div>
      <p className="muted mm-intro">
        Venues and their managers. Set each account's venue from <Link to="/admin/users">Manage Users</Link>.
      </p>

      {error && <p className="error">{error}</p>}

      <section className="card mm-add">
        <h2>Add a venue</h2>
        <CreateVenueForm onCreated={load} setError={setError} />
      </section>

      {!venues ? (
        <p className="muted">Loading…</p>
      ) : venues.length === 0 ? (
        <p className="muted">No venues yet - add one above to get started.</p>
      ) : (
        <div className="mm-venues">
          {venues.map((v) => (
            <VenueCard key={v.id} venue={v} users={users} onChange={load} setError={setError} />
          ))}
        </div>
      )}
    </div>
  );
}
