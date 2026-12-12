import type { SupabaseClient } from '@supabase/supabase-js'
import { THRESHOLDS } from './anomalies/thresholds'

/**
 * One (guard × filed store) cluster where the guard's GPS consistently lands
 * far from the store they filed against. Shape mirrors the
 * `gps_misfiled_soundoff_clusters` RPC 1:1.
 */
export type GpsMisfiledCluster = {
  guard_id: string
  guard_code: string | null
  guard_name: string | null
  filed_detachment_id: string
  filed_detachment_name: string | null
  nearest_detachment_id: string | null
  nearest_detachment_name: string | null
  /**
   * How far that nearest store actually is. The lookup includes the filed
   * store, so when `nearest_detachment_id === filed_detachment_id` this is the
   * distance to the guard's own post — i.e. nothing is closer, and the site's
   * own pin is the thing that is wrong.
   */
  nearest_km: number | null
  far_rows: number
  total_rows: number
  far_pct: number
  median_km: number
  last_far_date: string | null
}

/**
 * Guards whose sound-offs consistently land >N km from the store they filed
 * against — the fleet-wide net for the wrong-store misfile the sound-off form's
 * GPS warning now catches at write time.
 *
 * The aggregation lives in Postgres (`gps_misfiled_soundoff_clusters`) rather
 * than here because the naive shape is ~309 haversines per sound-off over a
 * 45-day window; the RPC narrows to far rows before resolving "where were they
 * really?". Returns clusters, never raw rows, so the row cap is irrelevant —
 * production yields single digits.
 */
export async function getGpsMisfiledClusters(
  supabase: SupabaseClient,
): Promise<GpsMisfiledCluster[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).rpc('gps_misfiled_soundoff_clusters', {
    p_days: THRESHOLDS.gpsMisfileWindowDays,
    p_min_km: THRESHOLDS.gpsMisfileMinKm,
    p_min_rows: THRESHOLDS.gpsMisfileMinRows,
    p_min_far_pct: THRESHOLDS.gpsMisfileMinFarPct,
  })
  // PostgREST hides network errors behind a null `data` — throw so the rule's
  // catch degrades to `unavailable` instead of silently reporting "0 misfiles".
  if (error) throw new Error(error.message)
  return (data ?? []) as GpsMisfiledCluster[]
}

/** Sub-kilometre distances need a decimal; past that the decimal is noise. */
function formatKm(km: number): string {
  return km < 10 ? `${km.toFixed(1)} km` : `${Math.round(km)} km`
}

/**
 * The "actually near" phrase for a cluster.
 *
 * The nearest-store lookup includes the store the guard filed against, so it
 * can come back as its own answer — and when it does, that is the finding, not
 * a glitch: nothing in the fleet is closer to where the guard stands than the
 * post they picked, so the guard is at the right place and the SITE's pin is
 * what is wrong. Saying "actually near <the same store>" would read as a
 * tautology and invite repairing the sound-offs, which is the one repair that
 * must not happen here.
 *
 * The distance is always shown for a genuine misfile because the name alone is
 * unfalsifiable — "actually near Planet Sports Veranza Gen San" looked like a
 * lead until it turned out to mean 160 km.
 */
export function describeNearest(
  c: Pick<
    GpsMisfiledCluster,
    'filed_detachment_id' | 'nearest_detachment_id' | 'nearest_detachment_name' | 'nearest_km'
  >,
): string {
  if (c.nearest_detachment_id && c.nearest_detachment_id === c.filed_detachment_id) {
    return 'nothing closer than the post itself — check this site’s pin'
  }
  if (!c.nearest_detachment_name) return 'no nearby store'
  const km = c.nearest_km == null ? '' : ` (${formatKm(c.nearest_km)})`
  return `actually near ${c.nearest_detachment_name}${km}`
}

/**
 * A cluster is `danger` while it is still LIVE — hours are being booked to the
 * wrong client right now, and every additional day compounds the repair. Once
 * filing stops it drops to `warn`: still worth fixing, no longer bleeding.
 */
export function severityForCluster(
  cluster: Pick<GpsMisfiledCluster, 'last_far_date'>,
  today: string,
  liveWithinDays = 7,
): 'warn' | 'danger' {
  if (!cluster.last_far_date) return 'warn'
  const last = new Date(cluster.last_far_date + 'T12:00:00Z').getTime()
  const now = new Date(today + 'T12:00:00Z').getTime()
  const days = (now - last) / 86_400_000
  return days <= liveWithinDays ? 'danger' : 'warn'
}
