// lib/accessibility/old-site-differences/loader.ts  (SERVER-ONLY)
//
// Thin caller of accessibility_old_site_differences_list. The admin client is passed IN by a caller that has already passed its own gate (an active admin); the SQL
// function re-checks "active admin" itself. Failures log a constant message plus a SQLSTATE code: never a value or a name.
import 'server-only'
import { mapOldSiteDiffRow, oldSiteFieldCountsOf, type OldSiteDiffRow, type OldSiteDiffRowRaw, type OldSiteField, type OldSiteFieldCounts } from './types'

/** `total` = the size of the list asked for (the filtered one); `counts` = each field's size in the whole list. */
export type OldSiteDiffResult = { ok: true; rows: OldSiteDiffRow[]; total: number | null; counts: OldSiteFieldCounts | null } | { error: string }

export const OLD_SITE_LIST_UNAVAILABLE = "Couldn't load the old site differences. Check your connection and try again."

/** One page of the differences between the app and the old site, for one field or (null) all of them. The database cuts the page and reports the list's size and each field's size on every row. */
export async function loadOldSiteDiffList(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  actorUserId: string,
  page: { limit: number; offset: number },
  field: OldSiteField | null,
): Promise<OldSiteDiffResult> {
  const { data, error } = await admin.rpc('accessibility_old_site_differences_list', { p_actor: actorUserId, p_field: field, p_limit: page.limit, p_offset: page.offset })
  if (error) {
    console.error('[accessibility/old-site-differences] list read failed', { code: error.code })
    return { error: OLD_SITE_LIST_UNAVAILABLE }
  }
  const raw = (Array.isArray(data) ? data : []) as OldSiteDiffRowRaw[]
  // no_rows = the page holds no data row (an empty field, or a page past the end): not a refusal, it still carries the sizes
  const refusal = raw.find((r) => r.code !== 'ok' && r.code !== 'no_rows')
  if (refusal) {
    console.error('[accessibility/old-site-differences] list refused', { code: refusal.code })
    return { error: refusal.code === 'not_allowed' ? 'Only an admin can see this list.' : OLD_SITE_LIST_UNAVAILABLE }
  }
  const rows = raw.map(mapOldSiteDiffRow).filter((r): r is OldSiteDiffRow => r !== null)
  return { ok: true, rows, total: raw[0]?.total_count ?? null, counts: oldSiteFieldCountsOf(raw[0]) }
}
