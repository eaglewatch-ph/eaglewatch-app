// components/dashboard/cards/AttritionMixCard.tsx
// Attrition Mix — RSC wrapper. Stacked bar by exit reason, last 6 months.

import { CardShell } from '../CardShell'
import { HealthBarChart } from '../charts/HealthBarChart'
import { getHealthCard } from '@/lib/dashboard/health/load'
import type { HealthBarChartRow, BarSeries } from '../charts/HealthBarChart'

const SERIES: BarSeries[] = [
  { dataKey: 'resigned',       label: 'Resigned',       color: 'hsl(var(--chart-1))' },
  { dataKey: 'dismissed',      label: 'Dismissed',      color: 'hsl(var(--chart-2))' },
  { dataKey: 'backout',        label: 'Backout',        color: 'hsl(var(--chart-3))' },
  { dataKey: 'awol_permanent', label: 'AWOL (Perm)',    color: 'hsl(var(--chart-4))' },
  { dataKey: 'deceased',       label: 'Deceased',       color: 'hsl(var(--chart-5))' },
]

export async function AttritionMixCard() {
  const attrition = await getHealthCard('attrition')

  if (!attrition || attrition.unavailable) {
    return (
      <CardShell
        cardKey="attrition-mix"
        title="Attrition Mix"
        subtitle="Exits by reason · last 6 months"
        heroNum="—"
        severity="ok"
        spanCols={2}
        asOfMs={attrition?.asOfMs ?? Date.now()}
      >
        <p className="text-xs text-gray-400 mt-2">Unavailable — data could not be loaded.</p>
      </CardShell>
    )
  }

  // Build plain serializable rows for the chart (string keys only, no functions)
  const rows: HealthBarChartRow[] = attrition.months.map(m => ({
    month: m.label,                 // display label e.g. "Jan '26"
    resigned:       m.resigned,
    dismissed:      m.dismissed,
    backout:        m.backout,
    awol_permanent: m.awol_permanent,
    deceased:       m.deceased,
  }))

  const severity = attrition.totalLast6Mo >= 30 ? 'danger' : attrition.totalLast6Mo >= 10 ? 'warn' : 'ok'

  return (
    <CardShell
      cardKey="attrition-mix"
      title="Attrition Mix"
      subtitle={`${attrition.totalLast6Mo} exits last 6 months`}
      heroNum={attrition.totalLast6Mo}
      severity={severity}
      spanCols={2}
      asOfMs={attrition.asOfMs}
    >
      <HealthBarChart
        rows={rows}
        xKey="month"
        series={SERIES}
        stacked={true}
        height={150}
        // 5 stacked series, so the single-series tooltipRatioKey can't address
        // them — this asks the chart to divide each segment by its own month's
        // total. Answers "was that a bad month, or just a bad reason?", which
        // stacked bars of raw counts can't: a tall AWOL block in a heavy month
        // and a tall one in a light month look identical.
        tooltipShareOfTotal={{ noun: 'exit' }}
      />
    </CardShell>
  )
}
