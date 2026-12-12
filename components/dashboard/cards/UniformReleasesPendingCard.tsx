// components/dashboard/cards/UniformReleasesPendingCard.tsx
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getUniformReleasesPendingData } from '@/lib/dashboard/actions/uniform-releases-pending'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

// data.items shape: name = "full_name #guard_code", subText = status label, rightLabel = "Nd"
type Item = { id: string; name: string; subText?: string; rightLabel?: string }

const csvColumns: ColumnDef<Item>[] = [
  { label: 'Guard', field: 'name' },
  { label: 'Status', field: 'subText' },
  { label: 'Days Since Hire', field: 'rightLabel' },
]

export async function UniformReleasesPendingCard() {
  const data = await getUniformReleasesPendingData()

  return (
    <CardShell
      cardKey="uniform-releases-pending"
      title="Uniform releases pending"
      subtitle="New hires awaiting issuance · ≥10 = red"
      heroNum={data.heroNum}
      severity={data.severity}
      spanCols={4}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Open all employees →"
      asOfMs={data.asOfMs}
      menuSlot={
        <CardExportMenu
          label="Uniform releases pending"
          filename={`uniform-releases-pending-${getRequestTodayPHT()}.csv`}
          rows={data.items}
          columns={csvColumns}
        />
      }
    >
      <CardItemList items={data.items} emptyMessage={data.emptyMessage ?? 'Empty.'} />
    </CardShell>
  )
}
