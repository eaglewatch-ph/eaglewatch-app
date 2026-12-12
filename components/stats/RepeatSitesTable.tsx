// Shared generic block (plan Task 11b Step 1 / amendments D13) — plain rows.
// Deliberately named the same as components/uir-stats/RepeatIssuesTable.tsx but
// takes a different, generic shape (D13): different directory, different layer.
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ChartCard } from './ChartCard'
import { TAP_ROW_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { NBSP } from '@/lib/uir-stats/format'
import { defaultEmptyText } from './empty-text'
import { rowActivation, ROW_ACTIVATION_CLASS } from '@/components/stats/row-activation'

type Row = { detachment_id: string; site: string | null; n: number; open?: number; same_type: boolean; top_type: string | null; span_days: number }

const SHOWN = 20
export function RepeatSitesTable({ id, rows, unit, emptyText, onPickSite, onViewAll, showTable, onToggleTable }: { id: string; rows: Row[]; unit: string; emptyText?: string; onPickSite: (detachmentId: string) => void; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const sorted = [...rows].sort((a, b) => b.n - a.n)
  const table = { columns: ['Site', unit, 'Open', 'Same type ×2+', 'Top type', 'Span (days)'], rows: sorted.map((r) => [r.site, r.n, r.open ?? 0, r.same_type ? 'yes' : 'no', r.top_type, r.span_days]) }
  return (
    <ChartCard id={id} title="Repeat sites" tag="client" hint={<span>two or more in the period · flagged when two share a type · {sorted.length > SHOWN ? `top ${SHOWN} of ${sorted.length} sites` : `${sorted.length} site${sorted.length === 1 ? '' : 's'}`} · table shows all</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={rows.length ? 'ready' : 'empty'} emptyText={emptyText ?? defaultEmptyText(unit)}
      summary={`${rows.length} sites had two or more ${unit}; ${rows.filter((r) => r.same_type).length} repeat the same type.`}>
      <div className="-mx-1 overflow-x-auto">
        <Table>
          <TableHeader><TableRow><TableHead>Site</TableHead><TableHead className="text-right">{unit}</TableHead><TableHead className="text-right">Open</TableHead><TableHead>Pattern</TableHead><TableHead className="text-right">Span</TableHead></TableRow></TableHeader>
          <TableBody>
            {sorted.slice(0, SHOWN).map((r) => (
              <TableRow key={r.detachment_id} className={cn(TAP_ROW_MD, ROW_ACTIVATION_CLASS)} {...rowActivation(() => onPickSite(r.detachment_id))}>
                <TableCell>{r.site ?? '—'}</TableCell>
                <TableCell className="text-right tabular-nums">{r.n}</TableCell>
                <TableCell className="text-right tabular-nums">{r.open ?? 0}</TableCell>
                {/* `×2+`, never `×{r.n}`: `same_type` only establishes that AT LEAST TWO of this
                    site's rows share a type, and `n` is the site's TOTAL — two thefts and one
                    fire rendered "Theft ×3". The exact multiplicity is not in this row's data
                    (the twin's own "Same type ×2+" column is the honest claim), so the badge
                    makes the same claim rather than inventing a count. */}
                <TableCell>{r.same_type ? <span className="rounded bg-rose-50 px-1.5 py-0.5 text-[11px] font-semibold text-rose-800 ring-1 ring-inset ring-rose-200">{r.top_type} ×2+</span> : <span className="text-xs text-gray-500">mixed</span>}</TableCell>
                <TableCell className="text-right tabular-nums">{r.span_days}{NBSP}d</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </ChartCard>
  )
}
