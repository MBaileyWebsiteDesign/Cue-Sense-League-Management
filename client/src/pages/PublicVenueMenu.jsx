import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { api } from '../api.js';
import { nextPollDelay } from '../quietHours.js';
import './publicVenueMenu.css';

// Standalone, unauthenticated food, drink and offers page for one venue, made to
// be embedded on the venue's own website (Matt, 2026-12-05). Re-reads
// GET /api/website/venues/:venueId/menu every 15 seconds while visible.
const POLL_MS = 15000;
const KINDS = [['food', 'Food'], ['drink', 'Drinks'], ['other', 'More']];
const money = (p) => `£${(p / 100).toFixed(2)}`;
const STATUS = { available: 'Available', low: 'Low stock', sold_out: 'Sold out' };
const day = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

export default function PublicVenueMenu() {
  const { venueId } = useParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    let timer;
    const poll = () => {
      clearTimeout(timer);
      Promise.resolve().then(() => api.getPublicVenueMenu(venueId))
        .then((r) => { if (live) { setData(r); setError(''); } })
        .catch((e) => {
          if (!live) return;
          // Switched off: stop showing old prices. A dropped connection keeps the last list.
          if (e.status === 404) setData(null);
          setError(e.status === 404 ? e.message : 'Unable to refresh just now.');
        })
        .finally(() => { if (live) { clearTimeout(timer); timer = setTimeout(() => { if (!document.hidden) poll(); }, nextPollDelay(POLL_MS)); } });
    };
    const onVisible = () => { if (!document.hidden) poll(); };
    document.addEventListener('visibilitychange', onVisible);
    poll();
    return () => { live = false; clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [venueId]);

  if (!data) return <div className="pvm"><p className="pvm-empty">{error || 'Loading…'}</p></div>;

  return (
    <div className="pvm">
      <header className="pvm-head">
        <h1>{data.venueName}</h1>
        <span>{error || `Updated ${new Date(data.generatedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`}</span>
      </header>
      {data.offers.length > 0 && (
        <section>
          <h2>Special offers</h2>
          {data.offers.map((o) => (
            <article key={o.id} className="pvm-offer">
              <div className="pvm-line"><h3>{o.title}</h3>{o.price != null && <span className="pvm-price">{money(o.price)}</span>}</div>
              {o.description && <p>{o.description}</p>}
              {o.items.length > 0 && <p className="pvm-small">{o.items.map((i) => `${i.name}${i.status === 'sold_out' ? ' (sold out)' : ''}`).join(', ')}</p>}
              {o.endDate && <p className="pvm-small">Ends {day(o.endDate)}</p>}
            </article>
          ))}
        </section>
      )}
      {KINDS.map(([kind, label]) => {
        const items = data.items.filter((i) => i.kind === kind);
        if (!items.length) return null;
        const groups = [...new Set(items.map((i) => i.section))];
        return (
          <section key={kind}>
            <h2>{label}</h2>
            {groups.map((g) => (
              <div key={g || '-'}>
                {g && <h4>{g}</h4>}
                {items.filter((i) => i.section === g).map((i) => (
                  <article key={i.id} className={`pvm-item${i.status === 'sold_out' ? ' pvm-gone' : ''}`}>
                    <div className="pvm-line">
                      <h3>{i.name}</h3>
                      <span className="pvm-price">{i.offerPrice != null ? <><s>{money(i.price)}</s> {money(i.offerPrice)}</> : money(i.price)}</span>
                    </div>
                    {i.description && <p>{i.description}</p>}
                    <span className={`pvm-chip pvm-${i.status}`}>{STATUS[i.status]}</span>
                  </article>
                ))}
              </div>
            ))}
          </section>
        );
      })}
      {data.items.length === 0 && data.offers.length === 0 && <p className="pvm-empty">Nothing listed yet.</p>}
    </div>
  );
}
