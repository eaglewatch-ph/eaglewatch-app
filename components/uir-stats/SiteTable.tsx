'use client'
import { useMemo, useState } from 'react'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { TAP_MD, TAP_ROW_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { fmtInt, fmtPct, sentenceCase } from '@/lib/uir-stats/format'
import { rankSites, siteScore, SITE_MODES, SITE_MODE_LABEL, type SiteMode } from '@/lib/uir-stats/where-when'
import type { SiteRow, UirStatsResult } from '@/lib/uir-stats/types'
import type { Drill } from '@/lib/uir-stats/view'
import { rowActivation, ROW_ACTIVATION_CLASS } from '@/components/stats/row-activation'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

const SHOWN = 10
type Col = 'site' | 'n' | 'per_gd' | 'rb' | 'rej' | 'score'
const COLS: { key: Col; label: string; mode?: SiteMode }[] = [
  { key: 'site', label: 'Site' }, { key: 'n', label: 'UIRs', mode: 'most' }, { key: 'per_gd', label: 'Per guard-day', mode: 'per_gd' },
  { key: 'rb', label: 'Red+Blue' }, { key: 'rej', label: 'Rej.', mode: 'rejected' }, { key: 'score', label: 'Risk score', mode: 'weighted' },
]
function colValue(s: SiteRow, c: Col): number | string {
  switch (c) {
    case 'site': return s.site
    case 'n': return s.n
    case 'per_gd': return siteScore(s, 'per_gd')
    case 'rb': return s.n ? s.red_blue / s.n : 0
    case 'rej': return s.rejected
    case 'score': return siteScore(s, 'weighted')
  }
}
const fmtGd = (v: number) => (v < 0 ? '—' : v.toFixed(v >= 10 ? 0 : v >= 1 ? 1 : 2))

type Props = { result: UirStatsResult; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void; onDrill: (card: string, drill: Drill[]) => void }

export function SiteTable({ result, showTable, onToggleTable, onViewAll, onDrill }: Props) {
  const [mode, setMode] = useState<SiteMode>('most')
  // A mode picks the default sort column; clicking a header overrides it until the mode changes.
  const [sort, setSort] = useState<{ col: Col; dir: 'asc' | 'desc' } | null>(null)
  const active: { col: Col; dir: 'asc' | 'desc' } = sort ?? { col: COLS.find((c) => c.mode === mode)!.key, dir: 'desc' }
  // ONE ordering feeds both twins. The table used to call rankSites() itself and
  // ignore `sort`, so clicking "Rejected" and then "Show as table" changed the
  // leading site — and the table twin IS the accessible equivalent of the chart,
  // so the two disagreeing is the a11y guarantee breaking, not a cosmetic slip.
  const ordered = useMemo(() => (
    sort
      ? [...result.sites].sort((a, b) => { const x = colValue(a, sort.col), y = colValue(b, sort.col); const d = typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number); return sort.dir === 'asc' ? d : -d })
      : rankSites(result.sites, mode)
  ), [result, mode, sort])
  const rows = useMemo(() => ordered.slice(0, SHOWN), [ordered])
  const table: ChartTable = useMemo(() => ({
    columns: ['Site', 'Client', 'UIRs', 'Guard-days', 'Per guard-day', 'Red+Blue %', 'Rejected', 'Risk score', 'Photo %'],
    rows: ordered.map((s) => [s.site, s.client, s.n, s.guard_days, fmtGd(siteScore(s, 'per_gd')), fmtPct(s.red_blue, s.n), s.rejected, fmtGd(siteScore(s, 'weighted')), fmtPct(s.with_photo, s.n)]),
  }), [ordered])
  const onHeader = (c: Col) => setSort((s) => (s?.col === c ? { col: c, dir: s.dir === 'desc' ? 'asc' : 'desc' } : { col: c, dir: c === 'site' ? 'asc' : 'desc' }))
  const ariaSort = (c: Col) => (active.col === c ? (active.dir === 'asc' ? 'ascending' : 'descending') : 'none')
  // #1123 made the table twin follow the clicked sort; the accessible summary still
  // named the MODE's ranking, so a screen-reader user was told the wrong thing about
  // a list they cannot see — the half of the twin-parity rule that reads aloud.
  const sortLabel = sort
    ? `${sentenceCase(COLS.find((c) => c.key === sort.col)?.label ?? sort.col)}, ${sort.dir === 'asc' ? 'lowest first' : 'highest first'}`
    : sentenceCase(SITE_MODE_LABEL[mode])
  const top = rows[0]
  return (
    <ChartCard id="sites" title="Sites" tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={result.sites.length ? 'ready' : 'empty'}
      summary={top ? `Top site by ${sortLabel}: ${top.site} with ${fmtInt(top.n)} UIRs.` : 'No sites.'}
      actions={
        <ToggleGroup type="single" value={mode} onValueChange={(v) => { if (v) { setMode(v as SiteMode); setSort(null) } }} aria-label="Rank by">
          {SITE_MODES.map((m) => <ToggleGroupItem key={m} value={m} className={cn(TAP_MD, 'text-xs')}>{SITE_MODE_LABEL[m]}</ToggleGroupItem>)}
        </ToggleGroup>
      }>
      <div className="-mx-1 overflow-x-auto">
        <Table>
          <TableHeader><TableRow>
            {COLS.filter((c) => c.key !== 'score' || mode === 'weighted').map((c, i) => (
              <TableHead key={c.key} aria-sort={ariaSort(c.key)} className={i > 0 ? 'text-right' : ''}>
                <button type="button" onClick={() => onHeader(c.key)} className={cn(TAP_MD, 'inline-flex items-center gap-1 font-medium hover:underline')}>{c.label}{active.col === c.key && <span aria-hidden="true">{active.dir === 'asc' ? '↑' : '↓'}</span>}</button>
              </TableHead>
            ))}
          </TableRow></TableHeader>
          <TableBody>
            {rows.map((s) => (
              <TableRow key={s.detachment_id ?? s.site} className={cn(TAP_ROW_MD, s.detachment_id && ROW_ACTIVATION_CLASS)}
                {...rowActivation(s.detachment_id ? () => onDrill('sites', [{ key: 'det', value: s.detachment_id as string }]) : undefined)}>
                <TableCell className="text-blue-700">{s.site}</TableCell>
                <TableCell className="text-right tabular-nums">{fmtInt(s.n)}</TableCell>
                <TableCell className="text-right tabular-nums">{fmtGd(siteScore(s, 'per_gd'))}</TableCell>
                <TableCell className="text-right tabular-nums">{fmtPct(s.red_blue, s.n)}</TableCell>
                <TableCell className="text-right tabular-nums">{s.rejected ? fmtInt(s.rejected) : '—'}</TableCell>
                {mode === 'weighted' && <TableCell className="text-right tabular-nums">{fmtGd(siteScore(s, 'weighted'))}</TableCell>}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <p className="text-xs text-gray-500">&ldquo;Risk-weighted&rdquo; scores Blue 4 · Red 3 · Orange 2 · Green 1 per guard-day. Sites with no recorded guard-days (no live start sound-off and no confirmed attendance) show &ldquo;—&rdquo; per guard-day and sort last in the normalised modes.</p>
    </ChartCard>
  )
}
