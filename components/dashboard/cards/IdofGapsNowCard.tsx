// components/dashboard/cards/IdofGapsNowCard.tsx
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getIdofGapsNowData } from '@/lib/dashboard/actions/idof-gaps-now'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

// data.items shape: name = detachment name, subText = "Required N", rightLabel = "-N"
type Item = { id: string; name: string; subText?: string; rightLabel?: string }

const csvColumns: ColumnDef<Item>[] = [
  { label: 'Detachment', field: 'name' },
  { label: 'Authorized', field: 'subText' },
  { label: 'Gap', field: 'rightLabel' },
]

export async function IdofGapsNowCard() {
  const data = await getIdofGapsNowData()

  return (
    <CardShell
      cardKey="idof-gaps-now"
      title="IDOF gaps right now"
      subtitle="Live today · by pool · ≥5 pools = red"
      heroNum={data.heroNum}
      severity={data.severity}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Open demand chart →"
      asOfMs={data.asOfMs}
      menuSlot={
        <CardExportMenu
          label="IDOF gaps right now"
          filename={`idof-gaps-now-${getRequestTodayPHT()}.csv`}
          rows={data.items}
          columns={csvColumns}
        />
      }
    >
      <CardItemList items={data.items} emptyMessage={data.emptyMessage ?? 'Empty.'} />
    </CardShell>
  )
}
