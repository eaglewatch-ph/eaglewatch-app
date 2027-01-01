'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { loadOneEmployeePii } from '@/lib/employees/pii-lookup'
import { requireAdminSection, requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { geocodeQuery, resolveMapsShortLink } from '@/lib/detachments/geocode'
import { parseMapsLink } from '@/lib/detachments/maps-link'
import { buildFullName, normalizeSuffix } from '@/lib/employees'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { crewExperienceByDetachment } from '@/lib/experience/minimums'
import { loadPlacementSites } from '@/lib/placement/data'
import { rankSites } from '@/lib/placement/rank'
import type { PlacementCredentials, RankedPlacementSite } from '@/lib/placement/types'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { todayPHT } from '@/lib/datetime/pht'

const DEFAULT_MAX_RESULTS = 50
const DEFAULT_MAX_KM = 75

export interface FindPlacementsInput {
  address?: string | null
  employeeId?: string | null
  lat?: number | null
  lng?: number | null
  credentials?: PlacementCredentials | null
  maxDistanceKm?: number
  maxResults?: number
}

export type Origin = { lat: number; lng: number; label: string; precision: string }

export type FindPlacementsResult =
  | { ok: true; origin: Origin; sites: RankedPlacementSite[]; searchedGuardYears: number | null }
  | { error: string }

async function resolveOrigin(
  input: FindPlacementsInput,
  supabase: Awaited<ReturnType<typeof createClient>>,
): Promise<Origin | { error: string }> {
  if (input.lat != null && input.lng != null) {
    return { lat: input.lat, lng: input.lng, label: 'Pinned location', precision: 'manual' }
  }
  if (input.employeeId) {
    const { data: e } = await (supabase as any)
      .from('employees')
      .select('full_name')
      .eq('id', input.employeeId)
      .maybeSingle()
    if (!e) return { error: 'Employee not found' }
    // street/barangay/city/province are closed `employees` columns under the
    // column grant — service-role, admin-gated by requireAdminSection + requireAdmin above
    // (findPlacements, this function's only caller).
    const addr = await loadOneEmployeePii(
      input.employeeId,
      ['street', 'barangay', 'city', 'province'],
      "requireAdminSection('human-resources') at the top of findPlacements",
    )
    const q = [addr?.street, addr?.barangay, addr?.city, addr?.province].filter(Boolean).join(', ')
    if (!q) return { error: 'This employee has no address on file to geocode' }
    const g = await geocodeQuery(q)
    if (g.precision === 'failed' || g.lat == null || g.lng == null)
      return { error: 'Could not geocode the employee address' }
    return {
      lat: g.lat,
      lng: g.lng,
      label: `${e.full_name ?? 'Employee'} — ${q}`,
      precision: g.precision,
    }
  }
  const raw = (input.address ?? '').trim()
  if (!raw) return { error: 'Enter an address, paste a map link, or pick an employee' }

  const parsed = parseMapsLink(raw)
  if (parsed.kind === 'coords') return { lat: parsed.lat, lng: parsed.lng, label: raw, precision: 'manual' }
  if (parsed.kind === 'short-link') {
    const r = await resolveMapsShortLink(parsed.url)
    if (r.kind === 'coords') return { lat: r.lat, lng: r.lng, label: raw, precision: 'manual' }
  }

  const g = await geocodeQuery(raw)
  if (g.precision === 'failed' || g.lat == null || g.lng == null)
    return { error: 'Could not find that address. Try adding a city or paste a Google Maps link.' }
  return { lat: g.lat, lng: g.lng, label: raw, precision: g.precision }
}

// Read-only (the employee address is geocoded for the search and never saved), so the HR VIEW gate is right here;
// geocodeGuardHome in ../fit/actions.ts writes coordinates to the employee row and takes the EDIT gate.
export async function findPlacements(input: FindPlacementsInput): Promise<FindPlacementsResult> {
  await requireAdminSection('human-resources')
  // requireAdminSection admits a profile with admin_classifications but no admin role; the employee home-address read (loadOneEmployeePii) and loadPlacementSites use the service role, so require the admin tier too (throws Forbidden).
  await requireAdmin()
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated.' }
  const searchLimit = await rateGate('default_server_action', `user:${user.id}`, { userId: user.id, resourceType: 'placement_search' })
  if (!searchLimit.allowed) return { error: rateLimitError(searchLimit, 'default_server_action').message }
  const origin = await resolveOrigin(input, supabase)
  if ('error' in origin) return { error: origin.error }

  let searchedGuardYears: number | null = null
  if (input.employeeId) {
    const { data: exp } = await (supabase as any)
      .from('v_guard_experience_days')
      .select('ew_days, outside_days, has_usable_start')
      .eq('employee_id', input.employeeId)
      .maybeSingle()
    if (exp && exp.has_usable_start) {
      searchedGuardYears = ((exp.ew_days ?? 0) + (exp.outside_days ?? 0)) / 365.25
    }
  }

  let sites: Awaited<ReturnType<typeof loadPlacementSites>>
  try {
    sites = await loadPlacementSites()
  } catch (e) {
    console.error('[placement-finder] could not load the sites', e)
    return { error: "Couldn't load the sites. Try again." }
  }
  const ranked = rankSites(
    { lat: origin.lat, lng: origin.lng },
    sites,
    {
      credentials: input.credentials ?? null,
      asOf: todayPHT(),
      maxDistanceKm: input.maxDistanceKm ?? DEFAULT_MAX_KM,
      maxResults: input.maxResults ?? DEFAULT_MAX_RESULTS,
    },
  )
  return { ok: true, origin, sites: ranked, searchedGuardYears }
}

export interface SaveApplicantInput {
  first_name: string
  middle_name?: string | null
  last_name: string
  suffix?: string | null
  contact_number?: string | null
  birth_date?: string | null
  height_feet?: number | null
  height_inches?: number | null
  educational_attainment?: string | null
  address_text?: string | null
  origin: { lat: number; lng: number; precision: string }
  matched: RankedPlacementSite[]
}

export type SaveApplicantResult = { ok: true; employeeId: string } | { error: string }

export async function saveAsApplicant(input: SaveApplicantInput): Promise<SaveApplicantResult> {
  const gate = await requireAdminSectionEdit('human-resources', 'save placement matches')
  if (!gate.ok) return { error: gate.error }
  if (!input.first_name?.trim() || !input.last_name?.trim())
    return { error: 'First and last name are required' }

  const supabase = await createClient()
  const { data: auth } = await supabase.auth.getUser()
  if (!auth.user) return { error: 'Not authenticated.' }
  const writeLimit = await rateGate('default_server_action', `user:${auth.user.id}`, { userId: auth.user.id, resourceType: 'placement_applicant' })
  if (!writeLimit.allowed) return { error: rateLimitError(writeLimit, 'default_server_action').message }
  const suffix = normalizeSuffix(input.suffix ?? null)
  const builtName = buildFullName({
    first_name: input.first_name.trim(),
    middle_name: input.middle_name?.trim() || null,
    last_name: input.last_name.trim(),
    suffix,
  })
  const full_name = builtName || null

  const { data: emp, error: empErr } = await (supabase as any)
    .from('employees')
    .insert({
      employee_type: 'guard', // required NOT NULL column; applicants default to guard track
      first_name: input.first_name.trim(),
      middle_name: input.middle_name?.trim() || null,
      last_name: input.last_name.trim(),
      suffix,
      full_name,
      contact_number: input.contact_number?.trim() || null,
      birth_date: input.birth_date || null,
      height_feet: input.height_feet ?? null,
      height_inches: input.height_inches ?? null,
      educational_attainment: input.educational_attainment || null,
      status: 'for_interview',
    })
    .select('id')
    .single()
  if (empErr || !emp) return { error: empErr?.message ?? 'Could not create applicant' }

  const { error: snapErr } = await (supabase as any).from('placement_matches').insert({
    applicant_id: emp.id,
    address_text: input.address_text ?? null,
    latitude: input.origin.lat,
    longitude: input.origin.lng,
    geocode_precision: input.origin.precision,
    snapshot: {
      savedAt: new Date().toISOString(),
      origin: input.origin,
      sites: input.matched.map((s) => ({
        detachmentId: s.detachmentId,
        name: s.name,
        clientName: s.clientName,
        distanceKm: Math.round(s.distanceKm * 10) / 10,
        need: s.need.need,
        screeningPass: s.screening?.pass ?? null,
      })),
    },
    created_by: auth?.user?.id ?? null,
  })
  if (snapErr) return { error: `Applicant created but snapshot failed: ${snapErr.message}` }
  return { ok: true, employeeId: emp.id }
}

/**
 * Crew average experience BAND per detachment, for the placement/fit map's
 * "Crew experience" color mode. Lazy: only called when the admin toggles that
 * mode on. Filters OUT permanently-out guards (stale detachment_id) so the band
 * reflects the current crew — matching the Experience page's active-workforce banding.
 */
export async function loadCrewExperienceBands(): Promise<Record<string, string>> {
  await requireAdminSection('human-resources')
  const supabase = await createClient()
  const { data } = await (supabase as any).rpc('get_guard_experience_facts')
  const facts = ((data ?? []) as import('@/lib/experience/types').GuardFact[])
    .filter((f) => !isPermanentOutStatus(f.st))
  const bands = crewExperienceByDetachment(facts, 'all')
  const out: Record<string, string> = {}
  for (const [det, v] of bands) out[det] = v.band
  return out
}
