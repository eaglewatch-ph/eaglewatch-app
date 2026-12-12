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

import Link from 'next/link'
import { TriangleAlert } from 'lucide-react'
import { getDetachmentById } from '@/lib/detachment-search'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { EmptyState } from '@/components/ui/empty-state'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Label } from '@/components/ui/label'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import CalendarTab from '@/components/admin/queue-page/CalendarTab'
import type { CalendarBar, CalendarTabConfig } from '@/components/admin/queue-page/types'
import { CALENDAR_CAP, getCalendarData } from './calendar-data'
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
  /** The list's request-type filter (?type=), applied to the calendar too. */
  type?: string | null
  /** Params the calendar does not use but the tabs keep (?q=, ?per_page=): carried through the scoping form. */
  carry?: Record<string, string>
}

type BarWithKind = CalendarBar & { kind: string }

export default async function CalendarBranch({ detachmentId, daysAhead, type = null, carry = {} }: Props) {
  const [data, detRow] = await Promise.all([
    getCalendarData(detachmentId, daysAhead, type),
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
      toneClass: TYPE_TONE[b.request_type] ?? 'bg-muted-foreground',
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

  const scopeParams = new URLSearchParams({ tab: 'calendar', ...carry })
  if (type) scopeParams.set('type', type)
  const allTypesParams = new URLSearchParams({ tab: 'calendar', ...carry })
  if (detachmentId) allTypesParams.set('det', detachmentId)
  if (daysAhead !== 30) allTypesParams.set('days', String(daysAhead))

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Approved leave + transfers over the next {daysAhead} days. Pending
        requests are not shown — review them on the Queue tab.
      </p>

      {type && (
        <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
          <span>Showing {TYPE_LABEL[type] ?? type} only.</span>
          <Button variant="outline" asChild className={TAP_MD}>
            <Link href={`?${allTypesParams.toString()}`} className={TAP_MD}>Show all types</Link>
          </Button>
        </div>
      )}

      {/* Calendar-only scoping form. Native GET so the URL stays shareable.
          tab=calendar (and the filters the tabs keep) are preserved via hidden inputs. */}
      <form key={`${detachmentId ?? ''}:${daysAhead}`} method="get" className="flex flex-wrap items-end gap-3">
        {[...scopeParams.entries()].map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
        <div className="min-w-[240px] space-y-1">
          <Label className="text-xs uppercase tracking-wide font-bold text-muted-foreground">
            Detachment
          </Label>
          <DetachmentPicker
            name="det"
            defaultValue={detachmentId ?? ''}
            defaultLabel={detLabel}
            defaultSubLabel={detSubLabel}
            placeholder="All detachments"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="calendar-horizon" className="text-xs uppercase tracking-wide font-bold text-muted-foreground">
            Horizon
          </Label>
          <select
            id="calendar-horizon"
            name="days"
            defaultValue={String(daysAhead)}
            className={cn(TAP_SELECT_MD, 'rounded border border-input bg-background px-2 text-base md:text-sm')}
          >
            <option value="7">7 days</option>
            <option value="14">14 days</option>
            <option value="30">30 days</option>
            <option value="60">60 days</option>
          </select>
        </div>
        <Button type="submit" className={TAP_MD}>Apply</Button>
        {(detachmentId || daysAhead !== 30) && (
          <Button variant="outline" asChild className={TAP_MD}>
            <Link href={`/dashboard/admin/deployment/guard-request?${scopeParams.toString()}`} className={TAP_MD}>Clear</Link>
          </Button>
        )}
      </form>

      {data.truncated && (
        <Alert role="status" className="flex items-center gap-3 border-warning-border bg-warning-surface text-warning-fg-strong">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription className="min-w-0 flex-1 break-words text-warning-fg-strong">
            Showing the first {CALENDAR_CAP} approved requests (earliest start dates). Pick a detachment or a shorter horizon to see the rest.
          </AlertDescription>
        </Alert>
      )}

      <div className="text-xs text-muted-foreground">
        {data.rows.length} guard{data.rows.length === 1 ? '' : 's'} · {totalBars} bar{totalBars === 1 ? '' : 's'}
      </div>

      {/* Mobile hint — grid scrolls horizontally on small screens. */}
      <p className="md:hidden text-xs text-muted-foreground italic">
        Tip: scroll horizontally to see the full {daysAhead}-day window.
      </p>

      {data.rows.length === 0 ? (
        <Panel>
          <EmptyState kind="nothing-yet" message={`No approved leave or transfers in this ${daysAhead}-day horizon.`} />
        </Panel>
      ) : (
        <CalendarTab config={config} chips={chips} />
      )}
    </div>
  )
}
