// app/dashboard/admin/clients/idof/(hub)/shift-changes/review-actions.ts
'use server'

// "Mark reviewed" / Undo for the Shift-time changes page. No revalidatePath: the page's table router.refresh()es once after a
// success. Writes use the service role AFTER the Clients-edit gate: the ledger grants sessions SELECT only (Clients
// restrictions are TS-evaluated; RLS cannot see them). Same shape as detachments/grouping-actions.ts.
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { accountState, noteAccountCheckUnavailable } from '@/lib/ai-grammar/active'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { UUID_RE } from '@/lib/uuid'

type Fail = { ok: false; error: string }
const TABLE = 'detachment_shift_audit_reviews'
const MAX_IDS = 200
const INVALID = 'Invalid shift-time change.'
const SAVE_FAILED = 'Could not save. Please try again.'

async function gateWrite(): Promise<{ ok: true; userId: string } | Fail> {
  const g = await requireAdminSectionEdit('clients', 'review shift-time changes')
  if (!g.ok) return { ok: false, error: /[.!?]$/.test(g.error) ? g.error : `${g.error}.` }
  // The writes below use the service role, which skips RLS. Ask the database live whether the account is active and
  // fail closed: only 'active' proceeds.
  const account = await accountState(await createClient())
  if (account === 'unknown') return { ok: false, error: noteAccountCheckUnavailable() }
  if (account !== 'active') return { ok: false, error: 'Your account is not active.' }
  const rl = await rateGate('default_server_action', `user:${g.access.userId}`, {
    userId: g.access.userId,
    resourceType: 'detachment',
  })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'default_server_action').message }
  return { ok: true, userId: g.access.userId }
}

export async function markShiftChangesReviewed(
  auditIds: string[],
): Promise<{ ok: true; reviewed: number; alreadyReviewed: number } | Fail> {
  const g = await gateWrite()
  if (!g.ok) return g
  if (!Array.isArray(auditIds) || auditIds.length === 0 || auditIds.length > MAX_IDS) return { ok: false, error: INVALID }
  if (!auditIds.every((id) => typeof id === 'string' && UUID_RE.test(id))) return { ok: false, error: INVALID }
  // Postgres compares uuids lower-case; the UUID_RE test is not.
  const ids = [...new Set(auditIds.map((id) => id.toLowerCase()))]

  const admin = createAdminClient()
  let existing: { id: string }[]
  try {
    // Only audit rows that exist (a vanished row would fail the FK for the whole batch). Chunked: never 100+ ids in one .in().
    existing = await selectAllInChunks<{ id: string }>(ids, (chunk) =>
      admin.from('detachment_shift_audit').select('id').in('id', chunk),
    )
  } catch (e) {
    console.error('[shift-review] existence read failed', { error: e })
    return { ok: false, error: SAVE_FAILED }
  }
  const known = [...new Set(existing.map((r) => r.id))]
  if (known.length === 0) return { ok: true, reviewed: 0, alreadyReviewed: 0 }

  // ON CONFLICT DO NOTHING: a row another admin marked first keeps its reviewer and time; only fresh inserts come back.
  const { data, error } = await admin
    .from(TABLE)
    .upsert(known.map((audit_id) => ({ audit_id, reviewed_by: g.userId })), { onConflict: 'audit_id', ignoreDuplicates: true })
    .select('audit_id')
  if (error) {
    console.error('[shift-review] mark failed', { error })
    return { ok: false, error: SAVE_FAILED }
  }
  const inserted = ((data ?? []) as { audit_id: string }[]).map((r) => r.audit_id)
  const alreadyReviewed = known.length - inserted.length
  if (inserted.length > 0) {
    await logAuditEvent({
      action: AUDIT_ACTIONS.detachment.shift_changes_review,
      resourceType: 'detachment',
      metadata: { count: inserted.length, alreadyReviewed, auditIds: inserted },
    })
  }
  return { ok: true, reviewed: inserted.length, alreadyReviewed }
}

export async function undoShiftChangeReview(
  auditId: string,
  expectedReviewedAt: string,
): Promise<{ ok: true; alreadyUndone?: true } | Fail> {
  const g = await gateWrite()
  if (!g.ok) return g
  if (typeof auditId !== 'string' || !UUID_RE.test(auditId)) return { ok: false, error: INVALID }
  // The exact revision the admin SAW (the loader's reviewed_at, passed through unchanged so PostgREST compares the same timestamptz).
  if (typeof expectedReviewedAt !== 'string' || expectedReviewedAt.length === 0 || Number.isNaN(Date.parse(expectedReviewedAt))) {
    return { ok: false, error: INVALID }
  }
  const id = auditId.toLowerCase()
  // Delete only that revision: a stale Undo (another admin undid then re-marked it) matches nothing, so it cannot remove a newer review.
  const { data, error } = await createAdminClient()
    .from(TABLE).delete()
    .eq('audit_id', id)
    .eq('reviewed_at', expectedReviewedAt)
    .select('audit_id')
  if (error) {
    console.error('[shift-review] undo failed', { error })
    return { ok: false, error: 'Could not undo. Please try again.' }
  }
  if (((data ?? []) as unknown[]).length === 0) return { ok: true, alreadyUndone: true }
  await logAuditEvent({
    action: AUDIT_ACTIONS.detachment.shift_change_unreview,
    resourceType: 'detachment',
    metadata: { auditId: id, reviewedAt: expectedReviewedAt },
  })
  return { ok: true }
}
