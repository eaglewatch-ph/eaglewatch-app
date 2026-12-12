// components/dashboard/cards/OutGuardsCard.tsx
// "Who is out today / when do they return" — Deployment-section awareness
// card. Mirrors the Out-Guards tracker's five buckets (chip row, deep-linked
// to the tracker's section anchors) + a return-date timeline + the six
// soonest-returning guards. Deferred item from the movement-calendar spec.
import Link from 'next/link'
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getOutGuardsCardData, type OutGuardExportRow } from '@/lib/dashboard/actions/out-guards'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const TRACKER = '/dashboard/admin/deployment/guard-movement/tracker'
const CALENDAR = '/dashboard/admin/deployment/guard-movement/calendar'

// Only string-key fields — no function fields — to remain serializable across
// the Server→Client boundary when passed to the CardExportMenu client component.
const csvColumns: ColumnDef<OutGuardExportRow>[] = [
  { label: 'Guard', field: 'guard_name' },
  { label: 'Code', field: 'guard_code' },
  { label: 'Detachment', field: 'detachment' },
  { label: 'Status', field: 'status_label' },
  { label: 'Out since', field: 'out_since' },
  { label: 'Expected return', field: 'expected_return' },
  { label: 'Bucket', field: 'bucket' },
  { label: 'Days', field: 'days' },
]

// Static literal classes — Tailwind purges dynamic interpolations like
// `bg-${tone}-100`, so all class strings must appear verbatim in source.
const CHIP_TONE = {
  green:  'bg-green-100 text-green-800',
  amber:  'bg-amber-100 text-amber-800',
  orange: 'bg-orange-100 text-orange-800',
  violet: 'bg-violet-100 text-violet-800',
  red:    'bg-red-100 text-red-800',
}

// Mirrors the tracker's group chips: label + tone + ?group= link. A 0-count
// chip renders muted and unlinked (same rule as the tracker's StatCard).
function BucketChip({ label, value, tone, anchor }: { label: string; value: number; tone: keyof typeof CHIP_TONE; anchor: string }) {
  const cls = value > 0 ? CHIP_TONE[tone] : 'bg-gray-50 text-gray-400'
  const inner = (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${cls}`}>
      {label} <span className="tabular-nums font-semibold">{value}</span>
    </span>
  )
  if (value === 0) return inner
  return (
    <a
      href={`${TRACKER}${anchor}`}
      className={cn(
        'inline-flex items-center md:inline rounded-full hover:opacity-80 transition-opacity focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400',
        TAP_MD,
      )}
      aria-label={`${label}: ${value} — open tracker group`}
    >
      {inner}
    </a>
  )
}

export async function OutGuardsCard() {
  const { card, chips, timeline, exportRows } = await getOutGuardsCardData()

  return (
    <CardShell
      cardKey="out-guards-today"
      title="Out guards — who's out & returns"
      subtitle="Currently out · return timeline · ≥5 overdue = red"
      heroNum={card.heroNum}
      severity={card.severity}
      viewAllHref={card.viewAllHref}
      viewAllLabel="Open tracker →"
      asOfMs={card.asOfMs}
      menuSlot={
        <CardExportMenu
          label="Out guards — who's out & returns"
          filename={`out-guards-${getRequestTodayPHT()}.csv`}
          rows={exportRows}
          columns={csvColumns}
        />
      }
    >
      {/* Tracker-mirror bucket chips (each deep-links to its tracker section) */}
      <div className="flex flex-wrap gap-1.5 mb-2">
        <BucketChip label="Returning Today" value={chips.returningToday} tone="green"  anchor="?group=returning-today" />
        <BucketChip label="On Leave"        value={chips.onLeave}        tone="amber"  anchor="?group=on-leave" />
        <BucketChip label="Needs action"    value={chips.overdue}        tone="orange" anchor="?group=needs-action" />
        <BucketChip label="Notice Sent"     value={chips.noticeSent}     tone="violet" anchor="?group=notice-sent" />
        <BucketChip label="Discipline"      value={chips.discipline}     tone="red"    anchor="?group=discipline" />
      </div>

      {/* Return-date timeline (from expected_return) */}
      <p className="text-[11px] text-gray-600 mb-2">
        Returns: <span className="font-semibold tabular-nums text-red-700">{timeline.overdue}</span> overdue
        {' · '}<span className="font-semibold tabular-nums">{timeline.today}</span> today
        {' · '}<span className="font-semibold tabular-nums">{timeline.tomorrow}</span> tomorrow
        {' · '}<span className="font-semibold tabular-nums">{timeline.thisWeek}</span> this week
        {' · '}<span className="font-semibold tabular-nums">{timeline.later}</span> later
        {' · '}<span className="font-semibold tabular-nums">{timeline.noDate}</span> no date
      </p>

      {/* Six soonest-returning guards */}
      <CardItemList items={card.items} maxVisible={6} emptyMessage={card.emptyMessage ?? 'No guards are out.'} />

      <Link
        href={CALENDAR}
        className={cn(
          'text-xs font-medium text-blue-600 hover:text-blue-700 mt-2 mr-3 inline-flex items-center md:inline-block',
          TAP_MD,
        )}
      >
        Calendar →
      </Link>
    </CardShell>
  )
}
