import { Suspense, lazy, useState } from 'react';
import { Routes, Route, Link, Navigate, useNavigate, useLocation } from 'react-router-dom';
import LeagueList from './pages/LeagueList.jsx';
import LeagueDetail from './pages/LeagueDetail.jsx';
import DivisionDetail from './pages/DivisionDetail.jsx';
import TourList from './pages/TourList.jsx';
import TourDetail from './pages/TourDetail.jsx';
import RollOfHonour from './pages/RollOfHonour.jsx';
import FixtureDetail from './pages/FixtureDetail.jsx';
import PlayerProfile from './pages/PlayerProfile.jsx';
import Login from './pages/Login.jsx';
import Register from './pages/Register.jsx';
import RegisterWix from './pages/RegisterWix.jsx';
import RegisterAura from './pages/RegisterAura.jsx';
import RegisterTopSpin from './pages/RegisterTopSpin.jsx';
import RegisterTopSpinSingleLeague from './pages/RegisterTopSpinSingleLeague.jsx';
import ResetPassword from './pages/ResetPassword.jsx';
import ForgotPassword from './pages/ForgotPassword.jsx';
import SocialCallback from './pages/SocialCallback.jsx';
import CompleteProfile from './pages/CompleteProfile.jsx';
import PlayerPortal from './pages/PlayerPortal.jsx';
import OpenLeagues from './pages/OpenLeagues.jsx';
import { AuthProvider, useAuth } from './AuthContext.jsx';
import { BreadcrumbProvider } from './BreadcrumbContext.jsx';
import Breadcrumbs from './components/Breadcrumbs.jsx';
import MessageToast from './components/MessageToast.jsx';
import NotificationBadge, { NotificationDot } from './components/NotificationBadge.jsx';

// Lazy-loaded: everything below is either admin/captain-only (most visitors
// are plain players and never touch these) or, for AdminSeasonWizard/
// AdminUsers specifically, pulls in the `xlsx` and `papaparse` CSV/Excel
// parsing libraries - both sizeable dependencies that have no reason to be
// in the JS every player downloads just to check the league table. Splitting
// these into their own chunks (Vite/Rollup does this automatically for a
// dynamic import()) shrinks the bundle every regular visitor pays for on
// first load; the one-time Suspense fallback flicker on first visit to one
// of these pages is a good trade for that.
const GameAdjustments = lazy(() => import('./pages/GameAdjustments.jsx'));
const CaptainPortal = lazy(() => import('./pages/CaptainPortal.jsx'));
const LeagueManagerPortal = lazy(() => import('./pages/LeagueManagerPortal.jsx'));
const AdminPortal = lazy(() => import('./pages/AdminPortal.jsx'));
const MembershipManagement = lazy(() => import('./pages/MembershipManagement.jsx'));
const VenueManagerPortal = lazy(() => import('./pages/VenueManagerPortal.jsx'));
const VenueSummary = lazy(() => import('./pages/VenueManagerPortal.jsx').then((m) => ({ default: m.VenueSummary })));
const SocialPosts = lazy(() => import('./pages/SocialPosts.jsx'));
const AdminUsers = lazy(() => import('./pages/AdminUsers.jsx'));
const AdminUserEdit = lazy(() => import('./pages/AdminUserEdit.jsx'));
const AdminAuditLog = lazy(() => import('./pages/AdminAuditLog.jsx'));
const IssuesBugsFeatures = lazy(() => import('./pages/IssuesBugsFeatures.jsx'));
const AdminSeasonWizard = lazy(() => import('./pages/AdminSeasonWizard.jsx'));
const ManageFixtures = lazy(() => import('./pages/ManageFixtures.jsx'));
const StreamOverlay = lazy(() => import('./pages/StreamOverlay.jsx'));
const Arena = lazy(() => import('./pages/Arena.jsx'));
const PublicLeagueTable = lazy(() => import('./pages/PublicLeagueTable.jsx'));
const PublicLeagueFixtures = lazy(() => import('./pages/PublicLeagueFixtures.jsx'));
const PublicLeagueInterests = lazy(() => import('./pages/PublicLeagueInterests.jsx'));
const LeagueInterests = lazy(() => import('./pages/LeagueInterests.jsx'));
const PublicDivisionBracket = lazy(() => import('./pages/PublicDivisionBracket.jsx'));
const PublicDivisionTable = lazy(() => import('./pages/PublicDivisionTable.jsx'));
const PublicDivisionFixtures = lazy(() => import('./pages/PublicDivisionFixtures.jsx'));
const AdminApiKeys = lazy(() => import('./pages/AdminApiKeys.jsx'));
const AdminVirtualTraining = lazy(() => import('./pages/AdminVirtualTraining.jsx'));
const AdminPoolAcademy = lazy(() => import('./pages/AdminPoolAcademy.jsx'));
const AdminBackup = lazy(() => import('./pages/AdminBackup.jsx'));
const AdminEmail = lazy(() => import('./pages/AdminEmail.jsx'));
const AdminServerPerformance = lazy(() => import('./pages/AdminServerPerformance.jsx'));
const AdminAskTheRef = lazy(() => import('./pages/AdminAskTheRef.jsx'));
const Help = lazy(() => import('./pages/Help.jsx'));
const Messages = lazy(() => import('./pages/Messages.jsx'));
const MessageReports = lazy(() => import('./pages/MessageReports.jsx'));
const Guides = lazy(() => import('./pages/Guides.jsx'));
const AdHocGame = lazy(() => import('./pages/AdHocGame.jsx'));
const CheckIn = lazy(() => import('./pages/CheckIn.jsx'));
const VenueMember = lazy(() => import('./pages/VenueMember.jsx'));
const PublicVenueMenu = lazy(() => import('./pages/PublicVenueMenu.jsx'));
const BarStaffPortal = lazy(() => import('./pages/BarStaffPortal.jsx'));
const BarStaffSummary = lazy(() => import('./pages/BarStaffPortal.jsx').then((m) => ({ default: m.BarStaffSummary })));
const BarStaffMember = lazy(() => import('./pages/BarStaffMember.jsx'));

// Gates the standard "view the site" pages: any logged-in account (whatever
// combination of admin/captain/plain-player flags it has) can browse. There
// used to be two separate login flows (admin, player) each with their own
// gate - now there's one account model, so one gate.
function RequireLogin({ children }) {
  const { isLoggedIn } = useAuth();
  const location = useLocation();

  if (!isLoggedIn) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }
  return children;
}

function RequireAdmin({ children }) {
  const { isAdmin } = useAuth();
  const location = useLocation();

  if (!isAdmin) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }
  return children;
}

// League Managers need to reach Manage Fixtures for their own assigned
// league(s) (round visibility is now a league-scoped action, see
// assertLeagueAccess in server/src/userAuth.js) but nothing else under
// /admin/* - every other admin route stays RequireAdmin-only below.
function RequireAnyAdmin({ children }) {
  const { isAdmin, isLeagueManager } = useAuth();
  const location = useLocation();

  if (!isAdmin && !isLeagueManager) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }
  return children;
}

function RequireCaptain({ children }) {
  const { isCaptain, isAdmin } = useAuth();
  const location = useLocation();

  // Admins can also see the Captain Portal (useful while the captain flag is
  // still singles-only and not many accounts have it set yet).
  if (!isCaptain && !isAdmin) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }
  return children;
}

// Venue Manager Portal gate - same pattern as RequireCaptain: an Overall
// Admin can also see it (mirrors requireVenueManager in
// server/src/userAuth.js letting isAdmin through the same door).
function RequireVenueManager({ children }) {
  const { isVenueManager, isAdmin } = useAuth();
  const location = useLocation();

  if (!isVenueManager && !isAdmin) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }
  return children;
}

// Marketing review gate: the venue's Venue Manager only. Overall Admins and Bar Staff
// are sent home (the server refuses them too).
function RequireVenueManagerOnly({ children }) {
  const { isVenueManager, isAdmin } = useAuth();
  const location = useLocation();

  if (!isVenueManager || isAdmin) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }
  return children;
}

// Bar Staff Portal gate - same pattern as RequireVenueManager (an Overall Admin
// can also see it; server side: requireVenueManager in barStaffMode).
function RequireBarStaff({ children }) {
  const { isBarStaff, isAdmin } = useAuth();
  const location = useLocation();

  if (!isBarStaff && !isAdmin) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }
  return children;
}

// Player Portal gate: a venue-manager-only account with the Player Portal
// switched off (Manage Users -> Permissions & Status) is sent to the Venue
// Manager Portal instead of the player pages. Everyone else passes straight through.
function RequirePlayerPortal({ children }) {
  const { playerPortalDisabled, staffPortalPath } = useAuth();
  if (playerPortalDisabled) return <Navigate to={staffPortalPath || '/venue-manager'} replace />;
  return children;
}

// On a narrow (phone-width) screen there isn't room for every link in one
// row (Admin Portal, Captain Portal, Player Portal, Log out), so below the
// 640px breakpoint (see styles.css) the link list
// collapses behind a hamburger toggle instead - the links themselves are
// unchanged, just hidden/shown as a dropdown panel via the
// "header-accounts-open" class rather than always inline. Above 640px the
// hamburger button is display:none and .header-accounts just renders as
// the same inline row it always did - nothing changes for desktop/tablet.
function HeaderNav() {
  const { isLoggedIn, isAdmin, isCaptain, isLeagueManager, isVenueManager, isBarStaff, playerPortalDisabled, logout } = useAuth();
  const navigate = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);

  if (!isLoggedIn) {
    return (
      <Link to="/login" className="header-link">
        Login
      </Link>
    );
  }

  const closeMenu = () => setMenuOpen(false);

  return (
    <>
      <button
        type="button"
        className="hamburger-btn"
        style={{ position: 'relative' }}
        aria-label={menuOpen ? 'Close menu' : 'Open menu'}
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((open) => !open)}
      >
        <span />
        <span />
        <span />
        <NotificationDot style={{ position: 'absolute', top: 2, right: 2 }} />
      </button>
      <span className={`header-accounts${menuOpen ? ' header-accounts-open' : ''}`}>
        {isAdmin && (
          <Link to="/admin" className="header-link" onClick={closeMenu}>
            Admin Portal
          </Link>
        )}
        {isLeagueManager && !isAdmin && (
          <Link to="/league-manager" className="header-link" onClick={closeMenu}>
            League Manager Portal
          </Link>
        )}
        {isVenueManager && !isAdmin && (
          <Link to="/venue-manager" className="header-link" onClick={closeMenu}>
            Venue Manager Portal
          </Link>
        )}
        {isBarStaff && !isAdmin && (
          <Link to="/bar-staff" className="header-link" onClick={closeMenu}>
            Bar Staff Portal
          </Link>
        )}
        {(isAdmin || isCaptain) && (
          <Link to="/captain" className="header-link" onClick={closeMenu}>
            Captain Portal
          </Link>
        )}
        {(isAdmin || isCaptain) && (
          <Link to="/open-leagues" className="header-link" onClick={closeMenu}>
            Open Leagues
          </Link>
        )}
        {!playerPortalDisabled && (
          <Link to="/account" className="header-link" onClick={closeMenu}>
            Player Portal
            <NotificationDot style={{ marginLeft: 6 }} />
          </Link>
        )}
        <span className="header-admin">
          <button
            className="header-link header-link-button"
            onClick={() => {
              closeMenu();
              logout();
              navigate('/login');
            }}
          >
            Log out
          </button>
        </span>
      </span>
    </>
  );
}

// Shows a "Development Platform" strip under the header on the staging
// site only - a visual guard so nobody mistakes dev.poolmanager for the
// live app while testing there. Detected purely by hostname at runtime
// (no build-time env var currently distinguishes staging from production -
// both are built by the same Dockerfile/`npm run build`, see
// fly.staging.toml vs fly.toml), matched against the staging custom domain
// (see .github/workflows/deploy-fly-staging.yml) and, as a fallback, any
// default Fly.io *.fly.dev hostname containing "staging" - so this stays
// hidden by default (including on production and localhost) and only
// switches on when the hostname is affirmatively recognised as staging.
function isStagingEnvironment() {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname;
  if (host.endsWith('.cuesense.co.uk')) {
    const label = host.slice(0, -'.cuesense.co.uk'.length);
    if (label.includes('dev')) return true;
  }
  if (host.endsWith('.fly.dev')) {
    const label = host.slice(0, -'.fly.dev'.length);
    if (label.includes('dev') || label.includes('staging')) return true;
  }
  return false;
}

function StagingBanner() {
  if (!isStagingEnvironment()) return null;
  return (
    <div className="staging-banner" role="status">
      Development Platform
    </div>
  );
}

// Admin Portal colour overhaul (2026-10-02): the Admin Portal and the six
// admin pages it links to for day-to-day work get a coloured theme (see the
// "Admin Portal colour & UI overhaul" block at the end of styles.css). Done
// as a class on <main> keyed off the route so none of those pages' own markup
// has to change. Every other page - including the Venue Manager Portal, which
// shares the same header classes - is untouched.
function adminThemeClass(pathname) {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (path === '/admin') return ' admin-theme admin-theme-home';
  if (path === '/admin/users' || path === '/admin/membership') return ' admin-theme admin-theme-people';
  if (['/admin/audit-log', '/admin/email', '/admin/server-performance', '/admin/api-keys', '/admin/backup', '/admin/virtual-training', '/admin/pool-academy'].includes(path)) {
    return ' admin-theme admin-theme-system';
  }
  return '';
}

function AppShell() {
  const { playerPortalDisabled, staffPortalPath } = useAuth();
  const location = useLocation();
  const isVenueHeader = location.pathname === '/venue-manager' || location.pathname.startsWith('/venue-manager/') || location.pathname === '/bar-staff' || location.pathname.startsWith('/bar-staff/');
  // /login has its own CueSense logo and motto (Matt, 2026-10-15)
  // The Admin Portal (/admin and every /admin/... page) uses the same logo and motto as /login (Matt, 2026-10-16)
  const isAdminHeader = location.pathname === '/admin' || location.pathname.startsWith('/admin/');
  const isLoginHeader = location.pathname === '/login' || isAdminHeader;
  // /account and the player profile pages (/players/:id) use the Player Analytics logo and heading (Matt, 2026-10-16)
  const isPlayerHeader = location.pathname === '/account' || location.pathname.startsWith('/players/');
  return (
    <div className="app-shell">
      <header className="app-header">
        <Link to={playerPortalDisabled ? (staffPortalPath || '/venue-manager') : '/account'} className="brand">
          {/* Venue Manager Portal pages use the Venue Management logo (2026-10-15); same .brand-logo box, so same size */}
          <img
            src={`${import.meta.env.BASE_URL}${isLoginHeader ? 'logo-login.png' : isVenueHeader ? 'logo-venue.png' : isPlayerHeader ? 'logo-analytics.png' : 'logo.png'}`}
            alt=""
            className="brand-logo"
          />
          <span className="brand-text">
            <span className="brand-name">Cue Sense</span>
            <span className={isLoginHeader ? 'brand-tagline brand-tagline-motto' : 'brand-tagline'}>
              {/* Venue Manager and Bar Staff portals (and their member pages) say "Venue Management" (2026-10-15) */}
              {isLoginHeader ? 'Play - Compete - Improve - Win' : isVenueHeader ? 'Venue Management' : isPlayerHeader ? 'Player Analytics' : 'League Management'}
            </span>
          </span>
        </Link>
        <div className="header-right">
          <HeaderNav />
          <Link to="/help" className="help-icon-link" aria-label="Help" title="Help">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10" />
              <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
          </Link>
        </div>
      </header>
      <StagingBanner />
      <MessageToast />
      <NotificationBadge />
      <Breadcrumbs />
      <main className={`app-main${adminThemeClass(location.pathname)}`}>
        <Suspense fallback={<p className="muted">Loading…</p>}>
          <Routes>
            {/* Home ("/") is the Player Portal - matches the unified landing
                already used for the post-login redirect (see Login.jsx) and
                the header logo link. The leagues browse page that used to
                live here moved to /leagues; see AdminPortal.jsx's "Leagues &
                Seasons" card and LeagueDetail.jsx's "All leagues" link for
                the two places that used to point at "/" for that purpose. */}
            <Route path="/" element={<RequireLogin><RequirePlayerPortal><PlayerPortal /></RequirePlayerPortal></RequireLogin>} />
            <Route path="/leagues" element={<RequireLogin><LeagueList /></RequireLogin>} />
            <Route path="/login" element={<Login />} />
            <Route path="/login/social" element={<SocialCallback />} />
            <Route path="/complete-profile" element={<RequireLogin><CompleteProfile /></RequireLogin>} />
            <Route path="/register" element={<Register />} />
            <Route path="/reset-password" element={<ResetPassword />} />
            <Route path="/forgot-password" element={<ForgotPassword />} />
            <Route path="/account" element={<RequireLogin><RequirePlayerPortal><PlayerPortal /></RequirePlayerPortal></RequireLogin>} />
            <Route path="/adhoc-game/new" element={<RequireLogin><RequirePlayerPortal><AdHocGame /></RequirePlayerPortal></RequireLogin>} />
            {/* "Quick Game" button on the Player Portal - same AdHocGame
                component/page, but with quickStart set so it skips
                GameSetupForm and creates a Free Play/Singles game itself on
                mount (see AdHocGame.jsx's quickStart prop). */}
            <Route path="/adhoc-game/quick" element={<RequireLogin><RequirePlayerPortal><AdHocGame quickStart /></RequirePlayerPortal></RequireLogin>} />
            <Route path="/open-leagues" element={<RequireLogin><OpenLeagues /></RequireLogin>} />
            <Route path="/captain" element={<RequireCaptain><CaptainPortal /></RequireCaptain>} />
            <Route path="/league-manager" element={<RequireAnyAdmin><LeagueManagerPortal /></RequireAnyAdmin>} />
            <Route path="/venue-manager" element={<RequireVenueManager><VenueManagerPortal /></RequireVenueManager>} />
            <Route path="/venue-manager/summary" element={<RequireVenueManager><VenueSummary /></RequireVenueManager>} />
            <Route path="/venue-manager/players/:userId" element={<RequireVenueManager><VenueMember /></RequireVenueManager>} />
            {/* Social posts (Top Spin): the server checks the venue on every request; this only keeps other accounts off the page. */}
            <Route path="/venue-manager/social" element={<RequireVenueManager><SocialPosts /></RequireVenueManager>} />
            <Route path="/venue-manager/daily-jobs" element={<Navigate to="/venue-manager/summary" replace />} />
            <Route path="/bar-staff" element={<RequireBarStaff><BarStaffPortal /></RequireBarStaff>} />
            <Route path="/bar-staff/summary" element={<RequireBarStaff><BarStaffSummary /></RequireBarStaff>} />
            <Route path="/bar-staff/players/:userId" element={<RequireBarStaff><BarStaffMember /></RequireBarStaff>} />
            {/* Bar NFC tag link - checks the logged-in player in at that venue. */}
            <Route path="/checkin/:token" element={<RequireLogin><CheckIn /></RequireLogin>} />
            <Route path="/admin" element={<RequireAdmin><AdminPortal /></RequireAdmin>} />
            <Route path="/admin/membership" element={<RequireAdmin><MembershipManagement /></RequireAdmin>} />
            <Route path="/admin/users" element={<RequireAdmin><AdminUsers /></RequireAdmin>} />
            <Route path="/admin/users/:userId" element={<RequireAdmin><AdminUserEdit /></RequireAdmin>} />
            <Route path="/admin/audit-log" element={<RequireAdmin><AdminAuditLog /></RequireAdmin>} />
            {/* Was admin-only at /admin/issues (AdminIssueTracker) - now open to
                every logged-in account and moved out from under /admin, since
                the Feature / Requests half is meant for players and league
                admins too, not just Overall Admins. /admin/issues redirects
                here for anyone with the old link/bookmark. */}
            <Route path="/issues-bugs-features" element={<RequireLogin><IssuesBugsFeatures /></RequireLogin>} />
            <Route path="/admin/issues" element={<Navigate to="/issues-bugs-features" replace />} />
            <Route path="/admin/api-keys" element={<RequireAdmin><AdminApiKeys /></RequireAdmin>} />
            <Route path="/admin/virtual-training" element={<RequireAdmin><AdminVirtualTraining /></RequireAdmin>} />
            <Route path="/admin/pool-academy" element={<RequireAdmin><AdminPoolAcademy /></RequireAdmin>} />
            <Route path="/admin/backup" element={<RequireAdmin><AdminBackup /></RequireAdmin>} />
            <Route path="/admin/email" element={<RequireAdmin><AdminEmail /></RequireAdmin>} />
            <Route path="/admin/server-performance" element={<RequireAdmin><AdminServerPerformance /></RequireAdmin>} />
            <Route path="/admin/ask-the-ref" element={<RequireAdmin><AdminAskTheRef /></RequireAdmin>} />
            <Route path="/admin/game-adjustments" element={<RequireAnyAdmin><GameAdjustments /></RequireAnyAdmin>} />
            <Route path="/admin/seasons/new" element={<RequireAdmin><AdminSeasonWizard /></RequireAdmin>} />
            <Route path="/admin/manage-fixtures" element={<RequireAnyAdmin><ManageFixtures /></RequireAnyAdmin>} />
            <Route path="/admin/manage-fixtures/:divisionId" element={<RequireAnyAdmin><ManageFixtures /></RequireAnyAdmin>} />
            <Route path="/leagues/:leagueId" element={<RequireLogin><LeagueDetail /></RequireLogin>} />
            <Route path="/leagues/:leagueId/interests" element={<RequireAnyAdmin><LeagueInterests /></RequireAnyAdmin>} />
            <Route path="/divisions/:divisionId" element={<RequireLogin><DivisionDetail /></RequireLogin>} />
            <Route path="/fixtures/:fixtureId" element={<RequireLogin><FixtureDetail /></RequireLogin>} />
            <Route path="/players/:playerId" element={<RequireLogin><PlayerProfile /></RequireLogin>} />
            <Route path="/tours" element={<RequireLogin><TourList /></RequireLogin>} />
            <Route path="/tours/:tourId" element={<RequireLogin><TourDetail /></RequireLogin>} />
            <Route path="/roll-of-honour" element={<RequireLogin><RollOfHonour /></RequireLogin>} />
            <Route path="/help" element={<RequireLogin><Help /></RequireLogin>} />
            <Route path="/messages" element={<RequireLogin><Messages /></RequireLogin>} />
            <Route path="/messages/:userId" element={<RequireLogin><Messages /></RequireLogin>} />
            <Route path="/message-reports" element={<RequireAnyAdmin><MessageReports /></RequireAnyAdmin>} />
            <Route path="/guides" element={<RequireLogin><Guides /></RequireLogin>} />
          </Routes>
        </Suspense>
      </main>
      <footer className="app-footer">
        <p>
          Powered By Cue Sense,{' '}
          <a href="https://www.cuesense.co.uk" target="_blank" rel="noopener noreferrer">
            www.CueSense.co.uk
          </a>
        </p>
      </footer>
    </div>
  );
}

export default function App() {
  return (
    <Routes>
      {/* Standalone, unauthenticated route for the OBS stream overlay - no
          header/breadcrumbs/login gate, since this is meant to be loaded
          cold inside OBS's Browser Source, not browsed by a logged-in
          person. Deliberately outside AuthProvider/AppShell entirely. */}
      <Route
        path="/overlay/:fixtureId"
        element={
          <Suspense fallback={null}>
            <StreamOverlay />
          </Suspense>
        }
      />
      {/* Standalone, unauthenticated route for the Arena big-display board -
          same reasoning as the OBS overlay above: a venue TV has no way to
          log in either, so this sits outside AuthProvider/AppShell too. */}
      <Route
        path="/arena/:leagueId"
        element={
          <Suspense fallback={null}>
            <Arena />
          </Suspense>
        }
      />
      {/* Standalone, unauthenticated routes for the two embeddable public
          pages (League Table, League Fixtures) - same reasoning as the two
          routes above, but meant to be dropped into an <iframe> on another
          site rather than shown on a venue TV or OBS canvas, so they sit
          outside AuthProvider/AppShell too. See LeagueDetail.jsx for where
          these links are surfaced to admins. */}
      <Route
        path="/public/leagues/:leagueId/table"
        element={
          <Suspense fallback={null}>
            <PublicLeagueTable />
          </Suspense>
        }
      />
      <Route
        path="/public/leagues/:leagueId/fixtures"
        element={
          <Suspense fallback={null}>
            <PublicLeagueFixtures />
          </Suspense>
        }
      />
      {/* Friendly short link for the Top Spin Singles registration page
          (shared on Facebook etc.) - just redirects to the League Interests
          page below for that league. */}
      <Route
        path="/public/TopSpinSingles-Registered"
        element={<Navigate to="/public/leagues/8d551aab-dc68-4a7f-b7f2-f23a73a63f15/interests" replace />}
      />
      {/* Standalone, unauthenticated route for the embeddable "League
          Interests" page - who has registered interest in a league and
          whether they've paid, read-only (no decline/assign controls). Same
          reasoning as the League Table/Fixtures routes above. See
          LeagueDetail.jsx for where this link is surfaced to admins. */}
      <Route
        path="/public/leagues/:leagueId/interests"
        element={
          <Suspense fallback={null}>
            <PublicLeagueInterests />
          </Suspense>
        }
      />
      {/* Standalone, unauthenticated route for the embeddable Bracket page -
          one knockout division's bracket chart (single- or double-
          elimination), same reasoning/pattern as the two routes above. See
          DivisionDetail.jsx for where this link is surfaced to admins. */}
      <Route
        path="/public/divisions/:divisionId/bracket"
        element={
          <Suspense fallback={null}>
            <PublicDivisionBracket />
          </Suspense>
        }
      />
      {/* Standalone, unauthenticated routes for the embeddable Division
          Table / Division Fixtures pages - one division's standings or
          fixtures on their own, e.g. for a dedicated per-division page on
          another site. Same pattern as the League Table/Fixtures and
          Bracket routes above. See DivisionDetail.jsx for where these
          links are surfaced to admins. */}
      <Route
        path="/public/divisions/:divisionId/table"
        element={
          <Suspense fallback={null}>
            <PublicDivisionTable />
          </Suspense>
        }
      />
      {/* Embeddable venue food, drink and offers page for the venue's own website. */}
      <Route
        path="/public/venues/:venueId/menu"
        element={
          <Suspense fallback={null}>
            <PublicVenueMenu />
          </Suspense>
        }
      />
      <Route
        path="/public/divisions/:divisionId/fixtures"
        element={
          <Suspense fallback={null}>
            <PublicDivisionFixtures />
          </Suspense>
        }
      />
      {/* Standalone, unauthenticated route for the Wix-embedded player
          registration popup - no header/breadcrumbs, since this is linked
          to directly from the Wix marketing site as a pop-out rather than
          surfaced inside the app shell. Kept as its own dedicated
          route/component (RegisterWix.jsx), separate from the standard
          /register page above, so changes made for the Wix popup never
          affect in-app registration. Still needs AuthProvider (not
          AppShell) since RegisterWix.jsx calls useAuth().login() on
          successful signup. */}
      <Route
        path="/register-wix"
        element={
          <AuthProvider>
            <RegisterWix />
          </AuthProvider>
        }
      />
      {/* Dedicated Aura Technology player registration (Matt, 2026-10-12):
          four fields, venue preset to Aura Technology, lands on /account.
          Own route/component (RegisterAura.jsx) so /register is unaffected.
          Needs AuthProvider (not AppShell) since it calls useAuth().login(). */}
      <Route
        path="/RegisterAura"
        element={
          <AuthProvider>
            <RegisterAura />
          </AuthProvider>
        }
      />
      {/* Dedicated Top Spin player registration (Matt, 2026-10-17): same form as /register,
          venue preset to Top Spin and joined straight away. Own route/component
          (RegisterTopSpin.jsx) so /register is unaffected. Needs AuthProvider (not
          AppShell) since it calls useAuth().login(). */}
      <Route
        path="/RegisterTopSpin"
        element={
          <AuthProvider>
            <RegisterTopSpin />
          </AuthProvider>
        }
      />
      {/* Top Spin + Top Spin Singles League sign-up (Matt, 2026-10-27): new or existing account,
          adds Top Spin and registers (unpaid) interest in the league. Own route/component. */}
      <Route
        path="/registerTopSpinSingleLeague"
        element={
          <AuthProvider>
            <RegisterTopSpinSingleLeague />
          </AuthProvider>
        }
      />
      <Route
        path="/*"
        element={
          <AuthProvider>
            <BreadcrumbProvider>
              <AppShell />
            </BreadcrumbProvider>
          </AuthProvider>
        }
      />
    </Routes>
  );
}
