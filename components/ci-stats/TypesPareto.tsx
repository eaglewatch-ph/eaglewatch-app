// Step 5 (types section): which incident types make up 80 % of volume. Reuses
// the shared components/uir-stats/charts/Pareto primitive (widened with an
// optional `label` prop, plan amendments D12b) rather than forking a
// components/stats/ParetoChart — D2's "generic primitive" call was right for
// Pareto even though it was wrong for Quadrant (D12a). `type_totals` arrives
// from ci_stats() already sorted by n desc; cum / short are computed here
// because the RPC's shape has no pre-computed cum_share (unlike UIR's `pareto`).
import { useMemo } from 'react'
import { Pareto, type ParetoRow } from '@/components/uir-stats/charts/Pareto'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'
import { fmtPct, fmtPctRound } from '@/lib/ci-stats/format'
import { RISK_BAND_HEX } from '@/types/reports'
import type { CiStatsResult } from '@/lib/ci-stats/types'

const HEX: Record<string, string> = { ...RISK_BAND_HEX, none: '#9ca3af' }
const SHOWN = 15

export function TypesPareto({ types, onViewAll, showTable, onToggleTable }: { types: CiStatsResult['type_totals']; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const { rows, cut, table } = useMemo(() => {
    const total = types.reduce((a, r) => a + r.n, 0) || 1
    let cum = 0
    const withCum = types.map((r) => { cum += r.n; return { ...r, cumShare: cum / total } })
    const cut = withCum.findIndex((r) => r.cumShare >= 0.8 - 1e-9)
    const rows: ParetoRow[] = withCum.slice(0, SHOWN).map((r) => ({ type: r.type, short: r.type.length > 14 ? `${r.type.slice(0, 13)}…` : r.type, n: r.n, cum: Math.round(r.cumShare * 100), color: HEX[r.risk] ?? HEX.none }))
    const table: ChartTable = { columns: ['Incident type', 'Incidents', 'Share', 'Cumulative'], rows: withCum.map((r) => [r.type, r.n, fmtPct(r.n, total), fmtPctRound(r.cumShare)]) }
    return { rows, cut: cut < 0 ? types.length : cut + 1, table }
  }, [types])
  const n = types.length
  return (
    <ChartCard id="pareto" title="Which types make up 80 %" tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={n ? 'ready' : 'empty'} emptyText="No critical incidents match these filters."
      hint={<span>{n > SHOWN ? `top ${SHOWN} of ${n} types` : `${n} types`} · line = cumulative share</span>}
      summary={`${cut} of ${n} incident types account for 80 % of all critical incidents.`}>
      <div role="img" aria-label={`Pareto of ${n} incident types by volume, top ${rows.length} shown: ${rows.map((r) => `${r.type} ${r.n}`).join(', ')}. Cumulative-share line crosses 80% at ${cut} of ${n} types.`}>
        <Pareto rows={rows} height={240} label="Critical incidents" />
      </div>
      {/* The crossing type is found over ALL types but only the first 15 are drawn, so
          past the 15th this sentence named a type that is not on the chart and invited
          the reader to look for it. Name it only when it is visible; say where it is
          otherwise. */}
      <p className="text-xs text-gray-600"><b>{cut}</b> of {n} types reach 80 %{cut > 0 && cut <= rows.length ? `; the line crosses at “${types[cut - 1]?.type ?? 'No type'}”` : cut > rows.length ? `, past the ${rows.length} drawn here — choose “Show as table” to see where` : ''}. Everything to the right is the long tail.</p>
    </ChartCard>
  )
}
