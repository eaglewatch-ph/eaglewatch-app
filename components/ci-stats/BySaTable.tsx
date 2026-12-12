import Link from 'next/link'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ChartCard } from '@/components/stats/ChartCard'
import { TAP_MD, TAP_ROW_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { NBSP } from '@/lib/ci-stats/format'
import type { BySaRow } from '@/lib/ci-stats/types'
import { rowActivation, ROW_ACTIVATION_CLASS } from '@/components/stats/row-activation'
import { rateCell } from '@/lib/ai-grammar/rates-format'
import type { SaRateRow } from '@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'

type Props = {
  rows: BySaRow[]; onPickSa: (saId: string) => void; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void
  /** Per-SA AI rates (3d-2). Non-null ONLY when there is something to show (denied and "no data" are both null) -> two extra columns. */
  aiRates?: Map<string, SaRateRow> | null
  /** With aiRates: where an SA's coaching page lives (a row without an sa_id gets no link). */
  coachingHrefFor?: (saId: string) => string
}

export function BySaTable({ rows, onPickSa, onViewAll, showTable, onToggleTable, aiRates = null, coachingHrefFor }: Props) {
  // ONE source for an SA's two AI cells: the default view's rows and the generated (table-view) table both use it.
  const aiCells = (saId: string | null): [string, string] => {
    const r = saId ? aiRates?.get(saId) : undefined
    return r ? [rateCell(r.proposed, r.checked), rateCell(r.accepted, r.checked)] : ['—', '—']
  }
  // Deliberate twin divergence: the visible cell joins the three ratings into
  // one "crit · agency · guard" string, but the twin keeps them as separate
  // columns — better for CSV consumers. Not drift.
  const table = { columns: ['SA', 'Filed', 'Open', 'Median filing lag (h)', '> 24 h', 'CCTV requested', 'Form missing', 'Crit med', 'Agency med', 'Guard med', 'Hours', 'Time missing', ...(aiRates ? ['AI proposed', 'AI accepted'] : [])], rows: rows.map((r) => [r.name ?? 'SA', r.filed, r.open, r.lag_p50_h == null ? null : Math.round(r.lag_p50_h), r.over_24h, r.cctv_requested, r.form_missing, r.crit_med, r.agency_med, r.guard_med, r.hours, r.time_missing, ...(aiRates ? aiCells(r.sa_id) : [])]) }
  return (
    <ChartCard id="by_sa" title="By Security Assistant" tag="internal" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={rows.length ? 'ready' : 'empty'} emptyText="No SAs in this view." summary={`${rows[0]?.name ?? 'Nobody'} filed the most (${rows[0]?.filed ?? 0}).`}>
      <div className="-mx-1 overflow-x-auto">
        <Table>
          <TableHeader><TableRow><TableHead>SA</TableHead><TableHead className="text-right">Filed</TableHead><TableHead className="text-right">Open</TableHead><TableHead className="text-right">Lag p50</TableHead><TableHead className="text-right">&gt; 24 h</TableHead><TableHead className="text-right">CCTV req</TableHead><TableHead className="text-right">Form missing</TableHead><TableHead className="text-right">Crit · Agency · Guard</TableHead><TableHead className="text-right">Hours</TableHead><TableHead className="text-right">Time missing</TableHead>{aiRates && <><TableHead className="text-right">AI proposed</TableHead><TableHead className="text-right">AI accepted</TableHead>{coachingHrefFor && <TableHead>Coaching</TableHead>}</>}</TableRow></TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.sa_id ?? r.name ?? 'x'} className={cn(TAP_ROW_MD, r.sa_id && ROW_ACTIVATION_CLASS)} {...rowActivation(r.sa_id ? () => onPickSa(r.sa_id as string) : undefined)}>
                <TableCell>{r.name ?? 'SA'}</TableCell>
                <TableCell className="text-right tabular-nums">{r.filed}</TableCell>
                <TableCell className="text-right tabular-nums">{r.open}</TableCell>
                <TableCell className={cn('text-right tabular-nums', (r.lag_p50_h ?? 0) > 48 && 'font-semibold text-amber-800')}>{r.lag_p50_h == null ? '—' : <>{Math.round(r.lag_p50_h)}{NBSP}h</>}</TableCell>
                <TableCell className="text-right tabular-nums">{r.over_24h}</TableCell>
                <TableCell className="text-right tabular-nums">{r.cctv_requested}</TableCell>
                <TableCell className={cn('text-right tabular-nums', r.form_missing && 'text-amber-800')}>{r.form_missing}</TableCell>
                <TableCell className="text-right tabular-nums">{r.crit_med ?? '—'} · {r.agency_med ?? '—'} · {r.guard_med ?? '—'}</TableCell>
                <TableCell className="text-right tabular-nums">{r.hours}{NBSP}h</TableCell>
                <TableCell className={cn('text-right tabular-nums', r.time_missing && 'text-amber-800')}>{r.time_missing}</TableCell>
                {aiRates && (() => {
                  const [proposed, accepted] = aiCells(r.sa_id)
                  return (
                    <>
                      <TableCell className="text-right tabular-nums">{proposed}</TableCell>
                      <TableCell className="text-right tabular-nums">{accepted}</TableCell>
                      {coachingHrefFor && (
                        <TableCell>
                          {r.sa_id && <Link href={coachingHrefFor(r.sa_id)} className={cn('inline-flex items-center text-xs text-blue-700 underline', TAP_MD)}>Coaching →{' '}<span className="sr-only">for {r.name ?? 'SA'}</span></Link>}
                        </TableCell>
                      )}
                    </>
                  )
                })()}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </ChartCard>
  )
}
