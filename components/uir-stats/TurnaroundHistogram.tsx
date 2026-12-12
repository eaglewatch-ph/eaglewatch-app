'use client'
// components/uir-stats/TurnaroundHistogram.tsx — how long a decision took, in the spec's
// five buckets. Five bars do not need a charting library; the CSS BarList draws the
// rejected share as the `tail` segment over the start of each bar.
import { useMemo } from 'react'
import { fmtInt, fmtHours } from '@/lib/uir-stats/format'
import type { TurnaroundBucketKey, UirStatsResult } from '@/lib/uir-stats/types'
import { BarList, type BarListRow } from './BarList'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

type Props = { result: UirStatsResult; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void }

const LABEL: Record<TurnaroundBucketKey, string> = {
  lt4h: 'Under 4 h', h4_24: '4–24 h', d1_3: '1–3 days', d3_7: '3–7 days', gt7d: 'Over a week',
}
const ORDER: TurnaroundBucketKey[] = ['lt4h', 'h4_24', 'd1_3', 'd3_7', 'gt7d']

export function TurnaroundHistogram({ result, showTable, onToggleTable, onViewAll }: Props) {
  const { rows, table, total } = useMemo(() => {
    const by = new Map(result.turnaround.buckets.map((b) => [b.k, b]))
    const rows: BarListRow[] = ORDER.map((k) => {
      const b = by.get(k)
      const approved = b?.approved ?? 0
      const rejected = b?.rejected ?? 0
      return { key: k, label: LABEL[k], value: approved + rejected, tail: rejected, sub: rejected ? `${fmtInt(rejected)} rejected` : undefined }
    })
    const table: ChartTable = {
      columns: ['Time to a decision', 'Approved', 'Rejected', 'Total'],
      rows: ORDER.map((k) => { const b = by.get(k); const a = b?.approved ?? 0, r = b?.rejected ?? 0; return [LABEL[k], a, r, a + r] }),
    }
    return { rows, table, total: rows.reduce((a, r) => a + r.value, 0) }
  }, [result])

  const k = result.kpis
  return (
    <ChartCard id="turnaround" title="Time to a decision" tag="internal" table={table} showTable={showTable}
      onToggleTable={onToggleTable} onViewAll={onViewAll} state={total ? 'ready' : 'empty'}
      hint={<span>Measured from filing. A returned UIR is measured from its original filing, not the re-file.</span>}
      summary={`Half of all decisions land inside ${fmtHours(k.turnaround_p50_h)}; the slowest tenth take ${fmtHours(k.turnaround_p90_h)}. The darker segment on each bar is the rejected share.`}>
      <BarList rows={rows} />
      <p className="text-xs text-gray-500">Bar length is every decision in the bucket; the dark red segment is the part that was rejected.</p>
    </ChartCard>
  )
}
