'use client'
import { useMemo } from 'react'
import { fmtInt, fmtPct } from '@/lib/uir-stats/format'
import type { UirStatsTargets } from '@/lib/uir-stats/targets'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import type { Drill } from '@/lib/uir-stats/view'
import { BarList, type BarListRow } from './BarList'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

const SHOWN = 8
/** Sites below this many UIRs are too small to rank fairly and are left to the table twin / View all. */
const MIN_UIRS = 10

/** `targets` is the LIVE admin-edited set, not a local constant — see QualityGauges. */
type Props = { result: UirStatsResult; targets: UirStatsTargets; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void; onDrill: (card: string, drill: Drill[]) => void }

export function EvidenceBySite({ result, targets, showTable, onToggleTable, onViewAll, onDrill }: Props) {
  const target = targets.photoRate
  const { rows, table, below } = useMemo(() => {
    const eligible = result.sites.filter((s) => s.n >= MIN_UIRS).map((s) => ({ ...s, rate: s.with_photo / s.n })).sort((a, b) => a.rate - b.rate || b.n - a.n)
    const rows: BarListRow[] = eligible.slice(0, SHOWN).map((s) => ({
      key: s.detachment_id ?? s.site, label: s.site, value: s.rate, sub: `${fmtInt(s.with_photo)}/${fmtInt(s.n)}`,
      color: s.rate < target ? '#d97706' : '#047857',
      onClick: s.detachment_id ? () => onDrill('evidence', [{ key: 'det', value: s.detachment_id as string }]) : undefined,
    }))
    const table: ChartTable = { columns: ['Site', 'UIRs', 'With photos', 'Photo rate'], rows: [...result.sites].sort((a, b) => (a.n ? a.with_photo / a.n : 0) - (b.n ? b.with_photo / b.n : 0)).map((s) => [s.site, s.n, s.with_photo, fmtPct(s.with_photo, s.n)]) }
    return { rows, table, below: eligible.filter((s) => s.rate < target).length }
  }, [result, target, onDrill])
  // The card is empty when there are NO SITES — not when no site clears the
  // ranking floor. ChartCard renders the table twin only in the 'ready' state,
  // so keying `empty` off the ranked rows told a viewer with 30 small sites
  // "No UIRs match these filters" AND hid the 30-row table behind "Show as
  // table". The bar list explains itself instead.
  const rankable = rows.length > 0
  return (
    <ChartCard id="evidence" title="Evidence by site" tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={result.sites.length ? 'ready' : 'empty'}
      hint={<span>photo rate · lowest first · sites with ≥ {MIN_UIRS} UIRs</span>}
      summary={rankable
        ? `${below} sites are below the ${Math.round(target * 100)} % photo target; the lowest is ${rows[0]?.label ?? 'none'} at ${rows[0] ? `${Math.round(rows[0].value * 100)} %` : '—'}.`
        : `No site has ${MIN_UIRS} or more UIRs in this view, so none can be ranked; all ${fmtInt(result.sites.length)} sites are in the table.`}>
      {rankable
        ? <BarList rows={rows} max={1} fmt={(v) => `${Math.round(v * 100)} %`} />
        : <p className="py-4 text-center text-sm text-gray-500">No site has {MIN_UIRS} or more UIRs in this view — too few to rank fairly. Choose &ldquo;Show as table&rdquo; for all {fmtInt(result.sites.length)} sites.</p>}
      <p className="text-xs text-gray-500">Below the {Math.round(target * 100)} % target is amber. A site with low photo evidence is a site whose reports the client will question first.</p>
    </ChartCard>
  )
}
