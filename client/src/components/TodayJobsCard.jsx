import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.js';
import { visibleJobs } from './DailyJobsPopup.jsx';
import DailyJobIcon from './DailyJobIcon.jsx';
import './dailyJobs.css';

// Today's jobs as a to-do list with a tick box on each job (Matt, 2026-12-09), shown on the
// Venue Manager Portal under Registered players. Ticks are the same ones the 11:00 pop-up uses
// (shared per venue per UK day), so ticking here clears the pop-up and the other way round.
export default function TodayJobsCard({ venueId, hideSocial = false, refreshTick = 0 }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState('');

  useEffect(() => { setData(null); setError(''); }, [venueId]);

  useEffect(() => {
    if (!venueId || !api.getDailyJobs) return undefined;
    let live = true;
    api.getDailyJobs(venueId)
      .then((d) => { if (live) { setData(d); setError(''); } })
      .catch((e) => { if (live) setError((prev) => prev || e.message); });
    return () => { live = false; };
  }, [venueId, refreshTick]);

  const tick = async (jobId, done) => {
    setBusyId(jobId);
    setError('');
    const before = data;
    // Show the tick straight away; put it back if the save fails.
    setData((d) => {
      const doneToday = { ...(d.doneToday || {}) };
      if (done) doneToday[jobId] = { by: '' }; else delete doneToday[jobId];
      return { ...d, doneToday };
    });
    try {
      setData(await api.setDailyJobDone(venueId, jobId, done));
    } catch (err) {
      setData(before);
      setError(err.message);
    } finally {
      setBusyId('');
    }
  };

  if (!api.getDailyJobs) return null;
  const jobs = visibleJobs(data, hideSocial);
  const doneToday = (data && data.doneToday) || {};
  const done = jobs.filter((j) => doneToday[j.id]).length;

  return (
    <section className="card sx-card vm-panel dj-todo">
      <div className="vm-bk-band">
        <span className="vm-bk-band-title"><h2>Today's jobs</h2></span>
        {data && jobs.length > 0 && <span className="ol-chip">{done} of {jobs.length} done</span>}
      </div>
      <div className="vm-panel-body">
        {error && <p className="error">{error}</p>}
        {!data ? (
          !error && <p className="muted">Loading...</p>
        ) : jobs.length === 0 ? (
          <p className="muted vm-small" style={{ margin: 0 }}>
            No jobs set up for this venue yet. Add them under Daily jobs in <Link to={`/venue-manager/summary?venueId=${encodeURIComponent(venueId)}`}>Venue Summary</Link>.
          </p>
        ) : (
          <>
            {done === jobs.length && <p className="dj-alldone" style={{ margin: '0 0 10px' }}><strong>All done for today.</strong></p>}
            <ul className="dj-todo-list">
              {jobs.map((j) => {
                const d = doneToday[j.id];
                const external = /^https:/i.test(j.link || '');
                return (
                  <li key={j.id} className={`dj-todo-row${d ? ' is-done' : ''}`}>
                    <label className="dj-todo-check">
                      <input type="checkbox" checked={!!d} disabled={busyId === j.id} onChange={(e) => tick(j.id, e.target.checked)} />
                      <DailyJobIcon name={j.icon} size={36} />
                      <span className="dj-todo-text">
                        <strong>{j.title}</strong>
                        {j.frequency === 'weekly' && <span className="dj-tag">Weekly</span>}{j.frequency === 'monthly' && <span className="dj-tag">Monthly</span>}
                        {j.note && <span className="muted vm-small">{j.note}</span>}
                        {d && <span className="dj-job-by">Done{d.by ? ` by ${d.by}` : ''}</span>}
                      </span>
                    </label>
                    {j.link && (external
                      ? <a className="btn dj-mini" href={j.link} target="_blank" rel="noopener noreferrer">Open</a>
                      : <Link className="btn dj-mini" to={j.link}>Open</Link>)}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
    </section>
  );
}
