// e2e/fixtures/seed.ts
//
// DB helpers for the Guard Requests E2E suite. Each test creates its own
// rows via `seedGuardRequest` and tears them down via `cleanup`. No shared
// state between tests — every test owns the rows it creates.
//
// Uses the service-role key directly (server-side from the Node test
// runner, never shipped to the browser). The env vars must be set before
// running the suite:
//   - NEXT_PUBLIC_SUPABASE_URL
//   - SUPABASE_SERVICE_ROLE_KEY
//   - E2E_TEST_ADMIN_USER_ID   (auth.users.id of the test admin)
//   - E2E_TEST_SUPERVISOR_ID   (employees.id of the seeded supervisor)
//   - E2E_TEST_GUARD_ID        (employees.id of the seeded guard)
//   - E2E_TEST_DETACHMENT_ID   (detachments.id of the seeded detachment)
//
// Production safety: the seed helpers refuse to run if SUPABASE_URL points
// at the live `vbk*.supabase.co` instance — local / preview only. Skipping
// the guard requires E2E_ALLOW_PROD=1.

import { createClient } from '@supabase/supabase-js'
import type { RequestType, RequestStatus } from '@/lib/guard-requests/types'
import { todayPHT } from '@/lib/datetime/pht'
import { isLocalOrPreviewSupabaseUrl } from './local-url.mjs'

function assertNonProd(url: string) {
  const allowProd = process.env.E2E_ALLOW_PROD === '1'
  if (allowProd) return
  // Defensive: refuse to mutate the live project unless explicitly allowed.
  // We can't enumerate every prod URL, so reject anything that doesn't look
  // like localhost / 127.0.0.1 / a known preview ref.
  if (!isLocalOrPreviewSupabaseUrl(url)) {
    throw new Error(
      `Refusing to seed against ${url}. Set E2E_ALLOW_PROD=1 to override (don't).`,
    )
  }
}

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) {
    throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY')
  }
  assertNonProd(url)
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
}

export const TEST_IDS = {
  adminUserId:    process.env.E2E_TEST_ADMIN_USER_ID    ?? '',
  supervisorId:   process.env.E2E_TEST_SUPERVISOR_ID    ?? '',
  guardId:        process.env.E2E_TEST_GUARD_ID         ?? '',
  ncrGuardId:     process.env.E2E_TEST_NCR_GUARD_ID     ?? '',
  detachmentId:   process.env.E2E_TEST_DETACHMENT_ID    ?? '',
  ncrDetachmentId: process.env.E2E_TEST_NCR_DETACHMENT_ID ?? '',
}

export type SeedRequestInput = {
  request_type?: RequestType
  status?: RequestStatus
  start_date?: string
  end_date?: string | null
  guard_id?: string
  detachment_id?: string
  supervisor_id?: string
}

export async function seedGuardRequest(input: SeedRequestInput = {}): Promise<string> {
  const sb = admin()
  const today = todayPHT()
  const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10)
  const insert = {
    request_type:        input.request_type ?? 'vacation_leave',
    status:              input.status ?? 'pending',
    subject_guard_id:    input.guard_id ?? TEST_IDS.guardId,
    filing_supervisor_id: input.supervisor_id ?? TEST_IDS.supervisorId,
    detachment_id:       input.detachment_id ?? TEST_IDS.detachmentId,
    start_date:          input.start_date ?? tomorrow,
    end_date:            input.end_date === undefined ? tomorrow : input.end_date,
    date_submitted:      today,
    reason:              'E2E seed',
    supervisor_recommendation: 'yes',
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (sb as any)
    .from('guard_requests')
    .insert(insert)
    .select('id')
    .single()
  if (error) throw new Error(`seedGuardRequest failed: ${error.message}`)
  return data.id
}

// Seed a single co-guard vote row for a request. `cleanup` already deletes
// guard_request_coguard_votes for the request, so no separate teardown needed.
// notified_at defaults to now() in the DB; voted_at is left null for
// 'no_response' (matches the real cast path).
export async function seedCoguardVote(input: {
  requestId: string
  coguardId: string
  vote: 'agree' | 'disagree' | 'no_response'
}): Promise<void> {
  const sb = admin()
  const insert = {
    request_id: input.requestId,
    coguard_id: input.coguardId,
    vote: input.vote,
    voted_at: input.vote === 'no_response' ? null : new Date().toISOString(),
  }
  // A trigger seeds a 'no_response' row for every co-guard of an open swap / consecutive-DO request when it is inserted, so this UPSERTS the
  // chosen vote onto that row. `.select()` + a throw on 0 rows: on a closed request the vote ordering trigger skips the write with no error.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (sb as any)
    .from('guard_request_coguard_votes')
    .upsert(insert, { onConflict: 'request_id,coguard_id' })
    .select('id')
  if (error) throw new Error(`seedCoguardVote failed: ${error.message}`)
  if (!data || data.length === 0) throw new Error('seedCoguardVote wrote no row (is the request still open?)')
}

export async function cleanup(requestId: string): Promise<void> {
  const sb = admin()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sba = sb as any
  // Order matters: child rows first, then the request, then any materialized
  // movement, then revert employees.status if approval flipped it.
  await sba.from('guard_request_audit').delete().eq('request_id', requestId)
  await sba.from('guard_request_coguard_votes').delete().eq('request_id', requestId)
  await sba.from('notifications').delete().eq('related_request_id', requestId)
  // Capture materialized movement id before deleting the request
  const { data: req } = await sba
    .from('guard_requests')
    .select('materialized_movement_id, subject_guard_id')
    .eq('id', requestId)
    .maybeSingle()
  await sba.from('guard_requests').delete().eq('id', requestId)
  if (req?.materialized_movement_id) {
    await sba.from('guard_movement_reports').delete().eq('id', req.materialized_movement_id)
  }
  // Defensive revert: if the test ran approve+materialize, put the guard
  // back on duty so the next test starts from a clean slate.
  if (req?.subject_guard_id) {
    await sba.from('employees').update({ status: 'on_duty' }).eq('id', req.subject_guard_id)
  }
}

export async function getEmployeeStatus(employeeId: string): Promise<string | null> {
  const sb = admin()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (sb as any)
    .from('employees')
    .select('status')
    .eq('id', employeeId)
    .maybeSingle()
  return data?.status ?? null
}

// Find a request by its (unique-per-test) reason text — lets a UI-filing test
// recover the id the server action created (for assertions + cleanup) without
// depending on row order in a parallel-worker run.
export async function findRequestIdByReason(reason: string): Promise<string | null> {
  const sb = admin()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (sb as any)
    .from('guard_requests')
    .select('id')
    .eq('reason', reason)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  return data?.id ?? null
}

export async function getRequestStatus(requestId: string): Promise<string | null> {
  const sb = admin()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (sb as any)
    .from('guard_requests')
    .select('status')
    .eq('id', requestId)
    .maybeSingle()
  return data?.status ?? null
}

export async function countAuditRows(requestId: string): Promise<number> {
  const sb = admin()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count } = await (sb as any)
    .from('guard_request_audit')
    .select('id', { count: 'exact', head: true })
    .eq('request_id', requestId)
  return count ?? 0
}

export async function countNotifications(requestId: string): Promise<number> {
  const sb = admin()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count } = await (sb as any)
    .from('notifications')
    .select('id', { count: 'exact', head: true })
    .eq('related_request_id', requestId)
  return count ?? 0
}
