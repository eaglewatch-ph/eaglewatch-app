// Prose spec (plan Task 11b Step 4): columns Resolver · Resolved · Median days
// · Within target · Owned now · Last resolved, rows from by_resolver, click
// -> onPickResolver(user_id). Same ChartCard + table-twin shape as BySaTable.
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ChartCard } from '@/components/stats/ChartCard'
import { TAP_ROW_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { formatTimestampDatePHT } from '@/lib/datetime/pht'
import { fmtDays, fmtPct } from '@/lib/ci-stats/format'
import type { ByResolverRow } from '@/lib/ci-stats/types'
import { rowActivation, ROW_ACTIVATION_CLASS } from '@/components/stats/row-activation'

export function ByResolverTable({ rows, onPickResolver, onViewAll, showTable, onToggleTable }: { rows: ByResolverRow[]; onPickResolver: (userId: string) => void; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const sorted = [...rows].sort((a, b) => b.resolved - a.resolved)
  const table = { columns: ['Resolver', 'Resolved', 'Median days', 'Within target', 'Owned now', 'Last resolved'], rows: sorted.map((r) => [r.name ?? '—', r.resolved, r.p50_d == null ? null : Number(r.p50_d.toFixed(1)), fmtPct(r.within_target, r.resolved), r.owned_now, r.last_resolved ? formatTimestampDatePHT(r.last_resolved) : null]) }
  return (
    <ChartCard id="by_resolver" title="By resolver" tag="internal" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={rows.length ? 'ready' : 'empty'} emptyText="Nobody has resolved a case in this view."
      summary={`${sorted[0]?.name ?? 'Nobody'} resolved the most (${sorted[0]?.resolved ?? 0}).`}>
      <div className="-mx-1 overflow-x-auto">
        <Table>
          <TableHeader><TableRow><TableHead>Resolver</TableHead><TableHead className="text-right">Resolved</TableHead><TableHead className="text-right">Median days</TableHead><TableHead className="text-right">Within target</TableHead><TableHead className="text-right">Owned now</TableHead><TableHead>Last resolved</TableHead></TableRow></TableHeader>
          <TableBody>
            {sorted.map((r) => (
              <TableRow key={r.user_id} className={cn(TAP_ROW_MD, ROW_ACTIVATION_CLASS)} {...rowActivation(() => onPickResolver(r.user_id))}>
                <TableCell>{r.name ?? '—'}</TableCell>
                <TableCell className="text-right tabular-nums">{r.resolved}</TableCell>
                <TableCell className="text-right tabular-nums">{fmtDays(r.p50_d)}</TableCell>
                <TableCell className="text-right tabular-nums">{fmtPct(r.within_target, r.resolved)}</TableCell>
                <TableCell className="text-right tabular-nums">{r.owned_now}</TableCell>
                <TableCell className="whitespace-nowrap text-xs">{r.last_resolved ? formatTimestampDatePHT(r.last_resolved) : '—'}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </ChartCard>
  )
}
