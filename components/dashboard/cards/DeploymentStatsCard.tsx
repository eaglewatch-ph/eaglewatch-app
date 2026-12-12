// components/dashboard/cards/DeploymentStatsCard.tsx
// R10 — admin-dashboard summary of the Deployment Statistics page. Async RSC
// modeled on ManhourTrendCard: loads directly from lib/deployment-stats/load
// (no lib/dashboard/actions/ indirection). The numbers are shaped by
// lib/deployment-stats/dashboard-card.ts so weekly-import estimates read "≈". The card covers the
// 14 finished days ending YESTERDAY: today is still open, so it is neither loaded nor summed. Days no roster
// import has covered yet are read from the import state (an old schema answers []): the hero, sums and sparkline
// say so instead of printing a 0.
import Link from 'next/link'
import { CardShell } from '@/components/dashboard/CardShell'
import { TrendSparkline } from '@/components/dashboard/TrendSparkline'
import { loadStats, loadImportState, loadManualCoverage } from '@/lib/deployment-stats/load'
import {
  buildDeploymentStatsCardModel, deploymentCardWindow, DEPLOYMENT_CARD_ESTIMATE_NOTE,
} from '@/lib/deployment-stats/dashboard-card'
import { EXIT_METRICS } from '@/lib/deployment-stats/thresholds'
import {
  MANUAL_STALE_DAYS,
  manualFreshness,
  staleManualMetrics,
} from '@/lib/deployment-stats/manual-staleness'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { cn } from '@/lib/utils'
import { InfoIconPopover } from '@/components/admin/deployment-stats/InfoPopover'
import { TAP_MD } from '@/lib/ui/tap-target'

export async function DeploymentStatsCard() {
  const today = getRequestTodayPHT()
  const { from, to, yesterday } = deploymentCardWindow(today)

  const [rows, importState, { rows: manualCoverage }] = await Promise.all([
    loadStats({
      from,
      to,
      metricKeys: [...new Set([...EXIT_METRICS.map((m) => m.metricKey), 'movement_in', 'movement_out'])],
    }),
    loadImportState(from, yesterday),
    loadManualCoverage(),
  ])
  // Manual-entry staleness is about the calendar as it is now, so it keeps reading `today`.
  const stale = staleManualMetrics(manualFreshness(manualCoverage), today)

  // warnAt/dangerAt (3/6) must match the 'deployment-stats' CardDef in
  // lib/dashboard/card-registry.ts — warnAt also matches EXITS_WATCH_LEVEL
  // in lib/deployment-stats/thresholds.ts. The model applies them.
  const model = buildDeploymentStatsCardModel(rows, { from, yesterday }, importState)

  return (
    <CardShell
      cardKey="deployment-stats"
      title="Deployment statistics"
      subtitle={model.subtitle}
      heroNum={model.heroText}
      heroCaption={model.heroCaption ?? undefined}
      severity={model.severity}
      viewAllHref="/dashboard/admin/deployment/statistics"
      viewAllLabel="Open statistics"
      asOfMs={Date.now()}
      spanCols={1}
    >
      <div className="mt-2">
        <TrendSparkline points={model.exitsSpark} color="text-rose-500" breakAtNulls />
      </div>
      {model.exitsAwaitingNote && <p className="text-xs text-gray-500 mt-1">{model.exitsAwaitingNote}</p>}
      <p
        className="text-xs text-gray-400 mt-2"
        title={model.hasEstimate ? DEPLOYMENT_CARD_ESTIMATE_NOTE : undefined}
      >
        In {model.inText} · Out {model.outText} — {model.windowText}
        {model.hasEstimate && <span className="block mt-0.5">{DEPLOYMENT_CARD_ESTIMATE_NOTE}</span>}
      </p>
      {stale.length > 0 && (
        <p className="text-xs text-amber-600 mt-1">
          <Link
            href="/dashboard/admin/deployment/statistics/manual"
            className={cn('inline-flex items-center md:inline hover:underline', TAP_MD)}
          >
            {stale.length} manual stat{stale.length === 1 ? '' : 's'} stale ({MANUAL_STALE_DAYS}+ days) —
            open Manual Entry
          </Link>
          <InfoIconPopover
            align="start"
            label="Which manual stats are stale"
            contentLabel="Stale manual statistics"
            text={stale.map((f) => f.label)}
          />
        </p>
      )}
    </CardShell>
  )
}
