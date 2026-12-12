'use client'
import { useMemo } from 'react'
import { fmtInt, fmtPct } from '@/lib/uir-stats/format'
import { quadrantPoints } from '@/lib/uir-stats/where-when'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import type { Drill } from '@/lib/uir-stats/view'
import { Quadrant } from './charts/Quadrant'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

type Props = { result: UirStatsResult; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void; onDrill: (card: string, drill: Drill[]) => void }

export function QuadrantCard({ result, showTable, onToggleTable, onViewAll, onDrill }: Props) {
  const { points, mx, my, table, talk } = useMemo(() => {
    const q = quadrantPoints(result.sites, 5)
    const table: ChartTable = { columns: ['Site', 'UIRs per guard-day', 'Red+Blue %', 'Guards', 'UIRs'], rows: q.points.map((p) => [p.site, p.x, p.y, p.r, p.n]) }
    // Top-left: files little (below the x median) but what it files is serious (above the y median).
    const talk = q.mx !== null && q.my !== null ? q.points.filter((p) => p.x < q.mx! && p.y > q.my!).sort((a, b) => b.y - a.y) : []
    return { ...q, table, talk }
  }, [result])
  return (
    <ChartCard id="quadrants" title="Site quadrants" tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={points.length ? 'ready' : 'empty'}
      hint={<span>one dot per site (≥ 5 UIRs) · click to open</span>}
      summary={`${fmtInt(points.length)} sites plotted; medians ${mx?.toFixed(2) ?? '—'} UIRs per guard-day and ${my?.toFixed(0) ?? '—'} % Red+Blue. ${talk.length} sites file little but serious.`}>
      <Quadrant points={points} mx={mx} my={my} height={280} onPick={(p) => p.detachment_id && onDrill('quadrants', [{ key: 'det', value: p.detachment_id }])} />
      <p className="text-xs text-gray-600">
        Top-left is the quadrant to talk about: sites that file little but what they file is serious{talk.length ? ` — ${talk.slice(0, 3).map((p) => `${p.site} (${fmtPct(p.y, 100)})`).join(', ')}${talk.length > 3 ? ` and ${talk.length - 3} more` : ''}` : ' (none right now)'}. Dot size is the number of guards who sounded off there; the dashed lines are the medians of the plotted sites.
      </p>
    </ChartCard>
  )
}
