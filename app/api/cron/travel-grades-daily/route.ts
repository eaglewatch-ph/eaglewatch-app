// app/api/cron/travel-grades-daily/route.ts
//
// Daily (04:45 PHT): 1) fill travel_route_cache for any new/changed
// precise-home pair (capped — the bulk fill was a one-time script), then
// 2) stamp today's travel_grade_snapshots row. Route-API errors degrade the
// run (amber) — affected guards silently keep the haversine estimate; a
// quota problem can never blank grades or fake a no_route.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { travelGradesDaily } from '@/lib/cron-health/registry'
import { fillMissingTravelRoutes } from '@/lib/geo/route-fill'
import { snapshotTravelGrades } from '@/lib/accessibility/travel-snapshot'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(travelGradesDaily, async (sb) => {
  const fill = await fillMissingTravelRoutes(sb, 200)
  const snap = await snapshotTravelGrades(sb)
  const base = { ...fill, snapshot: snap }
  if (fill.errors > 0) {
    return { ...base, degraded: true, degraded_detail: `${fill.errors} Routes API errors (quota/key?)` }
  }
  return base
})
