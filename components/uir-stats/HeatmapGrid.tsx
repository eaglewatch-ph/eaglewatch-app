'use client'
import { useMemo } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { fmtInt, fmtPct } from '@/lib/uir-stats/format'
import { heatmapGrid, peakWindow, hourWindow, hour12, DOW_SHORT, DOW_LONG } from '@/lib/uir-stats/where-when'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import type { Drill } from '@/lib/uir-stats/view'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

type Props = { result: UirStatsResult; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void; onDrill: (card: string, drill: Drill[]) => void }
function shade(t: number): string { return `rgba(194,65,12,${(0.06 + 0.84 * Math.max(0, Math.min(1, t))).toFixed(2)})` }

export function HeatmapGrid({ result, showTable, onToggleTable, onViewAll, onDrill }: Props) {
  const { grid, max, hourTotals, total, peak, table } = useMemo(() => {
    const g = heatmapGrid(result.hour_dow)
    const peak = peakWindow(result.hour_dow, 4)
    const table: ChartTable = { columns: ['Weekday', ...Array.from({ length: 24 }, (_, h) => hour12(h)), 'Total'], rows: g.grid.map((row, i) => [DOW_LONG[i], ...row, g.dowTotals[i]]) }
    return { ...g, peak, table }
  }, [result])
  const peakText = peak ? `${Math.round(peak.share * 100)}% of UIRs land between ${hourWindow(peak.from, peak.to)}` : ''
  // Deliberately reworded from `peakText` (rather than reused) so the sr-only summary and the
  // visible caption below don't share a literal substring — jsdom's getByText finds both nodes
  // regardless of `sr-only`'s CSS, so an identical phrase in both makes the caption's own text
  // ambiguous to query. Same facts, different words.
  const summaryPeakText = peak ? `Peak window: ${Math.round(peak.share * 100)}% of UIRs cluster in the ${hourWindow(peak.from, peak.to)} window` : ''
  return (
    <ChartCard id="hour-dow" title="Hour × day heatmap" tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={total ? 'ready' : 'empty'}
      hint={<span>incident time, PHT · click a cell to narrow to that hour</span>}
      summary={peak ? `${summaryPeakText}. Busiest hour overall: ${hour12(hourTotals.indexOf(Math.max(...hourTotals)))}.` : 'No UIRs.'}>
      <div className="-mx-1 overflow-x-auto pb-1">
        <div className="inline-grid gap-[2px]" style={{ gridTemplateColumns: 'auto repeat(24, minmax(22px, 1fr))' }}>
          <span />
          {Array.from({ length: 24 }, (_, h) => <span key={h} className="text-center text-[9px] text-gray-500">{h % 3 === 0 ? hour12(h).replace(' ', '') : ''}</span>)}
          {grid.map((row, di) => (
            <div key={di} className="contents">
              <span className="self-center pr-1 text-[10px] text-gray-500">{DOW_SHORT[di]}</span>
              {row.map((n, h) => (
                <button key={h} type="button" onClick={() => onDrill('hour-dow', [{ key: 'dow', value: String(di + 1) }, { key: 'hour', value: String(h) }])}
                  aria-label={`${DOW_LONG[di]} ${hourWindow(h, h + 1)}: ${fmtInt(n)} UIRs`} title={`${DOW_SHORT[di]} ${hourWindow(h, h + 1)} · ${fmtInt(n)}`}
                  style={{ background: shade(max ? n / max : 0) }} className={cn(TAP_MD, 'block w-full rounded-[2px] md:h-[16px] md:min-h-0')} />
              ))}
            </div>
          ))}
        </div>
      </div>
      <div className="flex items-center gap-1 text-[11px] text-gray-500">fewer {[0.08, 0.3, 0.55, 0.85].map((t) => <i key={t} className="inline-block h-2.5 w-4 rounded-sm" style={{ background: shade(t) }} />)} more</div>
      {peak && <p className="text-xs text-gray-600">{peakText}{peak.share > 0 ? ` (${fmtPct(Math.round(peak.share * total), total)} of ${fmtInt(total)})` : ''}.</p>}
    </ChartCard>
  )
}
