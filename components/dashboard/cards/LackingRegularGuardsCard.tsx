// components/dashboard/cards/LackingRegularGuardsCard.tsx
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getLackingRegularGuardsData } from '@/lib/dashboard/actions/lacking-regular-guards'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

// data.items shape: name = detachment name, subText = client name, rightLabel = "-N"
type Item = { id: string; name: string; subText?: string; rightLabel?: string }

const csvColumns: ColumnDef<Item>[] = [
  { label: 'Detachment', field: 'name' },
  { label: 'Client', field: 'subText' },
  { label: 'Shortage', field: 'rightLabel' },
]

export async function LackingRegularGuardsCard() {
  const data = await getLackingRegularGuardsData()

  return (
    <CardShell
      cardKey="lacking-regular-guards"
      title="Lacking Regular Guards"
      subtitle="Live today · by pool · top 10 · ≥20 = red"
      heroNum={data.heroNum}
      severity={data.severity}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Open demand chart →"
      asOfMs={data.asOfMs}
      menuSlot={
        <CardExportMenu
          label="Lacking Regular Guards"
          filename={`lacking-regular-guards-${getRequestTodayPHT()}.csv`}
          rows={data.items}
          columns={csvColumns}
        />
      }
      spanCols={2}
    >
      <CardItemList
        items={data.items}
        emptyMessage={data.emptyMessage ?? 'Empty.'}
        maxVisible={10}
      />
    </CardShell>
  )
}
