'use client'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { TAP_ROW_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { bucketLabel } from '@/lib/uir-stats/series'
import { fmtInt } from '@/lib/uir-stats/format'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import type { Drill } from '@/lib/uir-stats/view'
import { rowActivation, ROW_ACTIVATION_CLASS } from '@/components/stats/row-activation'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'
import { RiskSwatch } from './TypeMatrix'

const SHOWN = 8
export function spanLabel(days: number): string { return days >= 14 ? `${Math.round(days / 7)} weeks` : `${days} days` }

type Props = { result: UirStatsResult; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void; onDrill: (card: string, drill: Drill[]) => void }

export function RepeatIssuesTable({ result, showTable, onToggleTable, onViewAll, onDrill }: Props) {
  const all = result.repeat_issues
  const rows = all.slice(0, SHOWN)
  const table: ChartTable = { columns: ['Site', 'Incident type', 'Times', 'First', 'Last', 'Span (days)'], rows: all.map((r) => [r.site, r.type, r.n, bucketLabel(r.first, 'day'), bucketLabel(r.last, 'day'), r.span_days]) }
  return (
    <ChartCard id="repeat" title="Repeat issues" tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={all.length ? 'ready' : 'empty'}
      hint={<span>same type, same site, 3+ times, ≥ 2 weeks apart{all.length > SHOWN ? ` · ${fmtInt(all.length)} total` : ''}</span>}
      summary={all.length ? `${fmtInt(all.length)} repeat issues; the worst is ${all[0].type} at ${all[0].site}, ${all[0].n} times over ${spanLabel(all[0].span_days)}.` : 'No repeat issues in this period.'}>
      <div className="-mx-1 overflow-x-auto">
        <Table>
          <TableHeader><TableRow><TableHead>Site</TableHead><TableHead>Incident type</TableHead><TableHead className="text-right">Times</TableHead><TableHead>Span</TableHead><TableHead>Last</TableHead></TableRow></TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={`${r.detachment_id}-${r.type}`} className={cn(TAP_ROW_MD, ROW_ACTIVATION_CLASS)}
                {...rowActivation(() => onDrill('repeat', [{ key: 'det', value: r.detachment_id }, { key: 'type', value: r.type }]))}>
                <TableCell className="text-blue-700">{r.site}</TableCell>
                <TableCell><RiskSwatch risk={r.risk} /> <span className="ml-1">{r.type}</span></TableCell>
                <TableCell className="text-right font-semibold tabular-nums">{fmtInt(r.n)}</TableCell>
                <TableCell className="whitespace-nowrap">{spanLabel(r.span_days)}</TableCell>
                <TableCell className="whitespace-nowrap">{bucketLabel(r.last, 'day')}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <p className="text-xs text-gray-500">Chronic equipment faults that never get fixed are the most useful thing a client can learn from this page. Each row opens the UIRs behind it.</p>
    </ChartCard>
  )
}
