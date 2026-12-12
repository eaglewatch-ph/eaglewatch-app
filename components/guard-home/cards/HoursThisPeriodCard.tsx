import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { getGuardHoursThisPeriod } from '@/lib/dashboard/role-home/fetchers/guard/hours'
import { formatDatePHT } from '@/lib/datetime/pht'
import { PhtDate } from '@/components/datetime/PhtDate'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function HoursThisPeriodCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const h = ctx.employeeId
    ? await getGuardHoursThisPeriod(supabase, ctx.employeeId)
    : { totalHours: 0, daysWorked: 0, daysOff: 0, periodStart: null, periodEnd: null, absentDays: 0, nextPayday: null }
  return (
    <CardShell cardKey="gd-hours" title="My hours this period" subtitle={h.periodStart ? `since ${formatDatePHT(h.periodStart)}` : 'current cutoff'}
      heroNum={h.totalHours}>
      <p className="text-sm text-slate-600">{h.daysWorked} day{h.daysWorked === 1 ? '' : 's'} worked · {h.daysOff} off</p>
      {h.nextPayday && (
        <p className="text-sm text-muted-foreground">
          Next payday: {h.nextPayday === getRequestTodayPHT() ? 'today' : <PhtDate ymd={h.nextPayday} />}
        </p>
      )}
    </CardShell>
  )
}
