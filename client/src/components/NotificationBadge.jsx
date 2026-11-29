import { useEffect, useSyncExternalStore } from 'react';
import { useLocation } from 'react-router-dom';
import { api } from '../api.js';
import { useAuth } from '../AuthContext.jsx';

// Tiny shared store so the header dot and the app-icon badge use one number:
// unread messages + results waiting for this player's confirmation.
let total = 0;
const listeners = new Set();
function setTotal(n) {
  if (n === total) return;
  total = n;
  listeners.forEach((l) => l());
}
const subscribe = (cb) => { listeners.add(cb); return () => listeners.delete(cb); };

export function useNotificationTotal() {
  return useSyncExternalStore(subscribe, () => total, () => 0);
}

function applyIconBadge(n) {
  try {
    if (n > 0 && 'setAppBadge' in navigator) navigator.setAppBadge(n).catch(() => {});
    else if (n === 0 && 'clearAppBadge' in navigator) navigator.clearAppBadge().catch(() => {});
  } catch { /* badges are optional */ }
}

// Renders nothing. Polls once a minute (and on every page change / when the app
// comes back to the front), then updates the header dot and the app-icon badge.
export default function NotificationBadge() {
  const { isLoggedIn } = useAuth();
  const location = useLocation();

  useEffect(() => {
    if (!isLoggedIn || !api.getNotificationSummary) {
      setTotal(0);
      applyIconBadge(0);
      return undefined;
    }
    let cancelled = false;
    const load = () => api.getNotificationSummary()
      .then((s) => { if (!cancelled) { setTotal(s.total || 0); applyIconBadge(s.total || 0); } })
      .catch(() => {});
    load();
    const timer = setInterval(load, 60000);
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { cancelled = true; clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [isLoggedIn, location.pathname]);

  return null;
}

export function NotificationDot({ style }) {
  const n = useNotificationTotal();
  if (n <= 0) return null;
  return (
    <span
      aria-label={`${n} new`}
      title={`${n} new`}
      style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 5, background: '#dc2626', border: '2px solid #fff', boxSizing: 'content-box', ...style }}
    />
  );
}
