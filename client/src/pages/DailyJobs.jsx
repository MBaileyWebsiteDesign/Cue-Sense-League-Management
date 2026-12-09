import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api.js';
import { useSetBreadcrumbs } from '../BreadcrumbContext.jsx';
import DailyJobsManager from '../components/DailyJobsManager.jsx';

// Daily jobs (Matt, 2026-12-09): the Venue Manager's own screen for the 11:00 pop-up list.
export default function DailyJobs() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [venues, setVenues] = useState(null);
  const [error, setError] = useState('');
  useSetBreadcrumbs([{ label: 'Home', to: '/' }, { label: 'Venue Manager Portal', to: '/venue-manager' }, { label: 'Daily jobs' }]);

  useEffect(() => {
    api.getMyManagedVenues().then(setVenues).catch((e) => setError(e.message));
  }, []);

  const wanted = searchParams.get('venueId');
  const venue = (venues || []).find((v) => v.id === wanted) || (venues || [])[0];

  return (
    <div className="sx-page portal-theme">
      <div className="au-head">
        <Link to="/venue-manager" className="msg-icon-btn" aria-label="Back to Venue Manager">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
        </Link>
        <span className="vm-title">
          <h1>Daily jobs</h1>
          {venue && <span className="muted">{venue.name}</span>}
        </span>
      </div>
      {error && <p className="error">{error}</p>}
      {!venues ? <p>Loading...</p> : !venue ? (
        <p className="muted">You haven't been assigned to a venue yet.</p>
      ) : (
        <>
          {venues.length > 1 && (
            <div className="vm-switch">
              <label className="ll-field">Venue
                <select className="mm-input" value={venue.id} onChange={(e) => setSearchParams({ venueId: e.target.value }, { replace: true })}>
                  {venues.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
                </select>
              </label>
            </div>
          )}
          <section className="card sx-card vm-panel">
            <h2>Jobs for the 11:00 pop-up</h2>
            <DailyJobsManager venueId={venue.id} venueName={venue.name} />
          </section>
        </>
      )}
    </div>
  );
}
