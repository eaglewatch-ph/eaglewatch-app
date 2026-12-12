// components/dashboard/cards/ComplianceScorecardCard.tsx
// §3.6 — three compliance rows (DAR today, sound-off McDo+PS, open IAS /
// pending violations) + combined headline score (mean of available %s;
// IAS shown as a count, excluded from the score). TrendSparkline is a pure
// SVG client-safe component — no recharts needed here.

import Link from 'next/link'
import { getHealthCard } from '@/lib/dashboard/health/load'
import { CardShell } from '@/components/dashboard/CardShell'
import { TrendSparkline } from '@/components/dashboard/TrendSparkline'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export async function ComplianceScorecardCard() {
  const scorecard = await getHealthCard('scorecard')

  if (!scorecard || scorecard.unavailable) {
    return (
      <CardShell
        cardKey="compliance-scorecard"
        title="Compliance Scorecard"
        subtitle="DAR · sound-off · open discipline"
        heroNum="—"
        severity="ok"
        spanCols={2}
        asOfMs={scorecard?.asOfMs ?? Date.now()}
      >
        <p className="text-xs text-gray-400 mt-2">Unavailable — data could not be loaded.</p>
      </CardShell>
    )
  }

  const score = scorecard.combinedScore
  const severity = score == null ? 'ok' : score < 60 ? 'danger' : score < 85 ? 'warn' : 'ok'

  return (
    <CardShell
      cardKey="compliance-scorecard"
      title="Compliance Scorecard"
      subtitle="Mean of available compliance %s · IAS shown as count"
      heroNum={score == null ? '—' : `${score}%`}
      severity={severity}
      spanCols={2}
      asOfMs={scorecard.asOfMs}
      viewAllHref="/dashboard/admin/manhour/dar"
      viewAllLabel="DAR dashboard →"
    >
      <ul className="mt-2 space-y-2">
        {scorecard.metrics.map(m => (
          <li key={m.key} className="flex items-center justify-between gap-2">
            <Link href={m.href} className={cn('block min-w-0 flex-1 hover:underline', TAP_MD)}>
              <span className="block truncate text-sm text-gray-800">{m.label}</span>
              <span className="block text-[11px] text-gray-400">{m.detail}</span>
            </Link>
            <span className="flex items-center gap-2 shrink-0">
              <TrendSparkline points={m.sparkline} />
              <span className="tabular-nums text-sm font-semibold text-gray-700 w-10 text-right">
                {m.pct == null ? '—' : `${m.pct}%`}
              </span>
            </span>
          </li>
        ))}
        <li className="flex items-center justify-between gap-2 border-t border-gray-100 pt-2">
          <Link href="/dashboard/admin/deployment/discipline-cases" className={cn('block min-w-0 flex-1 hover:underline', TAP_MD)}>
            <span className="block truncate text-sm text-gray-800">Open IAS / pending violations</span>
            <span className="block text-[11px] text-gray-400">awaiting action · biometric pending</span>
          </Link>
          <span className="tabular-nums text-sm font-semibold text-gray-700 shrink-0">
            {scorecard.openIasCount} / {scorecard.pendingViolationsCount}
          </span>
        </li>
      </ul>
    </CardShell>
  )
}
