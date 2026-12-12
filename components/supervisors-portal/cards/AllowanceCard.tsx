import { CardShell } from '@/components/dashboard/CardShell'
import { getCrossDetachmentAllowance } from '@/lib/allowance/cross-detachment'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

const php = (n: number): string => n.toLocaleString('en-PH', { style: 'currency', currency: 'PHP' })

export default async function AllowanceCard({ ctx }: { ctx: RoleHomeContext }) {
  if (!ctx.employeeId || ctx.detachmentIds.length === 0) {
    return (
      <CardShell cardKey="sup-allowance" title="My Allowance" subtitle="this period" heroNum="—">
        <p className="text-sm text-slate-500">Not available.</p>
      </CardShell>
    )
  }
  // One batched read for this supervisor across all their detachments (matches the
  // Supervisor Profile allowance number); sum the rows within the current scope.
  const { rows } = await getCrossDetachmentAllowance(ctx.employeeId)
  const scope = new Set(ctx.detachmentIds)
  let total = 0
  let sites = 0
  for (const r of rows) {
    if (!scope.has(r.detachment_id)) continue
    // Money recorded on the viewer's OWN sites, counted once. `own_total_actual` is present on every row since plan E2; an explicit
    // null means "nothing recorded on this row" (0), NOT "fall back to the pooled total" (that would add the sub's money twice).
    // Rows from an older payload (property absent) keep the legacy total.
    total += r.own_total_actual !== undefined ? (r.own_total_actual ?? 0) : (r.total_actual ?? 0)
    sites += 1
  }
  return (
    <CardShell cardKey="sup-allowance" title="My Allowance" subtitle="this period" heroNum={php(total)} severity="ok">
      <p className="text-sm text-slate-600">Across {sites} site{sites === 1 ? '' : 's'}</p>
    </CardShell>
  )
}
