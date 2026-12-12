'use client'
// app/dashboard/reports/securityassistant/payroll/stats/StatsView.tsx
// Client composition for the SA payroll stats dashboard. Receives plain
// serializable data from the server page (RSC boundary — no functions).

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { rollupAvailableKpis } from '@/lib/sa-payroll/stats'
import { formatMins } from '@/lib/sa-payroll/format'
import { SaStatsBars } from '@/components/reports/sa-payroll/SaStatsBars'
import { IdleHeatmap } from '@/components/reports/sa-payroll/IdleHeatmap'
import StatsPickerBar from './StatsPickerBar'
import KpiStrip from './KpiStrip'
import StatsTable from './StatsTable'
import IdleGapsDialog from './IdleGapsDialog'
import TrendsSection from './TrendsSection'
import SaDetailView from './SaDetailView'
import type { StatsViewProps } from './types'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

// Metric colors (dataviz-validated): Active blue, Idle recessive gray,
// OT yellow (direct labels are the low-contrast relief).
const COLOR_ACTIVE = '#2a78d6'
const COLOR_IDLE = '#c3c2b7'
const COLOR_OT = '#eda100'

export default function StatsView(props: StatsViewProps) {
  const { mode, period, periods, rows, trends, pdfHref, gridHrefBase, statsHrefBase, idleAnomalyPct } = props
  const [idleDialogSa, setIdleDialogSa] = useState<string | null>(null)

  // SAs whose hours could not be read are left out of the totals, charts and heatmap (their zeros are placeholders).
  const { kpis: rollup, excluded } = useMemo(() => rollupAvailableKpis(rows), [rows])
  const allExcluded = rows.length > 0 && excluded === rows.length
  const readable = useMemo(() => rows.filter((r) => !r.hoursUnavailable), [rows])

  const workedIdleRows = useMemo(() =>
    [...readable]
      .sort((a, b) => b.kpis.workedMins - a.kpis.workedMins)
      .map((r) => ({
        name: r.name,
        active: r.kpis.activeMins,
        idle: r.kpis.idleMins,
        total: r.kpis.workedMins,
      })), [readable])

  const otRows = useMemo(() =>
    readable
      .filter((r) => r.kpis.otMins > 0)
      .sort((a, b) => b.kpis.otMins - a.kpis.otMins)
      .map((r) => ({ name: r.name, ot: r.kpis.otMins })), [readable])

  const heatmapRows = useMemo(
    () => readable.map((r) => ({ saId: r.saId, name: r.name, bins: r.bins })),
    [readable],
  )

  if (mode !== 'rollup') {
    const row = rows[0]
    const trend = trends[0]
    return (
      <SaDetailView
        mode={mode}
        row={row}
        trend={trend}
        period={period}
        periods={periods}
        gridHrefBase={gridHrefBase}
        statsHrefBase={statsHrefBase}
      />
    )
  }

  const dialogRow = idleDialogSa ? rows.find((r) => r.saId === idleDialogSa) ?? null : null

  return (
    <div className="p-4 md:p-6 space-y-4">
      <div className="flex flex-wrap items-start gap-3 justify-between">
        <div>
          <h1 className="text-xl font-bold text-gray-900">SA Payroll Stats</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            {period.period_code} · {period.start_date} → {period.end_date} · {rows.length} SAs
          </p>
        </div>
        <Link
          href={`${gridHrefBase}?period=${period.id}`}
          className={cn('inline-flex items-center text-sm border border-gray-300 rounded-lg px-3 py-2 bg-white hover:bg-gray-50 text-gray-700', TAP_ALWAYS)}
        >
          ← Payroll grid
        </Link>
      </div>

      <StatsPickerBar periods={periods} periodId={period.id} />

      <KpiStrip kpis={rollup} saCount={rows.length} excludedCount={excluded} unavailable={allExcluded} />

      <div className="grid lg:grid-cols-2 gap-4">
        <section className="rounded-xl border border-gray-200 bg-white p-3">
          <h2 className="text-sm font-semibold text-gray-900 mb-1">Worked hours — active vs idle</h2>
          <p className="text-[11px] text-gray-500 mb-2">Idle is insight-only; on duty is paid either way.</p>
          {allExcluded ? <p className="text-sm text-gray-500">Hours unavailable.</p> : (
            <SaStatsBars
              rows={workedIdleRows}
              yKey="name"
              series={[
                { dataKey: 'active', label: 'Active', color: COLOR_ACTIVE },
                { dataKey: 'idle', label: 'Idle', color: COLOR_IDLE },
              ]}
              stacked
              labelKey="total"
              height={Math.max(160, workedIdleRows.length * 30 + 60)}
            />
          )}
        </section>
        <section className="rounded-xl border border-gray-200 bg-white p-3">
          <h2 className="text-sm font-semibold text-gray-900 mb-1">Overtime leaders</h2>
          <p className="text-[11px] text-gray-500 mb-2">
            Beyond the regular-duty threshold, per duty.
            {allExcluded ? ' Hours unavailable.' : otRows.length === 0 ? (excluded > 0 ? ' No overtime among the SAs whose hours loaded.' : ' No overtime this period.') : ''}
          </p>
          {allExcluded ? null : (
            <SaStatsBars
              rows={otRows}
              yKey="name"
              series={[{ dataKey: 'ot', label: 'Overtime', color: COLOR_OT }]}
              labelKey="ot"
              height={Math.max(160, otRows.length * 30 + 40)}
            />
          )}
        </section>
      </div>

      <section className="rounded-xl border border-gray-200 bg-white p-3">
        <h2 className="text-sm font-semibold text-gray-900 mb-1">Idle heatmap — hour of day (PHT)</h2>
        <p className="text-[11px] text-gray-500 mb-3">
          Total idle minutes per hour slot across the period. Darker = more idle. Total idle: {allExcluded ? '—' : formatMins(rollup.idleMins)}{excluded > 0 ? ` (${excluded} SA${excluded === 1 ? '' : 's'} left out — hours unavailable)` : ''}.
        </p>
        {allExcluded ? <p className="text-sm text-gray-500">Hours unavailable.</p> : <IdleHeatmap rows={heatmapRows} emptyText={excluded > 0 ? 'No idle time among the SAs whose hours loaded.' : undefined} />}
      </section>

      <StatsTable
        rows={rows}
        periodId={period.id}
        gridHrefBase={gridHrefBase}
        statsHrefBase={statsHrefBase}
        pdfHref={pdfHref}
        onIdleClick={setIdleDialogSa}
        idleAnomalyPct={idleAnomalyPct}
      />

      <TrendsSection trends={trends} />

      {dialogRow && (
        <IdleGapsDialog
          name={dialogRow.name}
          gaps={dialogRow.idleGaps}
          onClose={() => setIdleDialogSa(null)}
        />
      )}
    </div>
  )
}
