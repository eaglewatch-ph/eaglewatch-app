// app/api/cron/stale-geocode-retry/route.ts
//
// Vercel-Cron worker that re-geocodes detachments whose address changed since
// the last geocode but couldn't be resolved inline (geocode_stale = true). Runs
// the SAME Places-first logic as the manual admin geocoder via the session-less
// runGeocodeBatch worker. Capped at 100 rows/run (the geocoder is unthrottled
// and makes up to 2 Google calls per row); overflow is handled next run and
// stays visible in the map's "stale" chip. Bearer auth, admin-client guard,
// heartbeat, and run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { staleGeocodeRetry } from '@/lib/cron-health/registry'
import {
  runGeocodeBatch,
  recordGeocodeCronRun,
  notifyStaleGeocodeErrors,
} from '@/lib/detachments/geocode-batch'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// Up to 100 rows × up-to-2 sequential Google calls; match the long sibling crons.
export const maxDuration = 300

const STALE_RETRY_LIMIT = 100

export const GET = withCronHealth(staleGeocodeRetry, async (sb) => {
  const run = await runGeocodeBatch(sb, { scope: 'stale', limit: STALE_RETRY_LIMIT })

  // Durable trail (f1) + error push (f2). Neither may fail the cron.
  await recordGeocodeCronRun(run).catch((e) => console.error('[cron/stale-geocode-retry] audit failed', e))
  await notifyStaleGeocodeErrors(run).catch((e) => console.error('[cron/stale-geocode-retry] notify failed', e))

  if (run.capped) {
    console.warn('[cron/stale-geocode-retry] capped; more stale rows remain for the next run', { limit: STALE_RETRY_LIMIT })
  }
  return {
    processed: run.processed, committed: run.committed, writeErrors: run.writeErrors,
    lowConfidence: run.lowConfidence.length, keptExisting: run.keptExisting, capped: run.capped,
  }
})
