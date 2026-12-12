import { ChartCard } from '@/components/stats/ChartCard'
import { fmtDays, fmtPct, BAND_LABEL } from '@/lib/ci-stats/format'
import type { CiStatsResult } from '@/lib/ci-stats/types'
export function ResolutionByBand({ rows, target, onViewAll, showTable, onToggleTable }: { rows: CiStatsResult['resolution']['by_band']; target: number; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const table = { columns: ['Criticality band', 'Resolved', 'Median days', `Within ${target} d`], rows: rows.map((r) => [BAND_LABEL[r.band], r.n, r.p50 == null ? null : Number(r.p50.toFixed(1)), fmtPct(r.within_target, r.n)]) }
  const max = Math.max(1, ...rows.map((r) => r.p50 ?? 0))
  return (
    <ChartCard id="bands" title="Resolution speed by criticality band" tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={rows.length ? 'ready' : 'empty'} emptyText="Nothing resolved in this view."
      summary={rows.map((r) => `${BAND_LABEL[r.band]} median ${fmtDays(r.p50)}`).join('; ')}>
      <div className="grid gap-1.5" role="img" aria-label={rows.map((r) => `${BAND_LABEL[r.band]} ${fmtDays(r.p50)}`).join(', ')}>
        {rows.map((r) => (
          <div key={r.band} className="grid grid-cols-[110px_1fr_140px] items-center gap-2 text-[13px]"><span>{BAND_LABEL[r.band]}</span><span className="h-4 rounded bg-gray-100"><span className="block h-full rounded bg-blue-600" style={{ width: `${((r.p50 ?? 0) / max) * 100}%` }} /></span><span className="tabular-nums"><b>{fmtDays(r.p50)}</b> <small className="text-gray-500">{fmtPct(r.within_target, r.n)} within target</small></span></div>
        ))}
      </div>
    </ChartCard>
  )
}
