import { ChartCard } from '@/components/stats/ChartCard'
import { fmtPct } from '@/lib/ci-stats/format'
import type { CiStatsResult } from '@/lib/ci-stats/types'
const SHOWN = 12
export function GuardCtrlByType({ rows, onViewAll, showTable, onToggleTable }: { rows: CiStatsResult['guard_ctrl_by_type']; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const sorted = [...rows].filter((r) => r.n >= 2).sort((a, b) => b.controllable / b.n - a.controllable / a.n)
  const table = { columns: ['Type', 'Rated', 'Guard-controllable (≥ 7)', 'Share'], rows: sorted.map((r) => [r.type, r.n, r.controllable, fmtPct(r.controllable, r.n)]) }
  return (
    <ChartCard id="ctrl_type" title="Guard-controllable share by type" tag="client" hint={<span>guard rating ≥ 7 · types with ≥ 2 rated · {sorted.length > SHOWN ? `top ${SHOWN} of ${sorted.length} types` : `${sorted.length} type${sorted.length === 1 ? '' : 's'}`} · table shows all</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={sorted.length ? 'ready' : 'empty'} emptyText="No guard ratings in this view."
      summary={`${sorted[0]?.type ?? 'No type'} is the most guard-controllable.`}>
      {/* The label named EVERY type while the chart drew twelve, so a screen reader
          was read a ranking it could not see the shape of. Both are the shown set. */}
      <div className="grid gap-1.5" role="img" aria-label={sorted.slice(0, SHOWN).map((r) => `${r.type} ${fmtPct(r.controllable, r.n)}`).join(', ')}>
        {sorted.slice(0, SHOWN).map((r) => (
          <div key={r.type} className="grid grid-cols-[minmax(0,160px)_1fr_56px] items-center gap-2 text-[13px]"><span className="truncate">{r.type}</span><span className="h-4 rounded bg-gray-100"><span className="block h-full rounded bg-violet-600" style={{ width: `${(r.controllable / r.n) * 100}%` }} /></span><span className="text-right tabular-nums">{fmtPct(r.controllable, r.n)}</span></div>
        ))}
      </div>
    </ChartCard>
  )
}
