'use client'
import { RISK_BAND_HEX } from '@/types/reports'
import { pivotSeries, bucketLabel } from '@/lib/uir-stats/series'
import type { UirStatsResult, GroupBy } from '@/lib/uir-stats/types'
import { ChartCard } from '@/components/stats/ChartCard'

const KEYS = ['green', 'orange', 'red', 'blue', 'none'] as const
const HEX: Record<string, string> = { ...RISK_BAND_HEX, none: '#9ca3af' }

export function RiskByPeriod({ result, by, showTable, onToggleTable, onViewAll, emptyText }: { result: Pick<UirStatsResult, 'series_risk'>; by: GroupBy; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void; emptyText?: string }) {
  const rows = pivotSeries(result.series_risk.map((r) => ({ ...r, k: r.risk })), 'k', KEYS)
  const table = { columns: ['Period', 'Green', 'Orange', 'Red', 'Blue', 'No code', 'Red+Blue %'], rows: rows.map((r) => { const t = KEYS.reduce((a, k) => a + r[k], 0); return [bucketLabel(r.bucket, by), r.green, r.orange, r.red, r.blue, r.none, t ? Math.round(((r.red + r.blue) / t) * 100) : 0] }) }
  return (
    <ChartCard id="risk" title={`Criticality by ${by}`} tag="client" hint={<span>share of each {by}</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={rows.length ? 'ready' : 'empty'} emptyText={emptyText}
      summary="Share of each risk code per period; Red plus Blue share on the right.">
      <div className="grid grid-cols-1 gap-2">
        {rows.map((r) => {
          const t = KEYS.reduce((a, k) => a + r[k], 0) || 1
          return (
            <div key={r.bucket} className="grid grid-cols-[92px_1fr_64px] items-center gap-2 text-[13px]">
              <span className="text-gray-700">{bucketLabel(r.bucket, by)}</span>
              <div className="flex h-[18px] overflow-hidden rounded bg-gray-100" role="img" aria-label={KEYS.map((k) => `${k} ${r[k]}`).join(', ')}>
                {KEYS.map((k) => <i key={k} style={{ width: `${(r[k] / t) * 100}%`, background: HEX[k] }} className="block h-full" />)}
              </div>
              <span className="text-right font-semibold tabular-nums">{Math.round(((r.red + r.blue) / t) * 100)}% <small className="font-medium text-gray-500">R+B</small></span>
            </div>
          )
        })}
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-700">
          {KEYS.map((k) => <span key={k} className="inline-flex items-center gap-1.5"><i className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: HEX[k] }} />{k === 'none' ? 'No code' : `Code ${k[0].toUpperCase()}${k.slice(1)}`}</span>)}
        </div>
      </div>
    </ChartCard>
  )
}
