'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { isDefiniteRefusal } from '@/lib/supabase/idempotency'
import { HELD_CLEAR_FAILED_MESSAGE, HELD_CLEAR_UNCERTAIN_MESSAGE, HELD_MOVEMENT_CHANGED_MESSAGE, HELD_NOTE_REQUIRED_MESSAGE, HELD_PATH, normalizeHeldNote } from '@/lib/movements/held-movements'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * A super admin clears one held movement (gm_clear_untrusted_movement: stamps the caller and the note; the RPC checks super admin itself).
 * Authorization is the Deployment edit gate AND super admin (a denial throws: the screen never offers the button to anyone else).
 * 'not_listed' = already cleared by someone else (or never held): reported as ok, the list repaints without it.
 * A failure that does not prove nothing changed (a lost reply, a connection-class error) returns `uncertain: true`: the clear may have landed.
 * The page passes the movement's `updated_at` as it showed it; if the movement has been edited since (gm_edit_movement stamps updated_at), or no version
 * was readable, nothing is cleared and the client re-reads the list. The remaining window is the few milliseconds between that re-read and the RPC
 * (the RPC takes no version); a later RPC change can close it.
 * The action revalidates the screen, so the client does not refresh after a success.
 */
export async function clearHeldMovement(
  movementId: string,
  note: string,
  expectedUpdatedAt: string,
): Promise<{ ok: true; data: { status: 'cleared' | 'not_listed' } } | { error: string; uncertain?: true }> {
  const auth = await requireAdminSectionEdit('deployment', 'clear a held movement')
  if (!auth.ok) throw new Error(auth.error)
  if (!auth.access.isSuperAdmin) throw new Error('Only a super admin can clear a held movement.')

  const limit = await gate('default_server_action', `user:${auth.access.userId}`, { userId: auth.access.userId })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const cleanNote = normalizeHeldNote(note)
  if (!cleanNote) return { error: HELD_NOTE_REQUIRED_MESSAGE }
  if (typeof movementId !== 'string' || !UUID_RE.test(movementId)) return { error: HELD_CLEAR_FAILED_MESSAGE }

  const supabase = await createClient()

  // The reviewed movement must still be the one on screen (compared as instants: the page and the database may format the same timestamp differently).
  const expectedMs = typeof expectedUpdatedAt === 'string' && expectedUpdatedAt !== '' ? Date.parse(expectedUpdatedAt) : Number.NaN
  if (Number.isNaN(expectedMs)) return { error: HELD_MOVEMENT_CHANGED_MESSAGE, uncertain: true }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: current, error: readError } = await (supabase as any)
    .from('guard_movement_reports')
    .select('updated_at')
    .eq('id', movementId)
    .maybeSingle()
  if (readError) {
    console.error('[held-movements] version read failed', { code: readError.code })
    // The read comes BEFORE the RPC, so whatever went wrong nothing was cleared: a plain failure, the dialog and note stay for a retry.
    return { error: HELD_CLEAR_FAILED_MESSAGE }
  }
  const currentMs = typeof current?.updated_at === 'string' ? Date.parse(current.updated_at) : Number.NaN
  if (Number.isNaN(currentMs) || currentMs !== expectedMs) return { error: HELD_MOVEMENT_CHANGED_MESSAGE, uncertain: true }

  const { data, error, status: httpStatus } = await (supabase as any).rpc('gm_clear_untrusted_movement', { p_id: movementId, p_note: cleanNote })
  if (error) {
    // Constant line + the code only (h14); the database text never reaches the screen (h34).
    console.error('[held-movements] clear failed', { code: error.code })
    if (!isDefiniteRefusal(error, httpStatus)) return { error: HELD_CLEAR_UNCERTAIN_MESSAGE, uncertain: true }
    return { error: HELD_CLEAR_FAILED_MESSAGE }
  }
  const status = (data as { status?: string } | null)?.status
  if (status !== 'cleared' && status !== 'not_listed') {
    console.error('[held-movements] clear returned an unknown status')
    // No error and no usable answer (an empty or status-0 reply): the commit may have happened.
    return { error: HELD_CLEAR_UNCERTAIN_MESSAGE, uncertain: true }
  }

  if (status === 'cleared') {
    await logAuditEvent({
      action: AUDIT_ACTIONS.movement.held_clear,
      resourceType: 'guard_movement_report',
      resourceId: movementId,
      metadata: { movement_id: movementId },
    })
  }
  revalidatePath(HELD_PATH)
  return { ok: true, data: { status } }
}
