// lib/soundoff/quick-repeats.ts
//
// "Quick repeats": the same sound-off sent again within a minute — a double
// tap, or a retry on a slow connection. On 2026-09-28, 6 of the 10 pairs under
// 6h apart were 0–48 s apart; the other four were minutes to hours apart and
// need a human look, so the bulk action only takes this narrow band.
//
// Pure and client-safe: the page renders the plan, and the server action
// recomputes it from fresh data before deleting anything.

export const QUICK_REPEAT_MAX_GAP_SECONDS = 60

type Soundoff = {
  id: string
  submitted_at: string
  photo_url: string | null
  latitude: number | null
  longitude: number | null
  edited?: boolean
}

type Group = {
  source: 'guard' | 'sa'
  gap_seconds: number
  soundoffs: Soundoff[]
}

export type QuickRepeatDelete = { source: 'guard' | 'sa'; deleteId: string; keptId: string }

/** Which copy survives: one with a photo, then one with GPS, then the earliest.
 *  A retry is usually the complete one, so "earliest" alone could throw away
 *  the only photo. */
function keeperOf(rows: Soundoff[]): Soundoff {
  const score = (r: Soundoff) => (r.photo_url ? 2 : 0) + (r.latitude != null && r.longitude != null ? 1 : 0)
  return rows
    .slice()
    .sort((a, b) => score(b) - score(a) || a.submitted_at.localeCompare(b.submitted_at) || a.id.localeCompare(b.id))[0]
}

/** For every group whose copies all fall within a minute, delete all but the
 *  keeper. Groups spanning more than a minute, or holding a row an admin has
 *  already edited, are left for a person. The SQL function
 *  soundoff_delete_quick_repeats applies the same rules inside a transaction
 *  and is what actually decides; this is the preview the page shows. */
export function planQuickRepeatDeletes(groups: Group[]): QuickRepeatDelete[] {
  const out: QuickRepeatDelete[] = []
  for (const g of groups) {
    if (g.soundoffs.length < 2 || g.gap_seconds >= QUICK_REPEAT_MAX_GAP_SECONDS) continue
    // An admin retype can manufacture a "repeat" (2026-09-28: a Tag as Start +
    // End turned an End into a Start 23 s before a real Start) — a person decides.
    if (g.soundoffs.some((r) => r.edited)) continue
    const keep = keeperOf(g.soundoffs)
    for (const r of g.soundoffs) {
      if (r.id !== keep.id) out.push({ source: g.source, deleteId: r.id, keptId: keep.id })
    }
  }
  return out
}
