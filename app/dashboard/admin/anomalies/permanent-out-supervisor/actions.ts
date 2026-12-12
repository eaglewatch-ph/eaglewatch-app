// app/dashboard/admin/anomalies/permanent-out-supervisor/actions.ts
'use server'

// No revalidatePath in clearPermanentOutAssignments: ClearAssignmentList.runClear refreshes (useSafeRefresh)
// on success and on every path where a delete may have landed (one render per click).
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent } from '@/lib/audit-log'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'

export type ClearPair = { employeeId: string; detachmentId: string }

export type ClearResult =
  | { ok: true; cleared: number }
  | { ok: false; error: string }

/**
 * Remove stale `detachment_supervisors` rows that point at permanently-out
 * employees. This is the only way to clear them — the detachment supervisors UI
 * hides permanent-out rows, so they can't be deleted there. Deleting also
 * propagates to sa_store_assignments via the auto-sync trigger.
 *
 * Defense: the submitted pairs are re-scoped server-side to employees who are
 * ACTUALLY permanent-out, so a tampered request can't delete a live
 * supervisor's assignment.
 */
/** Fixed reply for a failed read / delete (h34): the database's own text never reaches the screen; the server logs the SQLSTATE. */
const CLEAR_FAILED_MESSAGE = "Couldn't clear those assignments — reload the page and try again."

export async function clearPermanentOutAssignments(
  pairs: ClearPair[],
): Promise<ClearResult> {
  await requireAdmin()
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }
  const limit = await rateGate('default_server_action', `user:${gate.access.userId}`, { userId: gate.access.userId })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }

  const clean = (pairs ?? []).filter((p) => p?.employeeId && p?.detachmentId)
  if (clean.length === 0) return { ok: false, error: 'Nothing selected.' }

  const supabase = await createClient()

  // Re-scope to employees that are genuinely permanent-out (don't trust the
  // client). Only their assignment rows may be deleted here.
  const employeeIds = Array.from(new Set(clean.map((p) => p.employeeId)))
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: emps, error: empErr } = await (supabase as any)
    .from('employees')
    .select('id, status')
    .in('id', employeeIds)
    .in('status', EMPLOYEE_INACTIVE_STATUSES as unknown as string[])
  if (empErr) {
    console.error('[clear-permanent-out] employee scope read failed', { code: empErr.code, error: empErr })
    return { ok: false, error: CLEAR_FAILED_MESSAGE }
  }

  const permanentOut = new Set(((emps ?? []) as Array<{ id: string }>).map((e) => e.id))
  const allowed = clean.filter((p) => permanentOut.has(p.employeeId))
  if (allowed.length === 0) {
    return { ok: false, error: 'None of the selected people are permanently out (already resolved?).' }
  }

  // Delete each pair. One employee can hold stale rows on several detachments,
  // so we key on both columns.
  let cleared = 0
  for (const p of allowed) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error, count } = await (supabase as any)
      .from('detachment_supervisors')
      .delete({ count: 'exact' })
      .eq('employee_id', p.employeeId)
      .eq('detachment_id', p.detachmentId)
    if (error) {
      console.error('[clear-permanent-out] assignment delete failed', { code: error.code, error })
      return { ok: false, error: CLEAR_FAILED_MESSAGE }
    }
    cleared += count ?? 0
  }

  void logAuditEvent({
    action: 'deployment.clear_permanent_out_assignment',
    resourceType: 'detachment_supervisors',
    metadata: {
      cleared,
      pairs: allowed.map((p) => `${p.employeeId}:${p.detachmentId}`),
    },
  }).catch(() => {})

  return { ok: true, cleared }
}
