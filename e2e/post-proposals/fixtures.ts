// e2e/post-proposals/fixtures.ts
//
// DB helpers for the Post Proposals happy-path spec. The spec owns a
// DEDICATED detachment rather than reusing E2E_TEST_DETACHMENT_ID, because
// approving a proposal writes real `detachment_posts` rows and flips DAR
// readiness — side effects that would leak into the guard-request and map
// specs that share the province detachment.
//
// Same production safety as e2e/fixtures/seed.ts: the service-role client
// refuses any non-local Supabase URL unless E2E_ALLOW_PROD=1 (never do).

import { createClient } from '@supabase/supabase-js'
import { isLocalOrPreviewSupabaseUrl } from '../fixtures/local-url.mjs'

// Fixed UUIDs in the same synthetic space as the other fixtures, so a failed
// run leaves rows that are trivially identifiable and re-cleanable.
export const POST_SETUP_DETACHMENT_ID = 'e2e0de70-0000-4000-8000-0000000000d3'
export const POST_SETUP_IDOF_DS_ID = 'e2f0d0f0-0000-4000-8000-0000000000f1'
export const POST_SETUP_IDOF_NS_ID = 'e2f0d0f0-0000-4000-8000-0000000000f2'
export const POST_SETUP_DETACHMENT_NAME = 'E2E Post Setup Detachment'

// The IDOF the spec seeds from: 3 day-shift + 2 night-shift permanent slots on
// EVERY weekday. seedFromIdof therefore generates exactly DS-1..DS-3 and
// NS-1..NS-2, each active all 7 days, and because the proposal mirrors the
// ledger exactly the approval gate matches on all 14 cells.
//
// TWO rows, one per shift — the shape prod files (plan §0.3: a client's 76 DS / 58
// NS are "both rows"). This is load-bearing, not cosmetic: the RPC's
// idof_authorized_permanent filters `shift = $2`, while the TS
// authorizedGdsForDate ignores the `shift` column and keys only off the
// per-shift count columns. A single dual-shift row therefore reads as 3 DS /
// 2 NS in the review panel ("match", Approve enabled) but 3 DS / 0 NS inside
// the RPC, which then raises "Mon NS: 2 permanent posts vs 0 authorized by
// IDOF". Keep one row per shift so this spec tests the happy path rather than
// that divergence.
export const EXPECTED_DS_POSTS = 3
export const EXPECTED_NS_POSTS = 2
export const EXPECTED_TOTAL_POSTS = EXPECTED_DS_POSTS + EXPECTED_NS_POSTS

function assertNonProd(url: string) {
  if (process.env.E2E_ALLOW_PROD === '1') return
  if (!isLocalOrPreviewSupabaseUrl(url)) {
    throw new Error(`Refusing to seed against ${url}. Set E2E_ALLOW_PROD=1 to override (don't).`)
  }
}

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY')
  assertNonProd(url)
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

/** The supervisor EMPLOYEE row id, resolved from their auth id rather than
 *  hardcoded — seed-db.mjs keeps that UUID internal. */
async function supervisorEmployeeId(): Promise<string> {
  const supervisorUserId = process.env.E2E_TEST_SUPERVISOR_ID
  if (!supervisorUserId) throw new Error('Missing E2E_TEST_SUPERVISOR_ID')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (admin() as any)
    .from('employees').select('id').eq('user_id', supervisorUserId).maybeSingle()
  if (error) throw new Error(`fixtures: supervisor employee lookup failed: ${error.message}`)
  if (!data?.id) throw new Error(`fixtures: no employees row for user_id ${supervisorUserId} — run seed-db.mjs`)
  return data.id as string
}

const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const

function dowCounts(prefix: 'ds' | 'ns', n: number): Record<string, number> {
  return Object.fromEntries(DOW.map(d => [`${d}_${prefix}_count`, n]))
}

/** Creates the detachment, the supervisor link and the IDOF entry. Idempotent:
 *  clears any leftovers first so a crashed earlier run cannot skew the counts. */
export async function seedPostSetupFixture(): Promise<void> {
  const db = admin()
  await cleanupPostSetupFixture()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ins = async (table: string, row: Record<string, any>) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (db as any).from(table).insert(row)
    if (error) throw new Error(`fixtures: insert into ${table} failed: ${error.message}`)
  }

  await ins('detachments', {
    id: POST_SETUP_DETACHMENT_ID,
    name: POST_SETUP_DETACHMENT_NAME,
    area: 'NCR',
    city: 'Makati',
    status: 'operational',
    allows_consecutive_do: false,
  })

  await ins('detachment_supervisors', {
    detachment_id: POST_SETUP_DETACHMENT_ID,
    employee_id: await supervisorEmployeeId(),
  })

  // Shared across both shift rows.
  const idofBase = {
    detachment_id: POST_SETUP_DETACHMENT_ID,
    post_assignment: 'E2E post setup',
    request_type: 'increase',
    post_type: 'permanent',
    // Open-ended and already in force, so both gates count it for every
    // sampled weekday regardless of when the suite runs.
    start_date: '2020-01-01',
    end_date: null,
    hours_per_day: 12,
    idof_type: 'email',
    // Legacy single-shift columns: defaulted and no longer read (duty-utils
    // keys off the per-shift *_ds_count / *_ns_count pairs). Pinned to 0 so a
    // future reader that does consult them cannot double-count these rows.
    ...Object.fromEntries(DOW.map(d => [`${d}_count`, 0])),
  }

  await ins('idof_entries', {
    ...idofBase,
    id: POST_SETUP_IDOF_DS_ID,
    shift: 'day',
    idof_number: 'E2E-POST-SETUP-DS',
    ...dowCounts('ds', EXPECTED_DS_POSTS),
    ...dowCounts('ns', 0),
  })

  await ins('idof_entries', {
    ...idofBase,
    id: POST_SETUP_IDOF_NS_ID,
    shift: 'night',
    idof_number: 'E2E-POST-SETUP-NS',
    ...dowCounts('ds', 0),
    ...dowCounts('ns', EXPECTED_NS_POSTS),
  })
}

/** Deletes everything the fixture (and the flow under test) created, children
 *  first. Safe to call when nothing exists. */
export async function cleanupPostSetupFixture(): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = admin() as any

  const proposalIds: string[] = ((await db
    .from('detachment_post_proposals').select('id')
    .eq('detachment_id', POST_SETUP_DETACHMENT_ID)).data ?? [])
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .map((r: any) => r.id)
  if (proposalIds.length) {
    await db.from('detachment_post_proposal_items').delete().in('proposal_id', proposalIds)
    await db.from('detachment_post_proposals').delete().in('id', proposalIds)
  }

  // posts go with the detachment delete below (cascade): an approval can leave DAR on, and such a site keeps an active post
  await db.from('supervisor_notifications').delete().eq('detachment_id', POST_SETUP_DETACHMENT_ID)
  await db.from('admin_notifications').delete().eq('detachment_id', POST_SETUP_DETACHMENT_ID)
  await db.from('idof_entries').delete().eq('detachment_id', POST_SETUP_DETACHMENT_ID)
  await db.from('detachment_supervisors').delete().eq('detachment_id', POST_SETUP_DETACHMENT_ID)
  await db.from('detachments').delete().eq('id', POST_SETUP_DETACHMENT_ID)
}

export async function activePosts(): Promise<{ post_code: string; post_name: string; shift_filter: string; days_active: string[] }[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (admin() as any)
    .from('detachment_posts')
    .select('post_code, post_name, shift_filter, days_active')
    .eq('detachment_id', POST_SETUP_DETACHMENT_ID)
    .eq('is_active', true)
    .order('post_code')
  if (error) throw new Error(`fixtures: active posts read failed: ${error.message}`)
  return (data ?? []) as { post_code: string; post_name: string; shift_filter: string; days_active: string[] }[]
}

/** The single open (draft/submitted) proposal's id + status, or null. */
export async function openProposal(): Promise<{ id: string; status: string } | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (admin() as any)
    .from('detachment_post_proposals')
    .select('id, status')
    .eq('detachment_id', POST_SETUP_DETACHMENT_ID)
    .in('status', ['draft', 'submitted'])
    .is('template_name', null)
    .maybeSingle()
  return (data as { id: string; status: string } | null) ?? null
}

export async function proposalStatus(id: string): Promise<string | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (admin() as any)
    .from('detachment_post_proposals').select('status').eq('id', id).maybeSingle()
  return (data?.status as string | undefined) ?? null
}

export async function countNotifications(table: 'admin_notifications' | 'supervisor_notifications', kind: string): Promise<number> {
  const column = table === 'admin_notifications' ? 'type' : 'kind'
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count, error } = await (admin() as any)
    .from(table)
    .select('id', { count: 'exact', head: true })
    .eq('detachment_id', POST_SETUP_DETACHMENT_ID)
    .eq(column, kind)
  if (error) throw new Error(`fixtures: ${table} count failed: ${error.message}`)
  return count ?? 0
}
