import { useState } from 'react';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { api } from '../api.js';
import { useAuth } from '../AuthContext.jsx';
import CreateLink from '../components/CreateLink.jsx';
import SocialLoginButtons, { socialErrorMessage } from '../components/SocialLoginButtons.jsx';
import './registerPages.css';
import './loginPage.css';

// One login for everyone - admins, players and captains all sign in here
// with the same email/password form. What you can see and do afterwards
// depends on the flags on your account (isAdmin, isCaptain), not on which
// login page you used.
export default function Login() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // ?social_error=... is set when a Google / Microsoft sign-in comes back unsuccessful (see SocialLoginButtons).
  const [error, setError] = useState(() => socialErrorMessage(new URLSearchParams(location.search).get('social_error')));
  const [submitting, setSubmitting] = useState(false);

  const onSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const { token, expiresAt, user } = await api.login(email, password);
      login(token, expiresAt, user);
      // If a protected page redirected here (RequireLogin/RequireAdmin/
      // RequireCaptain sets state.from), honor that - the account is
      // clearly trying to reach something specific (e.g. a player who
      // tapped the bar check-in tag while logged out). Otherwise the landing
      // page depends on the account: an Overall Admin
      // always lands on the Admin Portal (Matt, 2026-10-01); a Venue Manager
      // lands on the Venue Manager Portal only if "land on the Venue Manager
      // Portal" is ticked on their account (Manage Users -> Permissions &
      // Status - it used to be automatic for every non-admin Venue Manager,
      // 2026-09-25, but some Venue Managers are also players who want their
      // own My Account page); everyone else lands on My Account and reaches
      // any portal via the nav menu from there.
      const from = location.state?.from?.pathname;
      let home = '/account';
      if (user && user.isAdmin) home = '/admin';
      else if (user && user.isVenueManager && (user.venuePortalDefault || user.playerPortalDisabled)) home = '/venue-manager';
      else if (user && user.isBarStaff && (user.venuePortalDefault || user.playerPortalDisabled)) home = '/bar-staff';
      navigate(from || home, { replace: true });
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  // Look matches the restyled /register page (green banner, card, 16px inputs).
  return (
    <div className="rg-page rg-login">
      <div className="rg-banner">
        <h1>Welcome back</h1>
        <p>Sign in to browse leagues, divisions, fixtures and player profiles.</p>
      </div>
      <form className="card form rg-form" onSubmit={onSubmit}>
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" required autoFocus />
        </label>
        <label>
          Password
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
        </label>
        {error && <p className="error">{error}</p>}
        <button className="btn btn-primary rg-submit" type="submit" disabled={submitting}>
          {submitting ? 'Signing in…' : 'Sign In'}
        </button>
        <SocialLoginButtons returnTo={location.state?.from ? `${location.state.from.pathname || ''}${location.state.from.search || ''}` : ''} />
        <CreateLink variant="button" />
        <p className="lg-login-forgot"><Link to="/forgot-password">Forgot your password?</Link></p>
      </form>
      <p className="rg-foot">
        No account yet? <Link to="/register" state={location.state}>Create one</Link>
      </p>
    </div>
  );
}
