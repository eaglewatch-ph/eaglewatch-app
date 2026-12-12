// components/dashboard/cards/IdofCoverageTrendCard.tsx
// §3.2 — authorized headcount (IDOF, augmentation aware) vs deployed
// (pooled on-duty rule), rolling 60 days from kpi_daily_snapshots.
// Deployed history is sparse pre-launch (manual demand snapshots only) —
// connectNulls={false} renders honest gaps; series densifies daily.

import { getHealthCard } from '@/lib/dashboard/health/load'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { idofDeployedRuleNote } from '@/lib/detachments/idof-kpi-rule'
import { CardShell } from '@/components/dashboard/CardShell'
import { HealthLineChart, type LineSeries, type HealthLineChartRow } from '@/components/dashboard/charts/HealthLineChart'

const SERIES: LineSeries[] = [
  { dataKey: 'authorized', label: 'Authorized (IDOF)', color: 'hsl(var(--chart-1))' },
  { dataKey: 'deployed', label: 'Deployed', color: 'hsl(var(--chart-2))' },
]

export async function IdofCoverageTrendCard() {
  const idofCoverage = await getHealthCard('idofCoverage')

  if (!idofCoverage || idofCoverage.unavailable) {
    return (
      <CardShell
        cardKey="idof-coverage-trend"
        title="IDOF Coverage Trend"
        subtitle="Authorized vs deployed guards · rolling 60 days"
        heroNum="—"
        severity="ok"
        spanCols={2}
        asOfMs={idofCoverage?.asOfMs ?? Date.now()}
      >
        <p className="text-xs text-gray-400 mt-2">Unavailable — data could not be loaded.</p>
      </CardShell>
    )
  }

  const pct = idofCoverage.latestCoveragePct
  const note = idofDeployedRuleNote(getRequestTodayPHT())
  return (
    <CardShell
      cardKey="idof-coverage-trend"
      title="IDOF Coverage Trend"
      subtitle={`Authorized vs deployed guards · rolling 60 days${idofCoverage.latestAuthorized != null ? ` · ${idofCoverage.latestDeployed ?? '—'}/${idofCoverage.latestAuthorized} today` : ''}`}
      heroNum={pct == null ? '—' : `${pct}%`}
      severity="ok"
      spanCols={2}
      asOfMs={idofCoverage.asOfMs}
      viewAllHref="/dashboard/admin/clients/detachments"
      viewAllLabel="Detachments →"
    >
      {idofCoverage.points.length === 0 ? (
        <p className="text-xs text-gray-400 mt-2">
          No snapshot data yet — the hourly coverage cron populates this card after its first run.
        </p>
      ) : (
        <>
          <HealthLineChart
            rows={idofCoverage.points as unknown as HealthLineChartRow[]}
            xKey="label"
            series={SERIES}
            height={150}
            connectNulls={false}
          />
          {note && <p className="mt-1 text-[11px] text-gray-500" data-testid="idof-deployed-note">{note}</p>}
        </>
      )}
    </CardShell>
  )
}
