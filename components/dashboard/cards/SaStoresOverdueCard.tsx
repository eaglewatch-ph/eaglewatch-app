// components/dashboard/cards/SaStoresOverdueCard.tsx
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getSaStoresOverdueData } from '@/lib/dashboard/actions/sa-stores-overdue'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

// data.items shape: name = detachment name, subText = "Client · last: <date>", rightLabel = "+Nd"
type Item = { id: string; name: string; subText?: string; rightLabel?: string }

const csvColumns: ColumnDef<Item>[] = [
  { label: 'Detachment', field: 'name' },
  { label: 'Client · Last Inspection', field: 'subText' },
  { label: 'Days Overdue', field: 'rightLabel' },
]

export async function SaStoresOverdueCard() {
  const data = await getSaStoresOverdueData()

  return (
    <CardShell
      cardKey="sa-stores-overdue"
      title="SA Stores Overdue"
      subtitle="14-day cadence per spec · past due · ≥5 = red"
      heroNum={data.heroNum}
      severity={data.severity}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Open inspection dashboard →"
      asOfMs={data.asOfMs}
      menuSlot={
        <CardExportMenu
          label="SA Stores Overdue"
          filename={`sa-stores-overdue-${getRequestTodayPHT()}.csv`}
          rows={data.items}
          columns={csvColumns}
        />
      }
    >
      <CardItemList items={data.items} emptyMessage={data.emptyMessage ?? 'Empty.'} />
    </CardShell>
  )
}
