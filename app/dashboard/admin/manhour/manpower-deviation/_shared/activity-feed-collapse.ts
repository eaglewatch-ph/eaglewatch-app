// app/dashboard/admin/manhour/manpower-deviation/_shared/activity-feed-collapse.ts
//
// Collapses consecutive same-actor / same-action audit_log rows into single
// rendered feed entries when they fall within a 5-second sliding window
// (measured against the previous row in the group, not a fixed anchor).
// Pure function — unit-tested.
//
// Input contract: rows are sorted newest-first (matches the audit_log
// SELECT ... ORDER BY created_at DESC the dashboard fires). We walk
// front-to-back, absorbing each (older) row into the running group when
// it shares actor + action with the previous row AND the gap from that
// row is within WINDOW_MS. On absorb, the group's createdAt advances to
// the just-absorbed row's timestamp — i.e. it always reflects the OLDEST
// entry in the group, which is the natural anchor for a "Cruz bulk-
// reviewed 5 Extensions" display.

export type RawActivityRow = {
  id: string
  actorId: string
  action: string
  resourceType: string
  resourceId: string
  createdAt: string         // ISO timestamp
  actorName: string         // joined from profiles
  targetLabel: string       // joined from source deviation table — e.g. "Juan Cruz"
}

export type FeedEntry = {
  /** Unique React key — set to the first (newest) row's id when the entry
   *  was created. Stable even after the group absorbs older rows. */
  key: string
  actorId: string
  actorName: string
  action: string
  /** The OLDEST createdAt in the (possibly-collapsed) group. */
  createdAt: string
  count: number
  /** For single-row entries, the source row's target label. Cleared to
   *  `undefined` once the group absorbs a second row (a group no longer
   *  points to one specific target). */
  targetLabel?: string
}

const WINDOW_MS = 5_000

export function collapseActivityFeed(rows: RawActivityRow[]): FeedEntry[] {
  const out: FeedEntry[] = []

  for (const row of rows) {
    const last = out[out.length - 1]
    const lastCreatedAt = last ? new Date(last.createdAt).getTime() : 0
    const thisCreatedAt = new Date(row.createdAt).getTime()
    // Positive when this row is older than the group's current anchor —
    // input is newest-first so this is the expected sign during a valid
    // collapse. Negative would mean an out-of-order row (defensive: don't
    // merge in that case).
    const dt = lastCreatedAt - thisCreatedAt

    const canMerge =
      last != null &&
      last.actorId === row.actorId &&
      last.action === row.action &&
      dt >= 0 &&
      dt <= WINDOW_MS

    if (canMerge && last) {
      last.count += 1
      last.createdAt = row.createdAt  // anchor moves to the older row
      last.targetLabel = undefined    // group no longer points to one target
    } else {
      out.push({
        key:         row.id,
        actorId:     row.actorId,
        actorName:   row.actorName,
        action:      row.action,
        createdAt:   row.createdAt,
        count:       1,
        targetLabel: row.targetLabel,
      })
    }
  }

  return out
}
