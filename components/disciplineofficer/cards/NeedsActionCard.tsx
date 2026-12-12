import { CardShell } from '@/components/dashboard/CardShell'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'
import { DoNeedsActionPill } from './DoNeedsActionPill'

export default async function NeedsActionCard({ ctx }: { ctx: RoleHomeContext }) {
  const k = ctx.do?.kpis
  const needs = k?.needsAction ?? 0
  const stalled = k?.needsActionStalled ?? 0

  const severity = stalled > 0 ? 'danger' : needs > 0 ? 'warn' : 'ok'
  const subtitle =
    needs === 0
      ? 'no open cases'
      : stalled > 0
        ? `${stalled} stalled >2d`
        : 'open IAS, no action'

  return (
    <CardShell
      cardKey="do-needs-action"
      title="Needs action"
      subtitle={subtitle}
      heroNum={needs}
      severity={severity}
      viewAllHref="/dashboard/admin/discipline-cases?tab=deviation&status=open"
    >
      <DoNeedsActionPill />
      {needs === 0 ? (
        <p className="text-sm text-gray-400 py-1">No open cases.</p>
      ) : (
        <p className="text-sm text-gray-700 py-1">
          {needs} open IAS awaiting your action.
        </p>
      )}
    </CardShell>
  )
}
