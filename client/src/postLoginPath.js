// Where a signed-in account lands: the page it was trying to reach, otherwise by role (same rules as Login.jsx).
export function postLoginPath(user, from) {
  if (from) return from;
  if (user && user.isAdmin) return '/admin';
  if (user && user.isVenueManager && (user.venuePortalDefault || user.playerPortalDisabled)) return '/venue-manager';
  if (user && user.isBarStaff && (user.venuePortalDefault || user.playerPortalDisabled)) return '/bar-staff';
  return '/account';
}
