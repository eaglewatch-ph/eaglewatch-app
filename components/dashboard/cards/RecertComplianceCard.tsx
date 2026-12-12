// components/dashboard/cards/RecertComplianceCard.tsx
// Admin-dashboard recert scorecard (PR7a: point-in-time; PR7b adds a 14-day
// sparkline). Zero-prop async RSC; reads its own cache'd getHealthCard('recertCompliance').
// Mirrors ComplianceScorecardCard. Complements the "Guards overdue for a refresher"
// anomaly (a problem-flag) with a positive scorecard.
import { getHealthCard } from '@/lib/dashboard/health/load'
import { CardShell } from '@/components/dashboard/CardShell'
import { RECERT_SLA_TARGET } from '@/lib/training/recert'
import { TrendSparkline } from '@/components/dashboard/TrendSparkline'

export async function RecertComplianceCard() {
  const d = await getHealthCard('recertCompliance')

  if (!d || d.unavailable) {
    return (
      <CardShell
        cardKey="recert-compliance"
        title="Recert compliance"
        subtitle="Active workforce up-to-date on recurring modules"
        heroNum="—"
        severity="ok"
        spanCols={2}
        asOfMs={d?.asOfMs ?? Date.now()}
      >
        <p className="mt-2 text-xs text-gray-400">Unavailable — data could not be loaded.</p>
      </CardShell>
    )
  }

  const rate = d.rate
  const severity = rate == null ? 'ok' : rate < RECERT_SLA_TARGET - 20 ? 'danger' : rate < RECERT_SLA_TARGET ? 'warn' : 'ok'

  return (
    <CardShell
      cardKey="recert-compliance"
      title="Recert compliance"
      subtitle={`SLA target ≥ ${RECERT_SLA_TARGET}% · active workforce up-to-date`}
      heroNum={rate == null ? '—' : `${rate.toFixed(1)}%`}
      severity={severity}
      spanCols={2}
      asOfMs={d.asOfMs}
      viewAllHref="/dashboard/admin/training/analytics"
      viewAllLabel="Analytics →"
    >
      {rate == null ? (
        <p className="mt-2 text-xs text-gray-400">No recurring modules configured — assign cadences to begin tracking.</p>
      ) : (
        <div className="mt-2">
          <div className="flex items-center justify-between gap-2">
            <TrendSparkline points={d.sparkline} width={96} height={20} color="text-indigo-500" />
            {d.deltaPts != null && (
              <span
                className={`text-xs font-semibold tabular-nums ${
                  d.deltaPts > 0 ? 'text-emerald-600' : d.deltaPts < 0 ? 'text-red-600' : 'text-gray-400'
                }`}
              >
                {d.deltaPts > 0 ? '+' : d.deltaPts < 0 ? '−' : '±'}
                {Math.abs(d.deltaPts)} pts <span className="font-normal text-gray-400">vs 4 wks ago</span>
              </span>
            )}
          </div>
          <ul className="mt-2 space-y-1.5 text-sm">
            <li className="flex items-center justify-between">
              <span className="text-gray-600">Overdue guards</span>
              <span className="tabular-nums font-semibold text-red-600">{d.overdueGuards}</span>
            </li>
            <li className="flex items-center justify-between">
              <span className="text-gray-600">Guards with a recurring cert</span>
              <span className="tabular-nums font-semibold text-gray-700">{d.totalGuards}</span>
            </li>
          </ul>
        </div>
      )}
    </CardShell>
  )
}
