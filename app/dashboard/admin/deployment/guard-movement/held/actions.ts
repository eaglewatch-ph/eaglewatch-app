'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { readClientHints } from '@/lib/audit-log'
import { isDefiniteRefusal } from '@/lib/supabase/idempotency'
import { HELD_CLEAR_FAILED_MESSAGE, HELD_CLEAR_UNCERTAIN_MESSAGE, HELD_MOVEMENT_CHANGED_MESSAGE, HELD_NOTE_REQUIRED_MESSAGE, HELD_PATH, normalizeHeldNote } from '@/lib/movements/held-movements'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * A super admin clears one held movement (gm_clear_untrusted_movement: stamps the caller and the note; the RPC checks super admin itself).
 * Authorization is the Deployment edit gate AND super admin (a denial throws: the screen never offers the button to anyone else).
 * 'not_listed' = already cleared by someone else (or never held): reported as ok, the list repaints without it.
 * A failure that does not prove nothing changed (a lost reply, a connection-class error) returns `uncertain: true`: the clear may have landed.
 * The page passes the movement's `rev` (the row version every change to the movement moves) as it showed it. The RPC compares it under a row lock on the movement: if the movement
 * has changed since (an edit, a review transition, a loan return, a store merge) or is gone it answers 'changed', clears nothing, and the client re-reads the list. No version at all is refused here, before any call.
 * The audit row for a clear is written by the RPC in its own transaction, so a clear that committed always has its row (and a refused one has none). The action only hands it the request hints (p_audit: ip, user_agent;
 * the RPC keeps them under metadata.client_hints); the actor is the database's own auth.uid().
 * The action revalidates the screen, so the client does not refresh after a success.
 */
export async function clearHeldMovement(
  movementId: string,
  note: string,
  expectedRev: number | null,
): Promise<{ ok: true; data: { status: 'cleared' | 'not_listed' } } | { error: string; uncertain?: true }> {
  const auth = await requireAdminSectionEdit('deployment', 'clear a held movement')
  if (!auth.ok) throw new Error(auth.error)
  if (!auth.access.isSuperAdmin) throw new Error('Only a super admin can clear a held movement.')

  const limit = await gate('default_server_action', `user:${auth.access.userId}`, { userId: auth.access.userId })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const cleanNote = normalizeHeldNote(note)
  if (!cleanNote) return { error: HELD_NOTE_REQUIRED_MESSAGE }
  if (typeof movementId !== 'string' || !UUID_RE.test(movementId)) return { error: HELD_CLEAR_FAILED_MESSAGE }

  // The version is sent to the database as the page showed it; here it only has to be a positive whole number.
  if (typeof expectedRev !== 'number' || !Number.isSafeInteger(expectedRev) || expectedRev < 1) return { error: HELD_MOVEMENT_CHANGED_MESSAGE, uncertain: true }

  const { ip, userAgent } = await readClientHints(undefined)   // never throws
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error, status: httpStatus } = await (supabase as any).rpc('gm_clear_untrusted_movement', { p_id: movementId, p_note: cleanNote, p_expected_rev: expectedRev, p_audit: { ip, user_agent: userAgent } })
  if (error) {
    // Constant line + the code only (h14); the database text never reaches the screen (h34).
    console.error('[held-movements] clear failed', { code: error.code })
    if (!isDefiniteRefusal(error, httpStatus)) return { error: HELD_CLEAR_UNCERTAIN_MESSAGE, uncertain: true }
    return { error: HELD_CLEAR_FAILED_MESSAGE }
  }
  const status = (data as { status?: string } | null)?.status
  // Edited since the page loaded (or gone): nothing was cleared, the client re-reads the list.
  if (status === 'changed') return { error: HELD_MOVEMENT_CHANGED_MESSAGE, uncertain: true }
  if (status !== 'cleared' && status !== 'not_listed') {
    console.error('[held-movements] clear returned an unknown status')
    // No error and no usable answer (an empty or status-0 reply): the commit may have happened.
    return { error: HELD_CLEAR_UNCERTAIN_MESSAGE, uncertain: true }
  }

  revalidatePath(HELD_PATH)
  return { ok: true, data: { status } }
}
