// Renewals-tab loaders. Both lists paginate AND sort server-side (the pending queue used to be a client pager over a
// `.limit(500)` that hid the 501st row), and both take the same document / detachment / SA-group filters. Both read `v_doc201_renewal_submissions` (migration
// 20260824120000) rather than the base table + embeds — PostgREST cannot
// order parent rows by an embedded to-one column (`.order(col,
// { referencedTable })` reorders the embed and is a silent no-op on the
// parent), so the flat view is what makes every visible column on the
// history table plainly sortable. See records-query.ts for the sibling "All
// records" tab, which solved the identical problem the same way.
import 'server-only'
import { resolveUserNames } from '@/lib/employees/user-names'
import { isSelfSubmittedBy, renewalDateWarning, isStaleClaim, staleClaimCutoffIso, type RenewalDateWarning } from '@/lib/doc201/renewal'
import { phtDateOf } from '@/lib/datetime/pht'
import type { SortState } from '@/lib/queue-page/sort'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { createAdminClient } from '@/lib/supabase/admin'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { addressSnapshot } from '@/lib/doc201/renewal-address-server'
import { isAddressDocType } from '@/lib/doc201/renewal-address'
import type { RenewalDocFilter } from './filter-resolve'
import { readAddressRows, readApprovalLabels, loadWaitingAddressIds, waitingAmong } from './address-shared'

export type RenewalQueueRow = {
  id: string
  guardName: string
  guardCode: string | null
  employeeId: string
  detachmentName: string | null
  docLabel: string
  docKey: string
  oldExpiry: string | null
  proposedExpiry: string
  /**
   * The date actually WRITTEN on approval, which differs from
   * `proposedExpiry` whenever the admin corrected it in the review panel.
   * Null while pending, and on rejected / confirmed-by-import rows.
   *
   * The history table must render THIS for a decided row — showing
   * `proposedExpiry` there reports the date the submitter typed, not the one
   * on the record, which is exactly backwards for an audit surface.
   */
  approvedExpiry: string | null
  /** Date printed on the document as its issue date, when the submitter
   *  entered one instead of a printed expiry. Null on every submission filed
   *  before the two-date form shipped, and on any document that prints its
   *  own "VALID UNTIL". */
  issueDate: string | null
  documentNumber: string | null
  filePath: string
  fileName: string | null
  mimeType: string | null
  submittedAt: string
  submittedByName: string | null
  /** A STUCK claim (approved, claim_id set, older than STALE_CLAIM_MINUTES: nothing was applied) reads as 'pending' here: approve and reject
   *  take it over (takeOverStaleClaim), so the waiting list treats it as one more waiting row and `stuckClaim` is what marks it. */
  status: string
  /** See `status`: the row is a stale claim, shown in the waiting list with a "Stuck" badge. */
  stuckClaim: boolean
  rejectedReason: string | null
  decidedAt: string | null
  /** The admin who approved / rejected it. `decided_by` has always been
   *  written by the approve / reject actions; this surfaces it so the queue
   *  answers "who signed off on this renewal" without an audit-log dig. */
  decidedByName: string | null
  /** True when the submitter is the subject guard themself (guard
   *  self-service) — matched against user_id OR linked_user_ids, never
   *  submitted_by equality alone (multi-login guards). */
  selfSubmitted: boolean
  /**
   * The same soft sanity check the submit dialog runs, replayed for the
   * reviewer — computed here (server-side) so a plain object crosses to the
   * client and no date arithmetic happens during hydration.
   *
   * ⚠️ Anchored at the SUBMISSION date, not today. `very_soon` asks "was this
   * a plausible date when it was filed", which is a fixed fact about the
   * submission; re-anchoring it to today would make a perfectly sensible
   * renewal look worse the longer the queue ignored it — and as of the
   * 2026-08-18 audit the median pending submission had already waited a week,
   * so that is the normal case, not an edge one. (`not_later` compares the two
   * dates only and is time-independent either way.)
   */
  dateWarning: RenewalDateWarning | null
  /**
   * The proposed expiry has ALREADY passed by the time of review — a separate,
   * today-anchored fact from `dateWarning`. Approving one of these writes a
   * record that is expired the moment it lands, so the guard stays on every
   * chase surface and the queue slot was spent for nothing.
   */
  lapsedBeforeReview: boolean
  /** Hard-copy promise made WITH this submission (YYYY-MM-DD), or null (view columns appended by 20261109150000 section 6). */
  hardCopyPromisedBy: string | null
  /** 'will_submit' | 'collected' | null */
  hardCopyPromiseKind: string | null
  hardCopyCollectedOn: string | null
  /** 'guard' | 'supervisor' | 'hr' | null */
  hardCopyPromiserRole: string | null
  /**
   * The address check's LABELS only (never an address): `null` = the submission carries no address answer (a legacy row, or a document that is
   * not an address document). `unavailable` = the address read failed (approve actions refuse, so the row says so). The address text comes only
   * from loadRenewalAddressDetail, behind its own gate, for the one row being reviewed.
   */
  address: RenewalAddressLabels | null
  /**
   * The approver's OWN address check of this approval (F5), labels only: who is `decidedByName`, when, whether a correction they typed is still waiting for
   * the Decide step and what became of it. `null` = none (a non-address document, a legacy approval, an abandoned or provisional row: the database
   * returns OWNED rows only).
   */
  approverCheck: RenewalApproverCheck | null
  /**
   * Opaque stamp (sha256 hex, no address text) of the guard's address on file as this page was loaded: set only for a pending address document. Bulk
   * approve sends it back so a checked tick is refused when HR edited the address after the reviewer's page loaded. `null` = none (or the read failed).
   */
  addressStamp: string | null
  /**
   * The submission's row revision (`doc201_renewal_submissions.rev`) as this page was loaded, set on the WAITING lists only. Approve sends it back
   * (`expectedRev`) so a renewal that was rejected and reopened, or otherwise changed, after the reviewer opened it is refused instead of approved.
   * `null` = not read (a decided row, or the read failed: the approval then binds to the revision it loads itself, as before).
   */
  rev: number | null
}

export type RenewalApproverCheck = {
  kind: 'matches' | 'corrected'
  checkedAt: string
  /** A correction the approver typed that CAN be decided now (doc201_renewal_address_waiting). */
  waiting: boolean
  decision: 'applied' | 'kept_old' | null
}

export type RenewalAddressLabels = {
  check: 'same' | 'different' | 'unavailable'
  decision: 'applied' | 'kept_old' | null
  /** A different address no one has decided yet that CAN be decided now (doc201_renewal_address_waiting). */
  waiting: boolean
  /** The guard's address on file differs from the one the uploader answered against (pending and waiting rows only). */
  changedSinceUpload: boolean
}

/** Sortable column id → view column, used by the pending and the decided server sorts. */
export const RENEWAL_SORT_COLUMNS = {
  guard: 'employee_name',
  detachment: 'detachment_name',
  document: 'document_label',
  oldExpiry: 'old_expiry',
  // The date the History table SHOWS (approved_expiry, else proposed_expiry): a corrected renewal must sort by the recorded date (#3320).
  expiry: 'recorded_expiry',
  submitted: 'submitted_at',
  outcome: 'status',
  decided: 'decided_at',
} as const

export const RENEWAL_SORTABLE_KEYS = Object.keys(RENEWAL_SORT_COLUMNS)

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapRow(r: any, nameByUserId: Map<string, string>, today: string, nowMs: number): RenewalQueueRow {
  const stuckClaim = isStaleClaim({ status: r.status, claim_id: r.claim_id ?? null, decided_at: r.decided_at ?? null }, nowMs)
  const submittedOn = r.submitted_at ? phtDateOf(r.submitted_at) : today
  return {
    id: r.id, employeeId: r.employee_id,
    guardName: r.employee_name ?? '(unknown)',
    guardCode: r.guard_code ?? null,
    detachmentName: r.detachment_name ?? null,
    docLabel: r.document_label ?? '(unknown)',
    docKey: r.document_key ?? '',
    oldExpiry: r.old_expiry, proposedExpiry: r.proposed_expiry,
    approvedExpiry: r.approved_expiry ?? null,
    issueDate: r.issue_date ?? null,
    documentNumber: r.document_number, filePath: r.file_path,
    fileName: r.file_name, mimeType: r.mime_type,
    submittedAt: r.submitted_at,
    submittedByName: r.submitted_by ? nameByUserId.get(r.submitted_by) ?? null : null,
    status: stuckClaim ? 'pending' : r.status,
    stuckClaim,
    rejectedReason: r.rejected_reason, decidedAt: r.decided_at,
    decidedByName: r.decided_by ? nameByUserId.get(r.decided_by) ?? null : null,
    selfSubmitted: isSelfSubmittedBy(r.submitted_by ?? null, {
      userId: r.employee_user_id ?? null,
      linkedUserIds: r.employee_linked_user_ids ?? null,
    }),
    dateWarning: renewalDateWarning({
      proposedExpiry: r.proposed_expiry ?? '',
      currentExpiry: r.old_expiry ?? null,
      today: submittedOn,
    }),
    lapsedBeforeReview: !!r.proposed_expiry && r.proposed_expiry < today,
    hardCopyPromisedBy: r.hard_copy_promised_by ?? null,
    hardCopyPromiseKind: r.hard_copy_promise_kind ?? null,
    hardCopyCollectedOn: r.hard_copy_collected_on ?? null,
    hardCopyPromiserRole: r.hard_copy_promiser_role ?? null,
    address: null,
    approverCheck: null,
    addressStamp: null,
    rev: null,
  }
}

/** Stamp each waiting row with its revision (service role, one chunked read of the base table: the view does not carry `rev`). A failed read leaves `rev: null`. */
async function attachRevisions(rows: RenewalQueueRow[]): Promise<RenewalQueueRow[]> {
  if (rows.length === 0) return rows
  try {
    const found = await selectAllInChunks<{ id: string; rev: number | string }>(
      rows.map((r) => r.id),
      (chunk) => (createAdminClient() as any).from('doc201_renewal_submissions').select('id, rev').in('id', chunk), // eslint-disable-line @typescript-eslint/no-explicit-any
      { tiebreak: 'id' },
    )
    const revById = new Map(found.map((r) => [r.id, Number(r.rev)]))
    return rows.map((r) => {
      const rev = revById.get(r.id)
      return typeof rev === 'number' && Number.isSafeInteger(rev) && rev > 0 ? { ...r, rev } : r
    })
  } catch {
    console.error('[doc201] renewal revisions read failed')
    return rows
  }
}

const UNAVAILABLE_LABELS: RenewalAddressLabels = { check: 'unavailable', decision: null, waiting: false, changedSinceUpload: false }

/** Attach the address LABELS to a page of rows (service role: the table is closed to every session role). Fails closed per row: a failed read marks
 *  every row `unavailable` instead of pretending there is no address. No address text is read into the payload; the stale-address flag is a
 *  boolean computed here from the stored hash. */
async function attachAddressLabels(rows: RenewalQueueRow[], opts: { stamps?: boolean } = {}): Promise<RenewalQueueRow[]> {
  if (rows.length === 0) return rows
  const admin = createAdminClient()
  const ids = rows.map((r) => r.id)
  const [addr, waiting, approval] = await Promise.all([readAddressRows(admin, ids), waitingAmong(admin, ids), readApprovalLabels(admin, ids)])
  if (!addr || !waiting || !approval) return rows.map((r) => ({ ...r, address: UNAVAILABLE_LABELS }))
  const reviewable = rows.filter((r) => addr.has(r.id) && (r.status === 'pending' || waiting.has(r.id)))
  const changed = new Set<string>()
  const stamps = new Map<string, string>()
  // A pending address document is stamped even without a proposal row: the bulk confirmation is bound to this stamp.
  // Only for a viewer who can approve (the stamp is an unsalted hash of the address: a viewer could test guesses against it).
  const stampable = opts.stamps === true ? rows.filter((r) => r.status === 'pending' && isAddressDocType(r.docKey)) : []
  const read = [...new Map([...reviewable, ...stampable].map((r) => [r.employeeId, r])).values()]
  if (read.length > 0) {
    try {
      const onFile = await loadEmployeePii(read.map((r) => r.employeeId), ['street', 'barangay', 'city', 'province'] as const, 'renewals page: address changed-since-upload flag and bulk stamp (labels and a hash only)')
      for (const r of reviewable) {
        const cur = onFile.get(r.employeeId)
        if (cur && addressSnapshot(r.employeeId, cur) !== addr.get(r.id)!.address_on_file_hash) changed.add(r.id)
      }
      for (const r of stampable) {
        const cur = onFile.get(r.employeeId)
        if (cur) stamps.set(r.id, addressSnapshot(r.employeeId, cur))
      }
    } catch {
      console.error('[doc201] address changed-since-upload read failed')
    }
  }
  return rows.map((r) => {
    const a = addr.get(r.id)
    const l = approval.get(r.id)
    const approverCheck: RenewalApproverCheck | null = l
      ? { kind: l.approver_check, checkedAt: l.checked_at, waiting: waiting.has(r.id), decision: l.address_decision }
      : null
    // A row with an approver's check but no proposal row keeps its label (a legacy or `same` row can still carry a waiting correction).
    const addressStamp = stamps.get(r.id) ?? null
    if (!a) return approverCheck || addressStamp ? { ...r, approverCheck, addressStamp } : r
    return {
      ...r, approverCheck, addressStamp,
      address: { check: a.address_check, decision: a.address_decision, waiting: waiting.has(r.id), changedSinceUpload: changed.has(r.id) },
    }
  })
}

const SELECT = `id, employee_id, old_expiry, proposed_expiry, approved_expiry, issue_date, document_number, file_path, file_name,
  mime_type, submitted_at, submitted_by, status, rejected_reason, decided_at, decided_by,
  employee_name, guard_code, employee_user_id, employee_linked_user_ids,
  detachment_name, document_label, document_key,
  hard_copy_promised_by, hard_copy_promise_kind, hard_copy_collected_on, hard_copy_promiser_role, recorded_expiry, claim_id`

// Submitter + decider name resolution now lives in `lib/employees/user-names`
// so the supervisors-portal reader (which names the deciding admin on rejected
// rows) resolves them identically.

/** PostgREST `or` filter: pending rows plus STUCK claims (approved, claim_id set, claimed before the cutoff), which approve / reject take over. */
function waitingOrFilter(nowMs: number): string {
  return `status.eq.pending,and(status.eq.approved,claim_id.not.is.null,decided_at.lt.${staleClaimCutoffIso(nowMs)})`
}

/** Filters shared by the pending queue and the decided history (every one narrows the rows AND the exact count). */
export type RenewalFilterOpts = {
  employeeId?: string | null
  /** The page's cross-tab `?detachment=` filter. */
  detachmentId?: string | null
  /** The Renewals tab's document filter (the Overview's `?types=` selection, or a legacy `?rdoc=` key): see filter-resolve.ts. */
  docFilter?: RenewalDocFilter | null
  /** The Renewals tab's own `?rdet=` filter: a detachment id (ANDed with the cross-tab one). */
  renewalDetachmentId?: string | null
  /** The detachments of the picked `?rsagroup=` SA group (at most SUBMISSION_FILTER_MAX_DETACHMENTS ids, so one `.in()` URL stays short). */
  saDetachmentIds?: string[] | null
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function applyRenewalFilters(q: any, opts?: RenewalFilterOpts): any {
  // Per-guard deep link (?remp=) from the profile 201 card's callout.
  if (opts?.employeeId) q = q.eq('employee_id', opts.employeeId)
  // Cross-tab detachment filter: flat column on the view, no embed.
  if (opts?.detachmentId) q = q.eq('detachment_id', opts.detachmentId)
  if (opts?.docFilter) {
    q = 'include' in opts.docFilter ? q.in('document_key', opts.docFilter.include) : q.not('document_key', 'in', `(${opts.docFilter.exclude.join(',')})`)
  }
  if (opts?.renewalDetachmentId) q = q.eq('detachment_id', opts.renewalDetachmentId)
  // wide-scope-ok: resolveRenewalSaScope (resolveSubmissionScope) caps the ids at SUBMISSION_FILTER_MAX_DETACHMENTS (90), under the 100-id URL rule
  if (opts?.saDetachmentIds) q = q.in('detachment_id', opts.saDetachmentIds)
  return q
}

/**
 * One server page of a list, clamped. `build()` returns a fresh filtered + ordered query that asks for the exact count. A page past the last
 * (a stale bookmark, or a filter that shrank the list) answers 416 / no rows: the count is read once and the LAST page is fetched instead of
 * showing an empty table. Returns the page actually shown.
 */
async function fetchClampedPage(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  build: () => any, page: number, pageSize: number,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ data: any[]; count: number; page: number; error: unknown }> {
  const run = (p: number) => build().range(p * pageSize, p * pageSize + pageSize - 1)
  let res = await run(page)
  let shown = page
  const past = page > 0 && (res.error?.code === 'PGRST103' || (!res.error && (res.data ?? []).length === 0))
  if (past) {
    const probe = await build().range(0, 0)
    // A failed count must not pick a page: surface it like the main read (the caller logs and shows the empty state).
    if (probe.error) return { data: [], count: 0, page, error: probe.error }
    const total = probe.count ?? 0
    shown = Math.max(0, Math.ceil(total / pageSize) - 1)
    res = await run(shown)
  }
  return { data: res.data ?? [], count: res.count ?? 0, page: shown, error: res.error ?? null }
}

/** The pending queue's server sort (oldest submitted first by default); `id` closes the order so `.range()` never drops or repeats a row. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function applyPendingSort(q: any, sort: SortState): any {
  const mapped = sort ? RENEWAL_SORT_COLUMNS[sort.key as keyof typeof RENEWAL_SORT_COLUMNS] : undefined
  // The waiting list shows proposedExpiry (a stuck claim keeps an abandoned attempt's approved_expiry): sort by what is shown.
  const col = mapped === 'recorded_expiry' ? 'proposed_expiry' : mapped
  if (!col || col === 'submitted_at') {
    const ascending = !sort || sort.dir === 'asc'
    return q.order('submitted_at', { ascending }).order('id', { ascending: true })
  }
  return q
    .order(col, { ascending: sort!.dir === 'asc', nullsFirst: false })
    .order('submitted_at', { ascending: true })
    .order('id', { ascending: true })
}

export type RenewalPage = { rows: RenewalQueueRow[]; total: number; /** 0-based page actually shown (a stale one is clamped). */ page: number }

/** The waiting list: `failed` = the read errored (the rows are empty because it could not be read, never because nothing waits). */
export type PendingRenewalPage = RenewalPage & { failed?: true }

/** The History list: `failed` as on the waiting list. */
export type DecidedRenewalPage = RenewalPage & { failed?: true }

export async function loadPendingSubmissions(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any, opts?: RenewalFilterOpts & { page?: number; pageSize?: number; sort?: SortState; /** Viewer may edit deployment: only then do rows carry the bulk address stamp. */ canEdit?: boolean },
): Promise<PendingRenewalPage> {
  const pageSize = opts?.pageSize ?? 15
  const nowMs = getRequestNow()
  const build = () => applyPendingSort(
    applyRenewalFilters(
      supabase.from('v_doc201_renewal_submissions').select(SELECT, { count: 'exact' }).or(waitingOrFilter(nowMs)),
      opts,
    ),
    opts?.sort ?? null,
  )
  const res = await fetchClampedPage(build, Math.max(0, opts?.page ?? 0), pageSize)
  // A failed read keeps the REQUESTED page (res.page) and says so: the caller shows "couldn't load", never an empty all-clear.
  if (res.error) { console.error('[doc201] loadPendingSubmissions', { error: res.error }); return { rows: [], total: 0, page: res.page, failed: true } }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = res.data as any[]
  const nameByUserId = await resolveUserNames(supabase, rows.flatMap((r) => [r.submitted_by, r.decided_by]))
  const today = getRequestTodayPHT()
  return { rows: await attachRevisions(await attachAddressLabels(rows.map((r) => mapRow(r, nameByUserId, today, nowMs)), { stamps: opts?.canEdit === true })), total: res.count, page: res.page }
}

/**
 * Apply the decided-history column sort. `decided_at` descending stays the
 * default (most recently decided first), and `id` is appended as the unique
 * tiebreak that keeps `.range()` paging from silently dropping/repeating rows
 * across pages when the sort column has duplicates.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function applyDecidedSort(q: any, sort: SortState): any {
  const col = sort ? RENEWAL_SORT_COLUMNS[sort.key as keyof typeof RENEWAL_SORT_COLUMNS] : undefined
  if (!col) return q.order('decided_at', { ascending: false, nullsFirst: false }).order('id', { ascending: true })
  const ascending = sort!.dir === 'asc'
  if (col === 'decided_at') return q.order('decided_at', { ascending, nullsFirst: false }).order('id', { ascending: true })
  return q
    .order(col, { ascending, nullsFirst: false })
    .order('decided_at', { ascending: false, nullsFirst: false })
    .order('id', { ascending: true })
}

export async function loadDecidedSubmissions(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any, page: number, pageSize = 15, sort: SortState = null,
  opts?: RenewalFilterOpts,
): Promise<DecidedRenewalPage> {
  const nowMs = getRequestNow()
  const build = () => applyDecidedSort(
    applyRenewalFilters(
      // a stuck claim waits in the pending list, not here (a fresh claim still reads as approved: its apply may be running)
      supabase.from('v_doc201_renewal_submissions').select(SELECT, { count: 'exact' }).neq('status', 'pending')
        .or(`status.neq.approved,claim_id.is.null,decided_at.gte.${staleClaimCutoffIso(nowMs)}`),
      opts,
    ),
    sort,
  )
  const res = await fetchClampedPage(build, Math.max(0, page), pageSize)
  if (res.error) { console.error('[doc201] loadDecidedSubmissions', { error: res.error }); return { rows: [], total: 0, page: res.page, failed: true } }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = res.data as any[]
  const nameByUserId = await resolveUserNames(supabase, rows.flatMap((r) => [r.submitted_by, r.decided_by]))
  const today = getRequestTodayPHT()
  return { rows: await attachAddressLabels(rows.map((r) => mapRow(r, nameByUserId, today, nowMs))), total: res.count, page: res.page }
}

/**
 * The "N address decisions waiting" list: the page's rows are exactly the submissions doc201_renewal_address_waiting names (the one rule), in its
 * order, paged on the server (offset / limit in the function; a stale page is clamped to the last one). The document / detachment filters do not
 * narrow it: the function is the filter. Labels only, like every list payload.
 */
export async function loadWaitingAddressPage(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any, page: number, pageSize: number,
): Promise<RenewalPage & { ok: boolean }> {
  const admin = createAdminClient()
  const requested = Math.max(0, page)
  // A failed read keeps the REQUESTED page (Retry re-reads it), never page 0.
  const failed = { rows: [], total: 0, page: requested, ok: false as const }
  let shown = requested
  let w = await loadWaitingAddressIds(admin, { limit: pageSize, offset: shown * pageSize })
  if (!w) return failed
  if (w.ids.length === 0 && shown > 0) {
    const probe = await loadWaitingAddressIds(admin, { limit: 1, offset: 0 })
    if (!probe) return failed
    shown = Math.max(0, Math.ceil(probe.total / pageSize) - 1)
    w = await loadWaitingAddressIds(admin, { limit: pageSize, offset: shown * pageSize })
    if (!w) return failed
  }
  if (w.ids.length === 0) return { rows: [], total: w.total, page: shown, ok: true }
  let rows: any[] // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    rows = await selectAllInChunks<any>( // eslint-disable-line @typescript-eslint/no-explicit-any
      w.ids, (chunk) => supabase.from('v_doc201_renewal_submissions').select(SELECT).in('id', chunk),
    )
  } catch {
    console.error('[doc201] loadWaitingAddressPage read failed')
    return failed
  }
  const order = new Map(w.ids.map((id, i) => [id, i]))
  rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
  const nameByUserId = await resolveUserNames(supabase, rows.flatMap((r) => [r.submitted_by, r.decided_by]))
  const today = getRequestTodayPHT()
  return { rows: await attachRevisions(await attachAddressLabels(rows.map((r) => mapRow(r, nameByUserId, today, getRequestNow())))), total: w.total, page: shown, ok: true }
}

/** The waiting count for the tab chip (labels only). Null when the read failed (the chip is then hidden, never zero). */
export async function countWaitingAddresses(): Promise<number | null> {
  const w = await loadWaitingAddressIds(createAdminClient(), { limit: 1, offset: 0 })
  return w ? w.total : null
}

/** The waiting count for the tab badge. Null when the read failed (the badge is then hidden, never zero: the same rule as countWaitingAddresses). */
export async function countPendingSubmissions(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any, opts?: { detachmentId?: string | null },
): Promise<number | null> {
  // Reads the FLAT VIEW rather than the base table because the tab-label badge
  // has to narrow with the cross-tab detachment filter — `detachment_id` only
  // exists on the view. Without this the badge reads the org-wide 66 while the
  // queue beside it shows 6, which reads as a bug. The sibling training badge
  // already scopes this way (countRecertsDue({ detachmentId })).
  let q = supabase
    .from('v_doc201_renewal_submissions')
    .select('id', { count: 'exact', head: true }).or(waitingOrFilter(getRequestNow()))
  if (opts?.detachmentId) q = q.eq('detachment_id', opts.detachmentId)
  const { count, error } = await q
  if (error) { console.error('[doc201] countPendingSubmissions', { error }); return null }
  return count ?? 0
}
