'use client'
// components/uir-stats/BacklogAgeCard.tsx — how long the pending pile has been waiting.
// The ramp is grey -> amber and deliberately reuses NO status colour (spec §7 visual rules).
//
// Reads `result.backlog_age`, the top-level key PR1 has been emitting since
// 20260903120000 and which nothing has ever rendered. It is computed from `inp`, so
// unlike the waterfall beside it this card DOES follow the status chips — filter to
// `approved` and it is correctly empty. The hint says which of the two it is.
import { useMemo } from 'react'
import { fmtInt } from '@/lib/uir-stats/format'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import { BarList, type BarListRow } from './BarList'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

type Props = { result: UirStatsResult; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void }

const BUCKETS: { key: 'lt1d' | 'd1_3' | 'd3_7' | 'gt7'; label: string; color: string }[] = [
  { key: 'lt1d', label: 'Under a day', color: '#9ca3af' },
  { key: 'd1_3', label: '1–3 days', color: '#d1a054' },
  { key: 'd3_7', label: '3–7 days', color: '#d97706' },
  { key: 'gt7', label: 'Over a week', color: '#b45309' },
]

export function BacklogAgeCard({ result, showTable, onToggleTable, onViewAll }: Props) {
  const age = result.backlog_age
  const total = BUCKETS.reduce((a, b) => a + age[b.key], 0)
  const { rows, table } = useMemo(() => {
    const rows: BarListRow[] = BUCKETS.map((b) => ({ key: b.key, label: b.label, value: age[b.key], color: b.color }))
    const table: ChartTable = { columns: ['Waiting', 'Pending'], rows: BUCKETS.map((b) => [b.label, age[b.key]]) }
    return { rows, table }
  }, [age])

  return (
    <ChartCard id="backlog-age" title="Backlog by age" tag="internal" table={table} showTable={showTable}
      onToggleTable={onToggleTable} onViewAll={onViewAll} state={total ? 'ready' : 'empty'}
      hint={<span>Age is measured from filing, right now — not from the end of the period. Follows every filter above, the status chips included.</span>}
      summary={`Of the pending pile, ${fmtInt(age.gt7)} have been waiting longer than seven days out of ${fmtInt(total)} in total.`}>
      <BarList rows={rows} max={Math.max(1, ...rows.map((r) => r.value))} />
    </ChartCard>
  )
}
