// components/dashboard/cards/AwolSummaryCard.tsx
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getAwolSummaryData } from '@/lib/dashboard/actions/awol-summary'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

type Item = { id: string; name: string; subText?: string; rightLabel?: string }

// Only string-key fields — no function fields — to remain serializable across
// the Server→Client boundary when passed to the CardExportMenu client component.
const csvColumns: ColumnDef<Item>[] = [
  { label: 'Guard', field: 'name' },
  { label: 'Stage', field: 'subText' },
]

// Static literal classes — Tailwind purges dynamic interpolations like
// `bg-${tone}-100`, so all class strings must appear verbatim in source.
const CHIP_TONE: Record<string, string> = {
  amber: 'bg-amber-100 text-amber-700',
  yellow: 'bg-yellow-100 text-yellow-700',
  orange: 'bg-orange-100 text-orange-700',
  red: 'bg-red-100 text-red-700',
  slate: 'bg-slate-100 text-slate-700',
  rose: 'bg-rose-100 text-rose-700',
}

function Chip({ label, value, tone = 'slate' }: { label: string; value: number; tone?: string }) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${CHIP_TONE[tone] ?? CHIP_TONE.slate}`}
    >
      {label} <span className="tabular-nums font-semibold">{value}</span>
    </span>
  )
}

export async function AwolSummaryCard() {
  const { card, breakdown } = await getAwolSummaryData()
  const [n1, n2, n3, n4] = breakdown.bySequence

  return (
    <CardShell
      cardKey="awol-cases"
      title="AWOL cases"
      subtitle="Open cases · confirmed / notice (1st–4th) / permanent this month"
      heroSlot={<span className="text-3xl font-bold tabular-nums">{card.heroNum}</span>}
      severity={card.severity}
      viewAllHref={card.viewAllHref}
      viewAllLabel="Open AWOL notices →"
      asOfMs={card.asOfMs}
      menuSlot={
        <CardExportMenu
          label="AWOL cases"
          filename={`awol-cases-${getRequestTodayPHT()}.csv`}
          rows={card.items}
          columns={csvColumns}
        />
      }
    >
      <div className="flex flex-wrap gap-1.5 mb-3">
        {breakdown.awaitingConfirmation > 0 && (
          <Chip label="Awaiting" value={breakdown.awaitingConfirmation} tone="slate" />
        )}
        <Chip label="Confirmed" value={breakdown.confirmed} tone="amber" />
        <Chip label="1st" value={n1} tone="yellow" />
        <Chip label="2nd" value={n2} tone="orange" />
        <Chip label="3rd" value={n3} tone="red" />
        <Chip label="4th" value={n4} tone="red" />
        <Chip label="Permanent (mo)" value={breakdown.permanentThisMonth} tone="slate" />
        {breakdown.onHold > 0 && <Chip label="On hold" value={breakdown.onHold} tone="slate" />}
        {breakdown.needsAttention > 0 && (
          <Chip label="Needs attn" value={breakdown.needsAttention} tone="rose" />
        )}
        {breakdown.repeatOffenders > 0 && (
          <Chip label="Repeat" value={breakdown.repeatOffenders} tone="rose" />
        )}
      </div>
      <CardItemList items={card.items} emptyMessage={card.emptyMessage ?? 'Empty.'} />
    </CardShell>
  )
}
