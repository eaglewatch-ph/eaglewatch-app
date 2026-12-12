// lib/geo/route-fill.ts
//
// Daily incremental fill of travel_route_cache: routes any precise-home
// assigned guard whose coordinate pair has no cache row yet (new guards,
// fixed addresses, transfers). Sequential, capped — the one-time bulk fill
// was scripts/travel-route-backfill.mjs; this is the trickle that follows.
// API errors are COUNTED and returned, never written to the cache (the cron
// reports degraded; affected guards keep the haversine estimate).

import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'
import { routePairKey } from './route-pair'
import { computeRoute } from './routes'

// NOTE: the success count is `routed`, NOT `ok`. withCronHealth merges its own
// `ok: true` over the handler's payload ("ok:true always wins"), so a field
// named `ok` here would be silently replaced by the envelope and the count
// would vanish from both the response and the stored cron-health payload.
export type RouteFillResult = { candidates: number; attempted: number; routed: number; noRoute: number; errors: number }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function fillMissingTravelRoutes(sb: any, cap = 200): Promise<RouteFillResult> {
  const employees = await fetchAllRows<{
    id: string; latitude: number | null; longitude: number | null
    detachments: { latitude: number | null; longitude: number | null } | null
  }>(
    // pii-read: service-role — cron-only; sb is the service-role client built by withCronHealth
    () => sb.from('employees')
      .select('id, latitude, longitude, detachments!detachment_id(latitude, longitude)')
      .not('detachment_id', 'is', null)
      .not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST)
      .in('geocode_precision', ['rooftop', 'range'])
      .not('latitude', 'is', null)
      .order('id', { ascending: true }),
    1000,
    { tiebreak: 'id' },
  )

  const wanted = new Map<string, { olat: number; olng: number; dlat: number; dlng: number }>()
  for (const e of employees) {
    const d = e.detachments
    const key = routePairKey(e.latitude, e.longitude, d?.latitude, d?.longitude)
    if (key && !wanted.has(key)) {
      wanted.set(key, { olat: e.latitude!, olng: e.longitude!, dlat: d!.latitude!, dlng: d!.longitude! })
    }
  }

  const cached = await fetchAllRows<{ pair_key: string }>(
    () => sb.from('travel_route_cache').select('pair_key'),
    1000,
    { tiebreak: 'pair_key' },
  )
  const existing = new Set(cached.map((r) => r.pair_key))
  const missing = [...wanted.entries()].filter(([k]) => !existing.has(k)).slice(0, cap)

  let routed = 0, noRoute = 0, errors = 0
  for (const [key, p] of missing) {
    const outcome = await computeRoute({ lat: p.olat, lng: p.olng }, { lat: p.dlat, lng: p.dlng })
    if (outcome.status === 'error') { errors++; continue }
    const { error } = await sb.from('travel_route_cache').upsert({
      pair_key: key, origin_lat: p.olat, origin_lng: p.olng, dest_lat: p.dlat, dest_lng: p.dlng,
      road_km: outcome.status === 'ok' ? outcome.roadKm : null,
      freeflow_minutes: outcome.status === 'ok' ? outcome.freeflowMinutes : null,
      status: outcome.status,
      computed_at: new Date().toISOString(),
    }, { onConflict: 'pair_key' })
    if (error) { errors++; continue }
    if (outcome.status === 'ok') routed++; else noRoute++
  }
  return { candidates: wanted.size, attempted: missing.length, routed, noRoute, errors }
}
