import { formatGroupLabel } from './label'
import type { StoreGroupSnapshot } from './types'

/**
 * The group chip text on a DTR row (store-group extra E2). The snapshot wins when it knows the
 * branch — an explicit null there means "ungrouped", even if the raw `detachments.store_group`
 * column still holds a number; the raw column only backs a missing snapshot (a failed load) or a
 * branch the snapshot does not list. Returns null when there is nothing to show.
 */
export function dtrGroupLabel(
  detachmentId: string,
  rawStoreGroup: number | null,
  snapshot: StoreGroupSnapshot | null,
): string | null {
  const group = snapshot?.groupById.has(detachmentId)
    ? snapshot.groupById.get(detachmentId) ?? null
    : rawStoreGroup
  return group == null ? null : formatGroupLabel(group, snapshot?.nameByGroup.get(group))
}
