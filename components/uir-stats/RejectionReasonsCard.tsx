'use client'
// components/uir-stats/RejectionReasonsCard.tsx — free-text rejection reasons grouped by
// keyword in SQL (spec §5, in that order of precedence). Rejected rows with a blank reason
// are their own group, so the groups always sum to kpis.rejected.
import { useMemo } from 'react'
import { fmtInt, fmtPct } from '@/lib/uir-stats/format'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import { BarList, type BarListRow } from './BarList'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

type Props = { result: UirStatsResult; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void }

export function RejectionReasonsCard({ result, showTable, onToggleTable, onViewAll }: Props) {
  const groups = result.rejection_reasons
  const { rows, table, top } = useMemo(() => {
    const rows: BarListRow[] = groups.map((g) => ({
      key: g.group, label: g.group, value: g.n,
      muted: g.group === 'No reason given' || g.group === 'Other',
    }))
    const table: ChartTable = { columns: ['Reason', 'UIRs'], rows: groups.map((g) => [g.group, g.n]) }
    return { rows, table, top: groups[0] ?? null }
  }, [groups])

  const rejected = result.kpis.rejected
  return (
    <ChartCard id="rejections" title="Why UIRs were rejected" tag="internal" table={table} showTable={showTable}
      onToggleTable={onToggleTable} onViewAll={onViewAll} state={groups.length ? 'ready' : 'empty'}
      hint={<span>Grouped from the reviewer&apos;s free-text note by keyword.</span>}
      summary={top
        ? `The commonest reason a report is turned back is "${top.group}", ${fmtPct(top.n, rejected)} of the ${fmtInt(rejected)} rejected.`
        : 'Nothing was turned back in this period.'}>
      <BarList rows={rows} />
    </ChartCard>
  )
}
