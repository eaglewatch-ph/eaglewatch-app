// Lean count of shift-time changes that still need an admin's review (default 30-day window, everyone): the
// Shift-Time Changes sidebar pill and the admin-home "to review" card. The sidebar badge runs on EVERY admin layout
// render, so this reads ids only (no old_row/new_row JSON, no detachments/clients embed, no employee names) where the
// page loader (shift-changes/load-shift-changes.ts) reads everything. The RULE is the same shared pure code
// (parseShiftFeedFilters window, SHIFT_FEED_SCAN_CAP, classifyChanger, needsReviewKind), and a parity test pins the
// count to the page's own row count, so the page, the card and the pill cannot drift. Throws on any read error.
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import {
  SHIFT_FEED_SCAN_CAP,
  classifyChanger,
  needsReviewKind,
  parseShiftFeedFilters,
} from '@/lib/shift-audit/shift-change-feed'

type SupabaseLike = { from: (table: string) => unknown }

/** The slice of the PostgREST builder this file chains. The page loader and the other counters take the client
 *  untyped the same way; this keeps the dynamic table access without an `any` (and without a lint suppression). */
type Q = {
  select: (cols: string) => Q
  gte: (col: string, v: string) => Q
  lte: (col: string, v: string) => Q
  in: (col: string, v: string[]) => Q
  order: (col: string, o: { ascending: boolean }) => Q
}
type Db = { from: (table: string) => Q }

export type ShiftChangesNeedingReview = {
  count: number
  /** The window held more than SHIFT_FEED_SCAN_CAP changes and only the newest were scanned, so `count` is a LOWER
   *  BOUND ("at least"), exactly like the page's "N+ need review". */
  truncated: boolean
}

export async function countShiftChangesNeedingReview(
  supabase: SupabaseLike,
  today: string,
): Promise<ShiftChangesNeedingReview> {
  const db = supabase as Db
  const f = parseShiftFeedFilters({}, today)
  const { gteUtc } = phtDayBoundsUtc(f.from)
  const { lteUtc } = phtDayBoundsUtc(f.to)

  const [auditPlusOne, reviews] = await Promise.all([
    // changed_at desc, then fetchAllRows appends id asc -> a unique total order. One extra row detects the cap.
    fetchAllRows<{ id: string; changed_by: string | null }>(
      () =>
        db
          .from('detachment_shift_audit')
          .select('id, changed_by')
          .gte('changed_at', gteUtc)
          .lte('changed_at', lteUtc)
          .order('changed_at', { ascending: false }),
      1000,
      { maxRows: SHIFT_FEED_SCAN_CAP + 1 },
    ),
    // A review can only be newer than its change, so reviewed_at >= window start is a safe superset. No id column: PK tiebreak.
    fetchAllRows<{ audit_id: string }>(
      () => db.from('detachment_shift_audit_reviews').select('audit_id').gte('reviewed_at', gteUtc),
      1000,
      { tiebreak: 'audit_id' },
    ),
  ])
  const truncated = auditPlusOne.length > SHIFT_FEED_SCAN_CAP
  const audit = truncated ? auditPlusOne.slice(0, SHIFT_FEED_SCAN_CAP) : auditPlusOne
  if (audit.length === 0) return { count: 0, truncated }

  // Only reviews of scanned audit rows matter: a review row for a change outside the scanned set is looked up by
  // audit id, so it can never reduce the count.
  const reviewed = new Set(reviews.map((r) => r.audit_id))
  const changerIds = [...new Set(audit.map((r) => r.changed_by).filter((v): v is string => !!v))]
  const profiles = await selectAllInChunks<{ id: string; roles: string[] | null }>(changerIds, (chunk) =>
    // profile-roles-ok: the changers' stored roles classify historical audit rows; not a gate on the caller (kept on purpose, #2230)
    db.from('profiles').select('id, roles').in('id', chunk),
  )
  const rolesById = new Map(profiles.map((p) => [p.id, p.roles ?? []]))

  let count = 0
  for (const r of audit) {
    if (reviewed.has(r.id)) continue
    // profile row missing => undefined => 'unknown' (needs review); null changed_by => 'system' (never).
    if (needsReviewKind(classifyChanger(r.changed_by, r.changed_by ? rolesById.get(r.changed_by) : undefined))) count++
  }
  return { count, truncated }
}
