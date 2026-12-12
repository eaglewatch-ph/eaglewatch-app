// Distance between where a guard actually IS and the store they picked.
//
// Why this exists: "Abercrombie & Fitch - Mall of Asia" is the alphabetically
// first detachment, so it sits at the top of the sound-off store picker. A
// mis-tap files there — and because pickSoundoffDefaultDetachment() defaults to
// the guard's MOST-RECENTLY-USED store, that single mistake becomes the
// pre-selected default for every sound-off after it. Two guards were locked in
// for weeks ([name removed] from 2026-07-23, [name removed] from 2026-08-14, 445 hrs booked
// to the wrong client) before anyone noticed, and a third site (Taslimin →
// Timog, 81 rows) hit the identical shape independently.
//
// A misfiled sound-off and a genuinely unauthorized post look IDENTICAL in duty
// data — GPS is the only thing that separates them. `guard_soundoffs` already
// stores latitude/longitude on ~99.6% of rows and all 309 active detachments
// carry coordinates, so the check is essentially free and near-universal.
//
// Pure so it can be unit-tested and shared between the guard form (warn before
// the row is written) and the fleet-wide anomaly rule (catch what got through).
import { haversineKm } from '@/lib/geo/haversine'

/**
 * Warn when a sound-off's GPS is at least this far from the picked store.
 *
 * Calibrated against 21,737 sound-offs over 60 days: 74.1% land within 0.5 km,
 * 92.7% within 5 km, p95 = 6.8 km, p99 = 23.6 km. A 2 km cut would fire on
 * 14.2% of rows — nagging, and a warning guards learn to dismiss is worthless.
 * 10 km fires on ~2.7% (~10/day fleet-wide) and a guard is never legitimately
 * 10 km from their post while signing on, so nearly every hit is a real misfile
 * or genuinely bad GPS. Raise it, don't lower it, if this ever gets noisy.
 */
export const SOUNDOFF_FAR_KM = 10

export type Coords = { lat: number; lng: number }

/** Anything carrying detachment coordinates — the picker option or a DB row. */
export type GeoStore = {
  id: string
  name: string
  latitude?: number | null
  longitude?: number | null
}

export type StoreDistance = {
  /** Great-circle km from the guard to the store. */
  km: number
  /** True once `km` reaches the threshold. */
  isFar: boolean
}

function usableCoords(c: Coords | null | undefined): c is Coords {
  return (
    !!c &&
    typeof c.lat === 'number' &&
    typeof c.lng === 'number' &&
    Number.isFinite(c.lat) &&
    Number.isFinite(c.lng) &&
    // 0,0 is Null Island — the classic "GPS returned nothing" sentinel, never a
    // real Philippine post. Treating it as a position would flag every store.
    !(c.lat === 0 && c.lng === 0)
  )
}

function storeCoords(store: GeoStore | null | undefined): Coords | null {
  if (!store) return null
  const { latitude: lat, longitude: lng } = store
  if (typeof lat !== 'number' || typeof lng !== 'number') return null
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  if (lat === 0 && lng === 0) return null
  return { lat, lng }
}

/**
 * How far the guard is from the store they picked.
 *
 * Returns `null` — meaning "we can't tell", never "it's fine" — when either
 * side lacks usable coordinates. That is the offline path: the IDB picker cache
 * carries no coordinates, so the warning simply doesn't render rather than
 * firing on missing data.
 */
export function distanceToPickedStore(
  coords: Coords | null | undefined,
  store: GeoStore | null | undefined,
  thresholdKm: number = SOUNDOFF_FAR_KM,
): StoreDistance | null {
  if (!usableCoords(coords)) return null
  const target = storeCoords(store)
  if (!target) return null
  const km = haversineKm(coords.lat, coords.lng, target.lat, target.lng)
  return { km, isFar: km >= thresholdKm }
}

/**
 * The store the guard is actually standing at, so the warning can name it and
 * offer a one-tap correction instead of just saying "this looks wrong".
 *
 * `excludeId` drops the already-picked store so we never suggest what they
 * chose. Returns null when nothing has usable coordinates.
 */
export function nearestStore(
  coords: Coords | null | undefined,
  stores: readonly GeoStore[],
  excludeId?: string | null,
): { store: GeoStore; km: number } | null {
  if (!usableCoords(coords)) return null
  let best: { store: GeoStore; km: number } | null = null
  for (const store of stores) {
    if (excludeId && store.id === excludeId) continue
    const target = storeCoords(store)
    if (!target) continue
    const km = haversineKm(coords.lat, coords.lng, target.lat, target.lng)
    if (!best || km < best.km) best = { store, km }
  }
  return best
}

/**
 * Distance in words a guard reads at a glance. Sub-kilometre renders as metres
 * ("400 m") because "0.4 km" reads as suspiciously precise for a phone GPS fix.
 */
export function formatDistanceKm(km: number): string {
  if (!Number.isFinite(km)) return '—'
  // Nearest 100 m, floored at 100 — a phone fix is not precise to the metre,
  // and "0 m" would read as a broken measurement rather than "very close".
  if (km < 1) return `${Math.max(100, Math.round(km * 10) * 100)} m`
  if (km < 10) return `${km.toFixed(1)} km`
  return `${Math.round(km)} km`
}
