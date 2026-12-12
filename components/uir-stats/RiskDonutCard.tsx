'use client'
import { useMemo } from 'react'
import { RISK_BAND_HEX } from '@/types/reports'
import { fmtInt, fmtPct } from '@/lib/uir-stats/format'
import { RISK_KEYS, type RiskKey, type UirStatsResult } from '@/lib/uir-stats/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { RiskDonut, type DonutSlice } from './charts/RiskDonut'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'
import { RiskSwatch } from './TypeMatrix'

const HEX: Record<RiskKey, string> = { ...RISK_BAND_HEX, none: '#9ca3af' }
const LABEL: Record<RiskKey, string> = { blue: 'Blue · highly critical', red: 'Red · high', orange: 'Orange · medium', green: 'Green · low', none: 'No code' }

type Props = { result: UirStatsResult; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void; onDrill?: (card: string, drill: { key: 'risk'; value: RiskKey }[]) => void }

export function RiskDonutCard({ result, showTable, onToggleTable, onViewAll, onDrill }: Props) {
  const { slices, table, total } = useMemo(() => {
    const totals = new Map<RiskKey, number>()
    for (const r of result.series_risk) totals.set(r.risk, (totals.get(r.risk) ?? 0) + r.n)
    const total = Array.from(totals.values()).reduce((a, b) => a + b, 0)
    const slices: DonutSlice[] = RISK_KEYS.map((k) => ({ key: k, label: LABEL[k], value: totals.get(k) ?? 0, color: HEX[k] }))
    const table: ChartTable = { columns: ['Risk code', 'UIRs', 'Share'], rows: slices.map((s) => [s.label, s.value, fmtPct(s.value, total)]) }
    return { slices, table, total }
  }, [result])
  const rb = result.kpis.red_blue
  return (
    <ChartCard id="riskmix" title="Risk mix" tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={total ? 'ready' : 'empty'}
      hint={<span>{fmtPct(rb, total)} Red + Blue</span>}
      summary={`Of ${fmtInt(total)} UIRs, ${fmtPct(rb, total)} are Red or Blue; ${slices.map((s) => `${s.label.split(' ·')[0]} ${fmtInt(s.value)}`).join(', ')}.`}>
      <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[160px_1fr]">
        <RiskDonut slices={slices} total={total} size={160} />
        <table className="w-full text-[13px]">
          <tbody>
            {slices.map((s) => (
              <tr key={s.key} className="border-t border-gray-100 first:border-0">
                <td className="py-1">
                  {onDrill
                    ? <button type="button" onClick={() => onDrill('riskmix', [{ key: 'risk', value: s.key as RiskKey }])} className={cn(TAP_MD, 'inline-flex items-center gap-1.5 text-left text-blue-700 hover:underline')}><RiskSwatch risk={s.key as RiskKey} /> {s.label}</button>
                    : <span className="inline-flex items-center gap-1.5"><RiskSwatch risk={s.key as RiskKey} /> {s.label}</span>}
                </td>
                <td className="py-1 text-right font-semibold tabular-nums">{fmtInt(s.value)}</td>
                <td className="py-1 text-right tabular-nums text-gray-500">{fmtPct(s.value, total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </ChartCard>
  )
}
