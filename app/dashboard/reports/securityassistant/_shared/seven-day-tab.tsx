// The 7th-Day Duty tab, shared by the McDonald's and Planet Sports pages. Server component: gate (reports-sa view, then the matrix), then the
// open cases (To do), one page of the filed ones, the `?case=` deep link, the old Non-Compliance reasons for the history drawer, and the day 5-6
// warning list.
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { canOpenSoundoffInspection } from '@/lib/soundoff/soundoff-inspection-routes'
import { canEditSection, canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { isAdminRole } from '@/lib/roles'
import { getHeadClientIdsOrNull } from '@/lib/sa-scope/head'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { fetchNonComplianceActions } from '@/lib/deviations/noncompliance-view'
import { sevenDayRights } from '@/lib/seven-day/rights'
import { loadSaSites, loadSevenDayById, loadSevenDayOpen, loadSevenDayPage, loadSevenDayStatus, loadViewerSites } from '@/lib/seven-day/load'
import type { SevenDayClientKind, SevenDayGroup, SevenDayStatus } from '@/lib/seven-day/types'
import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import PlanetSportsTabBar from '@/components/nav/PlanetSportsTabBar'
import { PageHeading } from '@/components/ui/page-heading'
import { SevenDaySwitchAlerts } from '@/components/seven-day/SwitchAlerts'
import { Button } from '@/components/ui/button'
import SevenDayQueue from '@/components/seven-day/SevenDayQueue'
import { PayrollListButton } from '@/components/seven-day/PayrollListButton'
import { loadPayrollPickerOptions } from '@/lib/seven-day/payroll-options'
import { FILED_STATUSES, legacyKeyFor } from '@/components/seven-day/helpers'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { getRequestLayout } from '@/lib/ui/request-layout'
import { cn } from '@/lib/utils'
import { defaultPeriod, loadNonComplianceData } from './noncompliance-loader'

export type SevenDaySearchParams = { status?: string; sa?: string; detachment?: string; q?: string; overdue?: string; void?: string; offset?: string; case?: string }
const LIMIT = 25

export async function SevenDayTab({ clientKind, searchParams }: { clientKind: SevenDayClientKind; searchParams: Promise<SevenDaySearchParams> }) {
  await requireSectionViewPage('reports-sa')
  const params = await searchParams
  const user = await getAuthUser()
  if (!user) redirect('/login')
  const roles = await getCurrentUserRoles()
  const access = await getAdminAccess()
  // The matrix: an admin-tier viewer is judged only by the admin row (a read-restricted admin is turned away here, even holding the SA role).
  // The view gate does not depend on the switch, so it is judged first with writes closed; the real rights follow once the switch is read.
  const viewOnly = sevenDayRights({ roles, viewSA: canViewSection(access, 'reports-sa'), editSA: canEditSection(access, 'reports-sa'), active: false })
  if (!viewOnly.canView) redirect('/dashboard')

  const supabase = await createClient()
  const isSA = roles.includes('sa')
  const ownSa = isSA && !isAdminRole(roles)
  const today = getRequestTodayPHT()
  const period = defaultPeriod()
  const status = FILED_STATUSES.includes(params.status as SevenDayStatus) || params.status === 'void' ? (params.status as SevenDayStatus) : ''
  const showVoid = params.void === '1'
  const offset = Math.max(0, Number.parseInt(params.offset ?? '0', 10) || 0)
  const caseId = params.case ?? ''

  // Chained, so that the head lookup holds back only the read that needs it.
  const head = ownSa ? getHeadClientIdsOrNull() : Promise.resolve<string[] | null>([])
  const filters = { clientKind, detachmentId: params.detachment || undefined, saId: params.sa || undefined, search: params.q }

  const [nc, open, page, linked, payrollOptions, switchRead, ownSites, chosenSites, headClientIds, layout] = await Promise.all([
    head.then((ids) => loadNonComplianceData({
      supabase, userId: user.id, isAdmin: isAdminRole(roles), isSA,
      headClientIds: ids ?? [],
      clientName: clientKind === 'mcdonalds' ? 'McDonalds' : 'Planet Sports', clientKind,
      viewerCanOpenInspection: canOpenSoundoffInspection(roles),
      saFilter: params.sa, detachmentFilter: params.detachment, search: params.q,
      periodStart: period.start, periodEnd: period.end, summaryOnly: true,
    })),
    loadSevenDayOpen({ ...filters, overdueOnly: params.overdue === '1' }),
    loadSevenDayPage({ ...filters, statuses: status ? [status] : showVoid ? [...FILED_STATUSES, 'void'] : [...FILED_STATUSES], offset, limit: LIMIT }),
    caseId ? loadSevenDayById(caseId) : Promise.resolve({ ok: true as const, data: null as SevenDayGroup | null }),
    loadPayrollPickerOptions(clientKind, today),
    loadSevenDayStatus(),
    ownSa ? loadViewerSites() : Promise.resolve(null),
    params.sa ? loadSaSites(params.sa) : Promise.resolve(null),
    head,
    getRequestLayout(),
  ])

  // Every write function refuses while the switch is off, so the write buttons are hidden then; an unreadable switch fails closed the same way.
  const switchUnread = 'error' in switchRead
  const switchOn = !switchUnread && switchRead.data.active
  const rights = sevenDayRights({ roles, viewSA: canViewSection(access, 'reports-sa'), editSA: canEditSection(access, 'reports-sa'), active: switchOn })

  const openData = 'error' in open ? null : open.data
  const pageData = 'error' in page ? null : page.data
  const linkedGroup = 'error' in linked ? null : linked.data
  // Reasons and approvals recorded on the old Non-Compliance menu, for the history drawer (a failed read is passed on, never shown as none).
  // Read for every day either tab or the link can show.
  const keys = [...new Set([...(openData?.groups ?? []), ...(pageData?.groups ?? []), ...(linkedGroup ? [linkedGroup] : [])]
    .flatMap((g) => g.days.map((d) => legacyKeyFor(g.guard_id, d.work_date))))]
  const legacyRead = keys.length ? await fetchNonComplianceActions(supabase, { keys, detachmentIds: nc.scopeDetachmentIds }) : null
  const legacy = Object.fromEntries(legacyRead?.byKey ?? [])

  // A streak can span sites: To do lists only the days at the viewer's own sites and the chosen SA's. A failed read leaves no site, and the To do
  // tab says it could not load rather than showing a short list.
  const sitesError = ownSites && 'error' in ownSites ? ownSites.error : chosenSites && 'error' in chosenSites ? chosenSites.error : null
  const fileSites = ownSites ? ('error' in ownSites ? [] : ownSites.data) : null
  const saSites = chosenSites ? ('error' in chosenSites ? [] : chosenSites.data) : null

  const payroll = { batches: 'error' in payrollOptions ? [] : payrollOptions.data, loadError: 'error' in payrollOptions ? payrollOptions.error : null }

  const TabBar = clientKind === 'mcdonalds' ? McDonaldsTabBar : PlanetSportsTabBar
  return (
    <div>
      <TabBar />
      <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeading title="7th-Day Duty" caption="Every 7th straight duty day needs a reason from the SA and a decision from management." />
          {/* Below md these are in the queue's "Action ···" menu. */}
          <div className="hidden flex-wrap items-center gap-3 md:flex">
            {rights.canDecide && <Link href="/dashboard/reports/securityassistant/seven-day-approvals" className={`${TAP_MD} inline-flex items-center text-sm text-link hover:underline`}>All waiting for approval</Link>}
            <Button asChild variant="outline" className={TAP_MD}><Link href={`/dashboard/reports/securityassistant/${clientKind}/seven-day-duty/summary`}>Monthly summary</Link></Button>
            <PayrollListButton clientKind={clientKind} {...payroll} />
          </div>
        </div>
        <SevenDaySwitchAlerts unread={switchUnread} on={switchOn} />
        <SevenDayQueue
          clientKind={clientKind} today={today} viewerId={user.id} rights={rights}
          initialLayout={layout} payroll={payroll}
          open={openData} openError={'error' in open ? open.error : sitesError}
          page={pageData} loadError={'error' in page ? page.error : null}
          fileSites={fileSites} ownList={ownSa && headClientIds !== null && (headClientIds.length === 0 || !!params.sa)}
          linkedGroup={linkedGroup} caseRequested={!!caseId} linkedLoadFailed={'error' in linked} legacy={legacy} legacyLoadFailed={!!legacyRead?.error} saSites={saSites}
          dutyWarnings={nc.dutyWarnings} warningsLoadFailed={!!nc.loadError?.fatal}
          saOptions={nc.saOptions} canFilterBySa={nc.canFilterBySa}
          filters={{
            status, sa: params.sa ?? '', detachment: params.detachment ?? '',
            detachmentName: nc.detachments.find((d) => d.id === params.detachment)?.name ?? '',
            q: params.q ?? '', overdueOnly: params.overdue === '1', showVoid, offset, limit: LIMIT,
          }}
        />
      </div>
    </div>
  )
}
