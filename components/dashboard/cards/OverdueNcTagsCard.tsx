// components/dashboard/cards/OverdueNcTagsCard.tsx
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getOverdueNcTagsData } from '@/lib/dashboard/actions/overdue-nc-tags'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

// data.items shape: name = "guard_name #guard_code", subText = tag label, rightLabel = "Nd"
type Item = { id: string; name: string; subText?: string; rightLabel?: string }

const csvColumns: ColumnDef<Item>[] = [
  { label: 'Guard', field: 'name' },
  { label: 'Tag Label', field: 'subText' },
  { label: 'Days Overdue', field: 'rightLabel' },
]

export async function OverdueNcTagsCard() {
  const data = await getOverdueNcTagsData()

  return (
    <CardShell
      cardKey="overdue-nc-tags"
      title="Overdue NC tags"
      subtitle="Past target date · ≥10 = red"
      heroNum={data.heroNum}
      severity={data.severity}
      spanCols={4}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Open NC tags queue →"
      asOfMs={data.asOfMs}
      menuSlot={
        <CardExportMenu
          label="Overdue NC tags"
          filename={`overdue-nc-tags-${getRequestTodayPHT()}.csv`}
          rows={data.items}
          columns={csvColumns}
        />
      }
    >
      <CardItemList items={data.items} emptyMessage={data.emptyMessage ?? 'Empty.'} />
    </CardShell>
  )
}
