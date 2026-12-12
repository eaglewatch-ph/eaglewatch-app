// components/dashboard/cards/PendingGuardRequestsCard.tsx
//
// Live-count strategy (post PR #51 hotfix):
//
// An earlier version (PR #49) wrapped CardShell in
// <PendingGuardRequestsRealtime>{(count) => ...}</> — render-prop function
// as children across the Server→Client boundary, which is not serializable
// in RSC and broke production with React #310.
//
// This version uses CardShell's `heroSlot` prop: we pass a CLIENT COMPONENT
// INSTANCE (<PendingGuardRequestsLiveCount initialCount={n} />). JSX with a
// Client Component is serializable; the props (initialCount: number) are
// serializable; the function logic lives entirely inside the client module.
// The Server→Client boundary stays clean.
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getPendingGuardRequestsData } from '@/lib/dashboard/actions/pending-guard-requests'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { PendingGuardRequestsLiveCount } from './PendingGuardRequestsLiveCount'

type Item = { id: string; name: string; subText?: string; rightLabel?: string }

const csvColumns: ColumnDef<Item>[] = [
  { label: 'Guard', field: 'name' },
  { label: 'Details', field: 'subText' },
  { label: 'Status', field: 'rightLabel' },
]

function toNumericCount(value: number | string): number {
  if (typeof value === 'number') return value
  const parsed = parseInt(String(value), 10)
  return Number.isFinite(parsed) ? parsed : 0
}

export async function PendingGuardRequestsCard() {
  const data = await getPendingGuardRequestsData()
  const initialCount = toNumericCount(data.heroNum)

  return (
    <CardShell
      cardKey="pending-guard-requests"
      title="Pending guard requests"
      subtitle="VL · Swap · Consec · Transfer · ≥30 = red"
      heroSlot={<PendingGuardRequestsLiveCount initialCount={initialCount} />}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Open guard requests queue →"
      asOfMs={data.asOfMs}
      menuSlot={
        <CardExportMenu
          label="Pending guard requests"
          filename={`pending-guard-requests-${getRequestTodayPHT()}.csv`}
          rows={data.items}
          columns={csvColumns}
        />
      }
    >
      <CardItemList items={data.items} emptyMessage={data.emptyMessage ?? 'Empty.'} />
    </CardShell>
  )
}
