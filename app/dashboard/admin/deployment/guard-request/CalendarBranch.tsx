// app/dashboard/admin/deployment/guard-request/CalendarBranch.tsx
//
// Server component rendered when the page receives ?tab=calendar.
// Owns the scoping form (detachment + horizon), the legend, the mobile
// scroll hint, and the shared CalendarTab+CalendarGrid render. The
// per-guard bars are bucketed by `getCalendarData` and mapped to the
// shell's axis-agnostic CalendarTabConfig shape.
//
// Restored in Task 4.8 (feature/guard-requests-polish) after the Batch 4
// rewrite dropped the standalone CalendarTab. Replaces the placeholder
// added by Task 4.7 with the real interactive grid.

import { getDetachmentById } from '@/lib/detachment-search'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import CalendarTab from '@/components/admin/queue-page/CalendarTab'
import type { CalendarBar, CalendarTabConfig } from '@/components/admin/queue-page/types'
import { getCalendarData } from './calendar-data'
import { REQUEST_TYPE_LABEL } from '@/lib/guard-requests/types'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const TYPE_TONE: Record<string, string> = {
  vacation_leave:       'bg-blue-500',
  swap_day_off:         'bg-orange-400',
  consecutive_day_off:  'bg-amber-400',
  transfer:             'bg-purple-500',
}

// Calendar-bar chips are width-constrained: Swap/Consec keep deliberately
// short labels here (do NOT swap for the canonical long forms).
const TYPE_LABEL: Record<string, string> = {
  ...REQUEST_TYPE_LABEL,
  swap_day_off:        'Swap-DO',
  consecutive_day_off: 'Consec-DO',
}

type Props = {
  detachmentId: string | null
  daysAhead: number
}

type BarWithKind = CalendarBar & { kind: string }

export default async function CalendarBranch({ detachmentId, daysAhead }: Props) {
  const [data, detRow] = await Promise.all([
    getCalendarData(detachmentId, daysAhead),
    detachmentId ? getDetachmentById(detachmentId) : Promise.resolve(null),
  ])

  const detLabel = detRow?.name ?? ''
  const detSubLabel = detRow
    ? [detRow.city, detRow.area].filter(Boolean).join(' · ') || detRow.client_name || ''
    : ''

  // Build the axis-agnostic config the shell consumes
  const rows = data.rows.map((r) => ({
    id: r.guard_id,
    label: r.guard_name,
    sublabel: r.detachment_name ?? undefined,
    href: r.detachment_id
      ? `/dashboard/admin/master-lists/stores/${r.detachment_id}`
      : undefined,
  }))

  const bars: BarWithKind[] = data.rows.flatMap((r) =>
    r.bars.map((b) => ({
      rowId: r.guard_id,
      startIso: b.start_date,
      // Transfer rows have null end_date — render as single-day point bar.
      endIso: b.end_date ?? b.start_date,
      label: `${TYPE_LABEL[b.request_type] ?? b.request_type}${b.reason ? ` — ${b.reason}` : ''}`,
      toneClass: TYPE_TONE[b.request_type] ?? 'bg-gray-400',
      kind: b.request_type,
      priority: b.request_type === 'transfer' ? 1 : 0, // transfer wins overlap
    })),
  )

  const config: Omit<CalendarTabConfig, 'bars'> & { bars: BarWithKind[] } = {
    rowAxis: 'guards',
    rows,
    days: data.days,
    bars,
    todayIso: data.todayIso,
  }

  // Counts per type for the legend chips
  const counts = {
    vacation_leave: 0,
    swap_day_off: 0,
    consecutive_day_off: 0,
    transfer: 0,
  } as Record<string, number>
  for (const r of data.rows) for (const b of r.bars) counts[b.request_type]++
  const totalBars = Object.values(counts).reduce((a, b) => a + b, 0)

  const chips = [
    { id: 'vacation_leave',      label: `Vacation Leave (${counts.vacation_leave})`,    toneClass: TYPE_TONE.vacation_leave },
    { id: 'swap_day_off',        label: `Swap-DO (${counts.swap_day_off})`,             toneClass: TYPE_TONE.swap_day_off },
    { id: 'consecutive_day_off', label: `Consec-DO (${counts.consecutive_day_off})`,    toneClass: TYPE_TONE.consecutive_day_off },
    { id: 'transfer',            label: `Transfer (${counts.transfer})`,                toneClass: TYPE_TONE.transfer },
  ]

  return (
    <div className="mt-2">
      <p className="text-sm text-gray-600 mb-4">
        Approved leave + transfers over the next {daysAhead} days. Pending
        requests are not shown — review them on the Queue tab.
      </p>

      {/* Calendar-only scoping form. Native GET so the URL stays shareable.
          tab=calendar is preserved via the hidden input. */}
      <form method="get" className="flex flex-wrap items-end gap-3 mb-4">
        <input type="hidden" name="tab" value="calendar" />
        <div className="min-w-[240px]">
          <label className="block text-[11px] uppercase tracking-wide font-bold text-gray-600 mb-1">
            Detachment
          </label>
          <DetachmentPicker
            name="det"
            defaultValue={detachmentId ?? ''}
            defaultLabel={detLabel}
            defaultSubLabel={detSubLabel}
            placeholder="All detachments"
          />
        </div>
        <div>
          <label htmlFor="calendar-horizon" className="block text-[11px] uppercase tracking-wide font-bold text-gray-600 mb-1">
            Horizon
          </label>
          <select
            id="calendar-horizon"
            name="days"
            defaultValue={String(daysAhead)}
            className={cn(TAP_SELECT_MD, 'rounded border-gray-300 text-base md:text-sm')}
          >
            <option value="7">7 days</option>
            <option value="14">14 days</option>
            <option value="30">30 days</option>
            <option value="60">60 days</option>
          </select>
        </div>
        <button
          type="submit"
          className={cn(TAP_MD, 'rounded bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700')}
        >
          Apply
        </button>
        {(detachmentId || daysAhead !== 30) && (
          <a
            href="/dashboard/admin/deployment/guard-request?tab=calendar"
            className={cn(TAP_MD, 'inline-flex items-center md:inline rounded border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50')}
          >
            Clear
          </a>
        )}
      </form>

      <div className="mb-2 text-xs text-gray-500">
        {data.rows.length} guard{data.rows.length === 1 ? '' : 's'} · {totalBars} bar{totalBars === 1 ? '' : 's'}
      </div>

      {/* Mobile hint — grid scrolls horizontally on small screens. */}
      <p className="md:hidden mb-2 text-[11px] text-gray-500 italic">
        Tip: scroll horizontally to see the full {daysAhead}-day window.
      </p>

      {data.rows.length === 0 ? (
        <div className="rounded-lg border border-gray-200 bg-white px-6 py-8 text-center text-sm text-gray-500">
          No approved leave or transfers in this {daysAhead}-day horizon.
        </div>
      ) : (
        <CalendarTab config={config} chips={chips} />
      )}
    </div>
  )
}
