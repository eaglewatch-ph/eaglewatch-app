import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { CardItemList } from '@/components/dashboard/CardItemList'
import { getSaInspectionStaleness } from '@/lib/dashboard/role-home/fetchers/sa/inspection-staleness'
import { clientBucket } from '@/lib/dashboard/role-home/fetchers/sa/scope'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

/**
 * Inspection staleness card: shows stores not inspected in 7+ days.
 * Entity universe is ctx.sa.stores filtered to the selected client (or all
 * stores when clientFilter === 'all'). Works for 'Other' too — it calls the
 * inspection-staleness reader directly (not the per-client loaders).
 */
export default async function InspectionStalenessCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const clientFilter = ctx.sa?.clientFilter ?? 'all'
  const allStores = ctx.sa?.stores ?? []

  // Filter stores to the selected client bucket (or keep all when 'all')
  const entities =
    clientFilter === 'all'
      ? allStores
      : allStores.filter((s) => clientBucket(s.clientName) === clientFilter)

  const { stale, total } = await getSaInspectionStaleness(supabase, entities, { thresholdDays: 7 })

  const severity = total > 0 ? 'warn' : 'ok'
  const items = stale.map((s) => ({
    id: s.id,
    name: s.name,
    subText: s.daysSince === null ? 'Never inspected' : `${s.daysSince} day${s.daysSince === 1 ? '' : 's'} ago`,
  }))

  return (
    <CardShell
      cardKey="sa-inspection-staleness"
      title="Inspection rounds"
      subtitle="stores not inspected in 7+ days"
      heroNum={total}
      severity={severity}
    >
      {total === 0 ? (
        <p className="text-sm text-gray-400 py-1">All stores inspected recently.</p>
      ) : (
        <CardItemList items={items} emptyMessage="All stores inspected recently." maxVisible={5} />
      )}
    </CardShell>
  )
}
