import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadEmployeePii, loadOneEmployeePii } from '@/lib/employees/pii-lookup'
import { loadPlacementSites } from '@/lib/placement/data'
import { rankSites } from '@/lib/placement/rank'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { resolveScreeningCriteria } from '@/lib/screening/resolve'
import { classifyDeploymentFit, type DeploymentFitKind } from './classify'
import { rankFitSites } from './rank'
import { getFitWeights } from './settings'
import { EMPLOYEE_II_ACTIVE_STATUSES } from '@/lib/employee-statuses'
import type { GuardSignals, FitGuardCore, FitRankedSite, OriginSource } from './types'
import type { ScreeningFieldResult } from '@/lib/screening/types'
import { haversineKm } from '@/lib/geo/haversine'
import { parseTravelMinutes, routedMinutes } from '@/lib/accessibility/travel-bands'
import { routePairKey } from '@/lib/geo/route-pair'
import { personalSpeedKmh } from './subscores'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

// ---------------------------------------------------------------------------
// C1 — Signal batch loader + guard inputs reader
// ---------------------------------------------------------------------------

interface SignalRow {
  guard_id: string
  ias_case_count: number
  ias_penalty_total: number
  violation_count: number
  experience_months: number | null
  training_enrolled: boolean
  training_required_complete: boolean | null
  training_overall_pct: number | null
}

export const ZERO_SIGNALS: GuardSignals = {
  iasCaseCount: 0,
  iasPenaltyTotal: 0,
  violationCount: 0,
  experienceMonths: null,
  training: { enrolled: false, requiredComplete: null, overallPct: null },
}

function rowToSignals(r: SignalRow): GuardSignals {
  return {
    iasCaseCount: r.ias_case_count ?? 0,
    iasPenaltyTotal: r.ias_penalty_total ?? 0,
    violationCount: r.violation_count ?? 0,
    experienceMonths: r.experience_months ?? null,
    training: {
      enrolled: !!r.training_enrolled,
      requiredComplete: r.training_required_complete,
      overallPct: r.training_overall_pct,
    },
  }
}

/** One RPC call → per-guard signals, defaulting any missing id to zeros. */
export async function loadGuardSignalsBatch(guardIds: string[]): Promise<Map<string, GuardSignals>> {
  const map = new Map<string, GuardSignals>()
  if (guardIds.length === 0) return map
  // Service-role client: fit_guard_signals is SECURITY DEFINER, does no identity
  // check of its own, and no longer carries the `authenticated` EXECUTE grant —
  // so a signed-in guard can't POST /rest/v1/rpc/fit_guard_signals and read
  // every guard's IAS penalties, violation counts and training percentages.
  // Authorization belongs to this module's callers, all of which gate first
  // and all of which are now ADMIN: requireAdminSection('human-resources')
  // (fit mismatches page), requireAdminSectionEdit('human-resources')
  // (suggestBetterPlacements), and requireAdminSection('deployment') (roster
  // builder). The RPC returns the same rows either way; it was never
  // RLS-scoped to the caller.
  //
  // 2026-09-09: the middle line used to read "supervisors legitimately use
  // this one". That was never true of any shipped surface — nothing under
  // app/dashboard/supervisors-portal references the fit actions, and the only
  // page that does is admin-gated. The stale comment is what made a
  // supervisor-callable server action look intentional, so it is corrected
  // rather than deleted.
  const { data, error } = await (createAdminClient() as any).rpc('fit_guard_signals', { p_guard_ids: guardIds })
  if (error) throw new Error(error.message)
  for (const r of (data ?? []) as SignalRow[]) map.set(r.guard_id, rowToSignals(r))
  for (const id of guardIds) if (!map.has(id)) map.set(id, ZERO_SIGNALS)
  return map
}

export interface GuardFitInputs {
  guard: FitGuardCore
  fullName: string
  guardCode: string | null
  detachmentId: string | null
  detachmentName: string | null
  /** When the guard was first recorded at their current detachment (earliest
   *  non-cancelled movement to it), or null if no movement history covers it. */
  currentSiteSince: string | null
  hasHomeGeocode: boolean
  // Owner decision 2026-09-08: the browser gets the derived distance/band,
  // never the address or the raw coordinates. `home`, `street` and `barangay`
  // used to live here and crossed to the browser inside GuardFitView — they
  // are now internal-only (see GuardFitInputsInternal below). `city` stays —
  // it's the agreed coarse fact — alongside `hasHomeGeocode`, which is what
  // the UI needs to know without the coordinates themselves.
  city: string | null
  gender: string | null
  /** Raw self-reported travel-time claim (current site), for commute calibration. */
  travelClaimRaw: string | null
}

/**
 * `loadGuardFitInputs`'s actual return shape: adds the raw home coordinates
 * needed to resolve `FitOrigin` server-side. Deliberately NOT exported —
 * `GuardFitView.inputs` (what crosses to the client via `suggestBetterPlacements`)
 * is always the `home`-stripped `GuardFitInputs` above; see `loadFitSitesForGuard`.
 */
interface GuardFitInputsInternal extends GuardFitInputs {
  home: { lat: number; lng: number } | null
}

/**
 * Earliest non-cancelled movement that placed this guard at the given
 * detachment → "at current site since". Movement history only goes back so far,
 * so this is null for guards whose current posting predates the movement log.
 */
async function earliestMovementToDetachment(
  supabase: any,
  guardId: string,
  detachmentId: string | null,
): Promise<string | null> {
  if (!detachmentId) return null
  const { data, error } = await supabase
    .from('guard_movement_reports')
    .select('effective_date')
    .eq('guard_id', guardId)
    .eq('detachment_id', detachmentId)
    .not('review_status', 'in', '(cancelled,withdrawn)')
    .not('effective_date', 'is', null)
    .order('effective_date', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(`earliestMovementToDetachment: ${error.message}`)
  return data?.effective_date ?? null
}

/** Load one guard's screening/tenure fields + signals + home coords. */
async function loadGuardFitInputs(guardId: string): Promise<GuardFitInputsInternal | null> {
  const supabase = await createClient()
  const { data: emp, error: empError } = await (supabase as any)
    .from('employees')
    .select('id, full_name, guard_code, status, start_date, detachment_id, detachments!detachment_id(name)')
    .eq('id', guardId)
    .maybeSingle()
  // A lost read is not "no such guard": throw, so the caller says it could not be loaded.
  if (empError) throw new Error(`loadGuardFitInputs: ${empError.message}`)
  if (!emp) return null

  // Screening/roster attributes + home coords are all closed `employees`
  // columns under the column grant — read with the service-role PII helper.
  // Gate: this function's callers all authorize first, and all of them are
  // admin-only — requireAdminSection('human-resources') (fit mismatches /
  // roster builder pages) and requireAdminSectionEdit('human-resources')
  // (suggestBetterPlacements; narrowed 2026-09-09, see that action).
  const [pii, signalsMap, currentSiteSince] = await Promise.all([
    loadOneEmployeePii(
      guardId,
      ['birth_date', 'height_feet', 'height_inches', 'gender', 'educational_attainment', 'latitude', 'longitude', 'city', 'travel_time_to_detachment', 'travel_time'],
      "loadGuardFitInputs' callers — requireAdminSection('human-resources') or requireAdminSectionEdit('human-resources')",
    ),
    loadGuardSignalsBatch([guardId]),
    earliestMovementToDetachment(supabase, guardId, emp.detachment_id),
  ])
  const signals = signalsMap.get(guardId) ?? ZERO_SIGNALS
  const home =
    pii?.latitude != null && pii?.longitude != null ? { lat: pii.latitude, lng: pii.longitude } : null

  return {
    guard: {
      id: emp.id,
      birth_date: pii?.birth_date ?? null,
      height_feet: pii?.height_feet ?? null,
      height_inches: pii?.height_inches ?? null,
      educational_attainment: pii?.educational_attainment ?? null,
      status: emp.status,
      startDate: emp.start_date,
      signals,
    },
    fullName: emp.full_name,
    guardCode: emp.guard_code,
    detachmentId: emp.detachment_id,
    detachmentName: emp.detachments?.name ?? null,
    currentSiteSince,
    hasHomeGeocode: !!home,
    home,
    city: pii?.city ?? null,
    gender: pii?.gender ?? null,
    travelClaimRaw: pii?.travel_time_to_detachment ?? pii?.travel_time ?? null,
  }
}

// ---------------------------------------------------------------------------
// C2 — Origin resolution + guard→ranked-sites loader
// ---------------------------------------------------------------------------

export interface FitOrigin {
  lat: number
  lng: number
  source: OriginSource
  label: string
}

/**
 * Distance origin for a guard: home geocode → current-detachment coords (proxy) → none.
 * `sites` is the already-loaded placement set (so we can read the current site's coords
 * without an extra query). `home` is passed separately (not read off `GuardFitInputs`)
 * because the public type no longer carries it — see `GuardFitInputsInternal`.
 */
export function originForGuard(
  home: { lat: number; lng: number } | null,
  detachmentId: string | null,
  sites: { detachmentId: string; lat: number; lng: number; name: string }[],
): FitOrigin | null {
  if (home) return { ...home, source: 'home', label: 'home address' }
  if (detachmentId) {
    const cur = sites.find((s) => s.detachmentId === detachmentId)
    if (cur) return { lat: cur.lat, lng: cur.lng, source: 'current_site', label: `current site (${cur.name})` }
  }
  return null
}

export interface GuardFitView {
  inputs: GuardFitInputs
  origin: FitOrigin | null
  sites: FitRankedSite[]
  /** This guard's total experience (EW+outside), or null if no usable start date. */
  searchedGuardYears: number | null
}

/** Full guard fit view: load sites, resolve origin, rank with fit. */
export async function loadFitSitesForGuard(
  guardId: string,
  opts: { onlyNeed?: boolean; onlyEligible?: boolean } = {},
): Promise<GuardFitView | null> {
  const full = await loadGuardFitInputs(guardId)
  if (!full) return null
  // Home coordinates drive origin resolution right here, server-side, then
  // are stripped before `inputs` is handed back as part of GuardFitView —
  // that's the object `suggestBetterPlacements` returns straight to a browser
  // (owner decision 2026-09-08: distance/band, not coords).
  //
  // The strip is NOT the whole control and never was: `origin` still carries
  // lat/lng so the map can draw the pin, and each ranked site carries its own
  // coordinates plus a full-precision `distanceKm` from the same home. Who may
  // ask at all is the actual boundary, and that is the admin gate on
  // `suggestBetterPlacements` (narrowed 2026-09-09). This strip stays as
  // defence in depth, not as the reason a non-admin would be safe.
  const { home, ...inputs } = full

  const supabase = await createClient()
  const [placementSites, weights, exp] = await Promise.all([
    loadPlacementSites(),
    getFitWeights({ strict: true }), // the built-in weights would rank differently without saying so
    (supabase as any)
      .from('v_guard_experience_days')
      .select('ew_days, outside_days, has_usable_start')
      .eq('employee_id', guardId)
      .maybeSingle()
      .then((r: { data: any; error: { message: string } | null }) => {
        // Without it the "below the site minimum" warning would just be missing.
        if (r.error) throw new Error(`loadFitSitesForGuard experience: ${r.error.message}`)
        return r.data
      }),
  ])
  const searchedGuardYears =
    exp && exp.has_usable_start ? ((exp.ew_days ?? 0) + (exp.outside_days ?? 0)) / 365.25 : null
  const asOf = getRequestTodayPHT()
  const origin = originForGuard(home, inputs.detachmentId, placementSites)

  if (!origin) return { inputs, origin: null, sites: [], searchedGuardYears }

  // Personal commute speed: only meaningful when the origin is the guard's real
  // home AND we know where their current site is (the claim is to that site).
  const currentSite = inputs.detachmentId
    ? placementSites.find((s) => s.detachmentId === inputs.detachmentId) ?? null
    : null
  const kmToCurrent = origin.source === 'home' && currentSite
    ? haversineKm(origin.lat, origin.lng, currentSite.lat, currentSite.lng)
    : null
  const speed = personalSpeedKmh(kmToCurrent, parseTravelMinutes(inputs.travelClaimRaw))

  const ranked = rankSites(
    { lat: origin.lat, lng: origin.lng },
    placementSites,
    {
      credentials: {
        birth_date: inputs.guard.birth_date,
        height_feet: inputs.guard.height_feet,
        height_inches: inputs.guard.height_inches,
        educational_attainment: inputs.guard.educational_attainment,
      },
      asOf,
      maxDistanceKm: 100,
      maxResults: 60,
    },
  )

  // Cache-first road minutes: only meaningful when the origin is the guard's
  // real home — a road route from a current-site proxy isn't their commute.
  if (origin.source === 'home') {
    const keys = ranked
      .map((s) => ({ s, key: routePairKey(origin.lat, origin.lng, s.lat, s.lng) }))
      .filter((x): x is { s: typeof ranked[number]; key: string } => x.key !== null)
    const cacheRows = await selectAllInChunks<{ pair_key: string; freeflow_minutes: number | null; status: string }>(
      keys.map((k) => k.key),
      (chunk) => (supabase as any).from('travel_route_cache')
        .select('pair_key, freeflow_minutes, status').in('pair_key', chunk),
      { tiebreak: 'pair_key' },
    )
    const byKey = new Map(cacheRows.filter((r) => r.status === 'ok').map((r) => [r.pair_key, r]))
    for (const { s, key } of keys) {
      const hit = byKey.get(key)
      if (hit) s.routedMinutes = routedMinutes(hit.freeflow_minutes)
    }
  }

  const fitSites = rankFitSites(inputs.guard, ranked, weights, asOf, {
    onlyNeed: opts.onlyNeed,
    onlyEligible: opts.onlyEligible,
    excludeDetachmentId: inputs.detachmentId,
    // Distance only feeds the score when measured from the guard's real home.
    // A current-site proxy is display/tiebreak context only (home not geocoded).
    distanceCountsInScore: origin.source === 'home',
    personalSpeedKmh: speed,
  })
  return { inputs, origin, sites: fitSites, searchedGuardYears }
}

// ---------------------------------------------------------------------------
// C3 — Mismatch audit loader
// ---------------------------------------------------------------------------

export interface MismatchRow {
  guardId: string
  guardName: string
  guardCode: string | null
  status: string
  detachmentId: string
  detachmentName: string
  clientName: string | null
  kind: Exclude<DeploymentFitKind, 'ok'>
  failures: { key: string; required: string | null; actual: string | null }[]
  eduMargin: number
  signals: GuardSignals
}

export interface MismatchResult {
  rows: MismatchRow[]
  /** how many deployed guards were examined (deployed with a detachment). */
  examined: number
  /** how many of those sit at a site that has at least one criterion set. */
  withCriteria: number
}

export async function loadMismatchedDeployments(): Promise<MismatchResult> {
  const supabase = await createClient()
  const asOf = getRequestTodayPHT()

  // 1. Deployed guards with a current detachment. Page past PostgREST's
  //    1000-row cap (there are ~1.8k deployed) with a stable order so the
  //    audit examines EVERY deployed guard, not just the first page.
  const list = await fetchAllRows<any>(() =>
    (supabase as any)
      .from('employees')
      .select(
        'id, full_name, guard_code, status, detachment_id, detachments!detachment_id(id, name, client_id, clients!client_id(name))',
      )
      .in('status', EMPLOYEE_II_ACTIVE_STATUSES as unknown as string[])
      .not('detachment_id', 'is', null)
      .order('id', { ascending: true }),
  )

  // 1b. Screening fields (birth_date/height/education) are closed `employees`
  //     columns — read them with the service-role PII helper, keyed by id, and
  //     merge onto the roster-safe rows above. Gate: requireAdminSection
  //     ('human-resources') in the caller, MismatchesPage.
  const screeningPii = await loadEmployeePii(
    list.map((g: any) => g.id),
    ['birth_date', 'height_feet', 'height_inches', 'educational_attainment'],
    "requireAdminSection('human-resources') in MismatchesPage (fit/mismatches/page.tsx)",
  )

  // 2. Criteria for the distinct detachments + their clients (chunked, no big .in()).
  const detIds = Array.from(new Set(list.map((g: any) => g.detachment_id).filter(Boolean))) as string[]
  const clientIds = Array.from(
    new Set(list.map((g: any) => g.detachments?.client_id).filter(Boolean)),
  ) as string[]
  const detCriteria = new Map<string, any>()
  const clientCriteria = new Map<string, any>()

  if (detIds.length) {
    // selectAllInChunks (h12): a failed chunk THROWS; selectInChunks dropped it and the page then read "No mismatched deployments".
    const rows = await selectAllInChunks(detIds, (chunk) =>
      (supabase as any).from('screening_criteria').select('*').in('detachment_id', chunk),
    )
    for (const r of rows as any[]) if (r.detachment_id) detCriteria.set(r.detachment_id, r)
  }
  if (clientIds.length) {
    const rows = await selectAllInChunks(clientIds, (chunk) =>
      (supabase as any).from('screening_criteria').select('*').in('client_id', chunk),
    )
    for (const r of rows as any[]) if (r.client_id) clientCriteria.set(r.client_id, r)
  }

  // 3. Classify each; keep misfit/overqualified.
  const flagged: Omit<MismatchRow, 'signals'>[] = []
  let withCriteria = 0
  for (const g of list) {
    const det = g.detachments
    const gPii = screeningPii.get(g.id)
    const resolved = resolveScreeningCriteria(
      clientCriteria.get(det?.client_id) ?? null,
      detCriteria.get(g.detachment_id) ?? null,
    )
    const verdict = classifyDeploymentFit(
      {
        birth_date: gPii?.birth_date ?? null,
        height_feet: gPii?.height_feet ?? null,
        height_inches: gPii?.height_inches ?? null,
        educational_attainment: gPii?.educational_attainment ?? null,
      },
      resolved,
      asOf,
    )
    if (verdict.hasCriteria) withCriteria++
    if (verdict.kind === 'ok') continue
    flagged.push({
      guardId: g.id,
      guardName: g.full_name,
      guardCode: g.guard_code,
      status: g.status,
      detachmentId: g.detachment_id,
      detachmentName: det?.name ?? '—',
      clientName: det?.clients?.name ?? null,
      kind: verdict.kind,
      failures: verdict.failures.map((f: ScreeningFieldResult) => ({
        key: f.key,
        required: f.required,
        actual: f.actual,
      })),
      eduMargin: verdict.eduMargin,
    })
  }

  // 4. Enrich the (small) flagged set with signals.
  const signals = await loadGuardSignalsBatch(flagged.map((f) => f.guardId))
  const rows: MismatchRow[] = flagged.map((f) => ({
    ...f,
    signals: signals.get(f.guardId) ?? ZERO_SIGNALS,
  }))
  // misfits first, then by edu over-qualification margin desc
  rows.sort((a, b) =>
    a.kind === b.kind ? b.eduMargin - a.eduMargin : a.kind === 'misfit' ? -1 : 1,
  )

  return { rows, examined: list.length, withCriteria }
}
