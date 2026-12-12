import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { getGuardHoursThisPeriod } from '@/lib/dashboard/role-home/fetchers/guard/hours'
import { getGuardDutyStreak } from '@/lib/dashboard/role-home/fetchers/guard/streak'
import { deriveAttendanceBadge } from '@/lib/dashboard/role-home/fetchers/guard/attendance'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function AttendanceBadgeCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  if (!ctx.employeeId) {
    return <CardShell cardKey="gd-attendance" title="Attendance" subtitle="this period"><p className="text-sm text-slate-500">—</p></CardShell>
  }
  const [h, streak] = await Promise.all([
    getGuardHoursThisPeriod(supabase, ctx.employeeId),
    getGuardDutyStreak(ctx.employeeId),
  ])
  const perfect = deriveAttendanceBadge(h, streak, h.absentDays)
  return (
    <CardShell cardKey="gd-attendance" title="Attendance" subtitle="this period">
      {perfect ? (
        <p className="text-sm font-medium text-emerald-700">⭐ Perfect attendance — no absences this period.</p>
      ) : (
        <p className="text-sm text-slate-600">{h.absentDays > 0 ? `${h.absentDays} absent day(s) this period.` : 'Keep your streak going.'}</p>
      )}
    </CardShell>
  )
}
