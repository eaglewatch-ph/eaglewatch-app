// EW #3259: a non-admin may not add, edit, confirm, unconfirm or delete a DTR cell on an employee record they own (employees.user_id or a linked alias), nor pick which hours are paid there
// in the DMC conflict resolver. The app refuses first (lib/dtr-actions.ts, lib/dmc/resolve-conflict.ts); the database trigger dtr_entries_own_record_guard_trg (20270125100300) is the
// backstop for a direct DTR write (`dtr_own_record_refused`), and resolve_dtr_conflict raises `dar_own_line_refused` itself.
// Owner 2026-12-09: the DAR line is refused only in a CLOSED payroll period. The supervisor makes the DAR and may put themselves on a line and enter its times in an open one (the save-path refusal in
// lib/dar/save-entry.ts is gone; dar_entries_own_line_guard_trg now judges the closed period only, 20270126100100). OWN_DMC_RESOLVE_REFUSED is the resolver's sentence; OWN_DAR_LINE_REFUSED is the sentence for that trigger's refusal, mapped by lib/dar/db-error.ts.
// Kept out of the 'use server' files, which may export only async functions.

import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { loadOwnEmployeeIds } from '@/lib/sa-payroll/own-employees'

export const OWN_DTR_RECORD_REFUSED = "You can't add, change or confirm hours on your own time record. Ask a colleague or an admin to do it."
export const OWN_DTR_LOOKUP_FAILED = "Couldn't check whether this is your own time record. Please try again."
export const OWN_DAR_LINE_REFUSED = "The payroll period for this date is closed, so you can't add or change your own line on this DAR. Ask an admin to do it."
export const OWN_DMC_RESOLVE_REFUSED = "You can't pick which hours are paid on your own record. Ask a colleague or an admin to do it."
export const GUARD_ID_INVALID = "That guard record isn't valid. Reload the page and try again."

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The canonical (hyphenated, lowercase) spelling of a uuid, or null for anything else. Postgres reads an uppercase, braced or unhyphenated uuid as the same employee,
 * while the own-id set holds the canonical text: a string compare on the raw client value would miss an own id spelled differently.
 */
export function canonicalUuid(v: unknown): string | null {
  return typeof v === 'string' && UUID_RE.test(v) ? v.toLowerCase() : null
}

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
