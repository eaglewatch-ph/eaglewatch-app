// components/dashboard/cards/Beyond12HourBreachesCard.tsx
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getBeyond12HourBreachesData } from '@/lib/dashboard/actions/beyond-12-hour-breaches'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

// data.items shape: name = guard full_name, subText = detachment name, rightLabel = hours string
type Item = { id: string; name: string; subText?: string; rightLabel?: string }

const csvColumns: ColumnDef<Item>[] = [
  { label: 'Guard', field: 'name' },
  { label: 'Detachment', field: 'subText' },
  { label: 'Hours', field: 'rightLabel' },
]

export async function Beyond12HourBreachesCard() {
  const data = await getBeyond12HourBreachesData()

  return (
    <CardShell
      cardKey="beyond-12-hour-breaches"
      title="Beyond-12-hour breaches"
      subtitle="Today · shifts >12h logged · ≥5 = red"
      heroNum={data.heroNum}
      severity={data.severity}
      spanCols={4}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Open beyond-12-hr report →"
      asOfMs={data.asOfMs}
      menuSlot={
        <CardExportMenu
          label="Beyond-12-hour breaches"
          filename={`beyond-12-hour-breaches-${getRequestTodayPHT()}.csv`}
          rows={data.items}
          columns={csvColumns}
        />
      }
    >
      <CardItemList items={data.items} emptyMessage={data.emptyMessage ?? 'Empty.'} />
    </CardShell>
  )
}
