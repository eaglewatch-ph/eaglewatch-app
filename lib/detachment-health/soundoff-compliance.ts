// lib/detachment-health/soundoff-compliance.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { getAccessibleDetachmentIds } from '@/lib/dtr-scope'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { soundoffPctFromRow, type SoundoffStartsVsPostsRow } from './soundoff-pct'

// Returns the sound-off compliance pct (0..100) over the last 7 PHT days
// (inclusive of today) for one detachment: guards who STARTED a shift against
// the posts the detachment is authorised to fill. The formula lives only in the
// SQL function soundoff_starts_vs_posts(), the same one behind
// soundoff_compliance_pct_mcdo_ps in snapshot_kpis_for_today():
//   started = distinct (guard, shift) start sound-offs filed each PHT day
//             (trashed rows out), capped per day at that day's posts;
//   posts   = regular + augment, DS + NS, from that day's demand_snapshots row.
//   pct     = 100 * sum(started) / sum(posts). A day with no demand_snapshots
//             row is left out of both sides.
// Pools (hard rule h16): staffing is read per pool, like readSnapshotAtom. The
// function skips a day the detachment is pooled under another one, and a pool
// main counts the starts at all its members against the pool's posts.
// A sub-detachment gets no verdict: is_sub (its latest snapshot in the window is
// pooled under another detachment) returns null.
// Returns null (the card shows "—") when the detachment is a sub, when the site
// is not on sound-off (not a McDonalds / Planet Sports store and no sound-off
// filed in the window), when there are no posts in the window, when the caller
// may not see the detachment, or when the read fails.
//
// Role gate: had no check at all. guard_soundoffs RLS admits any authenticated
// user for a read like this, so a plain guard could pull any detachment's 7-day
// sound-off compliance rate — operational data about sites they have no
// relationship to. Same class of gap as the sibling
// getDetachmentManhourDeltaPeriod in period-delta.ts.
//
// Detachment-scope check: the role gate alone only proves
// "supervisor/admin", not "assigned to THIS detachment". Intersect against
// getAccessibleDetachmentIds() (null = admin, bypasses) per CLAUDE.md
// invariant #8; an out-of-scope detachment returns the same `null` this
// function returns for "no data" — no new shape.
//
// Why the admin client: the formula function stays service_role-only, so no new
// API surface is opened to every signed-in user (an authenticated caller could
// otherwise call it directly). Both gates above run first, and the function
// returns only a percentage for a detachment the caller already passed them for.
// SAs never reach this action: requireSupervisorOrAdmin admits only admins and
// supervisors.
export async function getDetachmentSoundoffCompliance7d(
  detachmentId: string,
): Promise<number | null> {
  const access = await requireSupervisorOrAdmin()
  const supabase = await createClient()

  const allowed = await getAccessibleDetachmentIds(supabase, access.userId, access.isAdmin)
  if (allowed !== null && !allowed.includes(detachmentId)) return null

  // 7 PHT days inclusive of today (the SQL function buckets sound-offs by PHT day).
  const today = getRequestTodayPHT()
  const windowStart = addDaysPHT(today, -6)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any).rpc('soundoff_starts_vs_posts', {
    p_detachment_ids: [detachmentId],
    p_from: windowStart,
    p_to: today,
  })
  if (error) {
    console.error('[soundoff-compliance] 7d read failed', { detachmentId, code: error.code })
    return null
  }

  const row = (data as SoundoffStartsVsPostsRow[] | null)?.[0]
  return soundoffPctFromRow(row)
}

// Batch form of the above for a card that covers many stores (the supervisor sound-off card): ONE
// soundoff_starts_vs_posts call for the whole scope instead of one per store (about 9 ms each; all
// 320 stores in one call took 286 ms). Same gates, same window, same figure per store
// (soundoffPctFromRow). Returns a map detachment id -> pct | null. Ids the caller may not see are
// left out of the read and come back null; a failed read returns null for every id and logs once
// (constant message, count and code only).
export async function getDetachmentsSoundoffCompliance7d(
  detachmentIds: string[],
): Promise<Record<string, number | null>> {
  const access = await requireSupervisorOrAdmin()
  const supabase = await createClient()

  const allowed = await getAccessibleDetachmentIds(supabase, access.userId, access.isAdmin)
  const out: Record<string, number | null> = Object.fromEntries(detachmentIds.map((id) => [id, null]))
  const ids = Object.keys(out).filter((id) => allowed === null || allowed.includes(id))
  if (ids.length === 0) return out

  const today = getRequestTodayPHT()
  const windowStart = addDaysPHT(today, -6)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any).rpc('soundoff_starts_vs_posts', {
    p_detachment_ids: ids,
    p_from: windowStart,
    p_to: today,
  })
  if (error) {
    console.error('[soundoff-compliance] 7d batch read failed', { count: ids.length, code: error.code })
    return out
  }

  for (const row of (data as SoundoffStartsVsPostsRow[] | null) ?? []) {
    if (row.detachment_id && ids.includes(row.detachment_id)) out[row.detachment_id] = soundoffPctFromRow(row)
  }
  return out
}
