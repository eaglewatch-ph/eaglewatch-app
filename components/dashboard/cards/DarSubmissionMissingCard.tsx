// components/dashboard/cards/DarSubmissionMissingCard.tsx
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getDarSubmissionMissingData } from '@/lib/dashboard/actions/dar-submission-missing'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

// data.items shape: name = supervisorName, subText = detachment name
type Item = { id: string; name: string; subText?: string }

const csvColumns: ColumnDef<Item>[] = [
  { label: 'Supervisor', field: 'name' },
  { label: 'Detachment', field: 'subText' },
]

export async function DarSubmissionMissingCard() {
  const data = await getDarSubmissionMissingData()

  return (
    <CardShell
      cardKey="dar-submission-missing"
      title="DAR submission missing"
      subtitle="Today · detachments missing DAR · ≥5 = red"
      heroNum={data.heroNum}
      severity={data.severity}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Open DAR overview →"
      asOfMs={data.asOfMs}
      menuSlot={
        <CardExportMenu
          label="DAR submission missing"
          filename={`dar-submission-missing-${getRequestTodayPHT()}.csv`}
          rows={data.items}
          columns={csvColumns}
        />
      }
    >
      <CardItemList items={data.items} emptyMessage={data.emptyMessage ?? 'Empty.'} />
    </CardShell>
  )
}
