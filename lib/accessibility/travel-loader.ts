// lib/accessibility/travel-loader.ts
//
// The single data fetch behind the Travel Grades tab. ONE paged read of the
// assigned active workforce (~2,000 rows today) produces both the table rows
// and every statistic — the page never issues a second query.
//
// No wide `.in()` anywhere: the employee scope is expressed as column filters
// (detachment_id NOT NULL + status NOT IN terminal), and the profiles join is a
// separate full read keyed in memory rather than a 2,000-UUID filter.

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { haversineKm } from '@/lib/geo/haversine'
import { parseModes } from '@/lib/mode-of-transportation'
import { PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'
import { routePairKey } from '@/lib/geo/route-pair'
import {
  computedMinutes as minutesFromKm, parseTravelMinutes, routedMinutes, type TravelGrade,
} from './travel-bands'
import {
  addressFingerprint, classifyVerification, isOverrideCurrent, resolveTravelGrade,
  PRECISE_PRECISIONS, type GradeSource, type VerificationState,
} from './travel-verify'
import { deriveTravelStats, type TravelStats } from './travel-stats'
import { classifyAddressFix, type AddressFixCategory } from './address-fix'

/** Sort order for the Verification column — worst first. */
const VERIFICATION_RANK: Record<VerificationState, number> = {
  flagged: 0, unverifiable: 1, computed_only: 2, consistent: 3, admin_verified: 4,
}

export type TravelRow = {
  /** employees.id — the shell row id. */
  id: string
  guardName: string | null
  guardCode: string | null
  detachmentId: string | null
  detachmentName: string | null
  city: string | null

  /** Street, barangay, city joined — the address behind the home geocode. */
  guardAddress: string | null
  /** address_1, address_2 joined — where the detachment is. */
  detachmentAddress: string | null
  /** Google Maps directions home -> detachment, when both sides have coords —
   *  the road-route reality check behind the straight-line estimate. */
  routePreviewUrl: string | null

  /** Raw self-reported text exactly as stored, for the expanded-row working. */
  claimRaw: string | null
  claimedMinutes: number | null
  claimedGrade: TravelGrade | null

  /** Straight-line km home -> detachment; null when either side lacks coords. */
  km: number | null
  computedMinutes: number | null
  computedGrade: TravelGrade | null
  /** 'routed' = Google road route (congestion-adjusted); 'estimated' = the
   *  haversine heuristic; null = no coords at all. Routed is only ever used
   *  when the HOME geocode is rooftop/range — never on a centroid. */
  computedSource: 'routed' | 'estimated' | null

  grade: TravelGrade | null
  gradeSource: GradeSource
  /** Minutes behind the final grade — the median's input. */
  effectiveMinutes: number | null

  verification: VerificationState
  verificationDetail: string

  homePrecision: string | null
  hasHomeCoords: boolean
  hasDetachmentCoords: boolean
  /** Raw address parts for the address-fix worklist (HR edits fields, not the
   *  joined string). `city` already exists above. */
  street: string | null
  barangay: string | null
  /** employees.geocoded_at — null = the geocoder never ran. */
  geocodedAt: string | null
  /** Worklist category; null = routable home, not on the worklist. */
  addressFixCategory: AddressFixCategory | null
  addressFixDismissedAt: string | null
  addressFixNote: string | null
  /** Present so the Accept action's fingerprint can be re-derived client-side
   *  for display only — the action never trusts it (it re-reads the row). */
  addressFingerprint: string
  adminGrade: TravelGrade | null
  adminAt: string | null
  overrideCurrent: boolean

  transportModes: string[]
  transportRaw: string | null

  /** profiles.last_accessibility_at across the guard's linked accounts. */
  lastConfirmedAt: string | null
  /** All account ids for this guard — the re-confirm nudge fans out to each. */
  accountIds: string[]

  /** Section id: which taxonomy bucket the row lands in. */
  status: 'flagged' | 'graded' | 'ungraded'

  /** employees.status — the workforce status (on_duty, sick_leave, …). */
  empStatus: string | null
  /** employees.start_date — tenure-in-Eaglewatch anchor. */
  startDate: string | null
  /** Numeric sort rank for the Verification column (flagged first). */
  verificationRank: number
}

export type TravelFilters = {
  /** ?grade=A..F from a distribution-bar click-through. */
  grade?: string
  /** ?detachment=<id> from a leaderboard click-through. */
  detachment?: string
  /** Shell search across name / guard code / detachment / city. */
  q?: string
  /** ?empStatus=<employees.status> — workforce-status filter. */
  empStatus?: string
}

export type TravelLoadOptions = {
  /** Query-level scope to ONE detachment: rows AND stats describe just that
   *  site's roster. Different from filters.detachment, which filters the table
   *  while stats stay whole-workforce. */
  scopeDetachmentId?: string
  /** false = skip the profiles read (lastConfirmedAt not needed — map lens,
   *  anomaly rule). Rows then carry lastConfirmedAt: null. Defaults to true. */
  includeLastConfirmed?: boolean
  /** Supabase client override — the crons pass the service-role client
   *  (the default cookie client has no session outside a request). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client?: any
}

export type TravelLoad = {
  /** Rows AFTER filters, in display order. */
  rows: TravelRow[]
  /** Statistics over the UNFILTERED population — the strip describes the whole
   *  workforce, not the current filter. */
  stats: TravelStats
  /** Unfiltered row count, for "N of M" in the result summary. */
  grandTotal: number
}

type EmployeeRow = {
  id: string
  full_name: string | null
  guard_code: string | null
  detachment_id: string | null
  user_id: string | null
  linked_user_ids: string[] | null
  street: string | null
  barangay: string | null
  city: string | null
  latitude: number | null
  longitude: number | null
  geocode_precision: string | null
  geocoded_at: string | null
  address_fix_dismissed_at: string | null
  address_fix_note: string | null
  travel_time_to_detachment: string | null
  travel_time: string | null
  mode_of_transportation: string | null
  travel_grade_admin: string | null
  travel_grade_admin_at: string | null
  travel_grade_admin_context: string | null
  status: string | null
  start_date: string | null
  detachments: {
    name: string | null
    address_1: string | null
    address_2: string | null
    geocode_query: string | null
    latitude: number | null
    longitude: number | null
  } | null
}

const EMPLOYEE_COLUMNS = `
  id, full_name, guard_code, detachment_id, user_id, linked_user_ids,
  street, barangay, city,
  latitude, longitude, geocode_precision, geocoded_at,
  address_fix_dismissed_at, address_fix_note,
  travel_time_to_detachment, travel_time, mode_of_transportation,
  travel_grade_admin, travel_grade_admin_at, travel_grade_admin_context,
  status, start_date,
  detachments!detachment_id(name, address_1, address_2, geocode_query, latitude, longitude)
`

/**
 * Load every assigned active guard, graded.
 *
 * "Assigned active" = has a detachment AND is not in one of the five terminal
 * statuses (dismissed / backout / resigned / awol_permanent / deceased).
 */
export async function loadTravelRows(filters: TravelFilters = {}, opts: TravelLoadOptions = {}): Promise<TravelLoad> {
  const supabase = opts.client ?? await createClient()
  // Fifteen of the columns below — the home address, its geocode, the travel
  // grade and the self-reported travel times — are closed to every signed-in
  // user by the employees column grant, and this loader exists to read exactly
  // those. So the employees query alone runs as the service role; the profiles
  // query beneath it stays on the caller's client. Every caller is admin-gated:
  // requireAdmin() on the accessibility page and the map's travel-grade
  // actions, requireAdminSection('deployment') on the address export.
  const admin = createAdminClient()

  const [employees, profiles, routeRows] = await Promise.all([
    fetchAllRows<EmployeeRow>(
      () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let q = (admin as any)
          // pii-read: service-role — requireAdmin() / requireAdminSection('deployment') at every caller
          .from('employees')
          .select(EMPLOYEE_COLUMNS)
          .not('detachment_id', 'is', null)
          .not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST)
        if (opts.scopeDetachmentId) q = q.eq('detachment_id', opts.scopeDetachmentId)
        return q.order('full_name', { ascending: true })
      },
      1000,
      { tiebreak: 'id' },   // full_name is NOT unique — paging without this drops rows
    ),
    opts.includeLastConfirmed === false
      ? Promise.resolve([] as { id: string; last_accessibility_at: string | null }[])
      : fetchAllRows<{ id: string; last_accessibility_at: string | null }>(
          () =>
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (supabase as any)
              .from('profiles')
              .select('id, last_accessibility_at')
              .eq('status', 'active'),
          1000,
          { tiebreak: 'id' },
        ),
    // Independent of the two reads above, so it runs with them.
    fetchAllRows<{ pair_key: string; road_km: number | null; freeflow_minutes: number | null; status: string }>(
      () =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any).from('travel_route_cache').select('pair_key, road_km, freeflow_minutes, status'),
      1000,
      { tiebreak: 'pair_key' },
    ),
  ])
  const routeByKey = new Map(routeRows.map((r) => [r.pair_key, r]))

  const lastAccessibilityById = new Map(profiles.map((p) => [p.id, p.last_accessibility_at]))

  const rows: TravelRow[] = employees.map((e) => {
    const accountIds = [e.user_id, ...(e.linked_user_ids ?? [])].filter((v): v is string => !!v)
    const lastConfirmedAt = accountIds
      .map((id) => lastAccessibilityById.get(id) ?? null)
      .filter((v): v is string => !!v)
      .sort()
      .at(-1) ?? null

    // --- claimed
    const claimRaw = e.travel_time_to_detachment ?? e.travel_time ?? null
    const claimedMinutes = parseTravelMinutes(claimRaw)

    // --- computed
    const det = e.detachments
    const hasHomeCoords = e.latitude !== null && e.longitude !== null
    const hasDetachmentCoords = !!det && det.latitude !== null && det.longitude !== null
    const straightKm = hasHomeCoords && hasDetachmentCoords
      ? haversineKm(e.latitude as number, e.longitude as number, det!.latitude as number, det!.longitude as number)
      : null
    // Routed values apply ONLY to precise homes — a road route from a city
    // centroid is precise-looking garbage (same principle as the flag gate).
    const precise = PRECISE_PRECISIONS.has(e.geocode_precision ?? '')
    const pairKey = precise ? routePairKey(e.latitude, e.longitude, det?.latitude, det?.longitude) : null
    const route = pairKey ? routeByKey.get(pairKey) : undefined
    const routed = route && route.status === 'ok' ? routedMinutes(route.freeflow_minutes) : null
    // road_km is nullable in the schema even when status='ok'; a routed row
    // missing its distance keeps the straight-line km rather than rendering
    // "no coords" next to a routed duration.
    const km = routed !== null ? (route!.road_km ?? straightKm) : straightKm
    const computed = routed ?? minutesFromKm(straightKm)
    const computedSource: TravelRow['computedSource'] =
      routed !== null ? 'routed' : computed !== null ? 'estimated' : null

    // --- override currency
    const fingerprint = addressFingerprint(e.detachment_id, e.street, e.barangay, e.city)
    const overrideCurrent = isOverrideCurrent(e.travel_grade_admin, e.travel_grade_admin_context, fingerprint)

    const addressFixCategory = classifyAddressFix({
      hasHomeCoords,
      homePrecision: e.geocode_precision,
      city: e.city,
      dismissedAt: e.address_fix_dismissed_at,
    })

    const resolved = resolveTravelGrade({
      adminGrade: e.travel_grade_admin,
      overrideCurrent,
      claimedMinutes,
      computedMinutes: computed,
    })
    const verification = classifyVerification({
      adminGrade: e.travel_grade_admin,
      overrideCurrent,
      homePrecision: e.geocode_precision,
      claimedMinutes,
      computedMinutes: computed,
    })

    const status: TravelRow['status'] =
      verification.state === 'flagged' ? 'flagged'
        : resolved.grade === null ? 'ungraded'
          : 'graded'

    return {
      id: e.id,
      guardName: e.full_name,
      guardCode: e.guard_code,
      detachmentId: e.detachment_id,
      detachmentName: det?.name ?? null,
      city: e.city,
      guardAddress: joinAddress([e.street, e.barangay, e.city]),
      // 118 of 308 active detachments have no address_1/2; the geocoder's own
      // query string covers 59 of those, so fall back to it.
      detachmentAddress: joinAddress([det?.address_1, det?.address_2]) ?? joinAddress([det?.geocode_query]),
      routePreviewUrl: hasHomeCoords && hasDetachmentCoords
        ? `https://www.google.com/maps/dir/?api=1&origin=${e.latitude},${e.longitude}&destination=${det!.latitude},${det!.longitude}&travelmode=driving`
        : null,
      claimRaw,
      claimedMinutes,
      claimedGrade: resolveTravelGrade({
        adminGrade: null, overrideCurrent: false, claimedMinutes, computedMinutes: null,
      }).grade,
      km: km === null ? null : Math.round(km * 10) / 10,
      computedMinutes: computed,
      computedGrade: resolveTravelGrade({
        adminGrade: null, overrideCurrent: false, claimedMinutes: null, computedMinutes: computed,
      }).grade,
      computedSource,
      grade: resolved.grade,
      gradeSource: resolved.source,
      // An admin override carries a letter, not a duration — fall back to the
      // claimed/computed minutes so the median still has an input.
      effectiveMinutes: resolved.minutes ?? claimedMinutes ?? computed,
      verification: verification.state,
      verificationDetail: verification.detail,
      homePrecision: e.geocode_precision,
      hasHomeCoords,
      hasDetachmentCoords,
      street: e.street,
      barangay: e.barangay,
      geocodedAt: e.geocoded_at,
      addressFixCategory,
      addressFixDismissedAt: e.address_fix_dismissed_at,
      addressFixNote: e.address_fix_note,
      addressFingerprint: fingerprint,
      adminGrade: (e.travel_grade_admin as TravelGrade | null) ?? null,
      adminAt: e.travel_grade_admin_at,
      overrideCurrent,
      transportModes: modesOf(e.mode_of_transportation),
      transportRaw: e.mode_of_transportation,
      lastConfirmedAt,
      accountIds,
      status,
      empStatus: e.status,
      startDate: e.start_date,
      verificationRank: VERIFICATION_RANK[verification.state],
    }
  })

  // Statistics describe the WHOLE population, before filters.
  const stats = deriveTravelStats(rows.map((r) => ({
    grade: r.grade,
    effectiveMinutes: r.effectiveMinutes,
    verification: r.verification,
    detachmentId: r.detachmentId,
    detachmentName: r.detachmentName,
    transportModes: r.transportModes,
    computedSource: r.computedSource,
    routablePrecise: r.hasHomeCoords && r.hasDetachmentCoords
      && PRECISE_PRECISIONS.has(r.homePrecision ?? ''),
    addressFixCategory: r.addressFixCategory,
  })))

  return { rows: applyFilters(rows, filters), stats, grandTotal: rows.length }
}

function joinAddress(parts: Array<string | null | undefined>): string | null {
  const joined = parts.map((p) => (p ?? '').trim()).filter(Boolean).join(', ')
  return joined === '' ? null : joined
}

/** Canonical modes plus any "Other: X" free text, flattened to a string list.
 *  ModeSelection is `{ selected: ModeOption[]; other: string }`. */
function modesOf(raw: string | null): string[] {
  if (!raw || raw.trim() === '') return []
  const sel = parseModes(raw)
  const modes: string[] = [...sel.selected]
  if (sel.other && sel.other.trim() !== '') modes.push(`Other: ${sel.other.trim()}`)
  return modes
}

function applyFilters(rows: TravelRow[], filters: TravelFilters): TravelRow[] {
  let out = rows
  // ?grade= accepts a comma list ("E,F" — the long-commute drill-through needs
  // both bands); unknown letters are dropped rather than failing the filter.
  const grades = (filters.grade ?? '')
    .toUpperCase()
    .split(',')
    .filter((g) => ['A', 'B', 'C', 'D', 'E', 'F'].includes(g))
  if (grades.length > 0) {
    out = out.filter((r) => r.grade !== null && grades.includes(r.grade))
  }
  if (filters.detachment) {
    out = out.filter((r) => r.detachmentId === filters.detachment)
  }
  if (filters.empStatus) {
    out = out.filter((r) => r.empStatus === filters.empStatus)
  }
  const q = (filters.q ?? '').trim().toLowerCase()
  if (q) {
    out = out.filter((r) =>
      (r.guardName ?? '').toLowerCase().includes(q)
      || (r.guardCode ?? '').toLowerCase().includes(q)
      || (r.detachmentName ?? '').toLowerCase().includes(q)
      || (r.city ?? '').toLowerCase().includes(q))
  }
  return out
}
