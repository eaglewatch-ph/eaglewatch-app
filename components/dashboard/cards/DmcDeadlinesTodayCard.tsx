// components/dashboard/cards/DmcDeadlinesTodayCard.tsx
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getDmcDeadlinesTodayData } from '@/lib/dashboard/actions/dmc-deadlines-today'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

// data.items shape: name = detachment name, subText = "SA: <name>" | "No SA assigned"
type Item = { id: string; name: string; subText?: string }

const csvColumns: ColumnDef<Item>[] = [
  { label: 'Detachment', field: 'name' },
  { label: 'Assigned SA', field: 'subText' },
]

export async function DmcDeadlinesTodayCard() {
  const data = await getDmcDeadlinesTodayData()

  return (
    <CardShell
      cardKey="dmc-deadlines-today"
      title="DMC deadlines today"
      subtitle="Today · detachments with no DMC filed yet · ≥5 = red"
      heroNum={data.heroNum}
      severity={data.severity}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Open DMC overview →"
      asOfMs={data.asOfMs}
      menuSlot={
        <CardExportMenu
          label="DMC deadlines today"
          filename={`dmc-deadlines-today-${getRequestTodayPHT()}.csv`}
          rows={data.items}
          columns={csvColumns}
        />
      }
    >
      <CardItemList items={data.items} emptyMessage={data.emptyMessage ?? 'Empty.'} />
    </CardShell>
  )
}
