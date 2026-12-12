import { CardShell } from '@/components/dashboard/CardShell'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'
import { DoAwaitingIasPill } from './DoAwaitingIasPill'

export default async function AwaitingIasCard({ ctx }: { ctx: RoleHomeContext }) {
  const n = ctx.do?.awaitingIas ?? 0

  return (
    <CardShell
      cardKey="do-awaiting-ias"
      title="Awaiting IAS filing"
      subtitle="flagged deviations, no IAS yet"
      heroNum={n}
      severity={n > 0 ? 'warn' : 'ok'}
      viewAllHref="/dashboard/admin/discipline-cases?tab=deviation&status=for_ias_filing"
    >
      <DoAwaitingIasPill />
      {n === 0 ? (
        <p className="text-sm text-gray-400 py-1">Nothing waiting to be filed.</p>
      ) : (
        <p className="text-sm text-gray-700 py-1">
          {n} flagged deviation{n === 1 ? '' : 's'} waiting for IAS to be filed.
        </p>
      )}
    </CardShell>
  )
}
