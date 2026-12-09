import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.js';
import DailyJobIcon from './DailyJobIcon.jsx';
import './dailyJobs.css';

// Daily jobs pop-up (Matt, 2026-12-09): from 11:00 UK time the Venue Manager Portal opens a
// pop-up listing the venue's jobs for the day. It opens the first time the portal is open
// after 11:00 (or live when 11:00 arrives with the portal already open), then stays closed
// until tomorrow once it has been closed. "Closed today" is remembered on this device only.
export const POPUP_HOUR = 11;
export const SOCIAL_JOB_ID = 'social-approve';

export function ukNow(date = new Date()) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

// The jobs this person should see: switched on, and not the social job when they have no Social posts access.
// A weekly or monthly job that was ticked on an earlier day of its week or month is hidden until the next one.
export function visibleJobs(data, hideSocial) {
  const hidden = new Set((data && data.periodHidden) || []);
  return ((data && data.jobs) || []).filter((j) => j.enabled !== false && !hidden.has(j.id) && !(hideSocial && j.id === SOCIAL_JOB_ID));
}

function Ring({ done, total }) {
  const r = 26;
  const c = 2 * Math.PI * r;
  const pct = total ? done / total : 0;
  return (
    <div className="dj-ring" role="img" aria-label={`${done} of ${total} jobs done`}>
      <svg width="72" height="72" viewBox="0 0 72 72" aria-hidden="true">
        <circle cx="36" cy="36" r={r} fill="rgba(255,255,255,0.08)" stroke="rgba(255,255,255,0.28)" strokeWidth="7" />
        <circle cx="36" cy="36" r={r} fill="none" stroke="#d9a62a" strokeWidth="7" strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - pct)} transform="rotate(-90 36 36)" style={{ transition: 'stroke-dashoffset 0.4s ease' }} />
      </svg>
      <span className="dj-ring-num"><strong>{done}</strong>/{total}</span>
    </div>
  );
}

// A pool table with a rack and cue - the picture at the top of the pop-up.
function HeroArt() {
  return (
    <svg className="dj-hero-art" viewBox="0 0 360 120" preserveAspectRatio="xMaxYMid slice" aria-hidden="true" focusable="false">
      <rect x="120" y="14" width="236" height="96" rx="16" fill="#6b4a1f" opacity="0.9" />
      <rect x="128" y="22" width="220" height="80" rx="10" fill="#2f7d39" />
      <rect x="128" y="22" width="220" height="80" rx="10" fill="none" stroke="rgba(255,255,255,0.14)" strokeWidth="2" />
      {[[128, 22], [238, 22], [348, 22], [128, 102], [238, 102], [348, 102]].map(([x, y], i) => <circle key={i} cx={x} cy={y} r="7" fill="#0a2617" />)}
      {[[280, 62, '#d9a62a'], [290, 55, '#e0453a'], [290, 69, '#d9a62a'], [300, 48, '#e0453a'], [300, 62, '#111'], [300, 76, '#e0453a'], [310, 41, '#d9a62a'], [310, 55, '#e0453a'], [310, 69, '#d9a62a'], [310, 83, '#e0453a']].map(([x, y, f], i) => <circle key={i} cx={x} cy={y} r="6.2" fill={f} stroke="rgba(0,0,0,0.25)" strokeWidth="0.8" />)}
      <circle cx="182" cy="62" r="6.2" fill="#fff" stroke="rgba(0,0,0,0.2)" strokeWidth="0.8" />
      <path d="M40 104L170 66" stroke="#e8d3a2" strokeWidth="4" strokeLinecap="round" />
      <path d="M40 104L70 95" stroke="#a67d1f" strokeWidth="4.5" strokeLinecap="round" />
    </svg>
  );
}

function greeting(minutes) { return minutes < 12 * 60 ? 'Good morning' : minutes < 17 * 60 ? 'Good afternoon' : 'Good evening'; }

function longDate(day) {
  try { return new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }); } catch { return day; }
}

// The pop-up itself. Used for real by DailyJobsPopup, and as a preview from the manage screen.
export function DailyJobsPanel({ jobs, doneToday, venueName, firstName, day, onToggle, onClose, onNavigate, busyId, preview = false, error = '' }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  const done = jobs.filter((j) => doneToday[j.id]).length;
  const allDone = jobs.length > 0 && done === jobs.length;
  return (
    <div className="dj-overlay" role="dialog" aria-modal="true" aria-label="Today's jobs" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dj-panel">
        <div className="dj-hero">
          <HeroArt />
          <div className="dj-hero-body">
            <div className="dj-hero-text">
              {preview && <span className="dj-badge">Preview</span>}
              <h2>{greeting(ukNow().minutes)}{firstName ? `, ${firstName}` : ''}</h2>
              <p>{venueName ? `${venueName} - ` : ''}{longDate(day)}</p>
            </div>
            <Ring done={done} total={jobs.length} />
          </div>
        </div>
        <div className="dj-body">
          {error && <p className="error">{error}</p>}
          {allDone ? (
            <p className="dj-alldone"><strong>All done for today.</strong> Nice work - everything on the list is ticked off.</p>
          ) : (
            <p className="dj-lead">Today's jobs <span className="muted">- {jobs.length - done} to do</span></p>
          )}
          <ul className="dj-list">
            {jobs.map((j) => {
              const d = doneToday[j.id];
              const external = /^https:/i.test(j.link || '');
              return (
                <li key={j.id} className={`dj-job${d ? ' is-done' : ''}`}>
                  <DailyJobIcon name={j.icon} size={52} />
                  <div className="dj-job-main">
                    <strong className="dj-job-title">{j.title}</strong>
                    {j.frequency === 'weekly' && <span className="dj-tag">Weekly</span>}{j.frequency === 'monthly' && <span className="dj-tag">Monthly</span>}
                    {j.note && <span className="dj-job-note">{j.note}</span>}
                    {d && <span className="dj-job-by">Done{d.by ? ` by ${d.by}` : ''}</span>}
                    <div className="dj-job-actions">
                      {j.link && (external
                        ? <a className="btn btn-primary dj-btn" href={j.link} target="_blank" rel="noopener noreferrer">Open</a>
                        : <Link className="btn btn-primary dj-btn" to={j.link} onClick={onNavigate}>Open</Link>)}
                      <button type="button" className={`btn dj-btn dj-tick${d ? ' is-on' : ''}`} disabled={busyId === j.id} onClick={() => onToggle(j.id, !d)} aria-pressed={!!d}>
                        {d ? 'Done - undo' : 'Mark done'}
                      </button>
                    </div>
                  </div>
                  <span className="dj-check" aria-hidden="true">{d ? '✓' : ''}</span>
                </li>
              );
            })}
          </ul>
          <button type="button" className="btn btn-primary cs-btn-block dj-close" onClick={onClose}>{allDone || preview ? 'Close' : 'Close until tomorrow'}</button>
        </div>
      </div>
    </div>
  );
}

export default function DailyJobsPopup({ venueId, venueName, userId, firstName, disabled = false, hideSocial = false }) {
  const [data, setData] = useState(null);
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');
  const openRef = useRef(false);
  const quietUntil = useRef(0);
  const dismissKey = `cs-daily-jobs-${userId || 'u'}-${venueId}`;

  const dismissedToday = useCallback(() => {
    try { return localStorage.getItem(dismissKey) === ukNow().day; } catch { return false; }
  }, [dismissKey]);

  const evaluate = useCallback(async () => {
    if (disabled || !venueId || openRef.current || !api.getDailyJobs) return;
    if (ukNow().minutes < POPUP_HOUR * 60 || dismissedToday() || Date.now() < quietUntil.current) return;
    try {
      const d = await api.getDailyJobs(venueId);
      const jobs = visibleJobs(d, hideSocial);
      const pending = jobs.filter((j) => !(d.doneToday || {})[j.id]).length;
      if (pending === 0) { quietUntil.current = Date.now() + 5 * 60 * 1000; return; }
      if (openRef.current || dismissedToday()) return;
      setData(d);
      setError('');
      openRef.current = true;
      setOpen(true);
    } catch { /* the pop-up is a convenience - stay quiet if it can't load */ }
  }, [disabled, venueId, hideSocial, dismissedToday]);

  // A different venue is a different list: start again.
  useEffect(() => {
    openRef.current = false;
    quietUntil.current = 0;
    setOpen(false);
    setData(null);
  }, [venueId]);

  useEffect(() => {
    evaluate();
    const t = setInterval(() => { if (!document.hidden) evaluate(); }, 30 * 1000);
    const onVisible = () => { if (!document.hidden) evaluate(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVisible); };
  }, [evaluate]);

  const close = useCallback(() => {
    try { localStorage.setItem(dismissKey, ukNow().day); } catch { /* ignore */ }
    openRef.current = false;
    setOpen(false);
  }, [dismissKey]);

  const toggle = async (jobId, done) => {
    setBusyId(jobId);
    setError('');
    try {
      setData(await api.setDailyJobDone(venueId, jobId, done));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyId('');
    }
  };

  if (!open || !data) return null;
  return (
    <DailyJobsPanel
      jobs={visibleJobs(data, hideSocial)}
      doneToday={data.doneToday || {}}
      venueName={venueName}
      firstName={firstName}
      day={data.today}
      onToggle={toggle}
      onClose={close}
      onNavigate={close}
      busyId={busyId}
      error={error}
    />
  );
}
