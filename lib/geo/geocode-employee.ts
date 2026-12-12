// lib/geo/geocode-employee.ts
//
// Employee HOME geocoding — the single implementation behind the Fit engine's
// distance sub-score and the Accessibility Travel Grades tab.
//
// Deliberately simpler than lib/detachments/geocode-batch.ts: employees have a
// plain street/barangay/city address (no Places text-search, no geocode_source /
// geocode_stale / geocode_query columns, no cron). Writes exactly four columns:
// latitude, longitude, geocode_precision, geocoded_at.
//
// The address-query builder deliberately does NOT include `province` even
// though the column exists on `employees` — neither of the two call sites
// this was extracted from (`geocodeGuardHome` in fit/actions.ts,
// `geocodeAssignablePool` in fit/settings/actions.ts) ever included it, so
// adding it here would silently change what gets sent to Google for guards
// who have a province on file. Reproduce exactly, don't improve while
// extracting.

import { geocodeQuery } from '@/lib/detachments/geocode'

/** Server-side Supabase client (service-role or cookie-bound). The generated
 *  Database type is stale for these columns, so callers pass an `any` client —
 *  same convention as the rest of the codebase. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyClient = any

export type GeocodableEmployee = {
  id: string
  street: string | null
  barangay: string | null
  city: string | null
}

export type GeocodeEmployeeResult = {
  attempted: number
  geocoded: number
  failed: number
  /** Rows skipped because they carry no address parts at all. */
  skippedNoAddress: number
}

/** Build the Google Geocoding query for a home address. Philippines-anchored.
 *  Byte-for-byte the same construction as the two original call sites'
 *  `homeQuery` / inline builder: street, barangay, city only. */
export function employeeAddressQuery(emp: GeocodableEmployee): string | null {
  const parts = [emp.street, emp.barangay, emp.city]
    .map((p) => (p ?? '').trim())
    .filter((p) => p.length > 0)
  if (parts.length === 0) return null
  return `${parts.join(', ')}, Philippines`
}

/**
 * Geocode a set of employees by id, writing the four coordinate columns.
 * Sequential (the Google Geocoding API is rate-limited per second and these
 * batches are small); `cap` bounds the number of API calls per invocation.
 *
 * Rows with no address parts are marked `geocode_precision='failed'` WITHOUT a
 * Google call, so they stop being retried on every run. This matches the
 * batch pool geocoder's original behaviour exactly — callers that need the
 * single-row site's original "leave the row untouched" behaviour on a
 * missing address must check `employeeAddressQuery` themselves before
 * calling in (see fit/actions.ts:geocodeGuardHome).
 *
 * Never throws on a per-row failure — returns aggregate counts so the caller
 * can surface "N geocoded, M failed".
 */
export async function geocodeEmployees(
  client: AnyClient,
  employees: GeocodableEmployee[],
  cap: number,
): Promise<GeocodeEmployeeResult> {
  const targets = employees.slice(0, cap)
  const result: GeocodeEmployeeResult = { attempted: targets.length, geocoded: 0, failed: 0, skippedNoAddress: 0 }
  const nowIso = new Date().toISOString()

  for (const emp of targets) {
    const query = employeeAddressQuery(emp)
    if (!query) {
      result.skippedNoAddress += 1
      await client.from('employees')
        .update({ geocode_precision: 'failed', geocoded_at: nowIso })
        .eq('id', emp.id)
      continue
    }

    try {
      // geocodeQuery returns GeocodeOutcome { precision, lat?, lng? } — lat/lng
      // are OPTIONAL (undefined on failure), never null. It never throws, and
      // precision is 'failed' iff lat/lng are absent (its FAILED constant),
      // so writing `hit.precision` here is equivalent to hard-coding 'failed'
      // in the else branch below — kept as `hit.precision` to mirror the two
      // original call sites exactly, which always wrote the outcome's own
      // precision rather than a literal.
      const hit = await geocodeQuery(query)
      const patch: Record<string, unknown> = { geocode_precision: hit.precision, geocoded_at: nowIso }
      if (typeof hit.lat === 'number' && typeof hit.lng === 'number') {
        // Only add lat/lng to the patch on success — a Google outage or a
        // ZERO_RESULTS response must not null out an existing good pin.
        patch.latitude = hit.lat
        patch.longitude = hit.lng
      }
      // Write only while the address that was geocoded is still the saved one (null-safe on each
      // part): a lookup that started before an address change must not restore the old pin after
      // the change cleared it. A pin counts as geocoded only when that guarded write matched a row: an
      // errored write or a zero-row match (address changed mid-lookup) stored nothing, so it counts as failed.
      let write = client.from('employees').update(patch).eq('id', emp.id)
      for (const col of ['street', 'barangay', 'city'] as const) {
        write = emp[col] == null ? write.is(col, null) : write.eq(col, emp[col])
      }
      const { data: written, error } = await write.select('id')
      if (patch.latitude !== undefined && !error && Array.isArray(written) && written.length > 0) result.geocoded += 1
      else result.failed += 1
    } catch {
      result.failed += 1
    }
  }

  return result
}

/**
 * Geocode ONE employee's SAVED address and write the pin only while that address is still what is stored (every address column compared
 * null-safely in the UPDATE itself): a slow result for address A can never overwrite the pin of a later address B. Best effort, never throws;
 * returns whether a coordinate was written. A failed lookup stamps geocode_precision = 'failed' (the old pin stays), like geocodeEmployees.
 */
export async function geocodeEmployeeIfUnchanged(
  client: AnyClient,
  saved: GeocodableEmployee & { province: string | null },
): Promise<boolean> {
  const query = employeeAddressQuery(saved)
  if (!query) return false
  try {
    const hit = await geocodeQuery(query)
    const patch: Record<string, unknown> = { geocode_precision: hit.precision, geocoded_at: new Date().toISOString() }
    const ok = typeof hit.lat === 'number' && typeof hit.lng === 'number'
    if (ok) { patch.latitude = hit.lat; patch.longitude = hit.lng }
    let q = client.from('employees').update(patch).eq('id', saved.id)
    for (const col of ['street', 'barangay', 'city', 'province'] as const) {
      q = saved[col] == null ? q.is(col, null) : q.eq(col, saved[col])
    }
    const { data: written, error } = await q.select('id')
    return ok && !error && Array.isArray(written) && written.length > 0
  } catch {
    return false
  }
}
