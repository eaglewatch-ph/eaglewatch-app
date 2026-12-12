// lib/sa-scope/home.ts
// Pure: widen a subject SA's own home scope with the clients they head (spec §5.2). Kept apart from
// head.ts (server-only readers) so it is unit-testable and importable anywhere.
import type { HeadStore } from '@/lib/sa-scope/head'
import { clientBucket, deriveSaClients, isOperationalDetachmentStatus, type SaScopeStore } from '@/lib/dashboard/role-home/fetchers/sa/scope'
import type { SaClientFilter } from '@/lib/dashboard/role-home/types'

export type SaHomeScopeData = {
  storeIds: string[]
  stores: SaScopeStore[]
  detachmentIds: string[]
  /** detachmentId -> client name for every id in `detachmentIds` (own AND head). */
  detachmentClients: Record<string, string | null>
  clients: Exclude<SaClientFilter, 'all'>[]
}

/** Union the head clients into `scope`. Never rebuilds from stores: every existing tile (including
 *  clients reached only through a detachment-only assignment) is kept, and a head client is added by
 *  NAME so it shows even when it has no store rows. Returns a new object. */
export function withHeadScope(
  scope: SaHomeScopeData,
  head: {
    headStores: HeadStore[]
    headDetachmentIds: string[]
    headClientNames: string[]
    /** detachmentId -> client name for the head detachments (see `headDetachmentClients`). */
    headDetachmentClients: Record<string, string | null>
  },
): SaHomeScopeData {
  const storeIds = [...scope.storeIds]
  const stores = [...scope.stores]
  const seen = new Set(storeIds)
  for (const s of head.headStores) {
    if (seen.has(s.id)) continue
    seen.add(s.id)
    storeIds.push(s.id)
    stores.push({ id: s.id, name: s.name, clientName: s.clientName, detachmentId: s.detachmentId })
  }
  return {
    storeIds,
    stores,
    detachmentIds: [...new Set([...scope.detachmentIds, ...head.headDetachmentIds])],
    // Own entries win on a clash (same detachment, same client — cannot differ in practice).
    detachmentClients: { ...head.headDetachmentClients, ...scope.detachmentClients },
    clients: deriveSaClients([...scope.clients, ...head.headClientNames]),
  }
}

/** Drop terminated stores/detachments from a FINAL operational home scope (own + head merged).
 *  `statusById`: detachment id -> status. A store with no detachment, or whose status is unknown, stays.
 *  Operational surfaces only: the head-scope/authorization readers (loadHeadStores, getAccessibleDetachmentIds,
 *  requireSAScope) are deliberately NOT filtered, so history of a closed store stays reachable. Tiles are left
 *  alone: a head client is shown by name even with no live store, and own tiles were derived from live stores.
 *  Returns a new object. */
export function excludeTerminated(scope: SaHomeScopeData, statusById: Record<string, string | null>): SaHomeScopeData {
  const live = (detId: string | null) => !detId || isOperationalDetachmentStatus(statusById[detId])
  const stores = scope.stores.filter((s) => live(s.detachmentId))
  const detachmentIds = scope.detachmentIds.filter((id) => live(id))
  const keep = new Set(detachmentIds)
  return {
    ...scope,
    storeIds: stores.map((s) => s.id),
    stores,
    detachmentIds,
    detachmentClients: Object.fromEntries(Object.entries(scope.detachmentClients).filter(([id]) => keep.has(id))),
  }
}

/** detachmentId -> client name for the head-client detachments (`rows` as in headBoardDetachmentIds). Lets the
 *  per-client cards bucket a head detachment that no store row carries (Planet Sports stores may have a NULL
 *  detachment_id). */
export function headDetachmentClients(rows: Array<{ id: string; clients: { name: string | null } | null }>): Record<string, string | null> {
  return Object.fromEntries(rows.map((r) => [r.id, r.clients?.name ?? null]))
}

/** Head-client detachments the McDo/PS sound-off board covers (so the Stores board never counts them as
 *  "Other"). `rows` = detachments of the head clients with their client name embedded. */
export function headBoardDetachmentIds(rows: Array<{ id: string; clients: { name: string | null } | null }>): string[] {
  return rows.filter((r) => clientBucket(r.clients?.name ?? null) !== 'Other').map((r) => r.id)
}
