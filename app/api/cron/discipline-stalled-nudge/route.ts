// app/api/cron/discipline-stalled-nudge/route.ts
// Daily (05:00 PHT) Vercel cron: auto-nudge stalled discipline cases. Bearer
// auth, admin-client guard, heartbeat, and run-outcome recording live in
// withCronHealth (the wrapper's cron.health.discipline-stalled-nudge.last_cron_at
// heartbeat replaces the old bespoke discipline.autonudge.last_cron_at stamp).
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { disciplineStalledNudge } from '@/lib/cron-health/registry'
import { todayPHT } from '@/lib/datetime/pht'
import { runDisciplineAutonudge } from '@/lib/discipline/automation-run'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(disciplineStalledNudge, async (sb) => {
  const today = todayPHT()
  return { ...(await runDisciplineAutonudge(sb, { today, dryRun: false })) }
})
