// EW #3259: a non-admin may not add, edit, confirm, unconfirm or delete a DTR cell on an employee record they own (employees.user_id or a linked alias), nor pick which hours are paid there
// in the DMC conflict resolver. The app refuses first (lib/dtr-actions.ts, lib/dmc/resolve-conflict.ts); the database trigger dtr_entries_own_record_guard_trg (20270125100300) is the
// backstop for a direct DTR write (`dtr_own_record_refused`), and resolve_dtr_conflict raises `dar_own_line_refused` itself.
// Owner 2026-12-09: the DAR line is refused only in a CLOSED payroll period. The supervisor makes the DAR and may put themselves on a line and enter its times in an open one (the save-path refusal in
// lib/dar/save-entry.ts is gone; dar_entries_own_line_guard_trg now judges the closed period only, 20270126100100). OWN_DMC_RESOLVE_REFUSED is the resolver's sentence; OWN_DAR_LINE_REFUSED is the sentence for that trigger's refusal, mapped by lib/dar/db-error.ts.
// Kept out of the 'use server' files, which may export only async functions.

import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { loadOwnEmployeeIds } from '@/lib/sa-payroll/own-employees'
import { canonicalUuid } from '@/lib/dtr/own-record-text'

// The sentences and the uuid helper the screens share live in own-record-text.ts (client-safe: this file reaches the service-role client).
export { OWN_DTR_RECORD_REFUSED, OWN_DTR_RECORD_NOTICE, canonicalUuid, isOwnDtrCell } from '@/lib/dtr/own-record-text'
export const OWN_DTR_LOOKUP_FAILED = "Couldn't check whether this is your own time record. Please try again."
export const OWN_DAR_LINE_REFUSED = "The payroll period for this date is closed, so you can't add or change your own line on this DAR. Ask an admin to do it."
export const OWN_DMC_RESOLVE_REFUSED = "You can't pick which hours are paid on your own record. Ask a colleague or an admin to do it."
export const GUARD_ID_INVALID = "That guard record isn't valid. Reload the page and try again."

/** The database's own-record refusal (an account linked between the app's check and the write). */
export function isOwnDtrRefusedError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null | undefined
  return !!e && e.code === '42501' && (e.message ?? '') === 'dtr_own_record_refused'
}

/** The database's own-line refusal on dar_entries. */
export function isOwnDarRefusedError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null | undefined
  return !!e && e.code === '42501' && (e.message ?? '') === 'dar_own_line_refused'
}

/**
 * The employee ids the writer owns, for a non-admin; an admin (exempt) gets an empty set with no lookup and never builds the service-role client.
 * FAILS CLOSED: an unreadable lookup (or a missing service-role key) is `{ error }`, never "owns nothing".
 */
export async function ownDtrGuardIds(
  userId: string,
  isAdmin: boolean,
): Promise<{ ids: Set<string> } | { error: string }> {
  if (isAdmin) return { ids: new Set() }
  if (!hasAdminClient()) return { error: OWN_DTR_LOOKUP_FAILED }
  const own = await loadOwnEmployeeIds(createAdminClient(), userId)
  return own.ok ? { ids: own.ids } : { error: OWN_DTR_LOOKUP_FAILED }
}

/**
 * The viewer's own employee ids as plain strings for the screens (a Set does not cross the RSC boundary), so they hide the buttons the server refuses on an own record.
 * Admins get []. A failed lookup is also [] on purpose: the screen cannot know, so it shows the buttons and the server (which fails closed) refuses the write.
 */
export async function viewerOwnEmployeeIds(userId: string, isAdmin: boolean): Promise<string[]> {
  const own = await ownDtrGuardIds(userId, isAdmin)
  return 'ids' in own ? [...own.ids].map((id) => canonicalUuid(id) ?? id) : []
}

/** What a bulk confirm / unconfirm tells a non-admin about their own cells it left out; null when none were. */
export function ownCellsLeftOutMessage(n: number, verb: 'confirm' | 'unconfirm'): string | null {
  if (n <= 0) return null
  return `${n} of your own ${n === 1 ? 'cell was' : 'cells were'} left out. Ask a colleague or an admin to ${verb} ${n === 1 ? 'it' : 'them'}.`
}
