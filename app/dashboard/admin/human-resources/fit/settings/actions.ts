'use server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, createAdminClientAs } from '@/lib/supabase/admin'
import { requireUser } from '@/lib/auth'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { geocodeEmployees, type GeocodableEmployee } from '@/lib/geo/geocode-employee'
import { ROSTER_CANDIDATE_STATUSES } from '@/lib/roster/statuses'
import { serializeFitWeights } from '@/lib/fit/weights'
import { FIT_WEIGHTS_KEY } from '@/lib/fit/settings'
import type { FitWeights } from '@/lib/fit/types'
import { revalidatePath } from 'next/cache'

const BATCH_CAP = 150 // per click; Settings shows "N remaining" and lets the admin re-run

export interface GeocodePoolResult {
  ok: true
  processed: number
  succeeded: number
  remaining: number
}
type GeocodePoolReturn = GeocodePoolResult | { error: string }

export async function geocodeAssignablePool(): Promise<GeocodePoolReturn> {
  const gate = await requireAdminSectionEdit('human-resources', 'geocode the guard pool')
  if (!gate.ok) return { error: gate.error }

  // Real rate limit: this loops up to BATCH_CAP paid Google geocode calls, so
  // cap runs per user (defense in depth beyond the admin gate).
  const user = await requireUser()
  const rl = await rateGate('geocode_pool', `user:${user.id}`, { userId: user.id, resourceType: 'geocode_pool' })
  if (!rl.allowed) return { error: rateLimitError(rl, 'geocode_pool').message }

  // candidates: the full Roster Builder candidate pool (bench + pipeline +
  // on-duty + on-leave/temp-out + borrowed) that has a city but no coords yet.
  // Matches ROSTER_CANDIDATE_STATUSES so every rankable candidate — including
  // guards on leave — gets a home distance.
  // Inlined rather than passed through a `(col: string) =>` helper — the helper
  // had exactly this one call site, and a select whose column list arrives as a
  // parameter is one `lint:employee-columns` cannot resolve, so it was reported
  // as an unparseable read rather than checked.
  // street/barangay/city/latitude are closed `employees` columns under the
  // column grant (a session client can't even filter `.is('latitude', null)`
  // on them) — service-role, admin-gated by requireAdminSectionEdit above.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const { data: batch, count, error: batchError } = await admin
    // pii-read: service-role — requireAdminSectionEdit('human-resources') above.
    .from('employees')
    .select('id, street, barangay, city', { count: 'exact' })
    .in('status', ROSTER_CANDIDATE_STATUSES)
    .not('city', 'is', null)
    .is('latitude', null)
    .order('id', { ascending: true })
    .limit(BATCH_CAP)
  if (batchError) {
    console.error('[guard-fit] could not read the addresses still to look up', { error: batchError })
    return { error: "Couldn't load the guard list. Try again." }
  }
  const rows = (batch ?? []) as GeocodableEmployee[]

  // Written as the signed-in editor (x-ew-actor) so the employee edit history names them (#2746).
  const result = await geocodeEmployees(createAdminClientAs(user.id) as any, rows, BATCH_CAP)
  return {
    ok: true,
    processed: rows.length,
    succeeded: result.geocoded,
    remaining: Math.max(0, (count ?? rows.length) - rows.length),
  }
}

// ── E2: saveFitWeights ──────────────────────────────────────────────────────

type SaveReturn = { ok: true } | { error: string }

export async function saveFitWeights(weights: FitWeights): Promise<SaveReturn> {
  // app_settings RLS is admin-level, and this page gates on the
  // 'human-resources' section (see settings/page.tsx) — NOT requireSettingsEdit.
  // Using the stricter Super-Admin/Dept-Manager settings gate here would leave
  // plain HR admins looking at an enabled form that always fails to save.
  const gate = await requireAdminSectionEdit('human-resources', 'change guard-fit weights')
  if (!gate.ok) return { error: gate.error }

  const supabase = await createClient()
  const { error } = await (supabase as any)
    .from('app_settings')
    .upsert([{ key: FIT_WEIGHTS_KEY, value: serializeFitWeights(weights), updated_at: new Date().toISOString() }], { onConflict: 'key' })
  if (error) {
    console.error('[guard-fit] could not save the weights', { error })
    return { error: "Couldn't save the weights. Try again." }
  }
  revalidatePath('/dashboard/admin/human-resources/fit')
  revalidatePath('/dashboard/admin/human-resources/fit/settings')
  return { ok: true }
}
