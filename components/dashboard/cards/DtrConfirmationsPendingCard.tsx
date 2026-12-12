// components/dashboard/cards/DtrConfirmationsPendingCard.tsx
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getDtrConfirmationsPendingData } from '@/lib/dashboard/actions/dtr-confirmations-pending'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

// data.items shape: name = detachment name, subText = accountable supervisor
// (or "No supervisor assigned"), rightLabel = "N cells"
type Item = { id: string; name: string; subText?: string; rightLabel?: string }

const csvColumns: ColumnDef<Item>[] = [
  { label: 'Detachment', field: 'name' },
  { label: 'Accountable', field: 'subText' },
  { label: 'Cells Pending', field: 'rightLabel' },
]

export async function DtrConfirmationsPendingCard() {
  const data = await getDtrConfirmationsPendingData()

  return (
    <CardShell
      cardKey="dtr-confirmations-pending"
      title="DTR confirmations pending"
      subtitle="Detachments not yet confirmed · blocks payroll close · ≥25 = red"
      heroNum={data.heroNum}
      severity={data.severity}
      viewAllHref={data.viewAllHref}
      viewAllLabel="View pending sites →"
      asOfMs={data.asOfMs}
      menuSlot={
        <CardExportMenu
          label="DTR confirmations pending"
          filename={`dtr-confirmations-pending-${getRequestTodayPHT()}.csv`}
          rows={data.items}
          columns={csvColumns}
        />
      }
    >
      <CardItemList items={data.items} emptyMessage={data.emptyMessage ?? 'Empty.'} />
    </CardShell>
  )
}
