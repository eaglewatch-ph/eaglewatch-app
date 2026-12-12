// app/api/cron/coverage-health-refresh/route.ts
//
// Vercel-Cron-triggered worker for the Map View P3 coverage-health snapshot.
// Hourly it recomputes detachment_coverage_health for every active detachment
// (authorized = IDOF perm+temp day+night today; on_duty = on_duty/issued_assignment_order)
// so the detachment map can colour pins green/amber/red/grey without running the
// per-site coverage query 304× on map-open.
//
// Sprint 8 PR2: the same hourly tick also maintains the IDOF coverage KPI series
// (idof_authorized_total + idof_deployed_total in kpi_daily_snapshots):
//   - Today's values are upserted on every tick (hourly freshness).
//   - Missing past days self-heal automatically (60-day lookback window).
//
// Bearer auth, admin-client guard, heartbeat, and run-outcome recording live
// in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { coverageHealthRefresh } from '@/lib/cron-health/registry'
import { refreshCoverageHealthSnapshot } from '@/lib/detachments/coverage-health-refresh'
import { refreshIdofKpiSnapshots } from '@/lib/detachments/idof-kpi-snapshot'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// Two sequential refreshes per tick + one-time 60d KPI backfill; match sibling crons.
export const maxDuration = 300

export const GET = withCronHealth(coverageHealthRefresh, async (sb) => {
  const result = await refreshCoverageHealthSnapshot(sb)
  // Deliberately fail-loud: a KPI failure fails the whole tick (even though the
  // coverage refresh above already committed) so cron-health records it; the
  // next hourly tick redoes both halves harmlessly.
  const idofKpis = await refreshIdofKpiSnapshots(sb)
  return { ...result, idofKpis }
})
