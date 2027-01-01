'use server'
import { createAdminClient, createAdminClientAs } from '@/lib/supabase/admin'
import { requireUser } from '@/lib/auth'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { employeeAddressQuery, geocodeEmployees, type GeocodableEmployee } from '@/lib/geo/geocode-employee'
import { loadFitSitesForGuard, type GuardFitView } from '@/lib/fit/data'
import { routePairKey } from '@/lib/geo/route-pair'
import { computeRoute } from '@/lib/geo/routes'
import { routedMinutes } from '@/lib/accessibility/travel-bands'
import { PRECISE_PRECISIONS } from '@/lib/accessibility/travel-verify'
import { logId } from '@/lib/uuid'

export interface GeocodeGuardResult { ok: true; precision: string; lat?: number; lng?: number }
type GeocodeGuardReturn = GeocodeGuardResult | { error: string }

export async function geocodeGuardHome(guardId: string, force = false): Promise<GeocodeGuardReturn> {
  const gate = await requireAdminSectionEdit('human-resources', 'geocode guard addresses')
  if (!gate.ok) return { error: gate.error }

  // Home address + coords are closed `employees` columns under the column
  // grant — session client can't read them even for an admin (the grant is
  // on the shared `authenticated` role). geocodeGuardHome is admin-only
  // (requireAdminSectionEdit above) and keeps returning lat/lng — only the
  // READ moves to service-role.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const { data: e } = await admin
    // pii-read: service-role — requireAdminSectionEdit('human-resources') above.
    .from('employees')
    .select('id, street, barangay, city, latitude, longitude')
    .eq('id', guardId)
    .maybeSingle()
  if (!e) return { error: 'Employee not found.' }
  if (!force && e.latitude != null && e.longitude != null) {
    return { ok: true, precision: 'cached', lat: e.latitude, lng: e.longitude }
  }
  // Checked BEFORE calling the shared helper (rather than letting it run and
  // report skippedNoAddress) to preserve original behaviour exactly: a
  // guard with no address returns an error WITHOUT writing to the row. The
  // batch pool geocoder below intentionally does the opposite (marks
  // no-address rows 'failed' so they stop being retried) — the two sites
  // always disagreed here, and that disagreement is preserved rather than
  // silently unified by the extraction.
  if (!employeeAddressQuery(e as GeocodableEmployee)) {
    return { error: 'No home address on file to geocode.' }
  }

  // Real rate limit: a paid Google geocode call follows. Placed AFTER the
  // cached / no-address early-returns so only genuine external calls count.
  const user = await requireUser()
  const rl = await rateGate('geocode_single', `user:${user.id}`, { userId: user.id, resourceType: 'geocode_single' })
  if (!rl.allowed) return { error: rateLimitError(rl, 'geocode_single').message }

  // Written as the signed-in editor (x-ew-actor) so the employee edit history names them (#2746).
  const result = await geocodeEmployees(createAdminClientAs(user.id) as any, [e as GeocodableEmployee], 1)
  if (result.geocoded === 0) return { error: 'Could not geocode that address.' }

  const { data: updated } = await admin
    // pii-read: service-role — same gate as above; re-reads the just-written coords.
    .from('employees')
    .select('latitude, longitude, geocode_precision')
    .eq('id', guardId)
    .maybeSingle()
  return {
    ok: true,
    precision: updated?.geocode_precision ?? 'failed',
    lat: updated?.latitude ?? undefined,
    lng: updated?.longitude ?? undefined,
  }
}

// ---------------------------------------------------------------------------
// F1 — suggestBetterPlacements
// ---------------------------------------------------------------------------

export interface SuggestInput { guardId: string; onlyNeed?: boolean; onlyEligible?: boolean }
export type SuggestResult = { ok: true; view: GuardFitView } | { error: string }

export async function suggestBetterPlacements(input: SuggestInput): Promise<SuggestResult> {
  // ADMIN ONLY (owner decision 2026-09-08, tightened 2026-09-09).
  //
  // This used to be requireSupervisorOrAdmin() + requireSectionEdit(), and
  // requireSectionEdit() passes every non-admin straight through (see its
  // docstring) — so the pair admitted any supervisor or SA session. Server
  // actions are directly POSTable, and `GuardFitView` carries far more than
  // the page shows: the guard's home coordinates as `origin` when the origin
  // is home, up to 60 sites' own coordinates each with a FULL-PRECISION
  // `distanceKm` from that home (three of those trilaterate the house even if
  // the pin itself were blurred), plus fit_guard_signals' IAS penalty totals,
  // violation counts and training percentages.
  //
  // Nothing supervisor-facing calls it. The only caller is FitGuardClient, on
  // a page gated requireAdminSection('human-resources'), which a supervisor
  // cannot render (canViewSection is false on empty classifications). So the
  // gate here was wider than its own UI by accident, and matching it to the
  // page costs no capability that exists today. `__tests__/actions-gate.test.ts`
  // is the control.
  const gate = await requireAdminSectionEdit('human-resources', 'run placement suggestions')
  if (!gate.ok) return { error: gate.error }

  // lazy geocode (no-op when already geocoded or no address)
  await geocodeGuardHome(input.guardId, false).catch(() => {})

  let view: GuardFitView | null
  try {
    view = await loadFitSitesForGuard(input.guardId, { onlyNeed: input.onlyNeed, onlyEligible: input.onlyEligible })
  } catch (e) {
    console.error('[guard-fit] could not load the suggestions', { guardId: logId(input.guardId), error: e })
    return { error: "Couldn't load the site suggestions. Try again." }
  }
  if (!view) return { error: 'Guard not found.' }
  return { ok: true, view }
}

// ---------------------------------------------------------------------------
// F2 — roadCheckTopPlacements
// ---------------------------------------------------------------------------

/** Cap per click — each cache miss is one paid Routes call. */
const ROAD_CHECK_CAP = 3

export type RoadCheckResult =
  | { ok: true; routes: Array<{ detachmentId: string; roadKm: number; minutes: number }> }
  | { ok: false; error: string }

/**
 * Road-check the top candidate sites for one guard: cache-first, at most
 * ROAD_CHECK_CAP live computeRoutes calls, results written back to
 * travel_route_cache (free forever after). Advisory only — files nothing.
 */
export async function roadCheckTopPlacements(guardId: string, detachmentIds: string[]): Promise<RoadCheckResult> {
  // ADMIN ONLY — same reasoning as suggestBetterPlacements above. This one
  // never returned the coordinates (only {detachmentId, roadKm, minutes}), but
  // it reads them, it spends paid Routes calls, and it is the sibling entry
  // point to the same surface; leaving it supervisor-callable would have left
  // the narrowing half-done.
  const gate = await requireAdminSectionEdit('human-resources', 'road-check placements')
  if (!gate.ok) return { ok: false, error: gate.error }
  if (!guardId || detachmentIds.length === 0) return { ok: false, error: 'Nothing to check.' }
  const targets = detachmentIds.slice(0, ROAD_CHECK_CAP)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  // pii-read: service-role — requireAdminSectionEdit('human-resources') above; home coords feed server-side road routing only — RoadCheckResult returns {detachmentId, roadKm, minutes}, never the coords.
  const { data: guard, error: guardError } = await admin.from('employees')
    .select('id, latitude, longitude, geocode_precision').eq('id', guardId).maybeSingle()
  if (guardError) {
    console.error('[guard-fit] could not read the guard for the road check', { guardId: logId(guardId), error: guardError })
    return { ok: false, error: "Couldn't load that guard's record. Try again." }
  }
  if (!guard || guard.latitude == null) return { ok: false, error: 'That guard has no home coordinates.' }
  if (!PRECISE_PRECISIONS.has(guard.geocode_precision ?? '')) {
    return { ok: false, error: "This guard's home address is only roughly placed on the map. Fix the address, then check road travel." }
  }
  // wide-scope-ok: capped at ROAD_CHECK_CAP (3) ids
  const { data: dets, error: detsError } = await admin.from('detachments')
    .select('id, latitude, longitude').in('id', targets)
  if (detsError) {
    console.error('[guard-fit] could not read the sites for the road check', { guardId: logId(guardId), error: detsError })
    return { ok: false, error: "Couldn't load the sites to check. Try again." }
  }

  const routes: Array<{ detachmentId: string; roadKm: number; minutes: number }> = []
  for (const d of (dets ?? []) as Array<{ id: string; latitude: number | null; longitude: number | null }>) {
    const key = routePairKey(guard.latitude, guard.longitude, d.latitude, d.longitude)
    if (!key) continue
    const { data: hit } = await admin.from('travel_route_cache')
      .select('road_km, freeflow_minutes, status').eq('pair_key', key).maybeSingle()
    if (hit?.status === 'ok') {
      routes.push({ detachmentId: d.id, roadKm: hit.road_km, minutes: routedMinutes(hit.freeflow_minutes)! })
      continue
    }
    if (hit) continue // cached no_route — don't re-pay
    const outcome = await computeRoute({ lat: guard.latitude, lng: guard.longitude }, { lat: d.latitude!, lng: d.longitude! })
    if (outcome.status === 'error') {
      // The service's own text goes to the log only.
      console.error('[guard-fit] road check could not run', { guardId: logId(guardId), error: new Error(outcome.reason) })
      return { ok: false, error: "Road travel couldn't be checked. Try again." }
    }
    await admin.from('travel_route_cache').upsert({
      pair_key: key, origin_lat: guard.latitude, origin_lng: guard.longitude,
      dest_lat: d.latitude, dest_lng: d.longitude,
      road_km: outcome.status === 'ok' ? outcome.roadKm : null,
      freeflow_minutes: outcome.status === 'ok' ? outcome.freeflowMinutes : null,
      status: outcome.status, computed_at: new Date().toISOString(),
    }, { onConflict: 'pair_key' })
    if (outcome.status === 'ok') {
      routes.push({ detachmentId: d.id, roadKm: outcome.roadKm, minutes: routedMinutes(outcome.freeflowMinutes)! })
    }
  }
  return { ok: true, routes }
}
