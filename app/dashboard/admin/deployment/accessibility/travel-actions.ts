'use server'

// Server actions for the Travel Grades tab. Every write is gated by
// requireSectionEdit('deployment') + the shared server-action rate limit, and
// every action re-reads its target row server-side — the client's view of a
// fingerprint or a grade is never trusted.
//
// None of these revalidatePath: the tab clients repaint with router.refresh()
// after every settled attempt (TravelTabClient / AddressFixTabClient run()).

import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import type { RateLimitName } from '@/lib/rate-limit/limits'
import { createAdminClient, createAdminClientAs } from '@/lib/supabase/admin'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { haversineKm } from '@/lib/geo/haversine'
import { geocodeEmployees, type GeocodableEmployee } from '@/lib/geo/geocode-employee'
import { computedMinutes, gradeForMinutes, routedMinutes } from '@/lib/accessibility/travel-bands'
import { addressFingerprint, PRECISE_PRECISIONS } from '@/lib/accessibility/travel-verify'
import { runAccessibilityNudge } from '@/lib/accessibility/nudge'
import { routePairKey } from '@/lib/geo/route-pair'
import { computeRoute } from '@/lib/geo/routes'
import { isKindDisabled } from '@/lib/notifications/dispatch'
import { NUDGE_KIND } from '@/lib/accessibility/overdue'
import { PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'

/** Bounds one "Geocode ungraded" click. Each row is one Google API call. */
const GEOCODE_BULK_CAP = 100

export type TravelActionResult = { ok: true; message?: string } | { ok: false; error: string }

type Gate = { ok: true; userId: string } | { ok: false; error: string }

async function guard(limitName: RateLimitName): Promise<Gate> {
  const access = await requireSectionEdit('deployment')
  if (!access.ok) return { ok: false, error: access.error }
  if (!access.access.isAdmin) return { ok: false, error: 'Forbidden — admin only.' }
  const limit = await rateGate(limitName, `user:${access.access.userId}`, { userId: access.access.userId })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, limitName).message }
  return { ok: true, userId: access.access.userId }
}

/**
 * Accept the coordinate-based estimate as this guard's official grade.
 *
 * The row is re-read server-side and the grade + fingerprint are recomputed
 * from the DB values. The client also sends the letter the editor just
 * confirmed (`expectedGrade`); the write is refused when the grade worked out
 * now is a different one, so the saved letter is always the confirmed one.
 */
export async function acceptComputedGrade(employeeId: string, expectedGrade: string): Promise<TravelActionResult> {
  const g = await guard('default_server_action')
  if (!g.ok) return g
  if (!employeeId) return { ok: false, error: 'Missing employee.' }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any

  const { data: emp, error } = await admin
    // pii-read: service-role — guard() above = requireSectionEdit('deployment') + an explicit isAdmin check
    .from('employees')
    .select('id, detachment_id, street, barangay, city, latitude, longitude, geocode_precision, detachments!detachment_id(latitude, longitude)')
    .eq('id', employeeId)
    .maybeSingle()

  if (error) return { ok: false, error: 'Could not read that employee.' }
  if (!emp) return { ok: false, error: 'Employee not found.' }
  if (!emp.detachment_id) return { ok: false, error: 'That guard has no detachment assignment.' }

  const det = emp.detachments as { latitude: number | null; longitude: number | null } | null
  if (emp.latitude === null || emp.longitude === null) {
    return { ok: false, error: 'That guard has no home coordinates yet — geocode the address first.' }
  }
  if (!det || det.latitude === null || det.longitude === null) {
    return { ok: false, error: 'That detachment has no coordinates yet.' }
  }

  const km = haversineKm(emp.latitude, emp.longitude, det.latitude, det.longitude)
  // Worked out the way the Travel list does (travel-loader): a road route cached for a precisely placed home wins over the straight-line estimate.
  let minutes = computedMinutes(km)
  const pairKey = PRECISE_PRECISIONS.has(emp.geocode_precision ?? '') ? routePairKey(emp.latitude, emp.longitude, det.latitude, det.longitude) : null
  if (pairKey) {
    const { data: route, error: routeError } = await admin.from('travel_route_cache').select('freeflow_minutes, status').eq('pair_key', pairKey).maybeSingle()
    // A failed read must not fall back to the straight-line letter: a cached road route could grade differently, and the override would be saved unchecked.
    if (routeError) return { ok: false, error: 'Could not check the road route just now. Try again in a moment.' }
    if (route && route.status === 'ok') minutes = routedMinutes(route.freeflow_minutes) ?? minutes
  }
  const grade = gradeForMinutes(minutes)
  if (!grade) return { ok: false, error: 'Could not compute a grade from those coordinates.' }

  if (grade !== expectedGrade) {
    return { ok: false, error: `The grade now works out as ${grade}, not ${expectedGrade || 'the one you confirmed'}. Check it and accept again.` }
  }

  const fingerprint = addressFingerprint(emp.detachment_id, emp.street, emp.barangay, emp.city)

  // Written as the signed-in editor (x-ew-actor): the employee edit history names them (#2746).
  const { error: writeError } = await (createAdminClientAs(g.userId) as any).from('employees').update({
    travel_grade_admin: grade,
    travel_grade_admin_at: new Date().toISOString(),
    travel_grade_admin_by: g.userId || null,
    travel_grade_admin_context: fingerprint,
  }).eq('id', employeeId)

  if (writeError) return { ok: false, error: 'Could not save the accepted grade.' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.travel_grade.accept,
    resourceType: 'employees',
    resourceId: employeeId,
    metadata: { grade, km: Math.round(km * 10) / 10 },
  })

  // no revalidatePath — TravelTabClient.run() router.refresh()es (one render per click).
  return { ok: true, message: `Accepted grade ${grade}.` }
}

/**
 * Ask one guard (all their linked accounts) to re-confirm their profile.
 * Passes requireOverdue:false so a flagged guard is reached even mid-cycle.
 */
export async function askToReconfirm(accountIds: string[]): Promise<TravelActionResult & { applied?: number }> {
  const g = await guard('default_server_action')
  if (!g.ok) return g
  if (accountIds.length === 0) return { ok: false, error: 'That guard has no linked account to notify.' }
  if (await isKindDisabled('personal', NUDGE_KIND)) {
    return { ok: false, error: 'The accessibility nudge notification is disabled in Notification Settings.' }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = createAdminClient() as any
  try {
    const r = await runAccessibilityNudge(sb, {
      userIds: accountIds,
      actorUserId: g.userId,
      source: 'row',
      requireOverdue: false,
    })
    // no revalidatePath — TravelTabClient run() (row) and onBulk (on ok) router.refresh() (one render per click).
    return { ok: true, applied: r.applied, message: `Asked ${r.applied} account${r.applied === 1 ? '' : 's'} to re-confirm.` }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Could not send the request.' }
  }
}

/** Geocode one guard's home address from the row action. */
export async function geocodeTravelRow(employeeId: string): Promise<TravelActionResult> {
  const g = await guard('geocode_single')
  if (!g.ok) return g
  if (!employeeId) return { ok: false, error: 'Missing employee.' }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const { data: emp } = await admin
    // pii-read: service-role — guard() above = requireSectionEdit('deployment') + an explicit isAdmin check
    .from('employees')
    .select('id, street, barangay, city')
    .eq('id', employeeId)
    .maybeSingle()
  if (!emp) return { ok: false, error: 'Employee not found.' }

  const result = await geocodeEmployees(createAdminClientAs(g.userId) as any, [emp as GeocodableEmployee], 1)
  await logAuditEvent({
    action: AUDIT_ACTIONS.travel_grade.geocode_row,
    resourceType: 'employees',
    resourceId: employeeId,
    metadata: { geocoded: result.geocoded, failed: result.failed },
  })
  // no revalidatePath — both tab clients' run() router.refresh()es (one render per click).

  if (result.skippedNoAddress > 0) return { ok: false, error: 'No home address on file to geocode.' }
  if (result.geocoded === 0) return { ok: false, error: 'Could not geocode that address.' }
  return { ok: true, message: 'Home address found on the map.' }
}

/**
 * Bulk-geocode assigned guards who have no home coordinates yet. Capped per
 * click because each row is a paid Google Geocoding call.
 */
export async function geocodeUngraded(): Promise<TravelActionResult & { geocoded?: number; failed?: number }> {
  const g = await guard('geocode_pool')
  if (!g.ok) return g

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const { data: rows, error: rowsError } = await admin
    // pii-read: service-role — guard() above = requireSectionEdit('deployment') + an explicit isAdmin check
    .from('employees')
    .select('id, street, barangay, city')
    .not('detachment_id', 'is', null)
    .not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST)
    .is('latitude', null)
    // Same rule as the "never_geocoded" count behind the button (classifyAddressFix): never tried and not dismissed, so a failed or can't-be-fixed home does not take up the paid batch.
    .is('geocode_precision', null)
    .is('address_fix_dismissed_at', null)
    .not('city', 'is', null)
    .order('id', { ascending: true })
    .limit(GEOCODE_BULK_CAP)

  // A failed read must not look like "nothing left": say so and let the editor retry.
  if (rowsError) return { ok: false, error: 'Could not read the homes to look up just now. Try again in a moment.' }

  const targets = (rows ?? []) as GeocodableEmployee[]
  if (targets.length === 0) {
    return { ok: true, message: "No homes are waiting for a first map lookup. Homes the map couldn't find are on the Address fix list." }
  }

  const result = await geocodeEmployees(createAdminClientAs(g.userId) as any, targets, GEOCODE_BULK_CAP)
  await logAuditEvent({
    action: AUDIT_ACTIONS.travel_grade.geocode_bulk,
    resourceType: 'employees',
    metadata: { attempted: result.attempted, geocoded: result.geocoded, failed: result.failed },
  })
  // no revalidatePath — both tab clients' run() router.refresh()es (one render per click).

  return {
    ok: true,
    geocoded: result.geocoded,
    failed: result.failed,
    message: `Found ${result.geocoded} of ${result.attempted} on the map${result.failed > 0 ? ` — ${result.failed} not found` : ''}.`,
  }
}

/**
 * Recompute the road route for ONE guard immediately (admin just fixed an
 * address — don't wait for the nightly cron). Precise homes only: a route
 * from a centroid is precise-looking garbage.
 */
export async function recomputeTravelRoute(employeeId: string): Promise<TravelActionResult> {
  const g = await guard('geocode_single')
  if (!g.ok) return g
  if (!employeeId) return { ok: false, error: 'Missing employee.' }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  // pii-read: service-role — guard() above = requireSectionEdit('deployment') + an explicit isAdmin check
  const { data: emp } = await admin.from('employees')
    .select('id, latitude, longitude, geocode_precision, detachments!detachment_id(latitude, longitude)')
    .eq('id', employeeId).maybeSingle()
  if (!emp) return { ok: false, error: 'Employee not found.' }
  if (emp.latitude == null) return { ok: false, error: 'No home coordinates — geocode the address first.' }
  if (!PRECISE_PRECISIONS.has(emp.geocode_precision ?? '')) {
    return { ok: false, error: 'Home geocode is approximate — routes are only computed for precise (rooftop/range) addresses.' }
  }
  const det = emp.detachments as { latitude: number | null; longitude: number | null } | null
  const key = routePairKey(emp.latitude, emp.longitude, det?.latitude, det?.longitude)
  if (!key) return { ok: false, error: 'That detachment has no coordinates yet.' }

  const outcome = await computeRoute({ lat: emp.latitude, lng: emp.longitude }, { lat: det!.latitude!, lng: det!.longitude! })
  if (outcome.status === 'error') return { ok: false, error: `Routes API error: ${outcome.reason}` }

  const { error } = await admin.from('travel_route_cache').upsert({
    pair_key: key, origin_lat: emp.latitude, origin_lng: emp.longitude,
    dest_lat: det!.latitude, dest_lng: det!.longitude,
    road_km: outcome.status === 'ok' ? outcome.roadKm : null,
    freeflow_minutes: outcome.status === 'ok' ? outcome.freeflowMinutes : null,
    status: outcome.status, computed_at: new Date().toISOString(),
  }, { onConflict: 'pair_key' })
  if (error) return { ok: false, error: 'Could not save the route.' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.travel_grade.route_row,
    resourceType: 'employees', resourceId: employeeId,
    metadata: { outcome: outcome.status, km: outcome.status === 'ok' ? outcome.roadKm : null },
  })
  // no revalidatePath — TravelTabClient.run() router.refresh()es (one render per click).
  if (outcome.status === 'no_route') return { ok: true, message: 'No drivable route found — keeping the estimate.' }
  return { ok: true, message: `Routed: ${outcome.roadKm} km.` }
}

/**
 * Mark one guard's home address "can't fix" (e.g. rural, no street exists) so
 * HR stops re-chasing it on the address-fix worklist. Reversible via
 * undismissAddressFix; also cleared implicitly when the home becomes routable
 * (the classifier checks routability before the flag).
 */
export async function dismissAddressFix(employeeId: string, note: string): Promise<TravelActionResult> {
  const g = await guard('default_server_action')
  if (!g.ok) return g
  if (!employeeId) return { ok: false, error: 'Missing employee.' }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const { data: emp } = await admin.from('employees')
    .select('id').eq('id', employeeId).maybeSingle()
  if (!emp) return { ok: false, error: 'Employee not found.' }

  const trimmed = note.trim().slice(0, 500)
  const { error } = await (createAdminClientAs(g.userId) as any).from('employees').update({
    address_fix_dismissed_at: new Date().toISOString(),
    address_fix_dismissed_by: g.userId || null,
    address_fix_note: trimmed || null,
  }).eq('id', employeeId)
  if (error) return { ok: false, error: 'Could not mark that address.' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.travel_grade.address_dismiss,
    resourceType: 'employees',
    resourceId: employeeId,
    metadata: { note: trimmed || null },
  })
  // no revalidatePath — AddressFixTabClient.run() router.refresh()es (one render per click).
  return { ok: true, message: "Marked as can't be fixed." }
}

/** Put a dismissed address back on the worklist. */
export async function undismissAddressFix(employeeId: string): Promise<TravelActionResult> {
  const g = await guard('default_server_action')
  if (!g.ok) return g
  if (!employeeId) return { ok: false, error: 'Missing employee.' }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClientAs(g.userId) as any
  const { error } = await admin.from('employees').update({
    address_fix_dismissed_at: null,
    address_fix_dismissed_by: null,
    address_fix_note: null,
  }).eq('id', employeeId)
  if (error) return { ok: false, error: 'Could not restore that row.' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.travel_grade.address_undismiss,
    resourceType: 'employees',
    resourceId: employeeId,
  })
  // no revalidatePath — AddressFixTabClient.run() router.refresh()es (one render per click).
  return { ok: true, message: 'Back on the list to fix.' }
}
