import { Suspense } from 'react'
import { headers } from 'next/headers'
import Sidebar from '@/components/nav/Sidebar'
import SidebarShell from '@/components/nav/SidebarShell'
import { MobileNavProvider } from '@/components/nav/MobileNavContext'
import ShellTopBar from '@/components/nav/ShellTopBar'
import ImpersonationBanner from '@/components/ImpersonationBanner'
import SessionExpiryGuard from '@/components/auth/SessionExpiryGuard'
import { Toaster } from '@/components/ui/sonner'
import FlashToast from '@/components/FlashToast'
import { AdminNotificationBellLoader } from '@/components/admin/AdminNotificationBellLoader'
import HeartbeatTracker from '@/components/HeartbeatTracker'
import PausedOnMovedCheck from '@/components/PausedOnMovedCheck'
import EnrollmentSync from '@/components/training/EnrollmentSync'
import QueueRunner from '@/components/offline/QueueRunner'
import PickerCacheSeeder from '@/components/offline/PickerCacheSeeder'
import GuideOfflineSeeder from '@/components/offline/GuideOfflineSeeder'
import OfflineDataOwner from '@/components/offline/OfflineDataOwner'
import { OfflineBanner } from '@/components/offline/OfflineBanner'
import { SafeRefreshSettler } from '@/components/offline/SafeRefreshSettler'
import { ClockSkewBanner } from '@/components/ClockSkewBanner'
import { NewAddressBanner } from '@/components/NewAddressBanner'
import SiteDataBlockedBanner from '@/components/SiteDataBlockedBanner'
import AuthLockHangBanner from '@/components/auth/AuthLockHangBanner'
import { DisplayPrefsProvider } from '@/components/settings/DisplayPrefsProvider'
import { getDisplayPrefs, getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { TodayProvider } from '@/lib/datetime/today-context'
import QuickFileProvider from '@/components/quick-file/QuickFileProvider'
import { decodeGate } from '@/lib/training/gate'
import { TrainingGateBanner } from '@/components/training/TrainingGateBanner'
import { decodeRetro, retroDaysLeft } from '@/lib/training/retro-gate'
import { RetroGateBanner } from '@/components/training/RetroGateBanner'
import { NavBadgeProvider } from '@/components/nav/NavBadgeContext'
import { getAuthUser, getMyProfile } from '@/lib/auth'
import { hasSuperAdminRole, isAdminRole } from '@/lib/roles'
import NavGroupMemory from '@/components/nav/NavGroupMemory'
import FavouritesProvider from '@/components/nav/FavouritesProvider'
import { visibleGroupDescriptors, visibleBadgeSources } from '@/lib/nav/visibility'
import { buildNavViewer } from '@/lib/nav/build-viewer'
import { isImpersonatingStrict } from '@/lib/impersonation/is-impersonating'
import { loadNavBadges } from '@/lib/nav/nav-badges'
import { roleHomePath } from '@/lib/settings/landing-options'
import { RootWidgetBoundary } from '@/components/RootWidgetBoundary'
import LayoutOverflowWatch from '@/components/monitoring/LayoutOverflowWatch'
import { PORTAL_BASE } from '@/components/nav/portal-nav-config'
import { BreadcrumbProvider } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import ShellBreadcrumbs from '@/components/nav/breadcrumbs/ShellBreadcrumbs'
import { RecordListCapture } from '@/components/nav/breadcrumbs/RecordPager'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'
import { SingleKeyShortcutsProvider } from '@/components/shortcuts/SingleKeyShortcuts'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { CmdKProvider } from '@/components/cmdk/CmdKProvider'
import { CmdKDialogLazy } from '@/components/cmdk/CmdKDialogLazy'
import { pagesForNav } from '@/lib/cmdk/pages'
import { ADMIN_COMMANDS, filterCommandsByAccess } from '@/lib/cmdk/commands'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { canSeeSectionLink } from '@/lib/admin-rbac/require'
import { isArrivalSoundoffGloballyEnabled } from '@/lib/deployment-soundoff/enabled'
import { isGuardGuideEnabled } from '@/lib/guard-guide/enabled'
import { accountTag } from '@/lib/auth/account-tag'

// AI grammar filing checks run inside server actions (up to ~60 s for a long
// report). A server action's timeout is the INVOKING page's segment config,
// and the quick-file provider below opens IAS/RBTD forms from any dashboard
// page, so the budget is set once here for the whole /dashboard tree.
export const maxDuration = 60

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const [prefs, roles, hdrs, profile, impersonating, authUser] = await Promise.all([
    getDisplayPrefs(),
    getCurrentUserRoles(),
    headers(),
    getMyProfile(),
    isImpersonatingStrict(),
    getAuthUser(),
  ])
  const { tableDensity, singleKeyShortcuts } = prefs
  // The offline picker cache serves field staff (guard sound-off filing, SA /
  // supervisor scoped pickers, supervisor offline hub). Admin desk sessions
  // were paying the seed cost — identity RPC + detachment fetch on every
  // mount — for a cache they never read, so don't mount the seeder for them.
  const seedsOfflineCache = roles.some(
    (r) => r === 'guard' || r === 'sa' || r === 'supervisor',
  )
  // Mirrors AdminNotificationBellLoader's own gate — it returns null for
  // everyone else, and the shell bar needs to know that BEFORE rendering so it
  // can drop itself from `md` up when it would otherwise be an empty strip.
  const isAdmin = isAdminRole(roles)
  // Same arguments Sidebar used to compute for itself before this provider was
  // lifted here — profile.id and isSuperAdmin come from the SAME cached
  // getMyProfile() read Sidebar makes, so this costs no extra round trip.
  // Null profile (signed-out / no linked profile) means no badges apply, same
  // as Sidebar's own `if (!profile) return null` short-circuit.
  const isSuperAdmin = hasSuperAdminRole(roles)
  // access is React-cache()d (Sidebar and the palette read it too), so awaiting it before the badges start costs no
  // extra read; it lets an admin who cannot view the Clients section skip the Shift-Time Changes count.
  const access = isAdmin ? await getAdminAccess() : null
  // The sidebar's own visibility rules (lib/nav/visibility), built ONCE here for the badges, the group memory and the
  // palette below, so a badge count is only fetched for a nav link this viewer sees (issue #2637).
  const arrivalEnabled = isArrivalSoundoffGloballyEnabled()
  const guideEnabled = isGuardGuideEnabled()
  const navViewer = buildNavViewer({ roles, access, arrivalEnabled, guideEnabled })
  const seenBadges = isAdmin ? visibleBadgeSources(navViewer) : null
  const badgesPromise = profile
    ? loadNavBadges({
        userId: profile.id,
        isAdmin,
        isSuperAdmin,
        canViewClients: !isAdmin || canViewSection(access, 'clients'),
        canViewReportsAdmin: !isAdmin || canViewSection(access, 'reports-admin'),
        canSeeBadge: (key) => !!seenBadges?.has(key),
      })
    : null
  // The ONE command palette, for every role, with ONE page predicate: the same
  // NavViewer the Sidebar builds (lib/nav/visibility), so the palette lists
  // exactly the pages the sidebar shows (+ palette-only jumps and Settings).
  // Computed here because roles are only known after the Promise.all above.
  // getAdminAccess is React-cache()d (Sidebar reads it too); access is null for
  // a non-admin, so canSeeSectionLink is false for them, as in the Sidebar.
  // Entity search: admins search everyone (entityMode 'admin': people, sites,
  // Pinned, per-site scopes); supervisors and SAs search their OWN sites only
  // (entityMode 'portal', server-scoped); guards get pages and actions.
  // Pinned sites are NOT read here: the provider fetches them the first time an
  // admin opens the palette, so a page view that never opens it pays no pinned read.
  // The group memory knows which groups exist for this viewer — Expand all and the
  // Settings list never name a group the person cannot see.
  const visibleGroups = visibleGroupDescriptors(navViewer)
  // No preference writes while viewing as someone else, or with no profile.
  const persistPrefs = !!profile && !impersonating
  const palette = {
    pages: pagesForNav({
      roles,
      isAdmin,
      isSuperAdmin,
      arrivalEnabled,
      guideVisible: navViewer.guideVisible,
      canView: (k: string) => canSeeSectionLink(access, k),
    }),
    commands: isAdmin
      ? filterCommandsByAccess(access, ADMIN_COMMANDS)
      : ADMIN_COMMANDS.filter((c) => c.kind === 'universal' || c.kind === 'account'),
    entitySearch: isAdmin || roles.includes('supervisor') || roles.includes('sa'),
    entityMode: isAdmin ? ('admin' as const) : ('portal' as const),
  }
  const gate = decodeGate(hdrs.get('x-training-gate'))
  const retro = decodeRetro(hdrs.get('x-training-retro'))
  // NOTE: TooltipProviderShell is NOT mounted here. All <Tooltip> sites live
  // exclusively under /dashboard/admin/* (verified), so the provider is mounted
  // in app/dashboard/admin/layout.tsx instead — this keeps radix tooltip JS out
  // of the guard/SA shared bundle (PWA perf overhaul, PR9).
  return (
    <>
      {/* tap-ok: focus-only skip link — invisible until a keyboard lands on it,
          so it is never a touch target and a 44px box would be dead space. */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[100] focus:px-3 focus:py-2 focus:bg-blue-600 focus:text-white focus:rounded focus:shadow-lg"
      >
        Skip to main content
      </a>
      <NavBadgeProvider promise={badgesPromise}>
      <div className="min-h-dvh bg-gray-50 md:flex">
        {/* Renders no DOM node of its own, so SidebarShell and the main column
            below stay direct flex children of the row. */}
        {/* One `?` keyboard-shortcut screen; wraps the sidebar (its button)
            and the page (every surface that binds keys registers a section). */}
        {/* Keyed by identity like CmdKProvider below: the switch is seeded from
            the signed-in person's saved value, and impersonation swaps the
            profile without a reload. */}
        <SingleKeyShortcutsProvider
          key={profile?.id ?? 'anonymous'}
          initialEnabled={singleKeyShortcuts}
          ownerId={profile?.id ?? ''}
          persist={persistPrefs}
        >
        <ShortcutsProvider>
        <MobileNavProvider>
        {/* Keyed by identity: impersonation start/stop swaps the profile without
            a hard reload, and the new user must not inherit the admin's palette
            state or recents. Renders no DOM node, like the providers above. */}
        <CmdKProvider key={profile?.id ?? 'anonymous'} userId={profile?.id ?? 'anonymous'} {...palette}>
        <NavGroupMemory
          initial={prefs.navOpenGroups}
          persist={persistPrefs}
          ownerId={profile?.id ?? ''}
          visibleGroups={visibleGroups}
        >
        <FavouritesProvider
          initial={prefs.pinnedPages}
          pages={palette.pages}
          ownerId={profile?.id ?? ''}
          persist={persistPrefs}
        >
        <SidebarShell>
          <Sidebar />
        </SidebarShell>
        <div className="flex-1 min-w-0 flex flex-col">
          {/* ONE bar, not two — the hamburger + wordmark that used to sit in
              SidebarShell's own `<header>` now share this bar with the offline
              queue badge and the bell, so the shell costs 48px on a phone
              instead of ~108px. See ShellTopBar for the breakpoint rules. */}
          <ShellTopBar
            hasBell={isAdmin}
            bell={
              <Suspense fallback={null}>
                <AdminNotificationBellLoader />
              </Suspense>
            }
          />
          {/* tabIndex -1: the palette (and the skip link) send focus here when the
              element that opened it is gone; a <main> with no tabindex can't
              take programmatic focus. */}
          <main id="main-content" tabIndex={-1} className="flex-1 min-w-0 focus:outline-none">
            {/* Server-computed "today" + device/server clock-offset
                measurement (see lib/datetime/today-context.tsx), wrapping the
                WHOLE body — banners included, not just `children` — for two
                consumers: client components that seed a date field off the
                clock (e.g. the four guard-request forms' date_submitted
                default), and the ClockSkewBanner just below, which needs the
                provider to be mounted ABOVE it to read
                useConfirmedClockSkewMs(). Either way, a skewed device clock
                never writes a wrong record silently. */}
            <TodayProvider today={getRequestTodayPHT()} nowMs={getRequestNow()}>
              <ImpersonationBanner />
              <OfflineBanner />
              {/* Same precedent as ShellBreadcrumbs below: a banner render
                  error must not take the page down with it. */}
              <RootWidgetBoundary label="ClockSkewBanner">
                <ClockSkewBanner />
              </RootWidgetBoundary>
              {/* Settles a recovery refresh an unmounted form/dialog still owed (lib/ui/safe-refresh.ts); renders nothing.
                  Below the ClockSkewBanner, which must stay right after OfflineBanner (layout-clock-provider test). */}
              <SafeRefreshSettler />
              {/* Blocked cookies / site data. A signed-in guard gets no other
                  explanation when drafts, column prefs and — worst of all — the
                  offline queue stop working: lib/offline/queue.ts enqueue()
                  throws QUEUE_UNAVAILABLE on a denied origin, so a report filed
                  with no signal is REFUSED until site data is allowed. One
                  line here covers every /dashboard route, supervisors-portal
                  included (its layout nests inside this one). */}
              <SiteDataBlockedBanner variant="inline" />
              {/* A stuck sign-in lock (uploads / realtime / return from background): one-tap reload. */}
              <AuthLockHangBanner />
              {gate && (
                <TrainingGateBanner
                  mode={gate.mode}
                  daysRemaining={gate.daysRemaining}
                  deadlinePassed={gate.deadlinePassed}
                />
              )}
              {retro && (
                <RetroGateBanner reason={retro.reason} curriculumName={retro.curriculumName} daysLeft={retroDaysLeft(retro.graceEndsAt, getRequestNow())} />
              )}
              {/* Move off eaglewatch.vercel.app (#2087): renders only on that address, and only while this phone has no
                  unsent report or draft; in a browser tab it then moves by itself (#397) to /dashboard/moved there, never under
                  View as.
                  Below the gate banners so it never outranks them; own boundary like its neighbours. */}
              <RootWidgetBoundary label="NewAddressBanner">
                <NewAddressBanner autoMove={!impersonating} accountId={authUser?.id ?? null} accountTag={authUser ? accountTag(authUser.id) : null} />
              </RootWidgetBoundary>
              {/* Reports (never fixes) whatever makes a dashboard page wider
                  than the window — this <main> has no x-clip, so it is visible
                  sideways scroll. The portal layout nests inside this one and
                  mounts its own, more specific watch: skip that sub-tree so a
                  page is scanned once. Above every error boundary, hence the
                  RootWidgetBoundary. */}
              <RootWidgetBoundary label="LayoutOverflowWatch">
                <LayoutOverflowWatch surface="dashboard" skipPrefixes={[PORTAL_BASE]} />
              </RootWidgetBoundary>
              <PausedOnMovedCheck>
                <HeartbeatTracker />
                <EnrollmentSync />
                {/* Keyed by identity like CmdKProvider: impersonation start/stop swaps the account without a
                    reload, and the tidy, the seed and the queue drain must start over for the new one. The
                    tidy runs for every role (an admin-only session still tidies the phone). These three are
                    siblings, so each key carries its own prefix: the same bare id on all of them is a React
                    duplicate-key warning on every page. */}
                <OfflineDataOwner key={`offline-owner:${profile?.id ?? 'anonymous'}`} />
                <QueueRunner key={`queue-runner:${profile?.id ?? 'anonymous'}`} />
                {seedsOfflineCache && <PickerCacheSeeder key={`picker-seed:${profile?.id ?? 'anonymous'}`} />}
                {/* Every signed-in role, the admin tier too (not behind seedsOfflineCache): the saved guide copy refreshes or is removed here. */}
                {profile?.id && <GuideOfflineSeeder key={`guide-seed:${profile.id}`} />}
              </PausedOnMovedCheck>
              <BreadcrumbProvider>
                {/* One trail for every page, built from the URL; pages refine it
                    via BreadcrumbName / SetBreadcrumbs / HideBreadcrumbs. This
                    layout sits above every dashboard error boundary, hence the
                    RootWidgetBoundary — a bad label must not take the page down. */}
                <RootWidgetBoundary label="ShellBreadcrumbs">
                  <ShellBreadcrumbs homePath={roleHomePath(roles)} />
                </RootWidgetBoundary>
                {/* Remembers which list a record was opened from, for the
                    trail's "‹ 3 of 42 ›" pager (RecordPager). */}
                <RootWidgetBoundary label="RecordListCapture">
                  <RecordListCapture />
                </RootWidgetBoundary>
                <DisplayPrefsProvider tableDensity={tableDensity}>
                  <QuickFileProvider>
                    {children}
                  </QuickFileProvider>
                </DisplayPrefsProvider>
              </BreadcrumbProvider>
            </TodayProvider>
          </main>
        </div>
        <CmdKDialogLazy />
        </FavouritesProvider>
        </NavGroupMemory>
        </CmdKProvider>
        </MobileNavProvider>
        </ShortcutsProvider>
        </SingleKeyShortcutsProvider>
        <Toaster richColors position="top-center" />
        {/* Mounted once here rather than per-page. A redirect after a submit
            can land anywhere — the accessibility gate now returns guards to
            their original deep link — and a page that didn't happen to mount
            this swallowed the confirmation silently. Do NOT also mount it in a
            page: two instances fire two toasts. */}
        <FlashToast />
        {/* The AUTH user this page was rendered for (the same cached verification getMyProfile reads; it also exists
            when the profiles row does not). Keyed like the other identity-bound widgets: impersonation start/stop swaps
            the auth cookies without a reload, so the guard must start over for the new account. */}
        {/* The key is namespaced: SingleKeyShortcutsProvider is a SIBLING under the same flex row keyed by the same
            user id, and two children with one key made React warn on every dashboard page. */}
        <SessionExpiryGuard key={`session-guard:${authUser?.id ?? 'anonymous'}`} userId={authUser?.id ?? null} />
      </div>
      </NavBadgeProvider>
    </>
  )
}
