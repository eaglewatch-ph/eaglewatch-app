import { ChartCard } from '@/components/stats/ChartCard'
import { BAR_TRACK } from '@/components/stats/bar-track'
import { FILING_LAG_LABEL, NBSP } from '@/lib/ci-stats/format'
import type { CiStatsResult } from '@/lib/ci-stats/types'

const KEYS = (['lt2h', 'h2_24', 'd1_3', 'd3_7', 'gt7'] as const).map((k) => [k, FILING_LAG_LABEL[k]] as const)

export function FilingLagHistogram({ hist, p50h, onViewAll, showTable, onToggleTable }: { hist: CiStatsResult['filing_lag_hist']; p50h: number | null; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const max = Math.max(1, ...KEYS.map(([k]) => hist[k]))
  const table = { columns: ['Filing lag', 'Incidents'], rows: KEYS.map(([k, l]) => [l, hist[k]]) }
  const medianText = p50h == null ? '—' : `${Math.round(p50h)}${NBSP}h`
  return (
    <ChartCard id="filing" title="Filing lag" tag="client" hint={<span>incident → filed · median {medianText}</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={KEYS.some(([k]) => hist[k]) ? 'ready' : 'empty'} emptyText="No incidents filed in this view."
      summary={`Median filing lag ${medianText}.`}>
      <div className="flex h-32 items-end gap-2" role="img" aria-label={KEYS.map(([k, l]) => `${l}: ${hist[k]}`).join(', ')}>
        {KEYS.map(([k, l], i) => (
          <div key={k} className="flex h-full flex-1 flex-col items-center gap-1">
            <span className="text-[11px] tabular-nums text-gray-600">{hist[k] || ''}</span>
            <span className={BAR_TRACK}><span className="w-full rounded-t" style={{ height: `${(hist[k] / max) * 100}%`, minHeight: hist[k] ? 3 : 0, background: i < 2 ? '#047857' : '#b45309' }} /></span>
            <span className="text-[10px] text-gray-500">{l}</span>
          </div>
        ))}
      </div>
    </ChartCard>
  )
}
