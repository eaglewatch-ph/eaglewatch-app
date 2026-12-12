// Possible duplicate stores — loader for the anomaly card + drill page.
// Same-client look-alike pairs (lib/detachments/similar-names.ts), shown only
// while BOTH stores are active: a pair with a terminated side is an already-
// merged twin or settled history, and a terminated twin that guards still point
// at is the guards-terminated-detachment card's job. A "Not a duplicate"
// dismissal hides a pair only while both names are unchanged, so a rename
// re-surfaces it. Spec: docs/superpowers/specs/2026-10-08-dup-store-anomaly-design.md
import { findDuplicatePairs, type DuplicatePair, type DetachmentNameCandidate } from '@/lib/detachments/similar-names'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'

export type StoreRow = DetachmentNameCandidate & { created_at: string | null }
export type DismissalRow = {
  detachment_a_id: string
  detachment_b_id: string
  name_a: string
  name_b: string
  note: string | null
  dismissed_by: string | null
  dismissed_at: string
}
export type PairView = { key: string; pair: DuplicatePair; a: StoreRow; b: StoreRow }
export type DismissedPairView = PairView & { dismissal: DismissalRow; dismissedByName: string | null }
export type StoreActivity = { onDuty: number; soundoffs60d: number; lastSoundoff: string | null; posts: number }
export type DuplicateStoresResult = {
  open: PairView[]
  dismissed: DismissedPairView[]
  activity: Map<string, StoreActivity>
}

/** Sound-off window shown on the drill page, in PHT days including today. */
export const ACTIVITY_WINDOW_DAYS = 60

const ACTIVE = new Set<string>(DETACHMENT_ACTIVE_STATUSES)

export function pairKey(aId: string, bId: string): string {
  return `${aId}|${bId}`
}

/** PURE: both-active pairs, split into open vs dismissed (names unchanged). */
export function splitPairs(
  rows: StoreRow[],
  pairs: DuplicatePair[],
  dismissals: DismissalRow[],
): { open: PairView[]; dismissed: Omit<DismissedPairView, 'dismissedByName'>[] } {
  const byId = new Map(rows.map((r) => [r.id, r]))
  const byKey = new Map(dismissals.map((d) => [pairKey(d.detachment_a_id, d.detachment_b_id), d]))
  const open: PairView[] = []
  const dismissed: Omit<DismissedPairView, 'dismissedByName'>[] = []
  for (const pair of pairs) {
    const a = byId.get(pair.aId)
    const b = byId.get(pair.bId)
    if (!a || !b) continue
    if (!ACTIVE.has(a.status) || !ACTIVE.has(b.status)) continue
    const key = pairKey(pair.aId, pair.bId)
    const d = byKey.get(key)
    if (d && d.name_a === a.name && d.name_b === b.name) dismissed.push({ key, pair, a, b, dismissal: d })
    else open.push({ key, pair, a, b })
  }
  return { open, dismissed }
}

/** PURE: per-store activity counts from raw rows (rows outside storeIds ignored). */
export function tallyActivity(
  storeIds: string[],
  onDuty: { detachment_id: string }[],
  soundoffs: { detachment_id: string; submitted_at: string }[],
  posts: { detachment_id: string }[],
): Map<string, StoreActivity> {
  const m = new Map<string, StoreActivity>()
  for (const id of storeIds) m.set(id, { onDuty: 0, soundoffs60d: 0, lastSoundoff: null, posts: 0 })
  for (const r of onDuty) { const s = m.get(r.detachment_id); if (s) s.onDuty++ }
  for (const r of posts) { const s = m.get(r.detachment_id); if (s) s.posts++ }
  for (const r of soundoffs) {
    const s = m.get(r.detachment_id)
    if (!s) continue
    s.soundoffs60d++
    // Latest WITHIN the window (the drill says "none in 60 d" otherwise) — not all-time.
    if (!s.lastSoundoff || r.submitted_at > s.lastSoundoff) s.lastSoundoff = r.submitted_at
  }
  return m
}

/**
 * Loads every detachment + every dismissal, then pairs. `withActivity` adds the
 * per-store counts and the dismissal authors' names the drill page shows (the card only
 * needs the count, so it skips those reads).
 * Throws on any read error so the rule can report `unavailable`.
 */
export async function loadDuplicateStores(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  opts: { today: string; withActivity: boolean },
): Promise<DuplicateStoresResult> {
  const rows = await fetchAllRows<StoreRow>(() =>
    supabase.from('detachments').select('id, name, status, city, client_id, latitude, longitude, created_at'),
  )
  const dismissals = await fetchAllRows<DismissalRow>(
    () => supabase.from('detachment_duplicate_dismissals')
      .select('detachment_a_id, detachment_b_id, name_a, name_b, note, dismissed_by, dismissed_at'),
    1000,
    { tiebreak: ['detachment_a_id', 'detachment_b_id'] },
  )
  const { open, dismissed: rawDismissed } = splitPairs(rows, findDuplicatePairs(rows), dismissals)

  // Who dismissed — drill page only (the card needs just the counts, and a profiles failure
  // must not make it `unavailable`); dismissedByName stays null on the card path.
  // A handful of ids; profiles is admin-readable.
  const byIds = opts.withActivity
    ? [...new Set(rawDismissed.map((d) => d.dismissal.dismissed_by).filter((x): x is string => !!x))]
    : []
  const names = new Map<string, string | null>()
  if (byIds.length > 0) {
    // Chunked + paged: dismissals accumulate, and past ~100 ids an unchunked .in() can
    // truncate the URL — dismissedByName would silently go null. Errors propagate.
    const profiles = await selectAllInChunks<{ id: string; full_name: string | null }>(byIds, (chunk) =>
      supabase.from('profiles').select('id, full_name').in('id', chunk))
    for (const p of profiles) names.set(p.id, p.full_name)
  }
  const dismissed: DismissedPairView[] = rawDismissed.map((d) => ({
    ...d,
    dismissedByName: d.dismissal.dismissed_by ? names.get(d.dismissal.dismissed_by) ?? null : null,
  }))

  const activity = new Map<string, StoreActivity>()
  if (!opts.withActivity) return { open, dismissed, activity }

  const storeIds = [...new Set([...open, ...dismissed].flatMap((p) => [p.a.id, p.b.id]))]
  if (storeIds.length === 0) return { open, dismissed, activity }
  const since = phtDayBoundsUtc(addDaysPHT(opts.today, -(ACTIVITY_WINDOW_DAYS - 1))).gteUtc
  const [onDuty, soundoffs, posts] = await Promise.all([
    selectAllInChunks<{ detachment_id: string }>(storeIds, (chunk) =>
      supabase.from('employees').select('id, detachment_id').in('detachment_id', chunk).eq('status', 'on_duty')),
    selectAllInChunks<{ detachment_id: string; submitted_at: string }>(storeIds, (chunk) =>
      supabase.from('guard_soundoffs').select('id, detachment_id, submitted_at')
        .in('detachment_id', chunk).is('deleted_at', null).gte('submitted_at', since)),
    selectAllInChunks<{ detachment_id: string }>(storeIds, (chunk) =>
      supabase.from('branch_guard_slots').select('id, detachment_id').in('detachment_id', chunk)),
  ])
  return { open, dismissed, activity: tallyActivity(storeIds, onDuty, soundoffs, posts) }
}
