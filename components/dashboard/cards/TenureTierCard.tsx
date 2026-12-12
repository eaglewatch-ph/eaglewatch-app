// components/dashboard/cards/TenureTierCard.tsx
// Tenure Tiers — RSC wrapper. Links to the drill page.

import { CardShell } from '../CardShell'
import { HealthBarChart } from '../charts/HealthBarChart'
import { getHealthCard } from '@/lib/dashboard/health/load'
import type { HealthBarChartRow, BarSeries } from '../charts/HealthBarChart'
import { sharePct } from '@/lib/dashboard/health/share'

const SERIES: BarSeries[] = [
  { dataKey: 'count', label: 'Guards', color: 'hsl(var(--chart-1))' },
]

export async function TenureTierCard() {
  const tenure = await getHealthCard('tenure')

  if (!tenure || tenure.unavailable) {
    return (
      <CardShell
        cardKey="tenure-tiers"
        title="Tenure Distribution"
        subtitle="Active + temp-inactive guards by tenure band"
        heroNum="—"
        severity="ok"
        spanCols={2}
        asOfMs={tenure?.asOfMs ?? Date.now()}
      >
        <p className="text-xs text-gray-400 mt-2">Unavailable — data could not be loaded.</p>
      </CardShell>
    )
  }

  // Build plain serializable rows for the chart (no functions).
  // `share` is pre-divided here because tooltipRatioKey takes a row KEY, not a
  // function — a function prop wouldn't survive the RSC boundary. The bands
  // partition the same row set computeTenure sums into `total`, so the five
  // shares add up to 100% of the number in the subtitle.
  const rows: HealthBarChartRow[] = tenure.bands.map(b => {
    const share = sharePct(b.count, tenure.total)
    return {
      band: b.band,
      count: b.count,
      // Omitted (not zeroed) when there's no usable denominator — the chart
      // skips a non-numeric ratio key, so the tooltip drops the line instead
      // of claiming "0%".
      ...(share != null ? { share } : {}),
    }
  })

  return (
    <CardShell
      cardKey="tenure-tiers"
      title="Tenure Distribution"
      subtitle={`${tenure.total.toLocaleString()} active + temp-inactive guards`}
      heroNum={tenure.total}
      severity="ok"
      spanCols={2}
      viewAllHref="/dashboard/admin/health/tenure"
      viewAllLabel="Per-detachment breakdown →"
      asOfMs={tenure.asOfMs}
    >
      <HealthBarChart
        rows={rows}
        xKey="band"
        series={SERIES}
        layout="vertical"
        height={150}
        // No tooltipCountKey: the bar value IS the headcount, so a count line
        // would read "412 · 412 guards". The share is the part the reader
        // otherwise has to work out against the subtitle.
        tooltipRatioKey={{ key: 'share', label: 'Share of workforce', suffix: '%' }}
      />
    </CardShell>
  )
}
