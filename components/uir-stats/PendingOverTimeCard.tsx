'use client'
// components/uir-stats/PendingOverTimeCard.tsx — pending at the end of every PHT day in
// range. Same period-unbounded pass as the waterfall, so it also ignores the status chips.
import { useMemo } from 'react'
import { bucketLabel } from '@/lib/uir-stats/series'
import { fmtInt } from '@/lib/uir-stats/format'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import type { UirStatsTargets } from '@/lib/uir-stats/targets'
import { PendingLine, type PendingPoint } from './charts/PendingLine'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

type Props = { result: UirStatsResult; targets: UirStatsTargets; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void }

export function PendingOverTimeCard({ result, targets, showTable, onToggleTable, onViewAll }: Props) {
  const per = result.backlog.per_day
  const { rows, table, peak, daysOver } = useMemo(() => {
    const rows: PendingPoint[] = per.map((d) => ({ label: bucketLabel(d.day, 'day'), pending: d.pending }))
    const table: ChartTable = { columns: ['Day', 'Pending at end of day'], rows: per.map((d, i) => [rows[i].label, d.pending]) }
    const peak = per.reduce<{ day: string; pending: number } | null>((a, d) => (a === null || d.pending > a.pending ? d : a), null)
    const daysOver = per.filter((d) => d.pending > targets.pendingAlert).length
    return { rows, table, peak, daysOver }
  }, [per, targets.pendingAlert])

  return (
    <ChartCard id="pending-over-time" title="Pending over time" tag="internal" table={table} showTable={showTable}
      onToggleTable={onToggleTable} onViewAll={onViewAll} state={per.length ? 'ready' : 'empty'}
      hint={<span>The dashed line is the alert level ({fmtInt(targets.pendingAlert)}).</span>}
      summary={`The queue peaked at ${peak ? fmtInt(peak.pending) : '0'} waiting reports and spent ${fmtInt(daysOver)} of ${fmtInt(per.length)} days above the alert level.`}>
      <PendingLine rows={rows} alert={targets.pendingAlert} height={240} />
    </ChartCard>
  )
}
