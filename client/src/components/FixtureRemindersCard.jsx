// League page card: fortnightly "you have games to play" emails (Matt, 2026-12-31).
import { useEffect, useState } from 'react';
import { api } from '../api.js';

export default function FixtureRemindersCard({ league, isAdmin, setError }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  useEffect(() => {
    if (!api.getFixtureReminders) return;
    api.getFixtureReminders(league.id).then(setData).catch(() => setData(null));
  }, [league.id, league.fixtures]);

  if (!data) return null;

  const run = async (fn) => {
    setBusy(true);
    setError('');
    setNote('');
    try {
      await fn();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const toggle = () => run(async () => {
    if (!data.enabled && !window.confirm(`Turn reminders on? ${data.playersDue} player(s) have a game due and will be emailed at the next daytime check.`)) return;
    setData(await api.setFixtureReminders(league.id, !data.enabled));
  });

  const sendTest = () => run(async () => {
    const result = await api.testFixtureReminder(league.id);
    setData(result);
    setNote(result.sent ? `Test sent to ${data.testRecipient}.` : `The test was not sent: ${result.error || 'unknown error'}`);
  });

  return (
    <section className="card">
      <div className="page-header">
        <h2 style={{ margin: 0 }}>Game reminders</h2>
        <button className="btn" type="button" disabled={busy || (!data.enabled && !data.tested)} onClick={toggle}>
          {data.enabled ? 'Turn off' : 'Turn on'}
        </button>
      </div>
      <p className="muted">
        <strong>{data.enabled ? 'On.' : 'Off.'}</strong> Every two weeks, players with a game overdue or due in the next 14 days get an email with a link to message their opponent.
      </p>
      <p className="muted">
        Due now: {data.gamesDue} game(s), {data.playersDue} player(s). Only released rounds count.
        {data.undatedGames > 0 && ` ${data.undatedGames} released game(s) have no date, so no reminder is sent for them.`}
      </p>
      {data.lastSentAt && (
        <p className="muted">Last email {new Date(data.lastSentAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}. Players emailed so far: {data.playersEmailed}.</p>
      )}
      {!data.tested && <p className="muted">An Overall Admin needs to send the test email before this can be turned on.</p>}
      {!data.sendsHere && <p className="muted">This copy of the app never emails players. Only the test email is sent from here.</p>}
      {isAdmin && (
        <button className="btn" type="button" disabled={busy} onClick={sendTest}>Send test to {data.testRecipient}</button>
      )}
      {note && <p className="muted">{note}</p>}
    </section>
  );
}
