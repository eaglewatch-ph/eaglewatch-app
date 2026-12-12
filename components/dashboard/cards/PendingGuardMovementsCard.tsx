// components/dashboard/cards/PendingGuardMovementsCard.tsx
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getPendingGuardMovementsData } from '@/lib/dashboard/actions/pending-guard-movements'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

type Item = { id: string; name: string; subText?: string }

const csvColumns: ColumnDef<Item>[] = [
  { label: 'Guard', field: 'name' },
  { label: 'Movement Type · Age', field: 'subText' },
]

export async function PendingGuardMovementsCard() {
  const data = await getPendingGuardMovementsData()

  return (
    <CardShell
      cardKey="pending-guard-movements"
      title="Pending guard movements"
      subtitle="Awaiting admin acknowledgement · ≥10 = red"
      heroNum={data.heroNum}
      severity={data.severity}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Open movement queue →"
      asOfMs={data.asOfMs}
      menuSlot={
        <CardExportMenu
          label="Pending guard movements"
          filename={`pending-guard-movements-${getRequestTodayPHT()}.csv`}
          rows={data.items}
          columns={csvColumns}
        />
      }
    >
      <CardItemList items={data.items} emptyMessage={data.emptyMessage ?? 'Empty.'} />
    </CardShell>
  )
}
