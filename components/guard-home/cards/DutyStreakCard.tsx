import { CardShell } from '@/components/dashboard/CardShell'
import { getGuardDutyStreak } from '@/lib/dashboard/role-home/fetchers/guard/streak'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function DutyStreakCard({ ctx }: { ctx: RoleHomeContext }) {
  const days = ctx.employeeId ? await getGuardDutyStreak(ctx.employeeId) : 0
  return (
    <CardShell cardKey="gd-streak" title="My duty streak" subtitle="consecutive days"
      heroNum={days} severity="ok">
      <p className="text-sm text-slate-600">{days === 0 ? 'No active streak.' : `${days} day${days === 1 ? '' : 's'} on duty in a row.`}</p>
    </CardShell>
  )
}
