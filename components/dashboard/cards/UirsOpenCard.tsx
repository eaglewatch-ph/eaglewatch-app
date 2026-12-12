// components/dashboard/cards/UirsOpenCard.tsx
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getUirsOpenData } from '@/lib/dashboard/actions/uirs-open'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

// data.items shape: name = guard name | uir_ref, subText = "type · Nd ago [· awaiting revision]", rightLabel = "rev" | "new"
type Item = { id: string; name: string; subText?: string; rightLabel?: string }

const csvColumns: ColumnDef<Item>[] = [
  { label: 'Guard', field: 'name' },
  { label: 'Incident Type · Age', field: 'subText' },
  { label: 'Status', field: 'rightLabel' },
]

export async function UirsOpenCard() {
  const data = await getUirsOpenData()

  return (
    <CardShell
      cardKey="uirs-open"
      title="UIRs open"
      subtitle="Awaiting Security Assistant review · ≥10 = red"
      heroNum={data.heroNum}
      severity={data.severity}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Open UIR queue →"
      asOfMs={data.asOfMs}
      menuSlot={
        <CardExportMenu
          label="UIRs open"
          filename={`uirs-open-${getRequestTodayPHT()}.csv`}
          rows={data.items}
          columns={csvColumns}
        />
      }
    >
      <CardItemList items={data.items} emptyMessage={data.emptyMessage ?? 'Empty.'} />
    </CardShell>
  )
}
