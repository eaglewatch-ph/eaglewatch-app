// The 7th-Day Duty monthly summary, shared by the McDonald's and Planet Sports pages. Server component: the same gate as the 7th-Day Duty tab
// (reports-sa view, then the matrix), then the month and that month's cases. `?month=YYYY-MM`; a month that is not offered means the current one.
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { getAuthUser } from '@/lib/auth'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { canEditSection, canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { isAdminRole } from '@/lib/roles'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { sevenDayRights } from '@/lib/seven-day/rights'
import { loadSevenDayStatus } from '@/lib/seven-day/load'
import { loadSevenDaySummary } from '@/lib/seven-day/summary-load'
import { summaryMonths } from '@/lib/seven-day/summary'
import type { SevenDayClientKind } from '@/lib/seven-day/types'
import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import PlanetSportsTabBar from '@/components/nav/PlanetSportsTabBar'
import { PageHeading } from '@/components/ui/page-heading'
import { Button } from '@/components/ui/button'
import { SevenDaySummary } from '@/components/seven-day/SevenDaySummary'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'

export type SevenDaySummarySearchParams = { month?: string }

export async function SevenDaySummaryTab({ clientKind, searchParams }: { clientKind: SevenDayClientKind; searchParams: Promise<SevenDaySummarySearchParams> }) {
  await requireSectionViewPage('reports-sa')
  const params = await searchParams
  const user = await getAuthUser()
  if (!user) redirect('/login')
  const roles = await getCurrentUserRoles()
  const access = await getAdminAccess()
  // Viewing does not depend on the feature switch, so the write side of the matrix is left closed.
  const rights = sevenDayRights({ roles, viewSA: canViewSection(access, 'reports-sa'), editSA: canEditSection(access, 'reports-sa'), active: false })
  if (!rights.canView) redirect('/dashboard')
  // "Borrow a guard" opens the movement form, which only an admin who may edit Deployment can send.
  const canBorrow = isAdminRole(roles) && canEditSection(access, 'deployment')

  const today = getRequestTodayPHT()
  // The months on offer start at the feature's floor date. If it cannot be read, the month asked for cannot be checked: show the failure.
  const switchRead = await loadSevenDayStatus()
  const months = summaryMonths('error' in switchRead ? null : switchRead.data.floor, today)
  const month = params.month && months.includes(params.month) ? params.month : months[0]
  const summary = 'error' in switchRead ? switchRead : await loadSevenDaySummary(clientKind, month)

  const TabBar = clientKind === 'mcdonalds' ? McDonaldsTabBar : PlanetSportsTabBar
  return (
    <div>
      <TabBar />
      <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
        <PageHeading
          title="7th-Day Duty monthly summary"
          caption="Which sites, SAs and reasons lead to 7th-day duties."
          secondary={<Button asChild variant="outline"><Link href={`/dashboard/reports/securityassistant/${clientKind}/seven-day-duty`}>Back to the list</Link></Button>}
        />
        <SevenDaySummary clientKind={clientKind} month={month} months={months} cases={'error' in summary ? null : summary.data} canBorrow={canBorrow} />
      </div>
    </div>
  )
}
