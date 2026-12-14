// lib/accessibility/contact-differs/loader.ts  (SERVER-ONLY)
//
// Thin caller of accessibility_contact_differs_list. The admin client is passed IN by a caller that has already passed its own gate (an active admin); the SQL
// function re-checks "active admin" itself. Failures log a constant message plus a SQLSTATE code: never a number or a name.
import 'server-only'
import { mapContactDiffRow, type ContactDiffRow, type ContactDiffRowRaw } from './types'

export type ContactDiffResult = { ok: true; rows: ContactDiffRow[]; total: number | null } | { error: string }

export const CONTACT_LIST_UNAVAILABLE = "Couldn't load the contact number list. Check your connection and try again."

/** One page of the guards whose contact number differs from the old site's. The database cuts the page and reports the whole list's size on every row. */
export async function loadContactDiffList(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  actorUserId: string,
  page: { limit: number; offset: number },
): Promise<ContactDiffResult> {
  const { data, error } = await admin.rpc('accessibility_contact_differs_list', { p_actor: actorUserId, p_limit: page.limit, p_offset: page.offset })
  if (error) {
    console.error('[accessibility/contact-differs] list read failed', { code: error.code })
    return { error: CONTACT_LIST_UNAVAILABLE }
  }
  const raw = (Array.isArray(data) ? data : []) as ContactDiffRowRaw[]
  const refusal = raw.find((r) => r.code !== 'ok')
  if (refusal) {
    console.error('[accessibility/contact-differs] list refused', { code: refusal.code })
    return { error: refusal.code === 'not_allowed' ? 'Only an admin can see this list.' : CONTACT_LIST_UNAVAILABLE }
  }
  const rows = raw.map(mapContactDiffRow).filter((r): r is ContactDiffRow => r !== null)
  return { ok: true, rows, total: raw[0]?.total_count ?? null }
}
