'use client'
import { useMemo } from 'react'
import { fmtInt } from '@/lib/uir-stats/format'
import { DOW_LONG } from '@/lib/uir-stats/where-when'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import type { Drill } from '@/lib/uir-stats/view'
import { BarList, type BarListRow } from './BarList'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

type Props = { result: UirStatsResult; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void; onDrill: (card: string, drill: Drill[]) => void }

export function DowCard({ result, showTable, onToggleTable, onViewAll, onDrill }: Props) {
  const { rows, table, busiest } = useMemo(() => {
    const rows: BarListRow[] = result.dow.map((d) => ({
      key: `d${d.dow}`, label: DOW_LONG[d.dow - 1], value: d.n,
      sub: d.guard_days ? `${(d.n / d.guard_days).toFixed(2)}/gd` : undefined,
      onClick: () => onDrill('dow', [{ key: 'dow', value: String(d.dow) }]),
    }))
    const table: ChartTable = {
      columns: ['Day', 'UIRs', 'Guard-days', 'Per guard-day'],
      rows: result.dow.map((d) => [DOW_LONG[d.dow - 1], d.n, d.guard_days, d.guard_days ? +(d.n / d.guard_days).toFixed(2) : null]),
    }
    const busiest = [...result.dow].sort((a, b) => b.n - a.n)[0]
    return { rows, table, busiest }
  }, [result, onDrill])
  return (
    <ChartCard id="dow" title="Day of week" tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={result.kpis.total ? 'ready' : 'empty'}
      summary={busiest ? `${DOW_LONG[busiest.dow - 1]} is the busiest weekday with ${fmtInt(busiest.n)} UIRs.` : 'No UIRs.'}>
      <BarList rows={rows} />
    </ChartCard>
  )
}
