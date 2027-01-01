import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { employeeNamesByLogin } from '@/lib/employees/login-employee-names'
import { profileName } from '@/lib/profiles/profile-names'
import {
  FORMER_REVIEWER_NAME,
  SHIFT_FEED_SCAN_CAP,
  buildShiftChangeRows,
  classifyChanger,
  parseShiftFeedFilters,
  resolveChangerName,
  rowNeedsReview,
  type AuditRow,
  type ChangerInfo,
  type DetachmentInfo,
  type ShiftChangeRow,
  type ShiftFeedFilters,
  type ShiftReview,
} from '@/lib/shift-audit/shift-change-feed'

// Server-only reader for the fleet-wide shift-time review page. Runs on the
// caller's session client: detachment_shift_audit RLS is admin_select, so a
// non-admin gets zero rows rather than anything leaked.
//
// detachment_shift_audit has no FK to detachments (nor to profiles), so there
// is no embedded join to filter on. The client / text / changer-kind filters
// therefore run in memory over the newest SHIFT_FEED_SCAN_CAP audit rows in the
// date range (changes are rare; the date range does the heavy narrowing in SQL),
// and the page says so when that cap is reached instead of truncating silently.

type SupabaseLike = { from: (table: string) => unknown }

export type ClientOption = { id: string; name: string }

export type ShiftChangeFeed = {
  rows: ShiftChangeRow[]
  clients: ClientOption[]
  /** The date range held more than SHIFT_FEED_SCAN_CAP changes; only the newest were scanned. */
  truncated: boolean
  scanned: number
  /** Changes needing review in the loaded date range after the client / search filters (ignores the
   *  Changed-by and Review filters - it is a count of work left). */
  needsReviewCount: number
}

type DetachmentRow = {
  id: string
  name: string | null
  detachment_id: string | null
  client_id: string | null
  clients: { id: string; name: string | null } | null
}
type ReviewRow = { audit_id: string; reviewed_by: string | null; reviewed_at: string }
type ProfileRow = { id: string; full_name: string | null; first_name: string | null; last_name: string | null; roles: string[] | null }

export async function loadShiftChangeFeed(supabase: SupabaseLike, filters: ShiftFeedFilters): Promise<ShiftChangeFeed> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = supabase as any
  const { gteUtc } = phtDayBoundsUtc(filters.from)
  const { lteUtc } = phtDayBoundsUtc(filters.to)

  const [detRows, auditPlusOne, reviewRows] = await Promise.all([
    fetchAllRows<DetachmentRow>(() =>
      db.from('detachments').select('id, name, detachment_id, client_id, clients(id, name)'),
    ),
    // changed_at desc, then fetchAllRows appends id asc → a unique total order.
    fetchAllRows<AuditRow>(
      () =>
        db
          .from('detachment_shift_audit')
          .select('id, detachment_id, changed_by, changed_at, changed_fields, old_row, new_row')
          .gte('changed_at', gteUtc)
          .lte('changed_at', lteUtc)
          .order('changed_at', { ascending: false }),
      1000,
      { maxRows: SHIFT_FEED_SCAN_CAP + 1 },
    ),
    // A review can only be newer than its change, so `reviewed_at >= range start` is a safe superset. The table has
    // no `id`; its PK (audit_id) is the unique tiebreak.
    fetchAllRows<ReviewRow>(
      () => db.from('detachment_shift_audit_reviews').select('audit_id, reviewed_by, reviewed_at').gte('reviewed_at', gteUtc),
      1000,
      { tiebreak: 'audit_id' },
    ),
  ])
  const truncated = auditPlusOne.length > SHIFT_FEED_SCAN_CAP
  const audit = truncated ? auditPlusOne.slice(0, SHIFT_FEED_SCAN_CAP) : auditPlusOne

  const detachments = new Map<string, DetachmentInfo>()
  const clientMap = new Map<string, string>()
  for (const d of detRows) {
    const clientName = d.clients?.name ?? null
    detachments.set(d.id, {
      id: d.id,
      name: d.name ?? 'Unnamed detachment',
      code: d.detachment_id,
      clientId: d.client_id,
      clientName,
    })
    if (d.client_id && clientName) clientMap.set(d.client_id, clientName)
  }

  const changerIds = [...new Set(audit.map((r) => r.changed_by).filter((v): v is string => !!v))]
  const auditIds = new Set(audit.map((r) => r.id))
  const scopedReviews = reviewRows.filter((r) => auditIds.has(r.audit_id))
  // Reviewers need names too, through the same alias-aware lookup as changers.
  const loginIds = [
    ...new Set([...changerIds, ...scopedReviews.map((r) => r.reviewed_by).filter((v): v is string => !!v)]),
  ]
  const [profiles, employeeNameByUid] = await Promise.all([
    selectAllInChunks<ProfileRow>(loginIds, (chunk) =>
      // profile-roles-ok: the shift-change authors' rows (many users) classify who changed a row; not a gate on the caller (kept on purpose, #2230)
      db.from('profiles').select('id, full_name, first_name, last_name, roles').in('id', chunk),
    ),
    employeeNamesByLogin(db, loginIds),
  ])
  const profileById = new Map(profiles.map((p) => [p.id, p]))

  const nameOf = (uid: string) => {
    const p = profileById.get(uid)
    return resolveChangerName({ employeeName: employeeNameByUid.get(uid), profileName: profileName(p) })
  }
  const changers = new Map<string, ChangerInfo>()
  for (const uid of changerIds) {
    const p = profileById.get(uid)
    changers.set(uid, { kind: classifyChanger(uid, p ? (p.roles ?? []) : undefined), name: nameOf(uid) })
  }
  // reviewed_by is ON DELETE SET NULL: a null reviewer is still a REVIEW (reviewed = true), only the name is gone.
  const reviews = new Map<string, ShiftReview>()
  for (const r of scopedReviews) {
    reviews.set(r.audit_id, {
      reviewedAt: r.reviewed_at,
      reviewedBy: r.reviewed_by,
      reviewerName: r.reviewed_by ? nameOf(r.reviewed_by) : FORMER_REVIEWER_NAME,
    })
  }

  // "N need review" ignores the Changed-by and Review filters (it is a count of work left) but honours the date
  // range, client and search, so the default view's number equals the page's row count.
  const scoped = buildShiftChangeRows({
    audit,
    detachments,
    changers,
    reviews,
    filters: { client: filters.client, q: filters.q, by: 'any', review: 'all' },
  })
  const needsReviewCount = scoped.filter(rowNeedsReview).length
  const rows = buildShiftChangeRows({ audit, detachments, changers, reviews, filters })
  const clients = [...clientMap].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
  return { rows, clients, truncated, scanned: audit.length, needsReviewCount }
}
