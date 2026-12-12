// D11a/D13b: no "per guard-day" mode here on purpose. UIR's sibling SiteTable
// has one (siteScore/rankSites, mode 'per_gd'), but CiStatsResult['sites']
// (SiteRow in lib/ci-stats/types.ts) carries no guard_days at all — and
// guard_days is org-wide, unnarrowed by the D9 RLS policy, while the incident
// set IS narrowed, so a per-guard-day rate here would silently be wrong for a
// non-admin. Modes stay most/open/serious/oldest; see lib/ci-stats/scope.ts.
'use client'
import { useState } from 'react'
import Link from 'next/link'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { ChartCard } from '@/components/stats/ChartCard'
import { TAP_MD, TAP_ROW_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { fmtPctRound, fmtDays } from '@/lib/ci-stats/format'
import type { SiteRow } from '@/lib/ci-stats/types'
import { CritChip } from './CritChip'
import { rowActivation, ROW_ACTIVATION_CLASS } from '@/components/stats/row-activation'

type Mode = 'most' | 'open' | 'serious' | 'oldest'
const LABEL: Record<Mode, string> = { most: 'Most incidents', open: 'Most open', serious: 'Most serious', oldest: 'Oldest open' }

export function SitesCard({ sites, onPickSite, onViewAll, showTable, onToggleTable }: { sites: SiteRow[]; onPickSite: (detachmentId: string) => void; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const [mode, setMode] = useState<Mode>('most')
  // ONE ranking, three readers: the chart's fifteen rows, the table twin and the summary.
  // The twin used to be built from the raw `sites` array, so the card's four-way sort
  // toggle moved the chart and left the table in RPC order — a table reader could not
  // obtain the ranking the card was showing. The twin keeps EVERY site (a superset in the
  // same order is strictly more useful than the same truncation twice); the chart's cut is
  // announced in the hint rather than left silent.
  const ranked = [...sites].sort((a, b) => mode === 'most' ? b.n - a.n : mode === 'open' ? b.open - a.open : mode === 'serious' ? (b.median_crit ?? 0) - (a.median_crit ?? 0) : b.oldest_open_days - a.oldest_open_days)
  const sorted = ranked.slice(0, 15)
  // Rounded here as well as in the chart's CritChip: the same value rendered two ways in
  // one card is the disagreement this whole review is about.
  const table = { columns: ['Site', 'Incidents', 'Open', 'Median criticality', 'Oldest open (d)', 'Photo rate'], rows: ranked.map((s) => [s.site, s.n, s.open, s.median_crit == null ? null : Math.round(s.median_crit), s.oldest_open_days, fmtPctRound(s.photo_rate)]) }
  return (
    <ChartCard id="sites" title="Sites" tag="client" hint={<span>{sites.length > 15 ? `top 15 of ${sites.length} sites` : `${sites.length} site${sites.length === 1 ? '' : 's'}`} · table shows all</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={sites.length ? 'ready' : 'empty'} emptyText="No sites in this view."
      actions={<ToggleGroup type="single" value={mode} onValueChange={(v) => v && setMode(v as Mode)} aria-label="Sort sites">{(Object.keys(LABEL) as Mode[]).map((m) => <ToggleGroupItem key={m} value={m} className={TAP_MD}>{LABEL[m]}</ToggleGroupItem>)}</ToggleGroup>}
      summary={`${sorted[0]?.site ?? 'No site'} leads by ${LABEL[mode].toLowerCase()}.`}>
      <div className="-mx-1 overflow-x-auto">
        <Table>
          <TableHeader><TableRow><TableHead>Site</TableHead><TableHead className="text-right">CIs</TableHead><TableHead className="text-right">Open</TableHead><TableHead>Median crit</TableHead><TableHead className="text-right">Oldest open</TableHead><TableHead className="text-right">Photos</TableHead></TableRow></TableHeader>
          <TableBody>
            {sorted.map((s) => (
              <TableRow key={s.detachment_id ?? s.site} className={cn(TAP_ROW_MD, s.detachment_id && ROW_ACTIVATION_CLASS)} {...rowActivation(s.detachment_id ? () => onPickSite(s.detachment_id as string) : undefined)}>
                <TableCell>{s.detachment_id ? <Link href={`/dashboard/admin/clients/detachments/${s.detachment_id}`} onClick={(e) => e.stopPropagation()} className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:underline')}>{s.site}</Link> : <i className="text-amber-700">{s.site}</i>}</TableCell>
                <TableCell className="text-right tabular-nums">{s.n}</TableCell>
                <TableCell className="text-right tabular-nums">{s.open}</TableCell>
                <TableCell><CritChip value={s.median_crit == null ? null : Math.round(s.median_crit)} /></TableCell>
                <TableCell className="text-right tabular-nums">{s.oldest_open_days ? fmtDays(s.oldest_open_days, 0) : '—'}</TableCell>
                <TableCell className="text-right tabular-nums">{fmtPctRound(s.photo_rate)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </ChartCard>
  )
}
