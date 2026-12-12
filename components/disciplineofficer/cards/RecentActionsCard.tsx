import { CardShell } from '@/components/dashboard/CardShell'
import { getRecentActionsCount } from '@/lib/dashboard/role-home/fetchers/discipline-officer/recent-actions'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function RecentActionsCard({ ctx: _ctx }: { ctx: RoleHomeContext }) {
  const n = await getRecentActionsCount(7)

  return (
    <CardShell
      cardKey="do-recent-actions"
      title="Actions recorded"
      subtitle="DO actions, last 7 days"
      heroNum={n}
      severity="ok"
      viewAllHref="/dashboard/admin/discipline-cases?tab=deviation&status=actioned"
    >
      {n === 0 ? (
        <p className="text-sm text-gray-400 py-1">No actions recorded this week.</p>
      ) : (
        <p className="text-sm text-gray-700 py-1">
          {n} IAS actioned in the last 7 days.
        </p>
      )}
    </CardShell>
  )
}
