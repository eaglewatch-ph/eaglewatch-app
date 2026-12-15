'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { HELD_CLEAR_FAILED_MESSAGE, HELD_NOTE_REQUIRED_MESSAGE, HELD_PATH, normalizeHeldNote } from '@/lib/movements/held-movements'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * A super admin clears one held movement (gm_clear_untrusted_movement: stamps the caller and the note; the RPC checks super admin itself).
 * Authorization is the Deployment edit gate AND super admin (a denial throws: the screen never offers the button to anyone else).
 * 'not_listed' = already cleared by someone else (or never held): reported as ok, the list repaints without it.
 * The action revalidates the screen, so the client does not refresh after a success.
 */
export async function clearHeldMovement(
  movementId: string,
  note: string,
): Promise<{ ok: true; data: { status: 'cleared' | 'not_listed' } } | { error: string }> {
  const auth = await requireAdminSectionEdit('deployment', 'clear a held movement')
  if (!auth.ok) throw new Error(auth.error)
  if (!auth.access.isSuperAdmin) throw new Error('Only a super admin can clear a held movement.')

  const limit = await gate('default_server_action', `user:${auth.access.userId}`, { userId: auth.access.userId })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const cleanNote = normalizeHeldNote(note)
  if (!cleanNote) return { error: HELD_NOTE_REQUIRED_MESSAGE }
  if (typeof movementId !== 'string' || !UUID_RE.test(movementId)) return { error: HELD_CLEAR_FAILED_MESSAGE }

  const supabase = await createClient()
  const { data, error } = await (supabase as any).rpc('gm_clear_untrusted_movement', { p_id: movementId, p_note: cleanNote })
  if (error) {
    // Constant line + the code only (h14); the database text never reaches the screen (h34).
    console.error('[held-movements] clear failed', { code: error.code })
    return { error: HELD_CLEAR_FAILED_MESSAGE }
  }
  const status = (data as { status?: string } | null)?.status
  if (status !== 'cleared' && status !== 'not_listed') {
    console.error('[held-movements] clear returned an unknown status')
    return { error: HELD_CLEAR_FAILED_MESSAGE }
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
