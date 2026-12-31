// lib/shift-audit/shift-change-feed.ts — pure helpers for the fleet-wide
// "Shift-time changes" review page (/dashboard/admin/clients/detachments/
// shift-changes). SAs save duty-shift times directly (sa_save_duty_shift); the
// detachment_shift_audit trigger records each change, and this page is the
// admin's after-the-fact review of them. No I/O and no clock reads here — the
// page passes `today` in (invariant #5).
import { addDaysPHT } from '@/lib/datetime/pht'
import { isAdminRole } from '@/lib/roles'
import { UUID_RE } from '@/lib/uuid'

export const SHIFT_FIELDS = ['duty_ds_start', 'duty_ds_end', 'duty_ns_start', 'duty_ns_end'] as const

export const SHIFT_FIELD_LABELS: Record<string, string> = {
  duty_ds_start: 'Day shift start',
  duty_ds_end: 'Day shift end',
  duty_ns_start: 'Night shift start',
  duty_ns_end: 'Night shift end',
}

/** Rows per page on the review page. */
export const SHIFT_FEED_PAGE_SIZE = 50
/** The newest N audit rows in the date range that one render will scan. */
export const SHIFT_FEED_SCAN_CAP = 5000
export const SHIFT_FEED_DEFAULT_DAYS = 30

// ── time + field diff formatting ────────────────────────────────────────────

/** "HH:MM:SS" → "HH:MM"; empty → "—". Same display as DetachmentShiftAuditTimeline. */
export function fmtShiftTime(v: string | null | undefined): string {
  if (!v) return '—'
  return v.length >= 5 ? v.slice(0, 5) : v
}

export type AuditRowLike = {
  changed_fields: string[] | null
  old_row: Record<string, string | null> | null
  new_row: Record<string, string | null> | null
}

export type FieldChange = { field: string; label: string; from: string; to: string }

/** Per-field old → new for one audit row, in canonical field order (DS start/end,
 *  NS start/end; any unknown field last). `changed_fields` is nullable in the
 *  table, so when it is empty the diff is recomputed from old_row / new_row. */
export function diffShiftFields(row: AuditRowLike): FieldChange[] {
  let fields = (row.changed_fields ?? []).filter(Boolean)
  if (fields.length === 0) {
    fields = SHIFT_FIELDS.filter((f) => (row.old_row?.[f] ?? null) !== (row.new_row?.[f] ?? null))
  }
  const rank = (f: string) => {
    const i = (SHIFT_FIELDS as readonly string[]).indexOf(f)
    return i === -1 ? SHIFT_FIELDS.length : i
  }
  return [...new Set(fields)]
    .sort((a, b) => rank(a) - rank(b))
    .map((f) => ({
      field: f,
      label: SHIFT_FIELD_LABELS[f] ?? f,
      from: fmtShiftTime(row.old_row?.[f]),
      to: fmtShiftTime(row.new_row?.[f]),
    }))
}

// ── who changed it ──────────────────────────────────────────────────────────

export type ChangerKind = 'admin' | 'sa' | 'system' | 'unknown'
export type ChangerFilter = 'sa' | 'admin' | 'any'

/** Classify a changer. `profileRoles === undefined` means no profile row was
 *  found for the uid (deleted account); `null changedBy` is a DB/service-role
 *  write with no session. "SA" here means "a signed-in non-admin". */
export function classifyChanger(
  changedBy: string | null,
  profileRoles: readonly string[] | null | undefined,
): ChangerKind {
  if (!changedBy) return 'system'
  if (profileRoles === undefined) return 'unknown'
  return isAdminRole(profileRoles) ? 'admin' : 'sa'
}

export const CHANGER_KIND_LABELS: Record<ChangerKind, string> = {
  admin: 'Admin',
  sa: 'SA',
  system: 'System',
  unknown: 'Unknown account',
}

/** Filter semantics: `sa` = the changer is NOT an admin (so system and
 *  deleted-account writes stay visible); `admin` = admin tier only. */
export function changerKindMatches(kind: ChangerKind, filter: ChangerFilter): boolean {
  if (filter === 'any') return true
  if (filter === 'admin') return kind === 'admin'
  return kind !== 'admin'
}

/** Display name: employee record (linked via user_id / linked_user_ids), then
 *  profile name, then email, then "Unknown". */
export function resolveChangerName(src: {
  employeeName?: string | null
  profileName?: string | null
  email?: string | null
}): string {
  for (const v of [src.employeeName, src.profileName, src.email]) {
    const t = v?.trim()
    if (t) return t
  }
  return 'Unknown'
}

export type ReviewFilter = 'needs' | 'reviewed' | 'all'
export const REVIEW_FILTER_LABELS: Record<ReviewFilter, string> = {
  needs: 'Needs review',
  reviewed: 'Reviewed',
  all: 'All',
}

/** A change needs a human look only when a signed-in non-admin (or a deleted account) made it; admin and
 *  service-role (system) changes never do. */
export function needsReviewKind(kind: ChangerKind): boolean {
  return kind === 'sa' || kind === 'unknown'
}

/** A review ledger row. `reviewedBy` is null when the reviewer's account was later deleted
 *  (ON DELETE SET NULL): the change is still reviewed, only the name is gone. */
export type ShiftReview = { reviewedAt: string; reviewedBy: string | null; reviewerName: string }

/** Shown for a review whose reviewer account no longer exists. */
export const FORMER_REVIEWER_NAME = 'a former user'

// ── filters (URL params the server reads) ───────────────────────────────────

export type ShiftFeedFilters = {
  /** PHT dates, inclusive. */
  from: string
  to: string
  /** clients.id, or null for all clients. */
  client: string | null
  by: ChangerFilter
  review: ReviewFilter
  q: string
  page: number
}

type RawParams = Record<string, string | string[] | undefined>

const first = (v: string | string[] | undefined): string => (Array.isArray(v) ? (v[0] ?? '') : (v ?? ''))
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** A real calendar date in YYYY-MM-DD (rejects 2026-02-31, 2026-13-01, 2026-10-00). */
function validDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false
  const d = new Date(`${s}T12:00:00Z`)
  // An impossible month/day is an Invalid Date, and toISOString() on it throws.
  if (!Number.isFinite(d.getTime())) return false
  return d.toISOString().slice(0, 10) === s
}

/** Parse + sanitise the URL params. Defaults: last 30 PHT days ending `today`,
 *  all clients, changer = SA (non-admin), review = needs, no search, page 1. A reversed range
 *  is swapped rather than silently returning nothing. */
export function parseShiftFeedFilters(params: RawParams, today: string): ShiftFeedFilters {
  let from = first(params.from)
  let to = first(params.to)
  if (!validDate(to)) to = today
  if (!validDate(from)) from = addDaysPHT(to, -SHIFT_FEED_DEFAULT_DAYS)
  if (from > to) [from, to] = [to, from]

  const clientRaw = first(params.client)
  const byRaw = first(params.by)
  const reviewRaw = first(params.review)
  const pageRaw = parseInt(first(params.page), 10)

  return {
    from,
    to,
    client: UUID_RE.test(clientRaw) ? clientRaw : null,
    by: byRaw === 'admin' || byRaw === 'any' ? byRaw : 'sa',
    review: reviewRaw === 'reviewed' || reviewRaw === 'all' ? reviewRaw : 'needs',
    q: first(params.q).trim().slice(0, 80),
    page: Number.isFinite(pageRaw) && pageRaw >= 1 ? pageRaw : 1,
  }
}

/** Query string for a pager / reset link — every filter spelled out so a shared
 *  URL reproduces the view. */
export function shiftFeedQuery(f: ShiftFeedFilters, page: number = f.page): string {
  const p = new URLSearchParams({ from: f.from, to: f.to, by: f.by, review: f.review })
  if (f.client) p.set('client', f.client)
  if (f.q) p.set('q', f.q)
  if (page > 1) p.set('page', String(page))
  return p.toString()
}

// ── row assembly ────────────────────────────────────────────────────────────

export type AuditRow = AuditRowLike & {
  id: string
  detachment_id: string
  changed_by: string | null
  changed_at: string
}

export type DetachmentInfo = {
  id: string
  name: string
  /** The human detachment code (detachments.detachment_id). */
  code: string | null
  clientId: string | null
  clientName: string | null
}

export type ChangerInfo = { name: string; kind: ChangerKind }

export type ShiftChangeRow = {
  id: string
  changedAt: string
  detachmentId: string
  detachmentName: string
  detachmentCode: string | null
  detachmentFound: boolean
  clientName: string | null
  changer: ChangerInfo
  /** The change was made by someone whose changes get reviewed (SA / unknown account). */
  reviewable: boolean
  review: ShiftReview | null
  changes: FieldChange[]
  /** The four shift times as they stood after this change (the audit row's new_row). */
  newTimes: Record<string, string | null>
}

export function rowNeedsReview(r: Pick<ShiftChangeRow, 'reviewable' | 'review'>): boolean {
  return r.reviewable && !r.review
}

/** Join audit rows to detachments + changers and apply the client / changer /
 *  text filters. Input order (newest first) is preserved. A row whose
 *  detachment no longer exists survives only when no client / text filter is set. */
export function buildShiftChangeRows(args: {
  audit: AuditRow[]
  detachments: ReadonlyMap<string, DetachmentInfo>
  changers: ReadonlyMap<string, ChangerInfo>
  reviews?: ReadonlyMap<string, ShiftReview>
  /** `review` omitted = 'all', so older callers keep their behaviour. */
  filters: Pick<ShiftFeedFilters, 'client' | 'by' | 'q'> & { review?: ReviewFilter }
}): ShiftChangeRow[] {
  const { audit, detachments, changers, filters } = args
  const reviews = args.reviews ?? new Map<string, ShiftReview>()
  const mode: ReviewFilter = filters.review ?? 'all'
  const q = filters.q.trim().toLowerCase()
  const out: ShiftChangeRow[] = []
  for (const r of audit) {
    const det = detachments.get(r.detachment_id)
    if (filters.client && det?.clientId !== filters.client) continue
    if (q && !(det && `${det.name} ${det.code ?? ''}`.toLowerCase().includes(q))) continue

    const changer: ChangerInfo = r.changed_by
      ? (changers.get(r.changed_by) ?? { name: 'Unknown', kind: 'unknown' })
      : { name: 'System', kind: 'system' }
    if (!changerKindMatches(changer.kind, filters.by)) continue

    const review = reviews.get(r.id) ?? null
    const reviewable = needsReviewKind(changer.kind)
    if (mode === 'needs' && !(reviewable && !review)) continue
    if (mode === 'reviewed' && !review) continue

    out.push({
      id: r.id,
      changedAt: r.changed_at,
      detachmentId: r.detachment_id,
      detachmentName: det?.name ?? 'Deleted detachment',
      detachmentCode: det?.code ?? null,
      detachmentFound: !!det,
      clientName: det?.clientName ?? null,
      changer,
      reviewable,
      review,
      changes: diffShiftFields(r),
      newTimes: r.new_row ?? {},
    })
  }
  return out
}

export type FeedPage<T> = { rows: T[]; page: number; totalPages: number; total: number }

/** Slice one page; an out-of-range page is clamped to the last page. */
export function paginateFeed<T>(rows: T[], page: number, size: number = SHIFT_FEED_PAGE_SIZE): FeedPage<T> {
  const total = rows.length
  const totalPages = Math.max(1, Math.ceil(total / size))
  const p = Math.min(Math.max(1, page), totalPages)
  return { rows: rows.slice((p - 1) * size, p * size), page: p, totalPages, total }
}
