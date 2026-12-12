// components/dashboard/cards/ManhourTrendCard.tsx
// §3.1 — billed vs actual manhours per half-month bucket (trailing 8, leading
// pre-DTR-era buckets trimmed). Snapshot-fed: manhour_period_totals via the
// daily cron. RSC — chart rendering delegated to the client HealthLineChart.

import { getHealthCard } from '@/lib/dashboard/health/load'
import { CardShell } from '@/components/dashboard/CardShell'
import { HealthLineChart, type LineSeries, type HealthLineChartRow } from '@/components/dashboard/charts/HealthLineChart'

const SERIES: LineSeries[] = [
  { dataKey: 'billed', label: 'Billed (IDOF)', color: 'hsl(var(--chart-1))' },
  { dataKey: 'actual', label: 'Actual (DTR)', color: 'hsl(var(--chart-2))' },
]

export async function ManhourTrendCard() {
  const manhourTrend = await getHealthCard('manhourTrend')

  if (!manhourTrend || manhourTrend.unavailable) {
    return (
      <CardShell
        cardKey="manhour-trend"
        title="Manhour Trend"
        subtitle="Billed vs actual hours per half-month period"
        heroNum="—"
        severity="ok"
        spanCols={2}
        asOfMs={manhourTrend?.asOfMs ?? Date.now()}
      >
        <p className="text-xs text-gray-400 mt-2">Unavailable — data could not be loaded.</p>
      </CardShell>
    )
  }

  const delta = manhourTrend.currentDeltaHrs
  const heroNum = delta == null ? '—' : `${delta > 0 ? '+' : ''}${delta.toLocaleString()} hrs`

  // Augmentation (tenant-paid, positive) / Temporary reduction (negative) —
  // a SEPARATE labelled figure, never folded into billed (owner decision
  // 2026-09-24). Hidden when zero (the common case: no temporary IDOF lines
  // active in the current bucket).
  const tempHrs = manhourTrend.currentTemporaryHrs
  const tempLabel = tempHrs != null && tempHrs > 0.05
    ? `+${tempHrs.toLocaleString()} hrs Augmentation (tenant-paid)`
    : tempHrs != null && tempHrs < -0.05
      ? `${tempHrs.toLocaleString()} hrs Temporary reduction`
      : null

  return (
    <CardShell
      cardKey="manhour-trend"
      title="Manhour Trend"
      subtitle={`Billed vs actual hours per half-month period${manhourTrend.currentLabel ? ` · current: ${manhourTrend.currentLabel}` : ''} — deviation vs. permanent + temporary authorization`}
      heroNum={heroNum}
      severity="ok"
      spanCols={2}
      asOfMs={manhourTrend.asOfMs}
      viewAllHref="/dashboard/admin/manhour"
      viewAllLabel="Manhour section →"
    >
      {tempLabel && (
        <p className={`text-xs font-medium mt-1 ${tempHrs! > 0 ? 'text-emerald-600' : 'text-amber-600'}`}>
          {tempLabel}
        </p>
      )}
      {manhourTrend.points.length === 0 ? (
        <p className="text-xs text-gray-400 mt-2">
          No snapshot data yet — the daily cron populates this card after its first run.
        </p>
      ) : (
        <HealthLineChart
          rows={manhourTrend.points as unknown as HealthLineChartRow[]}
          xKey="label"
          series={SERIES}
          height={150}
        />
      )}
    </CardShell>
  )
}
