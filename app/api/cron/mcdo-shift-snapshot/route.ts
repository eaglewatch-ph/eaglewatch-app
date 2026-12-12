// Daily Vercel-Cron worker: stamps today's shift-mix snapshot (per region +
// Combined) for BOTH store-shift clients — McDonald's and Planet Sports — so
// each client Dashboard's trend accrues forward history. One route/heartbeat/
// schedule covers both (spec §6); rows land in the multi-client
// `mcdo_shift_snapshots` table keyed by client_name. Bearer auth, admin-client
// guard, heartbeat and run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { mcdoShiftSnapshot } from '@/lib/cron-health/registry'
import { snapshotShiftMix } from '@/lib/store-shifts/shift-snapshot'
import { MCDO_CONFIG, PS_CONFIG } from '@/lib/store-shifts/clients'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const GET = withCronHealth(mcdoShiftSnapshot, async () => {
  // Sequential (not parallel) so one client's failure surfaces clearly and the
  // two don't contend on the same service-role connection.
  const results: Array<{ client: string; date: string; rows: number }> = []
  for (const config of [MCDO_CONFIG, PS_CONFIG]) {
    const { date, rows } = await snapshotShiftMix(config)
    results.push({ client: config.clientName, date, rows })
  }
  return { clients: results, rows: results.reduce((n, r) => n + r.rows, 0) }
})
