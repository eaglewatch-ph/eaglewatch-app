// components/dashboard/cards/SasDoOverdueCard.tsx
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getSasDoOverdueData } from '@/lib/dashboard/actions/sas-do-overdue'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

// data.items shape: name = SA name, subText = "last DO <date>", rightLabel = "Nd"
type Item = { id: string; name: string; subText?: string; rightLabel?: string }

const csvColumns: ColumnDef<Item>[] = [
  { label: 'SA Name', field: 'name' },
  { label: 'Last DO', field: 'subText' },
  { label: 'Days Overdue', field: 'rightLabel' },
]

export async function SasDoOverdueCard() {
  const data = await getSasDoOverdueData()

  return (
    <CardShell
      cardKey="sas-do-overdue"
      title="SAs DO Overdue"
      subtitle="7d since last day-off filing · past due · ≥3 = red"
      heroNum={data.heroNum}
      severity={data.severity}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Open SA sound-off →"
      asOfMs={data.asOfMs}
      menuSlot={
        <CardExportMenu
          label="SAs DO Overdue"
          filename={`sas-do-overdue-${getRequestTodayPHT()}.csv`}
          rows={data.items}
          columns={csvColumns}
        />
      }
    >
      <CardItemList items={data.items} emptyMessage={data.emptyMessage ?? 'Empty.'} />
    </CardShell>
  )
}
