// components/dashboard/cards/WorkforceDonutCard.tsx
// Workforce Status Donut — RSC wrapper.
// Renders ONLY serializable props across the RSC→Client boundary.

import { CardShell } from '../CardShell'
import { HealthDonutChart } from '../charts/HealthDonutChart'
import { getHealthCard } from '@/lib/dashboard/health/load'

export async function WorkforceDonutCard() {
  const donut = await getHealthCard('donut')

  if (!donut || donut.unavailable) {
    return (
      <CardShell
        cardKey="workforce-status-donut"
        title="Workforce Status"
        subtitle="Guard headcount by 4-tier status"
        heroNum="—"
        severity="ok"
        spanCols={2}
        asOfMs={donut?.asOfMs ?? Date.now()}
      >
        <p className="text-xs text-gray-400 mt-2">Unavailable — data could not be loaded.</p>
      </CardShell>
    )
  }

  return (
    <CardShell
      cardKey="workforce-status-donut"
      title="Workforce Status"
      subtitle="Guard headcount by 4-tier status (active workforce = Tiers II+III)"
      heroNum={donut.activeTotal}
      severity="ok"
      spanCols={2}
      asOfMs={donut.asOfMs}
    >
      {/* All props are plain serializable data — no functions cross the RSC boundary */}
      <HealthDonutChart
        segments={donut.segments}
        centerValue={donut.activeTotal}
      />
    </CardShell>
  )
}
