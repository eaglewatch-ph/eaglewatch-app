'use client'
// components/uir-stats/SaTable.tsx — one row per Security Assistant in charge of a site in
// the filter, plus (admins only) a second table of who actually decided the reports.
// The SA in charge uses the Compliance dashboard's rule — alphabetically first when a
// detachment has several — so the numbers agree across tabs.
import { useMemo, useState } from 'react'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { fmtInt, fmtPct, fmtHours } from '@/lib/uir-stats/format'
import type { SaRow, UirStatsResult } from '@/lib/uir-stats/types'
import type { UirStatsTargets } from '@/lib/uir-stats/targets'
import { TAP_MD, TAP_ROW_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { rowActivation, ROW_ACTIVATION_CLASS } from '@/components/stats/row-activation'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

type Props = {
  result: UirStatsResult
  targets: UirStatsTargets
  isAdmin: boolean
  showTable: boolean
  onToggleTable: (id: string) => void
  onViewAll?: (id: string) => void
  onDrill?: (card: string, drill: { key: 'sa'; value: string }[]) => void
}

type SortKey = 'sa' | 'n' | 'pending' | 'median_h' | 'within_24h'
const COLUMNS: { key: SortKey; label: string; numeric: boolean }[] = [
  { key: 'sa', label: 'Security Assistant', numeric: false },
  { key: 'n', label: 'UIRs', numeric: true },
  { key: 'pending', label: 'Pending', numeric: true },
  { key: 'median_h', label: 'Median turnaround', numeric: true },
  { key: 'within_24h', label: 'Within 24 h', numeric: true },
]

export function SaTable({ result, targets, isAdmin, showTable, onToggleTable, onViewAll, onDrill }: Props) {
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'n', dir: 'desc' })

  const rows = useMemo(() => {
    const val = (r: SaRow, k: SortKey): number | string =>
      k === 'sa' ? r.sa : k === 'median_h' ? (r.median_h ?? Number.POSITIVE_INFINITY) : k === 'within_24h' ? (r.decided ? r.within_24h / r.decided : 0) : r[k]
    return [...result.by_sa].sort((a, b) => {
      const av = val(a, sort.key), bv = val(b, sort.key)
      const cmp = typeof av === 'string' || typeof bv === 'string' ? String(av).localeCompare(String(bv)) : av - bv
      return sort.dir === 'asc' ? cmp : -cmp
    })
  }, [result.by_sa, sort])

  const over = rows.filter((r) => r.pending > targets.pendingAlert).length
  const table: ChartTable = {
    columns: ['Security Assistant', 'UIRs', 'Pending', 'Approved', 'Rejected', 'Median h', 'Within 24 h', 'Sites', 'Guard-days'],
    rows: rows.map((r) => [r.sa, r.n, r.pending, r.approved, r.rejected, r.median_h, fmtPct(r.within_24h, r.decided), r.sites, r.guard_days]),
  }
  const sortBy = (key: SortKey) => setSort((s) => ({ key, dir: s.key === key && s.dir === 'desc' ? 'asc' : 'desc' }))
  const ariaSort = (key: SortKey) => (sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none')

  return (
    <ChartCard id="by-sa" title="By Security Assistant" tag="internal" table={table} showTable={showTable}
      onToggleTable={onToggleTable} onViewAll={onViewAll} state={rows.length ? 'ready' : 'empty'}
      hint={<span>Attributed to the SA on record for the site, not to whoever reviewed the report.</span>}
      summary={over === 0
        ? `All ${fmtInt(rows.length)} assistants are inside the pending alert level of ${fmtInt(targets.pendingAlert)}.`
        : `${fmtInt(over)} of ${fmtInt(rows.length)} assistants carry more waiting reports than the alert level of ${fmtInt(targets.pendingAlert)}.`}>
      <div className="-mx-1 overflow-x-auto">
        <Table>
          <TableHeader><TableRow>
            {COLUMNS.map((c) => (
              <TableHead key={c.key} aria-sort={ariaSort(c.key)} className={c.numeric ? 'text-right' : ''}>
                <button type="button" onClick={() => sortBy(c.key)} className={cn(TAP_MD, 'inline-flex items-center font-medium hover:underline')}>{c.label}</button>
              </TableHead>
            ))}
          </TableRow></TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.sa_id ?? 'none'} data-testid={`sa-row-${r.sa_id ?? 'none'}`} data-over={String(r.pending > targets.pendingAlert)}
                className={cn(r.sa_id && onDrill ? cn(TAP_ROW_MD, ROW_ACTIVATION_CLASS) : '', r.pending > targets.pendingAlert && 'bg-amber-50')}
                {...rowActivation(r.sa_id && onDrill ? () => onDrill('by-sa', [{ key: 'sa', value: r.sa_id as string }]) : undefined)}>
                <TableCell className={r.sa_id ? 'text-blue-700' : 'text-gray-500'}>{r.sa}</TableCell>
                <TableCell className="text-right tabular-nums">{fmtInt(r.n)}</TableCell>
                <TableCell className={cn('text-right tabular-nums', r.pending > targets.pendingAlert && 'font-semibold text-amber-800')}>{fmtInt(r.pending)}</TableCell>
                <TableCell className="text-right tabular-nums">{fmtHours(r.median_h)}</TableCell>
                <TableCell className="text-right tabular-nums">{fmtPct(r.within_24h, r.decided)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      {isAdmin && result.by_reviewer.length > 0 && (
        <>
          <h4 className="pt-2 text-[13px] font-semibold text-gray-700">Who decided them</h4>
          <div className="-mx-1 overflow-x-auto">
            <Table>
              <TableHeader><TableRow>
                <TableHead>Reviewer</TableHead><TableHead className="text-right">Decided</TableHead>
                <TableHead className="text-right">Approved</TableHead><TableHead className="text-right">Median</TableHead>
                <TableHead className="text-right">Within 24 h</TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {result.by_reviewer.map((r) => (
                  <TableRow key={r.reviewer_id} data-testid={`reviewer-row-${r.reviewer_id}`}>
                    {/* A null name means the viewer's RLS hides that profile — never "no such person". */}
                    <TableCell>{r.reviewer ?? 'Reviewer'}</TableCell>
                    <TableCell className="text-right tabular-nums">{fmtInt(r.decided)}</TableCell>
                    <TableCell className="text-right tabular-nums">{fmtPct(r.approved, r.decided)}</TableCell>
                    <TableCell className="text-right tabular-nums">{fmtHours(r.median_h)}</TableCell>
                    <TableCell className="text-right tabular-nums">{fmtPct(r.within_24h, r.decided)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </>
      )}
    </ChartCard>
  )
}
