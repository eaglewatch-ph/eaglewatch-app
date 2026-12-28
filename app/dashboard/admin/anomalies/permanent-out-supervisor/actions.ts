// app/dashboard/admin/anomalies/permanent-out-supervisor/actions.ts
'use server'

// No revalidatePath in clearPermanentOutAssignments: ClearAssignmentList.runClear refreshes (useSafeRefresh)
// on success and on every path where a delete may have landed (one render per click).
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent } from '@/lib/audit-log'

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
 * The whole clear is one database call, clear_permanent_out_assignments(): in
 * one transaction it deletes only the pairs of people who are ACTUALLY
 * permanent-out (so a tampered request can't delete a live supervisor's
 * assignment) and first saves their posts into supervisor_exit_snapshots.
 */
/** Fixed reply for a failed clear (h34): the database's own text never reaches the screen; the server logs the SQLSTATE. */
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

  // Session client: the function authorizes the caller through auth.uid().
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).rpc('clear_permanent_out_assignments', {
    p_pairs: clean.map((p) => ({ employee_id: p.employeeId, detachment_id: p.detachmentId })),
  })
  if (error) {
    console.error('[clear-permanent-out] clear failed', { code: error.code, error })
    return { ok: false, error: CLEAR_FAILED_MESSAGE }
  }

  const deleted = (data ?? []) as Array<{ employee_id: string; detachment_id: string }>
  if (deleted.length === 0) {
    return { ok: false, error: 'None of the selected people are permanently out (already resolved?).' }
  }
  const cleared = deleted.length

  void logAuditEvent({
    action: 'deployment.clear_permanent_out_assignment',
    resourceType: 'detachment_supervisors',
    metadata: {
      cleared,
      pairs: deleted.map((p) => `${p.employee_id}:${p.detachment_id}`),
    },
  }).catch(() => {})

  return { ok: true, cleared }
}
