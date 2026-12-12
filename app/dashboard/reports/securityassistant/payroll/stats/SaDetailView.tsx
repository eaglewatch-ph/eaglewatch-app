'use client'
// app/dashboard/reports/securityassistant/payroll/stats/SaDetailView.tsx
// One-SA stats: the SA self-view AND the elevated ?sa= drill-down share
// this layout — same KPI strip, own multi-period trend, own idle gap list.

import Link from 'next/link'
import { PhtTime } from '@/components/datetime/PhtTime'
import { formatMins } from '@/lib/sa-payroll/format'
import { IdleHeatmap } from '@/components/reports/sa-payroll/IdleHeatmap'
import StatsPickerBar from './StatsPickerBar'
import KpiStrip from './KpiStrip'
import TrendsSection from './TrendsSection'
import type { SaStatsRowData, SaTrendRowData, StatsPeriod } from './types'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export default function SaDetailView({ mode, row, trend, period, periods, gridHrefBase, statsHrefBase }: {
  mode: 'detail' | 'self'
  row: SaStatsRowData
  trend: SaTrendRowData
  period: StatsPeriod
  periods: StatsPeriod[]
  gridHrefBase: string
  statsHrefBase: string
}) {
  const byDate = new Map<string, typeof row.idleGaps>()
  for (const g of row.idleGaps) {
    const list = byDate.get(g.workDate)
    if (list) list.push(g)
    else byDate.set(g.workDate, [g])
  }

  return (
    <div className="p-4 md:p-6 space-y-4">
      <div className="flex flex-wrap items-start gap-3 justify-between">
        <div>
          <h1 className="text-xl font-bold text-gray-900">
            {mode === 'self' ? 'My Payroll Stats' : `SA Stats — ${row.name}`}
          </h1>
          <p className="text-sm text-gray-500 mt-0.5">
            {row.name} · {period.period_code} · {period.start_date} → {period.end_date}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {mode === 'detail' && (
            <Link href={`${statsHrefBase}?period=${period.id}`}
              className={cn('inline-flex items-center text-sm border border-gray-300 rounded-lg px-3 py-2 bg-white hover:bg-gray-50 text-gray-700', TAP_ALWAYS)}>
              ← All SAs
            </Link>
          )}
          <Link
            href={mode === 'detail' ? `${gridHrefBase}?period=${period.id}&sa=${row.saId}` : `${gridHrefBase}?period=${period.id}`}
            className={cn('inline-flex items-center text-sm border border-gray-300 rounded-lg px-3 py-2 bg-white hover:bg-gray-50 text-gray-700', TAP_ALWAYS)}
          >
            Payroll grid
          </Link>
        </div>
      </div>

      <StatsPickerBar periods={periods} periodId={period.id} saId={mode === 'detail' ? row.saId : undefined} />

      <KpiStrip kpis={row.kpis} streakDays={row.streakDays} unavailable={row.hoursUnavailable} />

      <TrendsSection trends={[trend]} />

      {row.hoursUnavailable ? (
        // The page already raises the one red alert for this; here only say what is missing.
        <p className="rounded-xl border border-gray-200 bg-white p-3 text-sm text-gray-600">
          Hours unavailable — idle hours and idle gaps are not shown.
        </p>
      ) : (
      <>
      <section className="rounded-xl border border-gray-200 bg-white p-3">
        <h2 className="text-sm font-semibold text-gray-900 mb-1">Idle by hour of day (PHT)</h2>
        <p className="text-[11px] text-gray-500 mb-3">Darker = more idle. Insight only — on duty is paid either way.</p>
        <IdleHeatmap rows={[{ saId: row.saId, name: row.name, bins: row.bins }]} />
      </section>

      <section className="rounded-xl border border-gray-200 bg-white p-3">
        <h2 className="text-sm font-semibold text-gray-900 mb-1">Idle gaps</h2>
        <p className="text-[11px] text-gray-500 mb-3">
          {row.idleGaps.length} gaps · {formatMins(row.kpis.idleMins)} total. Log activities as they happen and the gaps close.
        </p>
        {row.idleGaps.length === 0 ? (
          <p className="text-sm text-gray-500">No idle gaps this period. 🎉</p>
        ) : (
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {[...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, list]) => (
              <div key={date} className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
                <div className="text-xs font-semibold text-gray-700 mb-1">{date}</div>
                <ul className="space-y-1">
                  {list.map((g, i) => (
                    <li key={i} className="flex items-center justify-between text-xs">
                      <span className="tabular-nums text-gray-600">
                        <PhtTime value={g.startAt} /> → <PhtTime value={g.endAt} />
                      </span>
                      <span className="font-medium text-slate-700 tabular-nums">{formatMins(g.mins)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </section>
      </>
      )}
    </div>
  )
}
