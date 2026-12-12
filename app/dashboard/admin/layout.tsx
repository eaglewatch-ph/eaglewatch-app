// app/dashboard/admin/layout.tsx
import { Suspense } from 'react'
import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import RecentsTracker from '@/components/dashboard/launchpad/RecentsTracker'
import QuickCreateFab from '@/components/dashboard/QuickCreateFab'
import type { AdminAccess as LaunchpadAdminAccess } from '@/lib/dashboard/launchpad/types'
import { DashboardRealtimeProvider } from '@/lib/hooks/useDashboardRealtime'
import { ActivityDrawerHost } from '@/components/dashboard/activity/ActivityDrawerHost'
import TooltipProviderShell from '@/components/ui/tooltip-provider-shell'
import { getEmailPauseState } from '@/lib/notifications/email-pause'
import { EmailPausedBannerLoader } from './EmailPausedBannerLoader'
import { sectionTitle } from '@/lib/tab-title'
import { RootWidgetBoundary } from '@/components/RootWidgetBoundary'
import { IdofSavedNotice } from '@/components/admin/IdofSavedNotice'

export const metadata = { title: sectionTitle('Admin') }


export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  // Started now, awaited only inside the Suspense'd banner loader below: the
  // app_settings read overlaps the RBAC chain instead of adding a hop to first
  // paint. getEmailPauseState never rejects (fails open), so an unawaited
  // promise cannot surface as an unhandled rejection.
  const pausePromise = getEmailPauseState()
  try {
    await requireAdmin()
  } catch (e) {
    // requireAdmin's internal redirect('/login') for no-user throws a NEXT_REDIRECT
    // error — let Next.js handle it. Only redirect on actual non-admin throw.
    if ((e as { digest?: string })?.digest?.startsWith('NEXT_REDIRECT')) {
      throw e
    }
    redirect('/dashboard/overview')
  }

  // Narrow the rich Phase-1 admin-access object to the structural subset
  // the Launchpad UI expects (defined in lib/dashboard/launchpad/types.ts).
  // Same pattern as LaunchpadShell — keeps QuickCreateFab dependency-light.
  // accessFull.userId also feeds the realtime provider below (no separate
  // getAdminUserId round-trip; the snapshot already has it). The Cmd-K palette
  // itself is mounted once in app/dashboard/layout.tsx for every role.
  const accessFull = await getAdminAccess()
  const userId = accessFull?.userId ?? ''
  const fabAccess: LaunchpadAdminAccess | null = accessFull
    ? {
        roles: accessFull.roles ?? [],
        isSuperAdmin: accessFull.isSuperAdmin ?? false,
        classifications: accessFull.classifications ?? [],
      }
    : null

  // TooltipProviderShell is mounted HERE (not in the parent dashboard layout):
  // every <Tooltip> site in the app is under /dashboard/admin/*, so scoping the
  // radix tooltip provider to the admin subtree keeps its JS out of the
  // guard/SA shared bundle (PWA perf overhaul, PR9). delayDuration={150} matches
  // the prior dashboard-layout setting.
  return (
    <TooltipProviderShell delayDuration={150}>
      <DashboardRealtimeProvider userId={userId}>
        <RecentsTracker />
        {fabAccess && <QuickCreateFab access={fabAccess} />}
        <ActivityDrawerHost userId={userId} />
        <Suspense fallback={null}>
          <EmailPausedBannerLoader
            pause={pausePromise}
            canResume={Boolean(accessFull?.isSuperAdmin || accessFull?.isDepartmentManager)}
          />
        </Suspense>
        {/* Reserve a right-edge lane so page content never renders under the
            fixed "Activity" rail (ActivityDrawerHost, fixed right-0). The rail
            only shows on md+ (its vertical label is md:block), so the gutter is
            scoped to md+ too. */}
        <div className="md:pr-9">
          {/* useSearchParams needs its own Suspense boundary in a layout;
              RootWidgetBoundary keeps a throw here (it reads idofSaved via
              a gated server action) from taking out the whole admin shell —
              this layout sits ABOVE app/dashboard/admin/error.tsx. */}
          <Suspense fallback={null}>
            <RootWidgetBoundary label="IdofSavedNotice">
              <IdofSavedNotice />
            </RootWidgetBoundary>
          </Suspense>
          {children}
        </div>
      </DashboardRealtimeProvider>
    </TooltipProviderShell>
  )
}
