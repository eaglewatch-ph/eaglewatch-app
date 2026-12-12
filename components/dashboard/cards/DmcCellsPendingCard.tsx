// components/dashboard/cards/DmcCellsPendingCard.tsx
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getDmcCellsPendingData } from '@/lib/dashboard/actions/dmc-cells-pending'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

// data.items shape: name = detachment name, subText = "SA: <name> · N cells" | "N pending cells", rightLabel = count
type Item = { id: string; name: string; subText?: string; rightLabel?: string }

const csvColumns: ColumnDef<Item>[] = [
  { label: 'Detachment', field: 'name' },
  { label: 'SA · Pending Cells', field: 'subText' },
  { label: 'Cell Count', field: 'rightLabel' },
]

export async function DmcCellsPendingCard() {
  const data = await getDmcCellsPendingData()

  return (
    <CardShell
      cardKey="dmc-cells-pending"
      title="DMC cells pending SA confirmation"
      subtitle="Blocks SA payroll close · ≥10 = red"
      heroNum={data.heroNum}
      severity={data.severity}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Open DMC overview →"
      asOfMs={data.asOfMs}
      menuSlot={
        <CardExportMenu
          label="DMC cells pending SA confirmation"
          filename={`dmc-cells-pending-${getRequestTodayPHT()}.csv`}
          rows={data.items}
          columns={csvColumns}
        />
      }
    >
      <CardItemList items={data.items} emptyMessage={data.emptyMessage ?? 'Empty.'} />
    </CardShell>
  )
}
