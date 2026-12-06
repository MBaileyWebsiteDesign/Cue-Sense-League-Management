import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { useAuth } from '../AuthContext.jsx';
import { postLoginPath } from '../postLoginPath.js';
import './registerPages.css';

const CLASSIFICATIONS = ['A', 'B', 'C', 'D'];

// Shown once after someone creates an account with Google / Microsoft: their name and email came from the
// provider, so just ask for the team name (and optionally a classification). Everything can be skipped.
export default function CompleteProfile() {
  const { user, updateUser } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [form, setForm] = useState({
    firstName: user?.firstName || '',
    lastName: user?.lastName || '',
    teamName: user?.teamName || '',
    classification: user?.classification || '',
  });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const finish = (u) => {
    if (u) updateUser(u);
    navigate(postLoginPath(u || user, location.state?.returnTo), { replace: true });
  };

  const save = async (data) => {
    setError('');
    setSaving(true);
    try {
      finish(await api.completeProfile(data));
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  };

  return (
    <div className="rg-page rg-login">
      <div className="rg-banner">
        <h1>Welcome{user?.firstName ? `, ${user.firstName}` : ''}</h1>
        <p>Your account is ready. Tell us your team name so you can be placed in a league.</p>
      </div>
      <form className="card form rg-form" onSubmit={(e) => { e.preventDefault(); save(form); }}>
        <div className="rg-row">
          <label>
            First name
            <input value={form.firstName} onChange={set('firstName')} autoComplete="given-name" required />
          </label>
          <label>
            Last name
            <input value={form.lastName} onChange={set('lastName')} autoComplete="family-name" required />
          </label>
        </div>
        <label>
          Team name <span className="muted">(optional)</span>
          <input value={form.teamName} onChange={set('teamName')} autoComplete="off" autoFocus />
        </label>
        <label>
          Classification <span className="muted">(optional)</span>
          <select value={form.classification} onChange={set('classification')}>
            <option value="">Not set</option>
            {CLASSIFICATIONS.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
        {error && <p className="error">{error}</p>}
        <button className="btn btn-primary rg-submit" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save and continue'}</button>
        <button className="btn rg-submit" type="button" disabled={saving} onClick={() => save({})} style={{ marginTop: 8 }}>Skip for now</button>
      </form>
    </div>
  );
}
