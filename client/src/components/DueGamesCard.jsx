// Player Portal "Games to play" card - what the red dot is pointing at (Matt, 2026-12-31).
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.js';

const niceDate = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });

export default function DueGamesCard() {
  const [games, setGames] = useState([]);

  useEffect(() => {
    if (!api.getMyDueGames) return;
    api.getMyDueGames().then(setGames).catch(() => {});
  }, []);

  if (!games.length) return null;

  return (
    <section className="card" style={{ borderLeft: '5px solid #dc2626' }}>
      <div className="cs-card-head">
        <h2>Games to play</h2>
        <span className="cs-next-date">{games.length}</span>
      </div>
      <div className="cs-rows">
        {games.map((g) => (
          <div key={g.fixtureId} style={{ padding: '10px 0', borderTop: '1px solid #e5e7eb' }}>
            <strong>vs {g.opponentName}</strong>
            <div className="muted cs-small">
              {g.leagueName} · {g.divisionName} · Round {g.round}
            </div>
            <div className="cs-small" style={{ color: g.overdue ? '#b91c1c' : undefined, fontWeight: g.overdue ? 600 : 400 }}>
              {g.overdue ? 'Overdue since' : 'Due'} {niceDate(g.date)}
            </div>
            <div className="cs-next-actions">
              {g.opponents.filter((o) => o.userId).map((o) => (
                <Link key={o.userId} to={`/messages/${o.userId}`} className="btn btn-brand-green">Message {o.name}</Link>
              ))}
              <Link to={`/fixtures/${g.fixtureId}`} className="btn">Open match</Link>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
