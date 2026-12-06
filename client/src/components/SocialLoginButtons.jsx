import { useEffect, useState } from 'react';
import { api } from '../api.js';

// Plain-English messages for the ?social_error=... codes the server sends back to /login.
const MESSAGES = {
  cancelled: 'Sign-in was cancelled.',
  expired: 'That sign-in attempt timed out. Please try again.',
  failed: 'We could not sign you in with that account. Please try again, or use your email and password.',
  unverified: "That account's email address has not been verified by the provider, so we cannot use it. Please use another option.",
  no_email: 'That account did not share an email address, so we cannot use it. Please use another option.',
  suspended: 'This account has been suspended',
  not_configured: 'That sign-in option is not available yet.',
};
export function socialErrorMessage(code) {
  return code ? (MESSAGES[code] || MESSAGES.failed) : '';
}

// "Continue with Google / Microsoft" buttons for the login page. They are ordinary links: the whole page
// goes to the server, which sends the player to the provider and back (see server/src/routes/socialLogin.js).
// Only providers that have keys set on the server are offered; if none, or the check fails, nothing shows.
export default function SocialLoginButtons({ returnTo = '' }) {
  const [providers, setProviders] = useState([]);
  useEffect(() => {
    let alive = true;
    if (typeof api.socialProviders !== 'function') return undefined; // static demo build
    api.socialProviders().then((r) => { if (alive) setProviders(Array.isArray(r.providers) ? r.providers : []); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  if (providers.length === 0) return null;
  const qs = returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : '';
  return (
    <div className="lg-social">
      <p className="lg-social-or"><span>or</span></p>
      {providers.map((p) => (
        <a key={p.id} className="lg-social-btn" href={`/api/auth/social/${p.id}/start${qs}`}>
          Continue with {p.label}
        </a>
      ))}
    </div>
  );
}
