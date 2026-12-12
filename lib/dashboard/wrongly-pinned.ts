import type { SupabaseClient } from '@supabase/supabase-js'
import { THRESHOLDS, type Severity } from './anomalies/thresholds'

/**
 * One detachment whose own `latitude`/`longitude` is wrong — every guard filing
 * there stands together, far from the pin. Shape mirrors the
 * `wrongly_pinned_detachments` RPC 1:1.
 */
export type WronglyPinnedDetachment = {
  detachment_id: string
  detachment_name: string | null
  client_name: string | null
  city: string | null
  geocode_precision: string | null
  geocode_source: string | null
  pin_lat: number | null
  pin_lng: number | null
  suggested_lat: number | null
  suggested_lng: number | null
  guards: number
  far_guards: number
  total_rows: number
  median_km: number
  spread_m: number
  /**
   * False when a single guard files at the site. One guard cannot distinguish
   * "the pin is wrong" from "this guard files at the wrong store" — both look
   * the same from the data. Unconfirmed sites are still listed, but they do NOT
   * suppress anything on the misfile card.
   */
  confirmed: boolean
  last_row_date: string | null
}

/**
 * Detachments pinned in the wrong place.
 *
 * The aggregation lives in Postgres because the test is inherently store-wide:
 * it needs every guard's whole filing history at the site before it can say
 * anything about one row. See the migration header for why SPREAD (not just the
 * share of far guards) is what separates a bad pin from a picker magnet.
 */
export async function getWronglyPinnedDetachments(
  supabase: SupabaseClient,
): Promise<WronglyPinnedDetachment[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).rpc('wrongly_pinned_detachments', {
    p_days: THRESHOLDS.pinErrorWindowDays,
    p_min_km: THRESHOLDS.pinErrorMinKm,
    p_guard_far_pct: THRESHOLDS.pinErrorGuardFarPct,
    p_far_guard_pct: THRESHOLDS.pinErrorFarGuardPct,
    p_max_spread_m: THRESHOLDS.pinErrorMaxSpreadM,
    p_min_rows: THRESHOLDS.pinErrorMinRows,
    p_confirm_min_guards: THRESHOLDS.pinErrorConfirmMinGuards,
  })
  // PostgREST hides network errors behind a null `data` — throw so the rule's
  // catch degrades to `unavailable` instead of silently reporting "0 bad pins".
  if (error) throw new Error(error.message)
  return (data ?? []) as WronglyPinnedDetachment[]
}

/**
 * A confirmed pin error past the misfile card's own distance floor is `danger`:
 * at that range it corrupts two other surfaces at once — it manufactures false
 * misfile clusters, and it fires the sound-off form's "you are N km from your
 * post" warning at an innocent guard on every single shift, which is how a real
 * warning gets trained into background noise.
 *
 * Everything else is `warn`: a wrong pin is always worth fixing, but a 2 km
 * error is a map defect, not a live corruption of other reports.
 */
export function severityForPinError(
  row: Pick<WronglyPinnedDetachment, 'confirmed' | 'median_km'>,
  dangerKm: number = THRESHOLDS.gpsMisfileMinKm,
): Severity {
  if (!row.confirmed) return 'warn'
  return row.median_km >= dangerKm ? 'danger' : 'warn'
}

/** `14.850573, 120.804921` — 6 dp is ~0.1 m, past any GPS precision. */
export function formatCoords(lat: number | null, lng: number | null): string | null {
  if (lat == null || lng == null) return null
  return `${lat.toFixed(6)}, ${lng.toFixed(6)}`
}

/**
 * The one-line explanation under a site's name on the card and drill page.
 * Written for an owner, not an engineer: what is wrong, how sure we are, and
 * where the site really is.
 */
export function describePinError(row: WronglyPinnedDetachment): string {
  const km = row.median_km >= 10 ? Math.round(row.median_km) : row.median_km.toFixed(1)
  const parts: string[] = []

  if (row.confirmed) {
    parts.push(`all ${row.guards} guards file from one spot ${km} km away`)
    parts.push(`${row.total_rows} sound-offs`)
    // Only ever suggested for a CONFIRMED site. On a single-guard site the
    // "suggested pin" is wherever that one guard stands — and if they are simply
    // filing at the wrong store, it is another client's site entirely. Accenture
    // Cybergate One computes a suggested pin sitting on McDo Store 140 Road,
    // because Gonzales files at Accenture while standing in Pulilan. Printing
    // that invites exactly the wrong repair.
    const suggested = formatCoords(row.suggested_lat, row.suggested_lng)
    if (suggested) parts.push(`suggested pin ${suggested}`)
  } else {
    parts.push(`its only guard files from one spot ${km} km away`)
    parts.push(`${row.total_rows} sound-offs`)
    parts.push('needs a second guard to confirm — could be this pin or that guard')
  }

  if (row.client_name) parts.push(row.client_name)
  return parts.join(' · ')
}
