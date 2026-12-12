// lib/soundoff/duplicates.ts
//
// Server-only readers for the Sound-off Duplicates page and its sidebar badge,
// both over the soundoff_duplicate_groups() SQL function (migration
// 20260928160000). The grouping lives in SQL because the page's old
// in-JS grouping read one PostgREST page — 1,000 of ~50k guard rows.
//
// Both callers are super-admin only and run on the service key; the function
// is granted to service_role alone.

import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

/** The dedup rule blocks start/end repeats inside 6 hours, so a same-day pair
 *  closer than this is a real double submit. A 6h+ pair is almost always two
 *  real shifts and never gets cleared, so the badge must not count it. */
export const LIKELY_DUPLICATE_MAX_GAP_SECONDS = 6 * 3600

export type DuplicateSoundoff = {
  id: string
  submitted_at: string
  type: string
  shift: string | null
  detachment_id: string | null
  photo_url: string | null
  /** Set when the photo file was deleted by the old orphan cleanup (photo_url kept). */
  photo_lost_at?: string | null
  /** Why: null = legacy cleanup, 'retention', 'retired_before_save' (see LostPhotoNote). */
  photo_lost_reason?: string | null
  latitude: number | null
  longitude: number | null
  /** An admin has edited this row (last_edited_by set) — never bulk-deleted. */
  edited?: boolean
}

export type DuplicateGroup = {
  /** The group's earliest row id — unique, the pagination tiebreak. */
  group_id: string
  source: 'guard' | 'sa'
  person_id: string
  person_name: string
  detachment_name: string | null
  gap_seconds: number
  soundoffs: DuplicateSoundoff[]
}

/** Every same-day group, or only the likely double submits (`likelyOnly`).
 *  Paged: PostgREST caps an RPC's rows at 1,000 like any read (436 groups on
 *  2026-09-28, ~90 more a month). Ordered by gap, then the unique group_id.
 *  Throws on a DB error — the page shows it rather than an empty "all clear". */
export async function loadDuplicateGroups({ likelyOnly }: { likelyOnly: boolean }): Promise<DuplicateGroup[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = createAdminClient() as any
  try {
    return await fetchAllRows<DuplicateGroup>(
      () => db
        .rpc('soundoff_duplicate_groups', { p_max_gap_seconds: likelyOnly ? LIKELY_DUPLICATE_MAX_GAP_SECONDS : null })
        .order('gap_seconds', { ascending: true }),
      1000,
      { tiebreak: 'group_id' },
    )
  } catch (e) {
    throw new Error(`soundoff_duplicate_groups failed: ${(e as { message?: string })?.message ?? String(e)}`)
  }
}

/** Same-day groups, split into likely double submits and the 6h+ rest. */
export async function countDuplicateGroups(): Promise<{ likely: number; all: number }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = createAdminClient() as any
  const [likely, all] = await Promise.all([
    db.rpc('soundoff_duplicate_count', { p_max_gap_seconds: LIKELY_DUPLICATE_MAX_GAP_SECONDS }),
    db.rpc('soundoff_duplicate_count', { p_max_gap_seconds: null }),
  ])
  if (likely.error || all.error) throw new Error('soundoff_duplicate_count failed')
  return { likely: Number(likely.data ?? 0), all: Number(all.data ?? 0) }
}

/** Sidebar badge: likely double submits only. Fails safe to 0 like every
 *  other nav badge source. */
export async function countLikelySoundoffDuplicates(): Promise<number> {
  if (!hasAdminClient()) return 0
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (createAdminClient() as any).rpc('soundoff_duplicate_count', {
      p_max_gap_seconds: LIKELY_DUPLICATE_MAX_GAP_SECONDS,
    })
    return error || typeof data !== 'number' ? 0 : data
  } catch {
    return 0
  }
}
