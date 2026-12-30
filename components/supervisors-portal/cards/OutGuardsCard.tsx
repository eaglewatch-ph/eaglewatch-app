import { CardShell } from '@/components/dashboard/CardShell'
import { getOutGuardsForDetachments } from '@/lib/dashboard/role-home/fetchers/out-guards'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function OutGuardsCard({ ctx }: { ctx: RoleHomeContext }) {
  const { outCount, overdueCount } = await getOutGuardsForDetachments(ctx.detachmentIds)
  if (outCount === 0) return null
  return (
    <CardShell
      cardKey="sup-out-guards"
      title="Out Guards"
      subtitle="currently out"
      heroNum={outCount}
      severity={overdueCount > 0 ? 'danger' : 'ok'}
      viewAllHref="/dashboard/supervisors-portal/roster"
    >
      <p className="text-sm text-slate-600">{overdueCount} overdue return{overdueCount === 1 ? '' : 's'}</p>
    </CardShell>
  )
}
