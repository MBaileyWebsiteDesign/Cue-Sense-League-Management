import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { useAuth } from '../AuthContext.jsx';
import { postLoginPath } from '../postLoginPath.js';
import './registerPages.css';

// The server sends the player here after Google / Microsoft with a one-time ?code=. Swap it for the normal
// session, then carry on: brand-new accounts get the team-name step, everyone else lands where they were going.
export default function SocialCallback() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const [error, setError] = useState('');
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const code = new URLSearchParams(window.location.search).get('code');
    if (!code) { navigate('/login?social_error=expired', { replace: true }); return; }
    api.socialExchange(code)
      .then(({ token, expiresAt, user, returnTo, isNew }) => {
        login(token, expiresAt, user);
        if (isNew || user.profileIncomplete) navigate('/complete-profile', { replace: true, state: { returnTo } });
        else navigate(postLoginPath(user, returnTo), { replace: true });
      })
      .catch((err) => setError(err.message));
  }, [login, navigate]);

  return (
    <div className="rg-page rg-login">
      <div className="rg-banner"><h1>Signing you in…</h1></div>
      {error && (
        <div className="card form rg-form">
          <p className="error">{error}</p>
          <Link className="btn btn-primary rg-submit" to="/login">Back to sign in</Link>
        </div>
      )}
    </div>
  );
}
