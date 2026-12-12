import type { ActivityEvent } from './types'

/** Merge per-source arrays, dedup by id, sort newest-first, optionally drop
 *  events at/after `beforeCursor` (for "load more"), cap at `limit`. */
export function mergeActivity(sources: ActivityEvent[][], limit: number, beforeCursor?: string): ActivityEvent[] {
  const seen = new Set<string>()
  const all: ActivityEvent[] = []
  for (const arr of sources) {
    for (const e of arr) {
      if (!e) continue
      if (seen.has(e.id)) continue
      if (beforeCursor && e.occurredAt >= beforeCursor) continue
      seen.add(e.id)
      all.push(e)
    }
  }
  all.sort((a, b) => (a.occurredAt < b.occurredAt ? 1 : a.occurredAt > b.occurredAt ? -1 : 0))
  return all.slice(0, limit)
}
