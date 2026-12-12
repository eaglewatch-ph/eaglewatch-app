import { ChartCard } from '@/components/stats/ChartCard'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { fmtDays, fmtPct, shortDate } from '@/lib/ci-stats/format'
import type { CiStatsResult } from '@/lib/ci-stats/types'
export function LagCard({ kpis, lagFrom, target, awaiting, onPickAwaiting, onViewAll, showTable, onToggleTable }: { kpis: Pick<CiStatsResult['kpis'], 'lag_n' | 'lag_p50_d' | 'lag_within'>; lagFrom: string; target: number; awaiting: CiStatsResult['delivery']['awaiting']; onPickAwaiting?: () => void; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const table = { columns: ['Measure', 'Value'], rows: [['Resolved since', shortDate(lagFrom)], ['Cases measured', kpis.lag_n], ['Median days resolved → emailed', kpis.lag_p50_d == null ? null : Number(kpis.lag_p50_d.toFixed(1))], [`Within ${target} d`, fmtPct(kpis.lag_within, kpis.lag_n)], ['Resolved, not yet emailed', awaiting.length]] }
  return (
    <ChartCard id="lag" title="Resolved → emailed lag" tag="internal" hint={<span>from {shortDate(lagFrom)} — earlier sends were a bulk catch-up</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={kpis.lag_n || awaiting.length ? 'ready' : 'empty'} emptyText={`Nothing resolved since ${shortDate(lagFrom)} in this view.`}
      summary={`Median ${fmtDays(kpis.lag_p50_d)} from resolution to the client email; ${awaiting.length} still awaiting.`}>
      {/* No role="img" here. It presents its whole subtree as one atomic image, which
          would swallow the Awaiting button's name and role — the pattern this card would
          otherwise be the sixth instance of. These three tiles are plain text with their
          own labels, and ChartCard's sr-only summary above already states the sentence a
          role="img" label would have duplicated. */}
      <div className="grid grid-cols-3 gap-2 text-sm">
        <div className="rounded-md border p-2"><div className="text-[11px] uppercase text-gray-500">Median</div><div className="text-lg font-semibold tabular-nums">{fmtDays(kpis.lag_p50_d)}</div></div>
        <div className="rounded-md border p-2"><div className="text-[11px] uppercase text-gray-500">Within {target} d</div><div className="text-lg font-semibold tabular-nums">{fmtPct(kpis.lag_within, kpis.lag_n)}</div></div>
        {/* This card is two cohorts (lib/ci-stats/basis.ts): the first two tiles are the
            median over reports EMAILED in the window, the third is the live
            resolved-not-yet-emailed stock. Only the third has its own drill — the other
            two are rates over the card's default cohort, which "View all" already opens.
            Same destination the L5 notable-change lands on, so the insight and the tile
            that states its number agree. */}
        {onPickAwaiting && awaiting.length
          ? <button type="button" onClick={onPickAwaiting} className={cn(TAP_MD, 'block h-auto rounded-md border p-2 text-left hover:border-blue-300 hover:bg-gray-50')}><div className="text-[11px] uppercase text-gray-500">Awaiting email</div><div className="text-lg font-semibold tabular-nums text-blue-700">{awaiting.length}</div></button>
          : <div className="rounded-md border p-2"><div className="text-[11px] uppercase text-gray-500">Awaiting email</div><div className="text-lg font-semibold tabular-nums">{awaiting.length}</div></div>}
      </div>
    </ChartCard>
  )
}
