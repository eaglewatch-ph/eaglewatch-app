'use client'
import type { ReactNode } from 'react'
import { RISK_BAND_HEX } from '@/types/reports'
import { typeMatrix, bucketLabel, allBuckets } from '@/lib/uir-stats/series'
import type { UirStatsResult, GroupBy, RiskKey } from '@/lib/uir-stats/types'
import { RISK_LABEL } from '@/components/stats/filter-primitives'
import { ChartCard } from '@/components/stats/ChartCard'

const LETTER: Record<RiskKey, string> = { blue: 'B', red: 'R', orange: 'O', green: 'G', none: '–' }
const HEX: Record<RiskKey, string> = { ...RISK_BAND_HEX, none: '#9ca3af' }

export function RiskSwatch({ risk }: { risk: RiskKey }) {
  return <span title={`Code ${risk}`} style={{ background: HEX[risk] }} className="inline-flex h-[15px] w-[15px] flex-none items-center justify-center rounded-[3px] align-middle text-[9px] font-bold leading-none text-white">{LETTER[risk]}</span>
}

type Props = {
  result: Pick<UirStatsResult, 'series_type'>
  by: GroupBy
  showTable: boolean
  onToggleTable: (id: string) => void
  onViewAll?: (id: string) => void
  title?: string
  hint?: ReactNode
  emptyText?: string
}

export function TypeMatrix({ result, by, showTable, onToggleTable, onViewAll, title, hint, emptyText }: Props) {
  const buckets = allBuckets(result.series_type)
  const m = typeMatrix(result.series_type, buckets)
  const table = {
    columns: ['Incident type', 'Code', ...buckets.map((b) => bucketLabel(b, by)), 'Total'],
    rows: [
      ...m.rows.map((r) => [r.type, RISK_LABEL[r.risk] ?? '—', ...r.cells, r.total]),
      ['All types', '—', ...m.columnTotals, m.columnTotals.reduce((a, b) => a + b, 0)],
    ],
  }
  return (
    <ChartCard id="types" title={title ?? `Incident types by ${by}`} tag="client" hint={hint ?? <span>top 10 · darker = more</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={buckets.length ? 'ready' : 'empty'} emptyText={emptyText}
      /* Was hardcoded "The ten most common incident types" — typeMatrix() never sliced
         to ten, and CI passes `series_type_all` with a `hint` that says "all types",
         so the one sentence a screen reader got described a different card. Count what
         is actually in the matrix, and carry the two series the twin was dropping: the
         risk code beside each type, and the "All types" totals row. */
      summary={`${m.rows.length} incident ${m.rows.length === 1 ? 'type' : 'types'} per ${by}, ${m.columnTotals.reduce((a, b) => a + b, 0).toLocaleString('en-PH')} in total${m.rows[0] ? `; ${m.rows[0].type} leads` : ''}.`}>
      <div className="-mx-1 overflow-x-auto">
        <table className="w-full border-collapse text-[13px]">
          <thead><tr><th className="px-2 py-1.5 text-left text-[11px] font-semibold uppercase tracking-wide text-gray-500">Incident type</th>{buckets.map((b) => <th key={b} className="px-2 py-1.5 text-right text-[11px] font-semibold uppercase tracking-wide text-gray-500">{bucketLabel(b, by)}</th>)}<th className="px-2 py-1.5 text-right text-[11px] font-semibold uppercase tracking-wide text-gray-500">Total</th></tr></thead>
          <tbody>
            {m.rows.map((r) => (
              <tr key={r.type} className="border-t border-gray-100">
                <td className="px-2 py-1.5"><RiskSwatch risk={r.risk} /> <span className="ml-1">{r.type}</span></td>
                {r.cells.map((c, i) => <td key={i} className="px-2 py-1.5 text-right tabular-nums" style={{ background: `rgba(37,99,235,${(0.04 + 0.46 * (m.max ? c / m.max : 0)).toFixed(2)})` }}>{c.toLocaleString('en-PH')}</td>)}
                <td className="px-2 py-1.5 text-right font-semibold tabular-nums">{r.total.toLocaleString('en-PH')}</td>
              </tr>
            ))}
            <tr className="border-t border-gray-200 font-semibold"><td className="px-2 py-1.5">All types</td>{m.columnTotals.map((c, i) => <td key={i} className="px-2 py-1.5 text-right tabular-nums">{c.toLocaleString('en-PH')}</td>)}<td className="px-2 py-1.5 text-right tabular-nums">{m.columnTotals.reduce((a, b) => a + b, 0).toLocaleString('en-PH')}</td></tr>
          </tbody>
        </table>
      </div>
    </ChartCard>
  )
}
