'use client'
import { useMemo } from 'react'
import { RISK_BAND_HEX } from '@/types/reports'
import { paretoCut } from '@/lib/uir-stats/where-when'
import { fmtInt, fmtPct } from '@/lib/uir-stats/format'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import { Pareto, type ParetoRow } from './charts/Pareto'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

const HEX: Record<string, string> = { ...RISK_BAND_HEX, none: '#9ca3af' }
const SHOWN = 15

type Props = { result: UirStatsResult; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void }

export function ParetoCard({ result, showTable, onToggleTable, onViewAll }: Props) {
  const { rows, cut, table } = useMemo(() => {
    const all = result.pareto
    const cut = paretoCut(all)
    const rows: ParetoRow[] = all.slice(0, SHOWN).map((r) => {
      const type = r.type ?? 'No type'
      return { type, short: type.length > 14 ? `${type.slice(0, 13)}…` : type, n: r.n, cum: Math.round(r.cum_share * 100), color: HEX[r.risk] ?? HEX.none }
    })
    const table: ChartTable = { columns: ['Incident type', 'UIRs', 'Share', 'Cumulative'], rows: all.map((r) => [r.type ?? 'No type', r.n, fmtPct(r.n, result.kpis.total), `${(r.cum_share * 100).toFixed(1)} %`]) }
    return { rows, cut, table }
  }, [result])
  const n = result.pareto.length
  return (
    <ChartCard id="pareto" title="Which types make up 80 %" tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={n ? 'ready' : 'empty'}
      hint={<span>{n > SHOWN ? `top ${SHOWN} of ${n} types` : `${n} types`} · line = cumulative share</span>}
      summary={`${cut} of ${n} incident types account for 80 % of all ${fmtInt(result.kpis.total)} UIRs.`}>
      <Pareto rows={rows} height={240} />
      <p className="text-xs text-gray-600"><b>{cut}</b> of {n} types reach 80 %{cut > 0 && cut <= n ? `; the line crosses at “${result.pareto[cut - 1].type ?? 'No type'}”` : ''}. Everything to the right is the long tail.</p>
    </ChartCard>
  )
}
