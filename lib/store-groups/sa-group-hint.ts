import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import type { StoreGroupSnapshot } from './types'

const ACTIVE = new Set<string>(DETACHMENT_ACTIVE_STATUSES)

/** The SA behind a store's key as an employee id; null for a raw-name or unassigned key. Decision D6: the key is read from
 *  load_store_groups, never recomputed here. */
export function saEmployeeIdOf(snapshot: StoreGroupSnapshot, detachmentId: string): string | null {
  const key = snapshot.saKeyById.get(detachmentId)
  return !key || key === 'unassigned' || key.startsWith('raw:') ? null : key
}

/**
 * The groups the store's SA keeps their OTHER active stores in, when this store is not in one of them (it has no group, or sits in a
 * group without the SA's other stores): the Supervisors tab then says where "Assign group" would put it. null = nothing to say
 * (inactive store, no SA employee, no other grouped store, or the store already shares a group with another store of its SA).
 */
export function saOtherGroups(snapshot: StoreGroupSnapshot, detachmentId: string): number[] | null {
  const saId = saEmployeeIdOf(snapshot, detachmentId)
  const own = snapshot.groupById.get(detachmentId) ?? null
  if (!saId || !ACTIVE.has(snapshot.statusById.get(detachmentId) ?? '')) return null
  const groups = new Set<number>()
  for (const b of snapshot.branches) {
    if (b.id === detachmentId || b.saKey !== saId || b.storeGroup == null || !ACTIVE.has(b.status)) continue
    groups.add(b.storeGroup)
  }
  if (groups.size === 0 || (own != null && groups.has(own))) return null
  return [...groups].sort((a, b) => a - b)
}
