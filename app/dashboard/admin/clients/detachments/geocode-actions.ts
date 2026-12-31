'use server'

import { revalidatePath } from 'next/cache'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import { isUngeocodable, type GeocodePrecision } from '@/lib/detachments/geocode-query'
import { type GeocodeReport } from '@/lib/detachments/geocode-report'
import { resolveMapsShortLink } from '@/lib/detachments/geocode'
import { resolveLocation } from '@/lib/detachments/resolve-location'
import { parseMapsLink } from '@/lib/detachments/maps-link'
import { type GeocodeScope } from './geocode-scope'
import { DATA_COMPLETENESS_HREF } from '@/lib/detachments/data-completeness-href'
import { runGeocodeBatch, type LowConfidenceSuggestion, type ActiveRow } from '@/lib/detachments/geocode-batch'
import { logAuditEventChecked, AUDIT_ACTIONS } from '@/lib/audit-log'
import { diffFields } from '@/lib/detachments/diff-fields'
import { isUuid } from '@/lib/uuid'

const GEOCODING_PATH = '/dashboard/admin/clients/detachments/geocoding'

// NOTE: GeocodeScope lives in ./geocode-scope (a pure module). It is NOT
// re-exported here: this is a 'use server' module, and an `export … from`
// re-export (even a type-only one) makes Next's server-action transform treat
// the whole module as having no valid exports. Importers take GeocodeScope from
// ./geocode-scope directly; this file imports it (above) only as a param type.

export type BatchGeocodeResult =
  | { ok: true; report: GeocodeReport; committed: boolean; writeErrors: number; lowConfidence: LowConfidenceSuggestion[]; keptExisting: number }
  | { error: string }

// Geocode the chosen scope of active detachments. dryRun=true computes + reports
// WITHOUT writing; dryRun=false also persists coords/precision/geocoded_at.
// `writeErrors` surfaces silent per-row DB write failures so a partial commit is
// visible; `lowConfidence` lists Places candidates the guard rejected.
export async function runBatchGeocode(
  dryRun: boolean, scope: GeocodeScope = 'attention',
): Promise<BatchGeocodeResult> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }

  // Rate limit: 20 per 5 min. This calls the PAID Google geocoding API in an
  // unthrottled sequential loop with no row cap (see runGeocodeBatch), and the
  // "Geocode now" button is re-clickable with no cooldown — so the exposure here
  // is runaway COST, not just DB load. geocode_pool exists in
  // lib/rate-limit/limits.ts for exactly this shape and its sibling geocoder
  // (human-resources/fit/settings/actions.ts) already uses it; this detachment
  // geocoder was the outlier that never got wired up.
  const poolLimit = await rateGate('geocode_pool', `user:${gate.access.userId}`, {
    userId: gate.access.userId, resourceType: 'geocode_pool',
  })
  if (!poolLimit.allowed) return { error: rateLimitError(poolLimit, 'geocode_pool').message }

  const admin = createAdminClient()
  const run = await runGeocodeBatch(admin, { scope, dryRun })

  if (!dryRun) revalidatePath(GEOCODING_PATH)
  return {
    ok: true, report: run.report, committed: run.committed,
    writeErrors: run.writeErrors, lowConfidence: run.lowConfidence, keptExisting: run.keptExisting,
  }
}

export type SingleGeocodeResult =
  | { ok: true; precision: GeocodePrecision; source: 'google' | 'places'; suggestion?: LowConfidenceSuggestion }
  | { error: string }

// Re-geocode a single active detachment (Places-first). Lets an admin retry one
// site after fixing its name/city without re-running the whole batch. Refuses
// manual pins (locked) — clear those via the Set-pin field instead.
export async function runSingleGeocode(id: string): Promise<SingleGeocodeResult> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }

  // Rate limit: 40/min. Same paid-API reasoning as runBatchGeocode above, but
  // this one is invoked PER ROW from the geocoding table and the detachment
  // command drawer. Mirrors the per-guard geocoder in human-resources/fit.
  const singleLimit = await rateGate('geocode_single', `user:${gate.access.userId}`, {
    userId: gate.access.userId, resourceType: 'geocode_single',
  })
  if (!singleLimit.allowed) return { error: rateLimitError(singleLimit, 'geocode_single').message }

  const admin = createAdminClient()
  const { data } = await admin
    .from('detachments')
    .select('id, name, address_1, city, area, geocode_source, geocode_precision, latitude, geocode_stale, status')
    .eq('id', id)
    .maybeSingle()
  const row = data as unknown as (ActiveRow & { status: string }) | null
  if (!row) return { error: 'Detachment not found.' }
  if (!['operational', 'single_post'].includes(row.status)) {
    return { error: 'Only active detachments can be geocoded.' }
  }
  if (row.geocode_source === 'manual') {
    return { error: 'This pin is locked (set manually). Clear it from the Set-pin field to re-geocode.' }
  }
  if (isUngeocodable(row)) {
    await admin.from('detachments').update({
      geocode_precision: 'failed', geocode_source: 'google',
      geocoded_at: new Date().toISOString(), geocode_stale: false, geocode_query: null,
    } as never).eq('id', id)
    revalidatePath(GEOCODING_PATH)
    return { error: 'No fixed address to geocode (roving/mobile post).' }
  }

  const out = await resolveLocation(row)
  // Safety (mirrors the batch): never blank an existing pin on a no-coordinate
  // failure — keep the old coords and tell the admin to check the key.
  if (out.precision === 'failed' && out.lat == null && row.latitude != null) {
    return { error: 'Both Places and the address lookup returned nothing — kept the existing pin. Check the Google API key/billing, then try again.' }
  }
  const { error } = await admin.from('detachments').update({
    latitude: out.lat ?? null, longitude: out.lng ?? null,
    geocode_precision: out.precision, geocode_source: out.source,
    geocoded_at: new Date().toISOString(), geocode_stale: false, geocode_query: out.query,
  } as never).eq('id', id)
  if (error) return { error: error.message }

  revalidatePath(GEOCODING_PATH)
  const suggestion = out.rejectedPlace
    ? { id, name: row.name, placeName: out.rejectedPlace.placeName, placeAddress: out.rejectedPlace.formattedAddress, lat: out.rejectedPlace.lat, lng: out.rejectedPlace.lng }
    : undefined
  return { ok: true, precision: out.precision, source: out.source, suggestion }
}

export type SetLocationResult = { ok: true; precision: 'manual' } | { error: string }

// Write a manual pin from explicit coords (used to confirm a low-confidence
// Places suggestion). Locks the pin from batch overwrite.
// Validates coordinate sanity so every caller is protected at a single chokepoint.
// It may overwrite an exact pin, so the old one goes to the site's field history; if that cannot be written,
// the old pin is put back.
const PIN_FIELDS = ['latitude', 'longitude', 'geocode_source', 'geocode_precision'] as const
// Everything a pin write sets, so it can be undone.
const PIN_COLUMNS = [...PIN_FIELDS, 'geocoded_at', 'geocode_stale', 'geocode_query'] as const
// The API returns a stored coordinate rounded to 15 digits, so `=` on the value it returned can miss the very row it
// came from. About 0.1 mm on the ground.
const SAME_COORDINATE = 1e-9
const PIN_SAVE_FAILED = "Couldn't save the pin — try again."
const PIN_CHANGED = "This site's pin was just changed by someone else. Reload the page and check it before saving."

async function writeManualPin(
  admin: ReturnType<typeof createAdminClient>, id: string, lat: number, lng: number,
): Promise<{ error?: string }> {
  if (!isUuid(id)) return { error: 'Detachment not found.' }
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { error: 'Invalid coordinates.' }
  if (lat < -90 || lat > 90) return { error: 'Latitude must be between -90 and 90.' }
  if (lng < -180 || lng > 180) return { error: 'Longitude must be between -180 and 180.' }
  const { data, error: readError } = await admin.from('detachments')
    .select(PIN_COLUMNS.join(', ')).eq('id', id).maybeSingle()
  if (readError) {
    console.error('[geocode] current pin read failed', { id, error: readError })
    return { error: PIN_SAVE_FAILED }
  }
  const before = data as unknown as Record<string, unknown> | null
  if (!before) return { error: 'Detachment not found.' }

  // Writes only while the row still holds the pin `held`, so a save made in between is never overwritten.
  const updateWhilePinIs = (held: Record<string, unknown>, values: Record<string, unknown>) => {
    let query = admin.from('detachments').update(values as never).eq('id', id)
    for (const field of PIN_FIELDS) {
      const value = held[field]
      if (value == null) query = query.is(field, null)
      else if (typeof value === 'number') query = query.gte(field, value - SAME_COORDINATE).lte(field, value + SAME_COORDINATE)
      else query = query.eq(field, value as never)
    }
    return query
  }

  const pin = { latitude: lat, longitude: lng, geocode_source: 'manual', geocode_precision: 'manual' }
  const savedAt = new Date().toISOString()
  const { data: written, error } = await updateWhilePinIs(before, {
    ...pin,
    geocoded_at: savedAt, geocode_stale: false,
    geocode_query: null,
  }).select('id')
  if (error) {
    console.error('[geocode] pin write failed', { id, error })
    return { error: PIN_SAVE_FAILED }
  }
  if (!written?.length) return { error: PIN_CHANGED }

  const changes = diffFields(before, pin, PIN_FIELDS)
  if (changes.length === 0) return {}
  const logged = await logAuditEventChecked({
    action: AUDIT_ACTIONS.detachment.data_remediation,
    resourceType: 'detachment',
    resourceId: id,
    metadata: { fields: changes.map((c) => c.field), changes },
  })
  if (logged) return {}

  // The history entry is the only record of the old pin: without it, put the pin back.
  // `geocoded_at` keeps this from undoing someone else's later save of the same pin.
  const { data: restored, error: restoreError } = await updateWhilePinIs(pin, before).eq('geocoded_at', savedAt).select('id')
  if (restoreError || !restored?.length) {
    console.error('[geocode] pin saved without history, old pin not restored', { id })
    const previous = before.latitude == null || before.longitude == null
      ? 'There was no pin before.'
      : `The previous pin was ${before.latitude}, ${before.longitude} — note it down.`
    return { error: `The new pin was saved but its history was not. ${previous}` }
  }
  return { error: PIN_SAVE_FAILED }
}

// Confirm a low-confidence Places suggestion: accept its coords as a manual pin.
export async function confirmPlacesSuggestion(
  id: string, lat: number, lng: number,
): Promise<SetLocationResult> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }

  const admin = createAdminClient()
  const res = await writeManualPin(admin, id, lat, lng)
  if (res.error) return { error: res.error }

  revalidatePath(GEOCODING_PATH)
  return { ok: true, precision: 'manual' }
}

// Set a detachment's coordinates from explicit lat/lng (e.g. from the inline
// mini-map picker). Validates coordinate ranges, marks the pin manual (locked
// from batch overwrite), and revalidates both the geocoding page and the
// data-completeness page so the picker's host page refreshes.
export async function setDetachmentCoordinates(
  id: string, lat: number, lng: number,
): Promise<SetLocationResult> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }

  const admin = createAdminClient()
  const res = await writeManualPin(admin, id, lat, lng)
  if (res.error) return { error: res.error }

  revalidatePath(GEOCODING_PATH)
  revalidatePath(DATA_COMPLETENESS_HREF)
  return { ok: true, precision: 'manual' }
}

// Set a detachment's coordinates from a pasted Google Maps link or "lat,lng".
// Marks the pin manual (locked from batch overwrite).
export async function setDetachmentLocationFromMapsLink(
  id: string, link: string,
): Promise<SetLocationResult> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }

  let parsed = parseMapsLink(link)
  if (parsed.kind === 'short-link') parsed = await resolveMapsShortLink(parsed.url)
  if (parsed.kind !== 'coords') {
    return { error: 'No coordinates found in that link. Open the place in Google Maps, then copy the link (or paste "latitude, longitude").' }
  }

  const admin = createAdminClient()
  const res = await writeManualPin(admin, id, parsed.lat, parsed.lng)
  if (res.error) return { error: res.error }

  revalidatePath(GEOCODING_PATH)
  return { ok: true, precision: 'manual' }
}
