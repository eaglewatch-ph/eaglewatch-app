// lib/accessibility/old-site-differences/loader.ts  (SERVER-ONLY)
//
// Thin caller of accessibility_old_site_differences_list. The admin client is passed IN by a caller that has already passed its own gate (an active admin); the SQL
// function re-checks "active admin" itself. Failures log a constant message plus a SQLSTATE code: never a value or a name.
import 'server-only'
import { mapOldSiteDiffRow, type OldSiteDiffRow, type OldSiteDiffRowRaw } from './types'

export type OldSiteDiffResult = { ok: true; rows: OldSiteDiffRow[]; total: number | null } | { error: string }

export const OLD_SITE_LIST_UNAVAILABLE = "Couldn't load the old site differences. Check your connection and try again."

/** One page of the differences between the app and the old site. The database cuts the page and reports the whole list's size on every row. */
export async function loadOldSiteDiffList(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  actorUserId: string,
  page: { limit: number; offset: number },
): Promise<OldSiteDiffResult> {
  const { data, error } = await admin.rpc('accessibility_old_site_differences_list', { p_actor: actorUserId, p_limit: page.limit, p_offset: page.offset })
  if (error) {
    console.error('[accessibility/old-site-differences] list read failed', { code: error.code })
    return { error: OLD_SITE_LIST_UNAVAILABLE }
  }
  const raw = (Array.isArray(data) ? data : []) as OldSiteDiffRowRaw[]
  const refusal = raw.find((r) => r.code !== 'ok')
  if (refusal) {
    console.error('[accessibility/old-site-differences] list refused', { code: refusal.code })
    return { error: refusal.code === 'not_allowed' ? 'Only an admin can see this list.' : OLD_SITE_LIST_UNAVAILABLE }
  }
  const rows = raw.map(mapOldSiteDiffRow).filter((r): r is OldSiteDiffRow => r !== null)
  return { ok: true, rows, total: raw[0]?.total_count ?? null }
}
