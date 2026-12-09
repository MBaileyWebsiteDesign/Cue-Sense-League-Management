import { useEffect, useState } from 'react';
import { api } from '../api.js';
import DailyJobIcon, { ICON_LABELS } from './DailyJobIcon.jsx';
import OnOffFlag from './OnOffFlag.jsx';
import { DailyJobsPanel, visibleJobs } from './DailyJobsPopup.jsx';
import './dailyJobs.css';

const EMPTY = { title: '', note: '', icon: 'clipboard', link: '', frequency: 'daily' };

// Manage a venue's daily-jobs list (Matt, 2026-12-09): add, edit, reorder, switch on or off,
// delete, and preview the 11:00 pop-up. Used on Venue Management (Overall Admins) and on the
// Daily jobs page in the Venue Manager Portal.
export default function DailyJobsManager({ venueId, venueName }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(null); // job id, 'new' or null
  const [form, setForm] = useState(EMPTY);
  const [preview, setPreview] = useState(null); // local copy of today's ticks while previewing

  useEffect(() => {
    setData(null);
    setEditing(null);
    setError('');
    api.getDailyJobs(venueId).then(setData).catch((e) => setError(e.message));
  }, [venueId]);

  const run = async (fn) => {
    setBusy(true);
    setError('');
    try {
      setData(await fn());
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const startNew = () => { setForm(EMPTY); setEditing('new'); };
  const startEdit = (j) => { setForm({ title: j.title, note: j.note || '', icon: j.icon, link: j.link || '', frequency: j.frequency === 'weekly' || j.frequency === 'monthly' ? j.frequency : 'daily' }); setEditing(j.id); };
  const save = async (e) => {
    e.preventDefault();
    const ok = await run(() => (editing === 'new' ? api.addDailyJob(venueId, form) : api.updateDailyJob(venueId, editing, form)));
    if (ok) setEditing(null);
  };
  const move = (i, dir) => {
    const ids = data.jobs.map((j) => j.id);
    const k = i + dir;
    if (k < 0 || k >= ids.length) return;
    [ids[i], ids[k]] = [ids[k], ids[i]];
    run(() => api.orderDailyJobs(venueId, ids));
  };
  const remove = (j) => {
    if (!window.confirm(`Delete "${j.title}"? This can't be undone.`)) return;
    run(() => api.deleteDailyJob(venueId, j.id));
  };

  if (!data) return error ? <p className="error">{error}</p> : <p className="muted">Loading...</p>;
  const builtIn = (j) => !!j.builtIn;
  return (
    <div className="dj-manage">
      <p className="muted vm-small" style={{ margin: 0 }}>
        From 11:00 each day the Venue Manager Portal opens a pop-up with these jobs, in this order. Only the jobs switched on are shown. A weekly job shows from Monday, and a monthly job from the 1st, until it is ticked.
      </p>
      {error && <p className="error">{error}</p>}
      {data.jobs.length === 0 && editing !== 'new' && <p className="muted">No jobs yet for {venueName || data.venueName}. Add the first one below.</p>}
      <ul className="dj-mlist">
        {data.jobs.map((j, i) => (
          <li key={j.id} className={`dj-mrow${j.enabled === false ? ' is-off' : ''}`}>
            <DailyJobIcon name={j.icon} size={40} />
            <div className="dj-mrow-main">
              <strong>{j.title}{j.frequency === 'weekly' && <span className="dj-tag">Weekly</span>}{j.frequency === 'monthly' && <span className="dj-tag">Monthly</span>}</strong>
              {j.note && <span className="muted vm-small">{j.note}</span>}
              {j.link && <span className="muted vm-small dj-mlink">{j.link}</span>}
              <div className="dj-mrow-actions">
                <OnOffFlag label="Show" checked={j.enabled !== false} disabled={busy} onChange={(e) => run(() => api.updateDailyJob(venueId, j.id, { enabled: e.target.checked }))} />
                <button type="button" className="btn dj-mini" disabled={busy || i === 0} onClick={() => move(i, -1)} aria-label={`Move ${j.title} up`}>&uarr;</button>
                <button type="button" className="btn dj-mini" disabled={busy || i === data.jobs.length - 1} onClick={() => move(i, 1)} aria-label={`Move ${j.title} down`}>&darr;</button>
                <button type="button" className="btn dj-mini" disabled={busy} onClick={() => startEdit(j)}>Edit</button>
                {!builtIn(j) && <button type="button" className="btn btn-danger dj-mini" disabled={busy} onClick={() => remove(j)}>Delete</button>}
              </div>
            </div>
          </li>
        ))}
      </ul>

      {editing ? (
        <form className="dj-form" onSubmit={save}>
          <h3>{editing === 'new' ? 'New job' : 'Edit job'}</h3>
          <label className="ll-field">Job
            <input className="mm-input" value={form.title} maxLength={60} required onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. Check the cellar temperature" />
          </label>
          <label className="ll-field">Note (optional)
            <input className="mm-input" value={form.note} maxLength={200} onChange={(e) => setForm({ ...form, note: e.target.value })} placeholder="A line of detail shown under the job" />
          </label>
          <div className="ll-field">
            <span>Picture</span>
            <div className="dj-picker" role="radiogroup" aria-label="Picture">
              {Object.keys(ICON_LABELS).map((k) => (
                <button key={k} type="button" role="radio" aria-checked={form.icon === k} className={`dj-pick${form.icon === k ? ' is-on' : ''}`} onClick={() => setForm({ ...form, icon: k })} title={ICON_LABELS[k]}>
                  <DailyJobIcon name={k} size={40} />
                  <span>{ICON_LABELS[k]}</span>
                </button>
              ))}
            </div>
          </div>
          {data.jobs.find((j) => j.id === editing)?.builtIn ? (
            <p className="muted vm-small">{editing === 'menu-prices-check' ? 'This monthly job always opens Food, drink & offers on this page.' : 'This job always opens the Social posts page.'}</p>
          ) : (
            <>
            <div className="ll-field">
              <span>How often</span>
              <div className="dj-freq" role="group" aria-label="How often">
                {[['daily', 'Daily'], ['weekly', 'Weekly'], ['monthly', 'Monthly']].map(([v, l]) => (
                  <label key={v} className="dj-freq-opt">
                    <input type="checkbox" checked={form.frequency === v} onChange={() => setForm({ ...form, frequency: v })} /> {l}
                  </label>
                ))}
              </div>
              <span className="muted vm-small">Daily jobs show every day. Weekly jobs show from Monday until ticked. Monthly jobs show from the 1st until ticked.</span>
            </div>
            <label className="ll-field">Link (optional)
              <input className="mm-input" value={form.link} maxLength={200} onChange={(e) => setForm({ ...form, link: e.target.value })} placeholder="/venue-manager/summary or https://..." />
              <span className="muted vm-small">Adds an Open button. A page in this app starts with / (for example /venue-manager/summary); other sites need the full https:// address.</span>
            </label>
            </>
          )}
          <div className="dj-form-actions">
            <button className="btn btn-primary" type="submit" disabled={busy}>{busy ? 'Saving...' : 'Save job'}</button>
            <button className="btn" type="button" disabled={busy} onClick={() => setEditing(null)}>Cancel</button>
          </div>
        </form>
      ) : (
        <div className="dj-form-actions">
          <button type="button" className="btn btn-primary" disabled={busy || data.jobs.length >= 30} onClick={startNew}>Add a job</button>
          <button type="button" className="btn" disabled={data.jobs.length === 0} onClick={() => setPreview({})}>Preview the pop-up</button>
        </div>
      )}

      {preview && (
        <DailyJobsPanel
          preview
          jobs={visibleJobs(data, false)}
          doneToday={preview}
          venueName={data.venueName}
          day={data.today}
          onToggle={(id, done) => setPreview((p) => { const n = { ...p }; if (done) n[id] = { by: '' }; else delete n[id]; return n; })}
          onClose={() => setPreview(null)}
          onNavigate={() => setPreview(null)}
        />
      )}
    </div>
  );
}
