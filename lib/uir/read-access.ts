// lib/uir/read-access.ts
//
// READ access to one UIR, mirroring the row-scope SELECT policy "guard_uirs: read scoped" (20261201100200):
//   own scope (isUirInOwnRowScope: the detachment arm, or the store arm only for a row with no detachment; head reach)   OR
//   the COVERAGE arm: the UIR's detachment is one the viewer covers, on the Manila date of incident_date OR the Manila date 12 h
//   earlier (the night tail of 20261219100300: a post-midnight report belongs to the previous duty day).
// A covering SA / supervisor therefore READS the UIR (the policy admits it) and nothing more: every approve / reject / edit /
// share / McDo action keeps calling assertSaUirAccess, which has NO coverage arm (owner decision 2026-11-14: coverers read,
// they do not edit). Never use this for a write path.
import 'server-only'
import type { SaAccess } from '@/lib/auth'
import { isUirInOwnRowScope } from '@/lib/uir/row-scope'
import { loadViewerCoverageWindows } from '@/lib/coverage-windows'
import { isCoveredOn } from '@/lib/coverage-windows-core'
import { phtDateOf } from '@/lib/datetime/pht'

export type UirReadAccess =
  /** In the viewer's own scope (or an admin): the usual controls apply. */
  | 'own'
  /** Readable ONLY through a coverage window: show it view-only. */
  | 'covering'
  /** Not readable by this viewer. */
  | 'denied'
  /** The coverage lookup failed: unknown, never "denied". */
  | 'unavailable'

export async function resolveSaUirReadAccess(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  access: SaAccess,
  row: { store_id: string | null; detachment_id: string | null; incident_date: string | null },
): Promise<UirReadAccess> {
  if (isUirInOwnRowScope(access, row.store_id, row.detachment_id)) return 'own'
  // The coverage arm needs a detachment (a store-only UIR is never admitted through coverage) and a date.
  if (!row.detachment_id || !row.incident_date) return 'denied'
  // Only windows that include the row's Manila date or its 12 h earlier tail date can admit it: bound the read to those days (#2172).
  const day = phtDateOf(row.incident_date)
  const tailDay = phtDateOf(new Date(Date.parse(row.incident_date) - 12 * 3600 * 1000).toISOString())
  const res = await loadViewerCoverageWindows(supabase, access.userId, { from: tailDay, to: day })
  if (!res.ok) return 'unavailable'
  return isCoveredOn(res.windows, row.detachment_id, day) || isCoveredOn(res.windows, row.detachment_id, tailDay) ? 'covering' : 'denied'
}
