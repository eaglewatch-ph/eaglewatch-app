'use client'
// components/admin/deployment-stats/StatsFilterBar.tsx
// The Deployment Statistics page's one filter row: date-range preset / custom
// picker + granularity. Below md the controls fold behind one summary button
// (U10). Every write goes through useUrlParams().writeParams —
// never a raw router.push (see lib/use-url-params.ts for why: sibling
// controls used inside one round-trip clobber each other otherwise).
import { useId, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { useUrlParams } from '@/lib/use-url-params'
import { SegmentedControl } from './SegmentedControl'
import { rangeSummaryLabel, type ResolvedRange, type RangePreset } from '@/lib/deployment-stats/range'
import type { Granularity } from '@/lib/deployment-stats/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Input } from '@/components/ui/input'

const PRESETS: Array<{ key: RangePreset; label: string }> = [
  { key: 'month', label: 'This month' },
  { key: '30d', label: '30d' },
  { key: '90d', label: '90d' },
  { key: 'ytd', label: 'YTD' },
]

const GRANULARITIES: Array<{ key: Granularity; label: string }> = [
  { key: 'day', label: 'Day' },
  { key: 'week', label: 'Week' },
  { key: 'month', label: 'Month' },
]

export function StatsFilterBar({ range }: { range: ResolvedRange }) {
  const { writeParams } = useUrlParams()
  // U10: open/closed is component state only. Next keeps client state across a search-param navigation
  // (same segment path), so picking a control while open keeps the panel open.
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const rangeLabelId = useId()
  const groupByLabelId = useId()

  const setPreset = (preset: RangePreset) => {
    writeParams((sp) => {
      sp.delete('from')
      sp.delete('to')
      // '30d' is the default — dropping the param keeps the URL clean.
      if (preset === '30d') sp.delete('range')
      else sp.set('range', preset)
    })
  }

  const setCustomFrom = (nextFrom: string) => {
    if (!nextFrom) return
    writeParams((sp) => {
      sp.set('range', 'custom')
      sp.set('from', nextFrom)
      // Clamp rather than let the pair invert — an inverted from>to would
      // otherwise round-trip to the server, which falls back to 30d and
      // blanks both inputs with no explanation.
      sp.set('to', nextFrom > range.to ? nextFrom : range.to)
    })
  }

  const setCustomTo = (nextTo: string) => {
    if (!nextTo) return
    writeParams((sp) => {
      sp.set('range', 'custom')
      sp.set('from', nextTo < range.from ? nextTo : range.from)
      sp.set('to', nextTo)
    })
  }

  const setGranularity = (g: Granularity) => {
    writeParams((sp) => {
      // The default is span-based (day/week/month by range width), so the
      // param can only be dropped when the pick MATCHES that default —
      // dropping 'day' on a YTD range would silently resolve back to month.
      if (g === range.defaultGranularity) sp.delete('g')
      else sp.set('g', g)
    })
  }

  const summary = rangeSummaryLabel(range)
  const oneDay = range.from === range.to

  return (
    <div className="py-3">
      {/* U10: below md the controls sit behind this one button (component state only — no storage, no URL
          param). The collapse is CSS (`hidden md:flex` on the panel, `md:hidden` here) rather than a
          useIsMobile() gate: that hook starts false, so a phone would paint the full bar first and jump. */}
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
        className={cn(
          'flex w-full items-center justify-between gap-2 rounded-md border border-input bg-background px-3 text-left text-sm font-medium text-foreground md:hidden',
          TAP_MD,
        )}
      >
        <span>{summary}</span>
        <ChevronDown
          aria-hidden="true"
          className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')}
        />
      </button>

      <div
        id={panelId}
        className={cn(
          'flex-col items-start gap-3 pt-3 md:flex-row md:flex-wrap md:items-center md:gap-x-4 md:gap-y-2 md:pt-0 md:flex',
          open ? 'flex' : 'hidden',
        )}
      >
        <div
          role="group"
          aria-labelledby={rangeLabelId}
          className="flex flex-col items-start gap-1.5 md:flex-row md:flex-wrap md:items-center md:gap-2"
        >
          <span id={rangeLabelId} className="text-xs font-medium text-muted-foreground">Range</span>
          <SegmentedControl
            label="Date range preset"
            options={PRESETS.map((p) => ({ value: p.key, label: p.label }))}
            value={range.preset}
            onChange={(v) => setPreset(v as RangePreset)}
          />

          {/* The inputs always show the active range — also for a preset — because a native date input
              ignores `placeholder` and formats by browser locale; the caption beside them is the
              PHT-formatted reading of the same range. */}
          <div className="flex items-center gap-1.5">
            <label className="sr-only" htmlFor="stats-custom-from">Custom range start</label>
            <Input
              id="stats-custom-from"
              type="date"
              value={range.from}
              max={range.to}
              onChange={(e) => setCustomFrom(e.target.value)}
              className={`h-7 w-auto px-2 md:text-xs ${TAP_MD}`}
            />
            <span className="text-xs text-muted-foreground" aria-hidden="true">–</span>
            <label className="sr-only" htmlFor="stats-custom-to">Custom range end</label>
            <Input
              id="stats-custom-to"
              type="date"
              value={range.to}
              min={range.from}
              max={range.yesterday}
              onChange={(e) => setCustomTo(e.target.value)}
              className={`h-7 w-auto px-2 md:text-xs ${TAP_MD}`}
            />
          </div>
          <span data-testid="stats-range-caption" className="text-xs text-muted-foreground">
            {oneDay ? (
              <PhtDate ymd={range.to} />
            ) : (
              <>
                <PhtDate ymd={range.from} /> – <PhtDate ymd={range.to} />
              </>
            )}
          </span>
        </div>

        <div
          role="group"
          aria-labelledby={groupByLabelId}
          className="flex flex-col items-start gap-1.5 md:flex-row md:items-center md:gap-2"
        >
          <span id={groupByLabelId} className="text-xs font-medium text-muted-foreground">Group by</span>
          <SegmentedControl
            label="Granularity"
            options={GRANULARITIES.map((g) => ({ value: g.key, label: g.label }))}
            value={range.granularity}
            onChange={(v) => setGranularity(v as Granularity)}
          />
        </div>
      </div>

      {/* Outside the collapsing panel on purpose: the clamp explains why the range differs from what was
          typed, so it must stay readable while the controls are folded away. */}
      {range.todayClamped && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          Today is still being counted — showing up to <PhtDate ymd={range.to} />.
        </p>
      )}
    </div>
  )
}
