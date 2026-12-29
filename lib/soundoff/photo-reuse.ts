// lib/soundoff/photo-reuse.ts
//
// "Reused photo" detection for the DMC sound-off cell card. A photo is flagged
// when ANOTHER live (deleted_at is null) guard_soundoffs row of the SAME guard
// carries the same photo_url - e.g. an End's photo carried over as the next
// Start's. Both rows of the pair are flagged: the card can't tell which was
// the original, only that the photo appears on more than one sound-off.

import { sameMediaKey } from '@/lib/storage/media-ref'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

export type PhotoRow = { id: string; guard_id: string; photo_url: string | null }
/** What the loader needs from each displayed row. */
export type DisplayedPhotoRow = PhotoRow & { submitted_at: string }

/** A carried-over photo can only come from a draft at most 7 days old (or a
 *  bfcache restore), so the partner row is searched within this margin (days)
 *  either side of the displayed rows. */
export const PHOTO_REUSE_WINDOW_DAYS = 8
const DAY_MS = 86_400_000

/** Pure core: ids of `displayed` rows whose photo also sits on another row of
 *  the same guard in `liveRows`. Null photos are never reused. */
export function findReusedPhotoSoundoffIds(
  displayed: PhotoRow[],
  liveRows: PhotoRow[],
): Set<string> {
  const idsByGuardPhoto = new Map<string, Set<string>>()
  for (const r of liveRows) {
    if (!r.photo_url) continue
    const key = `${r.guard_id}\u0000${sameMediaKey(r.photo_url)}`
    let ids = idsByGuardPhoto.get(key)
    if (!ids) idsByGuardPhoto.set(key, (ids = new Set()))
    ids.add(r.id)
  }
  const out = new Set<string>()
  for (const d of displayed) {
    if (!d.photo_url) continue
    const ids = idsByGuardPhoto.get(`${d.guard_id}\u0000${sameMediaKey(d.photo_url)}`)
    if (!ids) continue
    for (const id of ids) {
      if (id !== d.id) { out.add(d.id); break }
    }
  }
  return out
}

/**
 * Batched loader: one chunked read of the live photo-bearing sound-offs of the
 * displayed guards, bounded to submitted_at within +/- PHOTO_REUSE_WINDOW_DAYS
 * of the displayed rows (guard_id is indexed; photo_url is not, and URLs are too
 * long to chunk safely in an .in()), then the pure match above. Uses the
 * caller's own Supabase client, so it sees exactly what that caller can see.
 */
export async function loadReusedPhotoSoundoffIds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  displayed: DisplayedPhotoRow[],
): Promise<Set<string>> {
  const withPhoto = displayed.filter((d) => d.photo_url)
  if (withPhoto.length === 0) return new Set()
  const guardIds = [...new Set(withPhoto.map((d) => d.guard_id))]
  const times = withPhoto.map((d) => new Date(d.submitted_at).getTime()).filter(Number.isFinite)
  const margin = PHOTO_REUSE_WINDOW_DAYS * DAY_MS
  const from = new Date(Math.min(...times) - margin).toISOString()
  const to = new Date(Math.max(...times) + margin).toISOString()
  const liveRows = await selectAllInChunks<PhotoRow>(guardIds, (chunk) =>
    supabase
      .from('guard_soundoffs')
      .select('id, guard_id, photo_url')
      .in('guard_id', chunk)
      .is('deleted_at', null)
      .not('photo_url', 'is', null)
      .gte('submitted_at', from)
      .lte('submitted_at', to)
      .order('id', { ascending: true }),
  )
  return findReusedPhotoSoundoffIds(displayed, liveRows)
}
