import { ChartCard } from '@/components/stats/ChartCard'
import { BAR_TRACK } from '@/components/stats/bar-track'
import { TTR_BUCKET_LABEL, fmtDays, fmtPct } from '@/lib/ci-stats/format'
import type { CiStatsResult } from '@/lib/ci-stats/types'
const KEYS = (['lt1', 'd1_3', 'd3_7', 'd7_14', 'd14_30', 'gt30'] as const).map((k) => [k, TTR_BUCKET_LABEL[k]] as const)
export function TtrHistogram({ res, kpis, target, onViewAll, showTable, onToggleTable }: { res: CiStatsResult['resolution']; kpis: Pick<CiStatsResult['kpis'], 'ttr_p50_d' | 'ttr_p90_d' | 'within_target' | 'resolved_n'>; target: number; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const b = res.ttr_buckets
  const max = Math.max(1, ...KEYS.map(([k]) => b[k]))
  const targetIdx = target <= 1 ? 0 : target <= 3 ? 1 : target <= 7 ? 2 : target <= 14 ? 3 : target <= 30 ? 4 : 5
  const table = { columns: ['Time to resolve', 'Cases'], rows: KEYS.map(([k, l]) => [l, b[k]]) }
  return (
    <ChartCard id="ttr" title="Time to resolve" tag="client" hint={<span>median {fmtDays(kpis.ttr_p50_d)} · p90 {fmtDays(kpis.ttr_p90_d, 0)} · {fmtPct(kpis.within_target, kpis.resolved_n)} within {target} d</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={kpis.resolved_n ? 'ready' : 'empty'} emptyText="Nothing resolved in this view."
      summary={`Median time to resolve ${fmtDays(kpis.ttr_p50_d)}; ${fmtPct(kpis.within_target, kpis.resolved_n)} within the ${target}-day target.`}>
      <div className="flex h-36 items-end gap-1.5" role="img" aria-label={KEYS.map(([k, l]) => `${l}: ${b[k]}`).join(', ')}>
        {KEYS.map(([k, l], i) => (
          <div key={k} className={`relative flex h-full flex-1 flex-col items-center gap-1 ${i === targetIdx ? 'border-r-2 border-dashed border-amber-600 pr-1' : ''}`} title={`${l}: ${b[k]}`}>
            <span className="text-[11px] tabular-nums text-gray-600">{b[k] || ''}</span>
            <span className={BAR_TRACK}><span className="w-full rounded-t" style={{ height: `${(b[k] / max) * 100}%`, minHeight: b[k] ? 3 : 0, background: i > targetIdx ? '#b45309' : '#047857' }} /></span>
            <span className="text-[11px] text-gray-500">{l}</span>
            {i === targetIdx && <span className="absolute -top-4 right-0 text-[10px] font-semibold text-amber-700">target {target} d</span>}
          </div>
        ))}
      </div>
    </ChartCard>
  )
}
