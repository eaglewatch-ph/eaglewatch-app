// The 7th-Day Duty monthly summary, shared by the McDonald's and Planet Sports pages. Server component: the viewer gate, then the month, its cases
// and the month before. `?month=YYYY-MM`; a month that is not offered means the current one.
import Link from 'next/link'
import { canEditSection } from '@/lib/admin-rbac/access'
import { isAdminRole } from '@/lib/roles'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadSevenDaySummaryMonth } from '@/lib/seven-day/summary-month'
import type { SevenDayClientKind } from '@/lib/seven-day/types'
import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import PlanetSportsTabBar from '@/components/nav/PlanetSportsTabBar'
import { PageHeading } from '@/components/ui/page-heading'
import { Button } from '@/components/ui/button'
import { SevenDaySummary } from '@/components/seven-day/SevenDaySummary'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import { requireSevenDaySummaryViewer } from './seven-day-summary-gate'

export type SevenDaySummarySearchParams = { month?: string }

export async function SevenDaySummaryTab({ clientKind, searchParams }: { clientKind: SevenDayClientKind; searchParams: Promise<SevenDaySummarySearchParams> }) {
  const { roles, access } = await requireSevenDaySummaryViewer()
  const params = await searchParams
  // "Borrow a guard" opens the movement form, which only an admin who may edit Deployment can send.
  const canBorrow = isAdminRole(roles) && canEditSection(access, 'deployment')

  const { month, months, summary, previous, currentMonth, floor } = await loadSevenDaySummaryMonth(clientKind, params.month, getRequestTodayPHT())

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
        <SevenDaySummary
          clientKind={clientKind} month={month} months={months} cases={'error' in summary ? null : summary.data}
          previous={previous} currentMonth={currentMonth} floor={floor} canBorrow={canBorrow}
        />
      </div>
    </div>
  )
}
