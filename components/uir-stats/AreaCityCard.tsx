'use client'
import { useMemo, useState } from 'react'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { fmtInt, fmtPct } from '@/lib/uir-stats/format'
import { nestAreaCity, treemapData, AREA_ORDER } from '@/lib/uir-stats/where-when'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import type { Drill } from '@/lib/uir-stats/view'
import { BarList, type BarListRow } from './BarList'
import { TreemapChart } from './charts/TreemapChart'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

const CITIES_SHOWN = 4
type Mode = 'bars' | 'treemap'
type Props = { result: UirStatsResult; isAdmin: boolean; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void; onDrill: (card: string, drill: Drill[]) => void }

export function AreaCityCard({ result, isAdmin, showTable, onToggleTable, onViewAll, onDrill }: Props) {
  const [mode, setMode] = useState<Mode>('bars')
  const { tree, rows, table, top } = useMemo(() => {
    const tree = nestAreaCity(result.by_area_city)
    const max = Math.max(1, ...tree.map((a) => a.n))
    const rows: BarListRow[] = []
    for (const a of tree) {
      rows.push({ key: `a-${a.area}`, label: a.area, value: a.n, tail: a.rejected, bold: true, onClick: () => onDrill('where-area', [{ key: 'area', value: a.area }]) })
      a.cities.slice(0, CITIES_SHOWN).forEach((c) => rows.push({ key: `c-${a.area}-${c.city}`, label: c.city, value: c.n, indent: true, onClick: () => onDrill('where-area', [{ key: 'area', value: a.area }, { key: 'city', value: c.city }]) }))
      const rest = a.cities.slice(CITIES_SHOWN)
      if (rest.length) rows.push({ key: `m-${a.area}`, label: `${rest.length} more ${rest.length === 1 ? 'city' : 'cities'}`, value: rest.reduce((s, c) => s + c.n, 0), indent: true, muted: true, onClick: () => onDrill('where-area', [{ key: 'area', value: a.area }]) })
    }
    // Areas with nothing still get a muted zero row so "Visayas · Mindanao 0" reads as a fact, not a gap.
    const empty = AREA_ORDER.filter((x) => x !== 'Unknown' && !tree.some((a) => a.area === x))
    if (empty.length) rows.push({ key: 'empty', label: empty.join(' · '), value: 0, muted: true })
    const table: ChartTable = { columns: ['Area', 'City', 'Site', 'UIRs', 'Red+Blue', 'Rejected'], rows: result.by_area_city.map((r) => [r.area, r.city, r.site, r.n, r.red_blue, r.rejected]) }
    return { tree, rows: rows.map((r) => ({ ...r })), table, top: tree[0], max }
  }, [result, onDrill])
  return (
    <ChartCard id="where-area" title="By area and city" tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={result.by_area_city.length ? 'ready' : 'empty'}
      summary={top ? `${top.area} leads with ${fmtInt(top.n)} UIRs (${fmtPct(top.n, result.kpis.total)}); the red tail on each bar is the rejected share.` : 'No sites.'}
      actions={
        <div className="flex items-center gap-2">
          <ToggleGroup type="single" value={mode} onValueChange={(v) => v && setMode(v as Mode)} aria-label="Show as">
            <ToggleGroupItem value="bars" className={cn(TAP_MD, 'text-xs')}>Bars</ToggleGroupItem>
            <ToggleGroupItem value="treemap" className={cn(TAP_MD, 'text-xs')}>Treemap</ToggleGroupItem>
          </ToggleGroup>
          {isAdmin && <a href="/dashboard/admin/clients/detachments?view=map" className={cn(TAP_MD, 'inline-flex items-center rounded px-2 text-xs font-medium text-blue-700 hover:underline')} title="Opens the detachments map (the UIR lens is phase 2)">Map ↗</a>}
        </div>
      }>
      {mode === 'bars'
        ? <BarList rows={rows} />
        : <TreemapChart data={treemapData(tree)} height={280} onLeaf={(id) => onDrill('where-area', [{ key: 'det', value: id }])} />}
      <p className="text-xs text-gray-500">{mode === 'bars' ? 'Bar = total; red tail = rejected share. Click an area or city to see its UIRs.' : 'Boxes are sized by count and shaded by Red+Blue share (paler = fewer critical). Click a site.'}</p>
    </ChartCard>
  )
}
