// e2e/fixtures/seed-movements.ts
//
// DB helpers for the Guard Movement queue E2E specs. Mirrors seed.ts (the
// guard-requests helpers): service-role client + assertNonProd guard; each
// test owns the rows it creates and cleans them up afterEach.
//
// Movements are inserted DIRECTLY (not through submitMovement) — these are
// fixtures simulating supervisor-filed rows already at rest in a given
// review_status. The spec then exercises the ADMIN transition paths through
// the real UI + server actions, which is what's under test.

import { createClient } from '@supabase/supabase-js'
import { todayPHT } from '@/lib/datetime/pht'
import { isLocalOrPreviewSupabaseUrl } from './local-url.mjs'

function assertNonProd(url: string) {
  const allowProd = process.env.E2E_ALLOW_PROD === '1'
  if (allowProd) return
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

export const KBD_IDS = {
  // The supervisor's AUTH user id (also employees.user_id on their row).
  supervisorUserId: process.env.E2E_TEST_SUPERVISOR_ID ?? '',
  detachmentId:     process.env.E2E_TEST_DETACHMENT_ID ?? '',
  ncrDetachmentId:  process.env.E2E_TEST_NCR_DETACHMENT_ID ?? '',
}

export type KbdGuardInput = {
  id: string
  name: string
  code: string
  status?: string        // default 'on_duty'
  detachmentId?: string  // default province detachment
}

// Upsert (not insert) so a re-run after a failed test is idempotent and a
// guard whose status was mutated by a previous run is reset.
export async function seedKbdGuard(input: KbdGuardInput): Promise<void> {
  const sb = admin()
  const { error } = await sb.from('employees').upsert({
    id:            input.id,
    full_name:     input.name,
    employee_type: 'guard',
    status:        input.status ?? 'on_duty',
    detachment_id: input.detachmentId ?? KBD_IDS.detachmentId,
    guard_code:    input.code,
  })
  if (error) throw new Error(`seedKbdGuard(${input.code}): ${error.message}`)
}

export type SeedMovementInput = {
  guardId: string
  movementType: string
  reviewStatus?: string          // default 'pending'
  detachmentId?: string
  effectiveDate?: string         // default today (PHT)
  expectedReturn?: string | null // default today; pass null for none
  createdAt?: string             // pin display order (pending sorts created_at DESC)
  updatedAt?: string             // pin with createdAt: a pinned createdAt alone leaves updated_at = now, which shows an "Edited" block
  editedBy?: string              // auth user id: the Edited block's editor name + role badge
  notes?: string
  rbtdIsDisciplineCase?: boolean
  rbtdLeaveType?: string
  rbtdLeaveStart?: string
  rbtdRecommendation?: 'back_to_duty' | 'do_not_return'
  /** Stored file references by column (e.g. rbtd_proof_attachment_url). Seeded through the service role, which the ref trigger does not judge; use the real key layout (lib/movements/attachment-ref.ts). */
  attachmentRefs?: Record<string, string>
  borrowedToDetachmentId?: string
}

export async function seedMovement(input: SeedMovementInput): Promise<string> {
  const sb = admin()
  const today = todayPHT()
  const row: Record<string, unknown> = {
    // supervisor_id was dropped from guard_movement_reports (migration
    // 20260520140000) — submitted_by (auth user) is the filer identity.
    submitted_by:    KBD_IDS.supervisorUserId,
    guard_id:        input.guardId,
    detachment_id:   input.detachmentId ?? KBD_IDS.detachmentId,
    movement_type:   input.movementType,
    review_status:   input.reviewStatus ?? 'pending',
    effective_date:  input.effectiveDate ?? today,
    expected_return: input.expectedReturn === undefined ? today : input.expectedReturn,
    notes:           input.notes ?? 'e2e queue-keyboard fixture',
  }
  if (input.createdAt) row.created_at = input.createdAt
  if (input.updatedAt) row.updated_at = input.updatedAt
  if (input.editedBy) row.edited_by = input.editedBy
  if (input.rbtdIsDisciplineCase !== undefined) row.rbtd_is_discipline_case = input.rbtdIsDisciplineCase
  if (input.rbtdLeaveType) row.rbtd_leave_type = input.rbtdLeaveType
  if (input.rbtdLeaveStart) row.rbtd_leave_start = input.rbtdLeaveStart
  if (input.rbtdRecommendation) row.rbtd_recommendation = input.rbtdRecommendation
  if (input.attachmentRefs) Object.assign(row, input.attachmentRefs)
  if (input.borrowedToDetachmentId) row.borrowed_to_detachment_id = input.borrowedToDetachmentId

  const { data, error } = await sb
    .from('guard_movement_reports')
    .insert(row)
    .select('id')
    .single()
  if (error || !data) {
    throw new Error(`seedMovement(${input.movementType}): ${error?.message ?? 'no row'}`)
  }
  return data.id as string
}

export async function getMovement(id: string): Promise<{
  review_status: string
  applied_to_status: boolean
  prior_status: string | null
  reviewer_notes: string | null
}> {
  const sb = admin()
  const { data, error } = await sb
    .from('guard_movement_reports')
    .select('review_status, applied_to_status, prior_status, reviewer_notes')
    .eq('id', id)
    .single()
  if (error || !data) throw new Error(`getMovement(${id}): ${error?.message ?? 'no row'}`)
  return data
}

export async function getEmployee(id: string): Promise<{
  status: string
  detachment_id: string | null
}> {
  const sb = admin()
  const { data, error } = await sb
    .from('employees')
    .select('status, detachment_id')
    .eq('id', id)
    .single()
  if (error || !data) throw new Error(`getEmployee(${id}): ${error?.message ?? 'no row'}`)
  return data
}

export async function getTransitionAudit(movementId: string): Promise<
  Array<{ from_status: string | null; to_status: string; reason: string | null }>
> {
  const sb = admin()
  const { data, error } = await sb
    .from('guard_movement_transition_audit')
    .select('from_status, to_status, reason')
    .eq('movement_id', movementId)
    .order('occurred_at', { ascending: true })
  if (error) throw new Error(`getTransitionAudit(${movementId}): ${error.message}`)
  return data ?? []
}

// Movements first (guard_movement_transition_audit cascades on delete), then
// the employees rows. The local DB is throwaway — employee deletion is
// best-effort (an unexpected FK from an audit/notification table must not
// fail the suite; seedKbdGuard's upsert keeps re-runs correct either way).
export async function cleanupKbdFixtures(guardIds: string[]): Promise<void> {
  if (guardIds.length === 0) return
  const sb = admin()
  const { error: mvError } = await sb
    .from('guard_movement_reports')
    .delete()
    .in('guard_id', guardIds)
  if (mvError) throw new Error(`cleanup movements: ${mvError.message}`)
  await sb.from('employees').delete().in('id', guardIds)
}
