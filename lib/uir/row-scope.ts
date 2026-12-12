// lib/uir/row-scope.ts
//
// Pure (no server-only): the UIR row-scope rule shared by the read-access resolver, the queue's view-only flag and the bulk id list.
import type { SaAccess } from '@/lib/auth'

/**
 * The viewer's OWN row scope for a UIR, as the DB states it (20261201100200, "guard_uirs: read scoped" / "update"): the detachment
 * arm, or the STORE arm only when the row has no detachment (a UIR's store_id is the guard's home store, so a row filed at someone
 * else's detachment is not yours because the guard's store is). `assertSaUirAccess` admits on either axis, so it is the READ gate
 * only; every UIR WRITE gate (status, edit, share, McDo, grammar review) uses THIS: a covered-site row filed from one of the viewer's own
 * stores must not pass through the store arm, and the service-role actions have no RLS policy behind them (#2170, R1-F1).
 */
export function isUirInOwnRowScope(
  access: SaAccess,
  storeId: string | null | undefined,
  detachmentId: string | null | undefined,
): boolean {
  if (access.isAdmin) return true
  if (detachmentId) return access.detachmentIds.includes(detachmentId)
  return !!storeId && access.storeIds.includes(storeId)
}

/** The refusal a write gate gives a row the viewer can read only through a coverage window (the own store arm still admits it in assertSaUirAccess). */
export const UIR_OUTSIDE_YOUR_SITES = "You can't change this UIR: it's outside your sites."

/**
 * The own-scope view of one `uir_queue_section` page: the rows the viewer may act on and the section total with the rest taken out.
 * Since migration 20261219100600 the RPC applies the same row-scope rule itself (a row with a detachment is judged by its detachment, the store
 * arm only for a row without one), so a covered-detachment row filed from one of the viewer's own stores no longer comes back in the own slice
 * (#2171, #2260). This filter stays as defence in depth: it uses the access object, which the RPC arrays (narrowed by a client filter) may differ
 * from. ONE rule for "select all N matching" and the page's own count, so the two always agree. The total drops only the
 * non-own rows of THIS page (rows past the page are not seen), which is exact whenever the page holds the whole section.
 */
export function ownScopeOfPage<R extends { store_id: string | null; detachment_id: string | null }>(
  access: SaAccess,
  rows: readonly R[],
  rawTotal: number,
): { own: R[]; total: number } {
  const own = rows.filter((r) => isUirInOwnRowScope(access, r.store_id, r.detachment_id))
  return { own, total: rawTotal - (rows.length - own.length) }
}
