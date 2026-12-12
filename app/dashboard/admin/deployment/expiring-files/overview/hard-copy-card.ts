// app/dashboard/admin/deployment/expiring-files/overview/hard-copy-card.ts
//
// Pure, client-safe view-models of the Overview "Hard copies outstanding" card: the per-detachment roll-up of
// doc201_hard_copy_counts_by_detachment, the plain-data rows of the "Overdue promises" and "With supervisors" views, their groupings, sorts, drill
// links and CSV rows. No server imports, so the streamed slot, the server action and the client island share ONE definition. `today` is always a
// parameter (invariant #5).
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { deliveryLine } from '@/lib/doc201/copy-view'
import { staffRoleColumnValue } from '@/lib/doc201/staff-tag'
import { softBadge, type CopyListRow, type CopyStatusRow, type HardCopyCountsRow, type PromiserRole, type SoftState } from '@/lib/doc201/copy-badges'
import { parseSort, type SortDir } from '@/lib/queue-page/sort'
import { RESIGNATION_LETTER_DOC_KEY } from '@/lib/employees/documents-pure'
import { DEFAULT_TABLE_PER_PAGE, TABLE_PER_PAGE_OPTIONS } from '@/lib/ui/table-styles'

const RECORDS = '/dashboard/admin/deployment/expiring-files'

// ------------------------------------------------------------------------------------------------------------ URL params

export const HARD_COPY_VIEWS = ['detachments', 'outstanding', 'overdue', 'supervisors'] as const
export type HardCopyView = (typeof HARD_COPY_VIEWS)[number]
export const HARD_COPY_VIEW_LABELS: Record<HardCopyView, string> = {
  detachments: 'By detachment',
  outstanding: 'Outstanding hard copies',
  overdue: 'Past due date',
  supervisors: 'With supervisors',
}
/** ?copyview= (omitted = detachments). Anything else is the default. */
export const parseHardCopyView = (raw: unknown): HardCopyView =>
  typeof raw === 'string' && (HARD_COPY_VIEWS as readonly string[]).includes(raw) ? (raw as HardCopyView) : 'detachments'

export const HARD_COPY_GROUPS = ['detachment', 'guard', 'promiser'] as const
export type HardCopyGroup = (typeof HARD_COPY_GROUPS)[number]
export const HARD_COPY_GROUP_LABELS: Record<HardCopyGroup, string> = { detachment: 'Detachment', guard: 'Guard', promiser: 'Set by' }
/** The old ?copygroup= of the Past due date view (omitted = detachment). The view is one sortable table now: the group only survives as the starting sort of an old link and as the CSV's grouping. */
export const parseHardCopyGroup = (raw: unknown): HardCopyGroup =>
  typeof raw === 'string' && (HARD_COPY_GROUPS as readonly string[]).includes(raw) ? (raw as HardCopyGroup) : 'detachment'

export const HARD_COPY_SORT_KEYS = ['detachment', 'hard_missing', 'promised', 'overdue', 'with_supervisor'] as const
export type HardCopySortKey = (typeof HARD_COPY_SORT_KEYS)[number]
export type HardCopySort = { key: HardCopySortKey; dir: SortDir }
/** Most outstanding first: the card answers "where is the paper missing". Omitted from the URL. */
export const DEFAULT_HARD_COPY_SORT: HardCopySort = { key: 'hard_missing', dir: 'desc' }
/** ?copysort=key:dir; anything outside the allowlist is the default. */
export function parseHardCopySort(raw: unknown): HardCopySort {
  const s = parseSort(typeof raw === 'string' ? raw : null)
  if (!s || !(HARD_COPY_SORT_KEYS as readonly string[]).includes(s.key)) return DEFAULT_HARD_COPY_SORT
  return { key: s.key as HardCopySortKey, dir: s.dir }
}
export const formatHardCopySort = (s: HardCopySort): string => `${s.key}:${s.dir}`
export const isDefaultHardCopySort = (s: HardCopySort): boolean => s.key === DEFAULT_HARD_COPY_SORT.key && s.dir === DEFAULT_HARD_COPY_SORT.dir
/** Header click: the active column flips, a new one starts at its natural direction (names A-Z, counts largest first). */
export function nextHardCopySort(cur: HardCopySort, key: HardCopySortKey): HardCopySort {
  if (cur.key === key) return { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' }
  return { key, dir: key === 'detachment' ? 'asc' : 'desc' }
}

// ------------------------------------------------------------------------------------------------------------------ paging

/** Client-side paging of the already-loaded rows (every view of the card). `?copypage=` / `?copyper=` are client-only, written shallow. */
export const HARD_COPY_PER_PAGE_OPTIONS = TABLE_PER_PAGE_OPTIONS
export const DEFAULT_HARD_COPY_PER_PAGE = DEFAULT_TABLE_PER_PAGE

/** Untrusted page size (number or numeric string) -> one of the offered sizes; anything else is the default. */
export function parseHardCopyPerPage(raw: unknown): number {
  const n = typeof raw === 'string' ? Number(raw) : raw
  return typeof n === 'number' && HARD_COPY_PER_PAGE_OPTIONS.includes(n) ? n : DEFAULT_HARD_COPY_PER_PAGE
}
/** ?copypage= : a positive integer, else page 1. */
export function parseHardCopyPage(raw: unknown): number {
  const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 ? n : 1
}
/** Last page for `total` items (always >= 1). */
export const hardCopyLastPage = (total: number, perPage: number): number => Math.max(1, Math.ceil(total / perPage))
/** A page past the end (deep link, a shrunken list or a bigger page size) -> the last page. */
export const clampHardCopyPage = (page: number, total: number, perPage: number): number => Math.min(Math.max(1, page), hardCopyLastPage(total, perPage))
/** The rows of one page of an already-ordered list (the page is clamped). Totals and exports stay over the whole list. */
export function pageSlice<T>(items: readonly T[], page: number, perPage: number): T[] {
  const p = clampHardCopyPage(page, items.length, perPage)
  return items.slice((p - 1) * perPage, p * perPage)
}

// ------------------------------------------------------------------------------------------------------ per-detachment card

export type HardCopyDetachmentRow = {
  detachmentId: string
  detachmentName: string
  /** Documents on file (not expired) with no effective hard-copy receipt. */
  hardMissing: number
  promised: number
  /** Open promises past their date. */
  overdue: number
  withSupervisor: number
}

/**
 * Rolls the RPC's detachment x doc key x lane rows up per detachment, CURRENT lane only: those are the documents on file, which is what the
 * All records drill-down (copy=...&window=current) lists, so a card number and the list it links to agree. A pending renewal's paper is listed
 * in the Overdue promises / With supervisors views instead. Detachments with nothing outstanding are dropped; an id with no name keeps the card
 * honest ("(unknown detachment)") instead of vanishing.
 */
export function rollupHardCopyCounts(rows: HardCopyCountsRow[], names: ReadonlyMap<string, string>): HardCopyDetachmentRow[] {
  const by = new Map<string, HardCopyDetachmentRow>()
  for (const r of rows) {
    if (r.lane !== 'current') continue
    if (r.doc_key === RESIGNATION_LETTER_DOC_KEY) continue   // a letter has no expiry: not a paper-copy count of this card (#2607)
    const cur = by.get(r.detachment_id) ?? {
      detachmentId: r.detachment_id, detachmentName: names.get(r.detachment_id) ?? '(unknown detachment)',
      hardMissing: 0, promised: 0, overdue: 0, withSupervisor: 0,
    }
    cur.hardMissing += r.hard_missing
    cur.promised += r.promised
    cur.overdue += r.overdue
    cur.withSupervisor += r.with_supervisor
    by.set(r.detachment_id, cur)
  }
  return [...by.values()].filter((d) => d.hardMissing + d.promised + d.overdue + d.withSupervisor > 0)
}

const FIELD: Record<Exclude<HardCopySortKey, 'detachment'>, keyof HardCopyDetachmentRow> = {
  hard_missing: 'hardMissing', promised: 'promised', overdue: 'overdue', with_supervisor: 'withSupervisor',
}
const collator = new Intl.Collator('en-PH', { sensitivity: 'accent' })

/** Total order of two rows: the chosen column, then name A-Z, then id (stable pages and a stable CSV). Also orders an SA group's aggregate row (its
 *  name is the group label, its id the group key) against flat detachments. */
export function compareHardCopyRows(a: HardCopyDetachmentRow, b: HardCopyDetachmentRow, sort: HardCopySort): number {
  const dir = sort.dir === 'asc' ? 1 : -1
  const c = sort.key === 'detachment'
    ? collator.compare(a.detachmentName, b.detachmentName)
    : (a[FIELD[sort.key]] as number) - (b[FIELD[sort.key]] as number)
  if (c !== 0) return c * dir
  return collator.compare(a.detachmentName, b.detachmentName) || (a.detachmentId < b.detachmentId ? -1 : a.detachmentId > b.detachmentId ? 1 : 0)
}

export function sortHardCopyRows(rows: HardCopyDetachmentRow[], sort: HardCopySort): HardCopyDetachmentRow[] {
  return [...rows].sort((a, b) => compareHardCopyRows(a, b, sort))
}

/** One row standing for an SA group's stores: each count column is the sum. detachmentId is the group key (unique, never a real detachment id:
 *  the row is a display row, its downloads use the children's ids) and the name is the group label. */
export function aggregateHardCopyRows(children: readonly HardCopyDetachmentRow[], info: { key: string; label: string }): HardCopyDetachmentRow {
  const out: HardCopyDetachmentRow = { detachmentId: info.key, detachmentName: info.label, hardMissing: 0, promised: 0, overdue: 0, withSupervisor: 0 }
  for (const c of children) {
    out.hardMissing += c.hardMissing
    out.promised += c.promised
    out.overdue += c.overdue
    out.withSupervisor += c.withSupervisor
  }
  return out
}

// ---------------------------------------------------------------------------------------------- outstanding (the card's drill)

/** The four card columns, as projection filters (doc201_copy_status p_filter; the counts RPC uses the same predicate). */
export const OUTSTANDING_FILTERS = ['hard_missing', 'promised', 'promise_overdue', 'with_supervisor'] as const
export type OutstandingFilter = (typeof OUTSTANDING_FILTERS)[number]
export const OUTSTANDING_FILTER_LABELS: Record<OutstandingFilter, string> = {
  hard_missing: 'Hard copy missing', promised: 'Due date set', promise_overdue: 'Past due date', with_supervisor: 'With supervisor',
}
/** ?copyfilter= of the Outstanding hard copies view (omitted = hard_missing). */
export const parseOutstandingFilter = (raw: unknown): OutstandingFilter =>
  typeof raw === 'string' && (OUTSTANDING_FILTERS as readonly string[]).includes(raw) ? (raw as OutstandingFilter) : 'hard_missing'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** ?copydet= : a detachment id, or null (every detachment). A mangled value shows everything rather than nothing. */
export const parseOutstandingDetachment = (raw: unknown): string | null => (typeof raw === 'string' && UUID.test(raw) ? raw : null)

export const OUTSTANDING_SORT_KEYS = ['guard', 'document', 'detachment', 'soft', 'promise'] as const
export type OutstandingSortKey = (typeof OUTSTANDING_SORT_KEYS)[number]
export type OutstandingSort = { key: OutstandingSortKey; dir: SortDir }
export const DEFAULT_OUTSTANDING_SORT: OutstandingSort = { key: 'promise', dir: 'desc' }
/** ?copyosort=key:dir; anything outside the allowlist is the default. */
export function parseOutstandingSort(raw: unknown): OutstandingSort {
  const s = parseSort(typeof raw === 'string' ? raw : null)
  if (!s || !(OUTSTANDING_SORT_KEYS as readonly string[]).includes(s.key)) return DEFAULT_OUTSTANDING_SORT
  return { key: s.key as OutstandingSortKey, dir: s.dir }
}
export const formatOutstandingSort = (s: OutstandingSort): string => `${s.key}:${s.dir}`
export const isDefaultOutstandingSort = (s: OutstandingSort): boolean => s.key === DEFAULT_OUTSTANDING_SORT.key && s.dir === DEFAULT_OUTSTANDING_SORT.dir
export function nextOutstandingSort(cur: OutstandingSort, key: OutstandingSortKey): OutstandingSort {
  if (cur.key === key) return { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' }
  return { key, dir: key === 'promise' ? 'desc' : 'asc' }
}

/**
 * THE row predicate of the card's numbers, applied to projection rows: a document ON FILE (current lane, active), not expired, of a guard with a
 * detachment. It is the SQL of doc201_hard_copy_counts_by_detachment (lane current, NOT is_expired, detachment_id IS NOT NULL). It does NOT look at
 * the expiry DATE: an undated document (a type that never expires, or a dated type whose record has no expiry) is_expired = false and counts, so
 * it is listed here even though the dated All records list cannot show it.
 */
export const isCardRow = (r: Pick<CopyStatusRow, 'lane' | 'lane_state' | 'is_expired' | 'detachment_id' | 'doc_key'>): boolean =>
  r.lane === 'current' && r.lane_state === 'active' && !r.is_expired && r.detachment_id != null && r.doc_key !== RESIGNATION_LETTER_DOC_KEY

/** One row of the Outstanding hard copies view: a promise-row plus the soft-copy state. */
export type OutstandingRow = PromiseRow & { softState: SoftState; softLabel: string }
export function toOutstandingRow(r: CopyListRow, employeeType: string | null = null): OutstandingRow {
  return { ...toPromiseRow(r, undefined, employeeType), softState: r.soft_state, softLabel: softBadge(r).label }
}

/** The promise cell: who holds the paper, or when it was promised (and how late), or nothing. */
export function outstandingPromiseText(r: Pick<PromiseRow, 'possession' | 'heldBy' | 'heldSince' | 'dueDate' | 'overdueDays'>): string {
  if (r.possession === 'with_supervisor') return `With ${r.heldBy}${r.heldSince ? ` since ${formatShortDatePHT(r.heldSince, { year: true })}` : ''}`
  if (!r.dueDate) return 'No due date'
  const by = `Due ${formatShortDatePHT(r.dueDate, { year: true })}`
  return r.overdueDays > 0 ? `${by} · overdue ${r.overdueDays} day${r.overdueDays === 1 ? '' : 's'}` : by
}

const promiseRank = (r: OutstandingRow) => (r.possession === 'with_supervisor' ? -1 : r.dueDate ? r.overdueDays : -2)
/** In-memory sort of the loaded list; ties fall back to guard A-Z then the row key, so the order is total and stable. */
export function sortOutstanding(rows: OutstandingRow[], sort: OutstandingSort): OutstandingRow[] {
  const dir = sort.dir === 'asc' ? 1 : -1
  const text = (r: OutstandingRow) => sort.key === 'guard' ? r.guardName : sort.key === 'document' ? r.docLabel : sort.key === 'detachment' ? r.detachmentName : r.softLabel
  return [...rows].sort((a, b) => {
    const c = sort.key === 'promise' ? promiseRank(a) - promiseRank(b) : collator.compare(text(a), text(b))
    if (c !== 0) return c * dir
    return collator.compare(a.guardName, b.guardName) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  })
}

export const OUTSTANDING_CSV_COLUMNS = [
  { label: 'Guard', field: 'guard' }, { label: 'Role', field: 'role' }, { label: 'Guard Code', field: 'guard_code' }, { label: 'Detachment', field: 'detachment' },
  { label: 'Document', field: 'document' }, { label: 'Soft copy', field: 'soft' }, { label: 'Due date', field: 'promise' },
] as const
export type OutstandingCsvRow = { guard: string; role: string; guard_code: string; detachment: string; document: string; soft: string; promise: string }
export const outstandingCsvRows = (rows: OutstandingRow[]): OutstandingCsvRow[] => rows.map((r) => ({
  guard: r.guardName, role: staffRoleColumnValue(r.employeeType), guard_code: r.guardCode ?? '', detachment: r.detachmentName, document: r.docLabel, soft: r.softLabel, promise: outstandingPromiseText(r),
}))

/**
 * Where a card number goes: the Outstanding hard copies view of the same section, which reads the SAME projection the numbers come from, so the
 * rows it lists are exactly the number clicked. `detachmentId` null = every detachment.
 */
export const hardCopyDrillHref = (detachmentId: string | null, copy: OutstandingFilter): string =>
  `${RECORDS}?tab=overview&copyview=outstanding&copyfilter=${copy}${detachmentId ? `&copydet=${encodeURIComponent(detachmentId)}` : ''}#hard-copies`
/** Company-wide drill (every detachment). */
export const hardCopyDrillAllHref = (copy: OutstandingFilter): string => hardCopyDrillHref(null, copy)

/** All records, narrowed the same way. The records list only holds DATED documents, so it can show fewer rows than the number it came from. */
export const hardCopyRecordsHref = (detachmentId: string | null, copy: OutstandingFilter): string =>
  `${RECORDS}?tab=records${detachmentId ? `&detachment=${encodeURIComponent(detachmentId)}` : ''}&copy=${copy}&window=current`

export const BRING_ORIGINALS_ALL_HREF = `${RECORDS}/bring-originals/pdf`

export const HARD_COPY_CSV_COLUMNS = [
  { label: 'Detachment', field: 'detachmentName' },
  { label: 'Hard copy missing', field: 'hardMissing' },
  { label: 'Due date set', field: 'promised' },
  { label: 'Past due date', field: 'overdue' },
  { label: 'With supervisor', field: 'withSupervisor' },
] as const

// ---------------------------------------------------------------------------------------------------------- list views

/** The slice of a projection row the Overdue promises / With supervisors views read (plain data; the delivery fields only exist where allowed). */
export type PromiseRow = {
  /** Stable key: guard x document x lane. */
  key: string
  employeeId: string
  guardName: string
  guardCode: string | null
  /** employees.employee_type (the projection has no such column; the loaders attach it) — drives the role tag beside non-guard names. */
  employeeType: string | null
  detachmentId: string | null
  detachmentName: string
  docKey: string
  docLabel: string
  lane: 'current' | 'pending'
  possession: 'with_hr' | 'with_supervisor' | 'with_guard'
  /** Promised-by date (YYYY-MM-DD). */
  dueDate: string | null
  overdueDays: number
  promiserRole: PromiserRole | null
  /** Who promised; '' when unknown. */
  promiserName: string
  /** Who holds the original (possession with_supervisor). */
  heldBy: string
  heldSince: string | null
  promiseId: string | null
  /** HR-only delivery state of the reminder; absent where the viewer may not see it. */
  delivery?: { state: 'pending' | 'sending' | 'sent' | 'failed' | 'suppressed'; sentAt: string | null } | null
}

export function toPromiseRow(r: CopyListRow, delivery?: PromiseRow['delivery'], employeeType: string | null = null): PromiseRow {
  return {
    key: `${r.employee_id}:${r.doc_key}:${r.lane}`,
    employeeId: r.employee_id,
    guardName: r.guard_name ?? '(unknown)',
    guardCode: r.guard_code ?? null,
    employeeType,
    detachmentId: r.detachment_id ?? null,
    detachmentName: r.detachment_name ?? '(no detachment)',
    docKey: r.doc_key,
    docLabel: r.doc_label ?? r.doc_key,
    lane: r.lane,
    possession: r.possession,
    dueDate: r.due_date ?? null,
    overdueDays: r.overdue_days ?? 0,
    promiserRole: r.promiser_role ?? null,
    promiserName: r.promiser_name?.trim() ?? '',
    heldBy: r.collected_by_name?.trim() || 'supervisor',
    heldSince: r.collected_on ?? null,
    promiseId: r.promise_id ?? null,
    ...(delivery === undefined ? {} : { delivery }),
  }
}

const ROLE_WORD: Record<PromiserRole, string> = { guard: 'guard', supervisor: 'supervisor', hr: 'HR' }
/** "Cruz (supervisor)" / "(guard)" / "Unknown promiser". */
export function promiserLabel(r: Pick<PromiseRow, 'promiserName' | 'promiserRole'>): string {
  const role = r.promiserRole ? ROLE_WORD[r.promiserRole] : null
  if (r.promiserName) return role ? `${r.promiserName} (${role})` : r.promiserName
  return role ? `Unnamed ${role}` : 'Unknown'
}

/** HR-facing delivery text for a row ("Reminder sent 6 Nov", "Email failed"); null = nothing to say or the viewer may not see delivery. */
export const rowDeliveryText = (r: PromiseRow): string | null =>
  r.delivery ? deliveryLine({ promise_id: r.promiseId ?? '', state: r.delivery.state, sent_at: r.delivery.sentAt, attempts: 0 }) : null

export type PromiseGroup = {
  /** Group key (detachment id / employee id / promiser label). */
  key: string
  label: string
  count: number
  worstOverdueDays: number
  /** Delivery states across the group's promises, only where the viewer may see them. */
  failed: number
  rows: PromiseRow[]
}

const groupKey = (r: PromiseRow, by: HardCopyGroup): { key: string; label: string } =>
  by === 'detachment' ? { key: r.detachmentId ?? 'none', label: r.detachmentName }
    : by === 'guard' ? { key: r.employeeId, label: r.guardCode ? `${r.guardName} (${r.guardCode})` : r.guardName }
      : { key: promiserLabel(r), label: promiserLabel(r) }

/** Overdue promises grouped by detachment / guard / promiser: biggest group first, then A-Z; rows inside a group worst-overdue first. */
export function groupPromises(rows: PromiseRow[], by: HardCopyGroup): PromiseGroup[] {
  const m = new Map<string, PromiseGroup>()
  for (const r of rows) {
    const { key, label } = groupKey(r, by)
    const g = m.get(key) ?? { key, label, count: 0, worstOverdueDays: 0, failed: 0, rows: [] }
    g.count += 1
    g.worstOverdueDays = Math.max(g.worstOverdueDays, r.overdueDays)
    if (r.delivery?.state === 'failed') g.failed += 1
    g.rows.push(r)
    m.set(key, g)
  }
  const byWorst = (a: PromiseRow, b: PromiseRow) =>
    b.overdueDays - a.overdueDays || collator.compare(a.guardName, b.guardName) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  return [...m.values()]
    .map((g) => ({ ...g, rows: [...g.rows].sort(byWorst) }))
    .sort((a, b) => b.count - a.count || collator.compare(a.label, b.label) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

/** "With supervisors": longest-held first. */
export function sortWithSupervisors(rows: PromiseRow[]): PromiseRow[] {
  return [...rows].sort((a, b) =>
    (a.heldSince ?? '9999') < (b.heldSince ?? '9999') ? -1 : (a.heldSince ?? '9999') > (b.heldSince ?? '9999') ? 1
      : collator.compare(a.guardName, b.guardName) || (a.key < b.key ? -1 : 1))
}

// ------------------------------------------------------------------------------------------ Past due date: one flat sortable table

export const PAST_DUE_SORT_KEYS = ['guard', 'detachment', 'document', 'due', 'overdue', 'promiser', 'delivery'] as const
export type PastDueSortKey = (typeof PAST_DUE_SORT_KEYS)[number]
export type PastDueSort = { key: PastDueSortKey; dir: SortDir }
/** Today's default grouping, as a sort: detachments A-Z. Omitted from the URL. */
export const DEFAULT_PAST_DUE_SORT: PastDueSort = { key: 'detachment', dir: 'asc' }
export const isDefaultPastDueSort = (s: PastDueSort): boolean => s.key === DEFAULT_PAST_DUE_SORT.key && s.dir === DEFAULT_PAST_DUE_SORT.dir
/** ?copypsort=key:dir; without a valid one, an old ?copygroup=guard|promiser link starts sorted by that column (so a bookmark keeps its meaning), else detachment A-Z. */
export function parsePastDueSort(raw: unknown, legacyGroup: unknown): PastDueSort {
  const s = parseSort(typeof raw === 'string' ? raw : null)
  if (s && (PAST_DUE_SORT_KEYS as readonly string[]).includes(s.key)) return { key: s.key as PastDueSortKey, dir: s.dir }
  const g = parseHardCopyGroup(legacyGroup)
  return g === 'detachment' ? DEFAULT_PAST_DUE_SORT : { key: g, dir: 'asc' }
}
/** Header click: the active column flips, a new one starts at its natural direction (days overdue largest first, the rest A-Z / oldest first). */
export function nextPastDueSort(cur: PastDueSort, key: PastDueSortKey): PastDueSort {
  if (cur.key === key) return { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' }
  return { key, dir: key === 'overdue' ? 'desc' : 'asc' }
}
/** The grouping the CSV export (and its file name) keeps: guard -> guard, set by -> promiser, anything else -> detachment. */
export const pastDueExportGroup = (s: PastDueSort): HardCopyGroup => (s.key === 'guard' ? 'guard' : s.key === 'promiser' ? 'promiser' : 'detachment')

const byKey = (a: PromiseRow, b: PromiseRow) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
/** Past due rows in the chosen order; ties fall back to guard A-Z then the row key, so pages are stable. */
export function sortPastDueRows(rows: PromiseRow[], sort: PastDueSort): PromiseRow[] {
  const dir = sort.dir === 'asc' ? 1 : -1
  const primary = (a: PromiseRow, b: PromiseRow): number => {
    switch (sort.key) {
      case 'guard': return collator.compare(a.guardName, b.guardName)
      case 'detachment': return collator.compare(a.detachmentName, b.detachmentName)
      case 'document': return collator.compare(a.docLabel, b.docLabel)
      case 'due': return (a.dueDate ?? '9999') < (b.dueDate ?? '9999') ? -1 : (a.dueDate ?? '9999') > (b.dueDate ?? '9999') ? 1 : 0
      case 'overdue': return a.overdueDays - b.overdueDays
      case 'promiser': return collator.compare(promiserLabel(a), promiserLabel(b))
      case 'delivery': return collator.compare(rowDeliveryText(a) ?? '', rowDeliveryText(b) ?? '')
    }
  }
  return [...rows].sort((a, b) => {
    const c = primary(a, b)
    return c !== 0 ? c * dir : collator.compare(a.guardName, b.guardName) || byKey(a, b)
  })
}

// --------------------------------------------------------------------------------------------- With supervisors: user sort

export const SUPERVISOR_SORT_KEYS = ['guard', 'detachment', 'document', 'with', 'since', 'due'] as const
export type SupervisorSortKey = (typeof SUPERVISOR_SORT_KEYS)[number]
export type SupervisorSort = { key: SupervisorSortKey; dir: SortDir }
/** Longest-held first, as the view always listed it. */
export const DEFAULT_SUPERVISOR_SORT: SupervisorSort = { key: 'since', dir: 'asc' }
export function nextSupervisorSort(cur: SupervisorSort, key: SupervisorSortKey): SupervisorSort {
  if (cur.key === key) return { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' }
  return { key, dir: 'asc' }
}
export function sortSupervisorRows(rows: PromiseRow[], sort: SupervisorSort): PromiseRow[] {
  const dir = sort.dir === 'asc' ? 1 : -1
  const date = (d: string | null) => d ?? '9999'
  const primary = (a: PromiseRow, b: PromiseRow): number => {
    switch (sort.key) {
      case 'guard': return collator.compare(a.guardName, b.guardName)
      case 'detachment': return collator.compare(a.detachmentName, b.detachmentName)
      case 'document': return collator.compare(a.docLabel, b.docLabel)
      case 'with': return collator.compare(a.heldBy, b.heldBy)
      case 'since': return date(a.heldSince) < date(b.heldSince) ? -1 : date(a.heldSince) > date(b.heldSince) ? 1 : 0
      case 'due': return date(a.dueDate) < date(b.dueDate) ? -1 : date(a.dueDate) > date(b.dueDate) ? 1 : 0
    }
  }
  return [...rows].sort((a, b) => {
    const c = primary(a, b)
    return c !== 0 ? c * dir : collator.compare(a.guardName, b.guardName) || byKey(a, b)
  })
}

export type PromiseCsvRow = {
  group: string; guard: string; role: string; guard_code: string; detachment: string; document: string; lane: string
  promised_by: string; overdue_days: number | ''; promiser: string; held_by: string; since: string; reminder: string
}

/** CSV rows of a list view, in the order given (callers pass screen order); `group` only fills the group-label column per row, it never reorders. */
export function promiseCsvRows(rows: PromiseRow[], opts: { group?: HardCopyGroup; showDelivery: boolean }): PromiseCsvRow[] {
  return rows.map((r) => ({
    group: opts.group ? groupKey(r, opts.group).label : '',
    guard: r.guardName,
    role: staffRoleColumnValue(r.employeeType),
    guard_code: r.guardCode ?? '',
    detachment: r.detachmentName,
    document: r.docLabel,
    lane: r.lane === 'pending' ? 'Pending renewal' : 'On file',
    promised_by: r.dueDate ? formatShortDatePHT(r.dueDate, { year: true }) : '',
    overdue_days: r.possession === 'with_supervisor' && r.overdueDays === 0 ? '' : r.overdueDays,
    promiser: promiserLabel(r) === 'Unknown' ? '' : promiserLabel(r),
    held_by: r.possession === 'with_supervisor' ? r.heldBy : '',
    since: r.heldSince ? formatShortDatePHT(r.heldSince, { year: true }) : '',
    reminder: opts.showDelivery ? rowDeliveryText(r) ?? '' : '',
  }))
}
