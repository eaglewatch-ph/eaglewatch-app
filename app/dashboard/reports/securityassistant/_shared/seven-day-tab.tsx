// The 7th-Day Duty tab, shared by the McDonald's and Planet Sports pages. Server component: gate (reports-sa view, then the matrix), then the
// queue read, the `?case=` deep link, the old Non-Compliance reasons for the history drawer, and the day 5-6 warning list.
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { canOpenSoundoffInspection } from '@/lib/soundoff/soundoff-inspection-routes'
import { canEditSection, canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { isAdminRole } from '@/lib/roles'
import { getHeadClientIds } from '@/lib/sa-scope/head'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { fetchNonComplianceActions } from '@/lib/deviations/noncompliance-view'
import { sevenDayRights } from '@/lib/seven-day/rights'
import { loadSevenDayById, loadSevenDayPage, loadSevenDayStatus } from '@/lib/seven-day/load'
import type { SevenDayClientKind, SevenDayGroup, SevenDayStatus } from '@/lib/seven-day/types'
import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import PlanetSportsTabBar from '@/components/nav/PlanetSportsTabBar'
import { PageHeading } from '@/components/ui/page-heading'
import { Button } from '@/components/ui/button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import SevenDayQueue from '@/components/seven-day/SevenDayQueue'
import { PayrollListButton } from '@/components/seven-day/PayrollListButton'
import { loadPayrollPickerOptions } from '@/lib/seven-day/payroll-options'
import { SECTION_ORDER, legacyKeyFor } from '@/components/seven-day/helpers'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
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
  const today = getRequestTodayPHT()
  const period = defaultPeriod()
  const status = SECTION_ORDER.includes(params.status as SevenDayStatus) ? (params.status as SevenDayStatus) : ''
  const showVoid = params.void === '1'
  const offset = Math.max(0, Number.parseInt(params.offset ?? '0', 10) || 0)
  const caseId = params.case ?? ''

  const [nc, page, linked, payrollOptions, switchRead] = await Promise.all([
    loadNonComplianceData({
      supabase, userId: user.id, isAdmin: isAdminRole(roles), isSA,
      headClientIds: isSA && !isAdminRole(roles) ? await getHeadClientIds() : [],
      clientName: clientKind === 'mcdonalds' ? 'McDonalds' : 'Planet Sports', clientKind,
      viewerCanOpenInspection: canOpenSoundoffInspection(roles),
      saFilter: params.sa, detachmentFilter: params.detachment, search: params.q,
      periodStart: period.start, periodEnd: period.end, summaryOnly: true,
    }),
    loadSevenDayPage({
      clientKind, statuses: status ? [status] : showVoid ? [...SECTION_ORDER] : undefined,
      detachmentId: params.detachment || undefined, saId: params.sa || undefined, search: params.q,
      overdueOnly: params.overdue === '1', offset, limit: LIMIT,
    }),
    caseId ? loadSevenDayById(caseId) : Promise.resolve({ ok: true as const, data: null as SevenDayGroup | null }),
    loadPayrollPickerOptions(clientKind, today),
    loadSevenDayStatus(),
  ])

  // Every write function refuses while the switch is off, so the write buttons are hidden then; an unreadable switch fails closed the same way.
  const switchUnread = 'error' in switchRead
  const switchOn = !switchUnread && switchRead.data.active
  const rights = sevenDayRights({ roles, viewSA: canViewSection(access, 'reports-sa'), editSA: canEditSection(access, 'reports-sa'), active: switchOn })

  const pageData = 'error' in page ? null : page.data
  const linkedGroup = 'error' in linked ? null : linked.data
  // Reasons and approvals recorded on the old Non-Compliance menu, for the history drawer (a failed read is passed on, never shown as none).
  const keys = [...(pageData?.groups ?? []), ...(linkedGroup ? [linkedGroup] : [])].flatMap((g) => g.days.map((d) => legacyKeyFor(g.guard_id, d.work_date)))
  const legacyRead = keys.length ? await fetchNonComplianceActions(supabase, { keys, detachmentIds: nc.scopeDetachmentIds }) : null
  const legacy = Object.fromEntries(legacyRead?.byKey ?? [])

  // The chosen SA's sites (the same source seven_day_page filters on): the SA filter picks streaks, but a streak can span sites, so the row
  // pre-ticks only days at these. A failed read leaves it empty: nothing is pre-ticked, the days stay visible and tickable by hand.
  let saSites: string[] | null = null
  if (params.sa) {
    const { data: sup, error: supError } = await supabase.from('detachment_supervisors').select('detachment_id').eq('employee_id', params.sa)
    saSites = supError ? [] : [...new Set((sup ?? []).map((r: { detachment_id: string }) => r.detachment_id))]
  }

  const TabBar = clientKind === 'mcdonalds' ? McDonaldsTabBar : PlanetSportsTabBar
  return (
    <div>
      <TabBar />
      <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeading title="7th-Day Duty" caption="Every 7th straight duty day needs a reason from the SA and a decision from management." />
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="outline" className={TAP_MD}><Link href={`/dashboard/reports/securityassistant/${clientKind}/seven-day-duty/summary`}>Monthly summary</Link></Button>
            <PayrollListButton clientKind={clientKind} batches={'error' in payrollOptions ? [] : payrollOptions.data} loadError={'error' in payrollOptions ? payrollOptions.error : null} />
          </div>
        </div>
        {switchUnread && <Alert role="status"><AlertDescription>We couldn&apos;t check whether 7th-Day Duty is switched on, so recording reasons and decisions is hidden for now. Reload the page to try again.</AlertDescription></Alert>}
        {!switchUnread && !switchOn && <Alert role="status"><AlertDescription>7th-Day Duty is not switched on yet. Reasons and decisions can be recorded once it is.</AlertDescription></Alert>}
        <SevenDayQueue
          clientKind={clientKind} today={today} viewerId={user.id} rights={rights}
          page={pageData} loadError={'error' in page ? page.error : null}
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
