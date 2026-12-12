'use client'
import { useMemo } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { bucketLabel } from '@/lib/uir-stats/series'
import { fmtInt } from '@/lib/uir-stats/format'
import { calendarLayout, DOW_SHORT } from '@/lib/uir-stats/where-when'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import type { Drill } from '@/lib/uir-stats/view'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

type Props = { result: UirStatsResult; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void; onDrill: (card: string, drill: Drill[]) => void }

/** 0 → near-white, 1 → deep blue. */
function shade(t: number): string { return `rgba(37,99,235,${(0.06 + 0.84 * Math.max(0, Math.min(1, t))).toFixed(2)})` }

/**
 * A day with UIRs but NO guard-days has no rate at all — the scale this card
 * draws is "UIRs per guard-day", and the denominator is missing. It used to be
 * painted at t = 1, i.e. the DARKEST square on the grid, so a day whose rate is
 * unknown read as the single worst day in the period. It is now off the blue
 * ramp entirely (hatched grey), which is the same "not applicable ≠ zero, and
 * not applicable ≠ maximum" contract the gauges got in #1118 — and it already
 * matches the table twin, which prints `—` in the per-guard-day column for
 * exactly these days.
 */
const NO_RATE_BG = 'repeating-linear-gradient(45deg, #e5e7eb 0 3px, #f3f4f6 3px 6px)'

export function CalendarHeatmap({ result, showTable, onToggleTable, onViewAll, onDrill }: Props) {
  const { weeks, monthStarts, byDay, max, table, busiest } = useMemo(() => {
    const byDay = new Map(result.daily.map((d) => [d.day, d]))
    const rate = (d: { n: number; gd: number }) => (d.gd ? d.n / d.gd : d.n ? Infinity : 0)
    const finite = result.daily.map(rate).filter((x) => Number.isFinite(x))
    const max = Math.max(0.01, ...finite)
    const first = result.daily[0]?.day ?? result.meta.from, last = result.daily[result.daily.length - 1]?.day ?? result.meta.to
    const { weeks, monthStarts } = calendarLayout(first, last)
    const table: ChartTable = { columns: ['Day', 'Weekday', 'UIRs', 'Guard-days', 'Per guard-day'], rows: result.daily.map((d) => [bucketLabel(d.day, 'day'), DOW_SHORT[new Date(`${d.day}T12:00:00Z`).getUTCDay() === 0 ? 6 : new Date(`${d.day}T12:00:00Z`).getUTCDay() - 1], d.n, d.gd, d.gd ? +(d.n / d.gd).toFixed(2) : null]) }
    const busiest = result.daily.reduce<typeof result.daily[number] | null>((a, d) => (a === null || d.n > a.n ? d : a), null)
    return { weeks, monthStarts, byDay, max, table, busiest }
  }, [result])
  return (
    <ChartCard id="calendar" title="Calendar" tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={result.daily.length ? 'ready' : 'empty'}
      hint={<span>one square per day · darker = more UIRs per guard-day · hatched = no guard-days</span>}
      summary={`${result.daily.length} days; the busiest was ${busiest ? `${bucketLabel(busiest.day, 'day')} with ${fmtInt(busiest.n)} UIRs` : 'none'}.`}>
      <div className="-mx-1 overflow-x-auto pb-1">
        <div className="inline-grid gap-[3px]" style={{ gridTemplateColumns: `auto repeat(${weeks.length}, minmax(28px, 1fr))` }}>
          {/* Month labels row */}
          <span />
          {weeks.map((w, wi) => <span key={w.start} className="text-[10px] text-gray-500">{monthStarts.find((m) => m.week === wi)?.label ?? ''}</span>)}
          {DOW_SHORT.map((dow, ri) => (
            <div key={dow} className="contents">
              <span className="pr-1 text-[10px] leading-none text-gray-500 self-center">{ri % 2 === 0 ? dow : ''}</span>
              {weeks.map((w) => {
                const day = w.days[ri]
                if (!day) return <span key={`${w.start}-${ri}`} aria-hidden="true" />
                const d = byDay.get(day)
                const n = d?.n ?? 0, gd = d?.gd ?? 0
                const noRate = gd === 0 && n > 0
                const rateText = gd ? `, ${(n / gd).toFixed(2)} per guard-day` : n ? ', no guard-days recorded, so the rate is not available' : ''
                return (
                  <button key={day} type="button" onClick={() => onDrill('calendar', [{ key: 'day', value: day }])}
                    aria-label={`${bucketLabel(day, 'day')}: ${fmtInt(n)} UIRs${rateText}`}
                    title={`${bucketLabel(day, 'day')} · ${fmtInt(n)} UIRs${noRate ? ' · no guard-days — rate not available' : ''}`}
                    style={noRate ? { background: NO_RATE_BG } : { background: shade(gd ? (n / gd) / max : 0) }}
                    className={cn(TAP_MD, 'block w-full rounded-[3px] md:h-[16px] md:min-h-0')} />
                )
              })}
            </div>
          ))}
        </div>
      </div>
      <p className="text-xs text-gray-500">Spots outages at a glance: a blank weekday inside a busy month is a filing gap, not a quiet day. Click a day to see its UIRs.</p>
    </ChartCard>
  )
}
