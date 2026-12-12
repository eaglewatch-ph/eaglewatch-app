'use client'
import { useMemo } from 'react'
import { bucketLabel } from '@/lib/uir-stats/series'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import { fmtInt } from '@/lib/uir-stats/format'
import { DailyTrend, type DailyMarker, type DailyTrendRow } from './charts/DailyTrend'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

type Props = { result: UirStatsResult; previous: UirStatsResult | null; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void }

export function DailyTrendCard({ result, previous, showTable, onToggleTable, onViewAll }: Props) {
  const { rows, markers, table, peak } = useMemo(() => {
    // The ghost is index-aligned: day i of the previous window sits under day i of this one.
    const rows: DailyTrendRow[] = result.daily.map((d, i) => ({ day: d.day, label: bucketLabel(d.day, 'day'), n: d.n, avg7: d.avg7, prev: previous?.daily[i]?.n ?? null }))
    const byDay = new Map<string, string[]>()
    for (const g of result.markers.go_lives) byDay.set(g.day, [...(byDay.get(g.day) ?? []), `${g.site} live`])
    const markers: DailyMarker[] = Array.from(byDay, ([day, names]) => ({ label: bucketLabel(day, 'day'), name: names.join(' · ') })).filter((m) => rows.some((r) => r.label === m.label))
    const table: ChartTable = {
      columns: ['Day', 'UIRs', 'Guard-days', '7-day avg', ...(previous ? ['Previous period'] : []), 'Marker'],
      rows: rows.map((r, i) => [r.label, r.n, result.daily[i].gd, r.avg7, ...(previous ? [r.prev] : []), byDay.get(r.day)?.join(' · ') ?? null]),
    }
    const peak = rows.reduce<DailyTrendRow | null>((a, r) => (a === null || r.n > a.n ? r : a), null)
    return { rows, markers, table, peak }
  }, [result, previous])
  const total = result.kpis.total
  return (
    <ChartCard id="daily" title="Daily volume" tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={total ? 'ready' : 'empty'}
      hint={<span>7-day average{previous ? ' · previous period as a dashed ghost' : ''}{markers.length ? ` · ${markers.length} marker${markers.length === 1 ? '' : 's'}` : ''}</span>}
      summary={`${fmtInt(total)} UIRs over ${rows.length} days; the busiest day was ${peak ? `${peak.label} with ${fmtInt(peak.n)}` : 'none'}.`}>
      <DailyTrend rows={rows} markers={markers} hasPrev={!!previous} height={240} />
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-700">
        <span className="inline-flex items-center gap-1.5"><i className="inline-block h-2.5 w-2.5 rounded-sm bg-blue-200" />UIRs that day</span>
        <span className="inline-flex items-center gap-1.5"><i className="inline-block h-0.5 w-3 bg-blue-600" />7-day average</span>
        {previous && <span className="inline-flex items-center gap-1.5"><i className="inline-block h-0.5 w-3 border-t border-dashed border-gray-500" />Previous period</span>}
        {markers.length > 0 && <span className="inline-flex items-center gap-1.5"><i className="inline-block h-3 w-0.5 bg-orange-700" />Site went live</span>}
      </div>
    </ChartCard>
  )
}
