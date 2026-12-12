'use client'
// components/uir-stats/GuardTable.tsx — three guard leaderboards behind one switcher.
// "Below two a day" is built from GUARD-DAYS, not from filed reports, so a guard who
// sounded off for a month and filed nothing appears — which is the whole point of it.
// The switcher rides ChartCard's `actions` slot, which is already wrapped in a
// SegmentedScroller: a joined ToggleGroup cannot wrap and must scroll in place.
import { useCallback, useId, useMemo, useState } from 'react'
import Link from 'next/link'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { fmtInt, fmtPct } from '@/lib/uir-stats/format'
import type { GuardRow, UirStatsResult } from '@/lib/uir-stats/types'
import { TAP_MD, TAP_ROW_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { rowActivation, ROW_ACTIVATION_CLASS } from '@/components/stats/row-activation'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'
import { useUirGuardRates } from '@/components/uir-stats/useUirGuardRates'
import { rateCell } from '@/lib/ai-grammar/rates-format'
import { DUTY_DAY_RULE_TEXT } from '@/lib/uir/duty-day-note'

type Tab = 'most_filed' | 'most_rejected' | 'below_2'
const TABS: { id: Tab; label: string }[] = [
  { id: 'most_filed', label: 'Most filed' },
  { id: 'most_rejected', label: 'Most rejected' },
  { id: 'below_2', label: 'Below two a day' },
]
const HINT: Record<Tab, string> = {
  most_filed: 'The ten guards who filed the most reports in this period.',
  most_rejected: 'The ten guards whose reports were turned back most often.',
  below_2: 'Guards with at least five duty days who averaged under two reports a day.',
}

type Props = {
  result: UirStatsResult
  showTable: boolean
  onToggleTable: (id: string) => void
  onViewAll?: (id: string) => void
  onDrill?: (card: string, drill: { key: 'guard'; value: string }[]) => void
  /** The page's inclusive date range; AI rates are fetched for it (3c). */
  range?: { from: string; to: string }
  /** Server-computed (uirAiRatesHint): false while both UIR switches are Off. A network hint, never the gate. */
  aiRatesHint?: boolean
}

export function GuardTable({ result, showTable, onToggleTable, onViewAll, onDrill, range, aiRatesHint }: Props) {
  const [tab, setTab] = useState<Tab>('most_filed')
  const rows: GuardRow[] = result.guards[tab] ?? []
  const dutyDayNoteId = useId()   // the default view's "Per duty day" header points at the note below the card

  const rates = useUirGuardRates(range?.from ?? '', range?.to ?? '', !!aiRatesHint && !!range)
  // Denied and "no data" are the same empty reply: show the columns only when there is something to show.
  const byGuard = rates.status === 'ready' && rates.byGuard.size > 0 ? rates.byGuard : null
  // ONE source for a guard's two AI cells: the default view's rows and the generated (table-view) table both use it.
  const cellsFor = useCallback((guardId: string): [string, string] => {
    const r = byGuard?.get(guardId)
    return r ? [rateCell(r.proposed, r.checked), rateCell(r.accepted, r.checked)] : ['—', '—']
  }, [byGuard])
  const coachingHref = (guardId: string) => `/dashboard/reports/securityassistant/uir/guards/${guardId}/history#ai-coaching`

  const table: ChartTable = useMemo(() => ({
    columns: ['Guard', 'Site', 'UIRs', 'Duty days', 'Per duty day (by duty day)', 'Rejected', 'With photos', ...(byGuard ? ['AI proposed', 'AI accepted'] : [])],
    rows: rows.map((g) => {
      const cells = [g.guard ?? g.guard_code ?? 'Guard', g.site, g.n, g.guard_days, g.per_duty_day, g.rejected, g.with_photo]
      if (!byGuard) return cells
      return [...cells, ...cellsFor(g.guard_id)]
    }),
  }), [rows, byGuard, cellsFor])

  return (
    <div className="min-w-0 space-y-2">
      <ChartCard id="guards" title="Guards" tag="internal" table={table} showTable={showTable}
        onToggleTable={onToggleTable} onViewAll={onViewAll} state={rows.length ? 'ready' : 'empty'}
        hint={<span>{HINT[tab]}</span>}
        summary={tab === 'below_2'
          ? `${fmtInt(rows.length)} guards on duty are filing fewer than the two reports a day the rule asks for.`
          : `The ten busiest filers in this view, ordered by ${tab === 'most_rejected' ? 'how often their reports were turned back' : 'how many they filed'}.`}
        actions={
          <ToggleGroup type="single" value={tab} onValueChange={(v) => v && setTab(v as Tab)} className="shrink-0">
            {TABS.map((t) => (
              <ToggleGroupItem key={t.id} value={t.id} aria-label={t.label} className={cn(TAP_MD, 'px-2 text-xs')}>{t.label}</ToggleGroupItem>
            ))}
          </ToggleGroup>
        }>
        <div className="-mx-1 overflow-x-auto">
          <Table>
            <TableHeader><TableRow>
              <TableHead>Guard</TableHead><TableHead>Site</TableHead>
              <TableHead className="text-right">UIRs</TableHead><TableHead className="text-right">Duty days</TableHead>
              <TableHead className="text-right" title={DUTY_DAY_RULE_TEXT} aria-describedby={dutyDayNoteId}>Per duty day</TableHead><TableHead className="text-right">Rejected</TableHead>
              <TableHead className="text-right">Photos</TableHead>
              {byGuard && <><TableHead className="text-right">AI proposed</TableHead><TableHead className="text-right">AI accepted</TableHead><TableHead>Coaching</TableHead></>}
            </TableRow></TableHeader>
            <TableBody>
              {rows.map((g) => (
                <TableRow key={g.guard_id} data-testid={`guard-row-${g.guard_id}`}
                  className={onDrill ? cn(TAP_ROW_MD, ROW_ACTIVATION_CLASS) : ''}
                  {...rowActivation(onDrill ? () => onDrill('guards', [{ key: 'guard', value: g.guard_id }]) : undefined)}>
                  {/* A hidden name falls back to the guard code, then to a neutral word. */}
                  <TableCell className="text-blue-700">{g.guard ?? g.guard_code ?? 'Guard'}
                    {g.guard && g.guard_code && <span className="ml-2 text-xs text-gray-500">{g.guard_code}</span>}
                  </TableCell>
                  <TableCell className="max-w-[180px] truncate">{g.site ?? '—'}</TableCell>
                  <TableCell className="text-right tabular-nums">{fmtInt(g.n)}</TableCell>
                  <TableCell className="text-right tabular-nums">{fmtInt(g.guard_days)}</TableCell>
                  <TableCell className={cn('text-right tabular-nums', g.per_duty_day !== null && g.per_duty_day < 2 && 'text-amber-800')}>
                    {g.per_duty_day === null ? '—' : g.per_duty_day.toFixed(2)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{fmtInt(g.rejected)}</TableCell>
                  <TableCell className="text-right tabular-nums">{fmtPct(g.with_photo, g.n)}</TableCell>
                  {byGuard && (() => {
                    const [proposed, accepted] = cellsFor(g.guard_id)
                    return (
                      <>
                        <TableCell className="text-right tabular-nums">{proposed}</TableCell>
                        <TableCell className="text-right tabular-nums">{accepted}</TableCell>
                        <TableCell>
                          <Link href={coachingHref(g.guard_id)} className={cn('inline-flex items-center text-xs text-blue-700 underline', TAP_MD)}>Coaching →{' '}<span className="sr-only">for {g.guard ?? g.guard_code ?? 'Guard'}</span></Link>
                        </TableCell>
                      </>
                    )
                  })()}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </ChartCard>
      {/* OUTSIDE ChartCard: in table view ChartCard replaces its children with the generated table, which would drop all of this. */}
      {rows.length > 0 && (
        <p id={dutyDayNoteId} data-testid="duty-day-rate-note" className="text-xs text-gray-500">
          Per duty day: {DUTY_DAY_RULE_TEXT} It can differ from UIRs ÷ duty days.
        </p>
      )}
      {byGuard && (
        <p data-testid="ai-rates-note" className="text-xs text-gray-500">
          AI rates count UIRs by incident date in the selected range and ignore the other filters on this page (status, risk, client…). Under 5 checked UIRs shows counts instead of percentages.
        </p>
      )}
      {rates.status === 'too_long' && <p className="text-xs text-gray-500">Range too long for AI rates (the limit is 400 days).</p>}
      {rates.status === 'error' && <p className="text-xs text-gray-500">AI rates couldn&apos;t be loaded.</p>}
      {showTable && byGuard && (
        <p data-testid="ai-coaching-links" className="flex flex-wrap items-center gap-x-3 text-xs text-gray-600">
          <span>Coaching cards:</span>
          {rows.map((g) => (
            <Link key={g.guard_id} href={coachingHref(g.guard_id)} className={cn('inline-flex items-center text-blue-700 underline', TAP_MD)}>{g.guard ?? g.guard_code ?? 'Guard'}</Link>
          ))}
        </p>
      )}
    </div>
  )
}
