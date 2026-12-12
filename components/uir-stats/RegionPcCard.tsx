'use client'
import { useMemo } from 'react'
import { fmtInt, fmtPct } from '@/lib/uir-stats/format'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import type { Drill } from '@/lib/uir-stats/view'
import { BarList, type BarListRow } from './BarList'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

export const UNLINKED_LABEL = 'No store record linked'
type Props = { result: UirStatsResult; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void; onDrill: (card: string, drill: Drill[]) => void }

export function RegionPcCard({ result, showTable, onToggleTable, onViewAll, onDrill }: Props) {
  const { regions, pcs, unlinked, total, table } = useMemo(() => {
    const rows = result.by_region_pc
    const total = rows.reduce((a, r) => a + r.n, 0)
    const unlinked = rows.filter((r) => r.region === null && r.pc === null).reduce((a, r) => ({ n: a.n + r.n, sites: a.sites + r.sites }), { n: 0, sites: 0 })
    const byRegion = new Map<string, number>(), byPc = new Map<string, number>()
    for (const r of rows) {
      if (r.region) byRegion.set(r.region, (byRegion.get(r.region) ?? 0) + r.n)
      if (r.pc) byPc.set(r.pc, (byPc.get(r.pc) ?? 0) + r.n)
    }
    const regions: BarListRow[] = Array.from(byRegion, ([region, n]) => ({ key: `r-${region}`, label: region, value: n, bold: true, onClick: () => onDrill('where-region', [{ key: 'region', value: region }]) })).sort((a, b) => b.value - a.value)
    const pcs: BarListRow[] = Array.from(byPc, ([pc, n]) => ({ key: `p-${pc}`, label: pc, value: n, onClick: () => onDrill('where-region', [{ key: 'pc', value: pc }]) })).sort((a, b) => b.value - a.value)
    // The gap bucket is ALWAYS last and never cut (spec §2 item 17, memory: half of McDo volume is unlinked).
    if (unlinked.n > 0) pcs.push({ key: 'unlinked', label: UNLINKED_LABEL, value: unlinked.n, color: '#d97706', sub: `${unlinked.sites} sites` })
    const table: ChartTable = { columns: ['Region', 'PC', 'UIRs', 'Red+Blue', 'Rejected', 'Sites'], rows: rows.map((r) => [r.region ?? UNLINKED_LABEL, r.pc ?? '—', r.n, r.red_blue, r.rejected, r.sites]) }
    return { regions, pcs, unlinked, total, table }
  }, [result, onDrill])
  const max = Math.max(1, ...regions.map((r) => r.value), ...pcs.map((r) => r.value))
  return (
    <ChartCard id="where-region" title="McDonald's region and PC" tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={total ? 'ready' : 'empty'}
      hint={<span>from the ROG store directory</span>}
      summary={`${fmtInt(total)} McDonald's UIRs; ${fmtPct(unlinked.n, total)} come from ${unlinked.sites} sites with no store record linked.`}>
      {regions.length > 0 && <BarList rows={regions} max={max} />}
      <BarList rows={pcs} max={max} className={regions.length ? 'mt-2' : ''} />
      {unlinked.n > 0 && (
        <p className="text-xs text-gray-600">
          <b className="text-amber-700">{fmtPct(unlinked.n, total)}</b> of McDonald&apos;s volume is from detachments not yet linked to a row in the store directory, so it has no region or PC. Linking them is a one-time master-list fix; PR3&apos;s Data quality section lists the offenders.
        </p>
      )}
    </ChartCard>
  )
}
