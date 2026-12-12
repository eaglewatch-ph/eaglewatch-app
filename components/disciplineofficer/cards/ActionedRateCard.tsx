import { CardShell } from '@/components/dashboard/CardShell'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function ActionedRateCard({ ctx }: { ctx: RoleHomeContext }) {
  const k = ctx.do?.kpis
  const actionedPct = k?.actionedPct ?? 0
  const actionedWindow = k?.actionedWindow ?? 0
  // Denominator of actionedPct = deviation cases filed in the window
  // (matches computeKpis: actionedWindow / newCasesDeviation).
  const windowedCases = k?.newCasesDeviation ?? 0
  const stillOpen = Math.max(0, windowedCases - actionedWindow)

  return (
    <CardShell
      cardKey="do-actioned-rate"
      title="Actioned rate"
      subtitle="of windowed cases actioned"
      heroNum={`${actionedPct}%`}
      severity="ok"
      viewAllHref="/dashboard/admin/discipline-cases?tab=deviation&status=actioned"
    >
      {windowedCases === 0 ? (
        <p className="text-sm text-gray-400 mt-1">No deviation cases in this window.</p>
      ) : (
        <p className="text-sm text-gray-700 mt-1">
          {actionedWindow} of {windowedCases} cases actioned
          {stillOpen > 0 && <span className="text-gray-500"> · {stillOpen} still open</span>}
        </p>
      )}
    </CardShell>
  )
}
