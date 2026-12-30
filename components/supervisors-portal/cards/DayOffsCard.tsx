import { CardShell } from '@/components/dashboard/CardShell'
import { getDayOffsForDetachments } from '@/lib/dashboard/role-home/fetchers/day-offs'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function DayOffsCard({ ctx }: { ctx: RoleHomeContext }) {
  const count = await getDayOffsForDetachments(ctx.detachmentIds)
  if (count === 0) return null
  return (
    <CardShell cardKey="sup-day-offs" title="Off Today" subtitle="on day-off"
      heroNum={count} severity="ok" viewAllHref="/dashboard/supervisors-portal/roster">
      <p className="text-sm text-slate-600">guards on day-off today</p>
    </CardShell>
  )
}
