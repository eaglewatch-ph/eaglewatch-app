// components/dashboard/cards/HiringFunnelCard.tsx
// Hiring Funnel — RSC wrapper. Horizontal bars per pipeline stage.

import { CardShell } from '../CardShell'
import { HealthBarChart } from '../charts/HealthBarChart'
import { getHealthCard } from '@/lib/dashboard/health/load'
import type { HealthBarChartRow, BarSeries } from '../charts/HealthBarChart'
import { sharePct } from '@/lib/dashboard/health/share'

export async function HiringFunnelCard() {
  const hiring = await getHealthCard('hiring')

  if (!hiring || hiring.unavailable) {
    return (
      <CardShell
        cardKey="hiring-funnel"
        title="Hiring Funnel"
        subtitle="Guards in each pipeline stage"
        heroNum="—"
        severity="ok"
        spanCols={2}
        asOfMs={hiring?.asOfMs ?? Date.now()}
      >
        <p className="text-xs text-gray-400 mt-2">Unavailable — data could not be loaded.</p>
      </CardShell>
    )
  }

  // Build plain serializable rows for the chart (no functions).
  // `share` is pre-divided here — tooltipRatioKey takes a row KEY, not a
  // function. Denominator is computeHiring's `total`, i.e. the sum of the
  // four stage counts, which is exactly the number the subtitle prints, so a
  // reader can check the arithmetic against what's on screen.
  const rows: HealthBarChartRow[] = hiring.stages.map(s => {
    const share = sharePct(s.count, hiring.total)
    return {
      stage: s.label,
      count: s.count,
      ...(share != null ? { share } : {}),
    }
  })

  const series: BarSeries[] = [
    { dataKey: 'count', label: 'Guards', color: 'hsl(var(--chart-1))' },
  ]

  return (
    <CardShell
      cardKey="hiring-funnel"
      title="Hiring Funnel"
      subtitle={`${hiring.total.toLocaleString()} guards in pipeline`}
      heroNum={hiring.total}
      severity="ok"
      spanCols={2}
      asOfMs={hiring.asOfMs}
    >
      <HealthBarChart
        rows={rows}
        xKey="stage"
        series={series}
        layout="vertical"
        height={150}
        // "Share of pipeline", NOT a conversion rate: these stages are a
        // snapshot of where guards stand right now, not one cohort flowing
        // through, so stage-to-stage percentages would be a false claim.
        tooltipRatioKey={{ key: 'share', label: 'Share of pipeline', suffix: '%' }}
      />
    </CardShell>
  )
}
