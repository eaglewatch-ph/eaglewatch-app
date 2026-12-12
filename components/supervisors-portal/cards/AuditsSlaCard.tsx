import { CardShell } from '@/components/dashboard/CardShell'
import { getMyAuditsCount } from '@/lib/dashboard/role-home/fetchers/audits'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function AuditsSlaCard({ ctx }: { ctx: RoleHomeContext }) {
  const { awaiting, overdue } = await getMyAuditsCount(ctx.detachmentIds, ctx.employeeId)
  return (
    <CardShell
      cardKey="sup-audits-sla"
      title="Audits to Justify"
      subtitle="awaiting your response"
      heroNum={awaiting}
      severity={overdue > 0 ? 'danger' : awaiting > 0 ? 'warn' : 'ok'}
      viewAllHref="/dashboard/supervisors-portal/manhour-audits"
    >
      <p className="text-sm text-slate-600">{overdue} overdue (SLA)</p>
    </CardShell>
  )
}
