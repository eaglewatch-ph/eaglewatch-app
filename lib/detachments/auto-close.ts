// lib/detachments/auto-close.ts
//
// Rules + reader for "auto-close stores whose authorized manhours have all ended"
// (docs/superpowers/plans/2026-11-10-auto-close-ended-stores.md, rules + T2).
//
// A detachment is a CANDIDATE when its status is operational/single_post, it has at least one
// idof_entries row, and EVERY row (any request_type incl. 'decrease', any post_type) has a non-null
// end_date before today. lastEnd = the latest end_date. A candidate is closed unless a hold applies;
// holds are checked in the table's order and the first match wins.
//
// classifyEndedStores is PURE. loadEndedStores does the reads (any read error throws: never a
// partial list) and then classifies. The SQL function auto_close_ended_detachment re-checks the same
// predicates inside the closing transaction, so the incoming-guard predicates below are written to be
// mirrored one-for-one in SQL.

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { addDaysPHT, diffDaysPHT, formatShortDatePHT, phtDateOf } from '@/lib/datetime/pht'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { EMPLOYEE_INACTIVE_STATUSES, isPermanentOutStatus } from '@/lib/employee-statuses'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { AutoCloseSetting } from '@/lib/detachments/auto-close-settings'
import { countLedgerForStore, hasLiveRequirement, idofCoversStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import type { IdofEntry } from '@/types/master-lists'

/** A store is closed only when its last line ended at least this many FULL days before today. */
export const AUTO_CLOSE_GRACE_DAYS = 3

/** Hold keys in rule order (first match wins). */
export const AUTO_CLOSE_HOLD_ORDER = [
  'grace',
  'keep_open_requested',
  'main_office',
  'live_subs',
  'guards_posted',
  'guard_on_loan',
  'movement_disputed',
  'incoming',
  'reactivated_after',
  'created_after',
  'starts_after',
] as const

export type AutoCloseHoldKey = (typeof AUTO_CLOSE_HOLD_ORDER)[number]

/** Hold keys only the SQL function auto_close_ended_detachment answers (counted under heldAtCommit by the runner, never classified by
 *  the scan): the store stopped being a candidate / its last day moved since the scan, or (R7-B1) it was being EDITED when the nightly
 *  call ran - a guard or the store row was locked by an interleaved writer, so the call closed nothing and the next night looks again;
 *  or (R8-B1) the writer-side closed-store guard (public.gm_closed_store_conflict, #1803) is not installed yet, so the call closes NO
 *  store at all (the runner stops at the first such answer and reports it once). */
export const AUTO_CLOSE_RPC_ONLY_HOLDS = ['not_candidate', 'stale', 'busy', 'writer_guard_missing'] as const
export type AutoCloseRpcOnlyHoldKey = (typeof AUTO_CLOSE_RPC_ONLY_HOLDS)[number]

/** Plain-English wording for the RPC-only holds (for any surface that lists what the nightly call answered). */
export const AUTO_CLOSE_RPC_ONLY_HOLD_TEXT: Record<AutoCloseRpcOnlyHoldKey, string> = {
  not_candidate: 'The store was no longer a candidate when the nightly check ran; it will be checked again tomorrow.',
  stale: 'The store changed while the nightly check ran; it will be checked again tomorrow.',
  busy: 'The store was being edited when the nightly check ran; it will be checked again tomorrow.',
  writer_guard_missing: 'Automatic closing is paused until the closed-store protection for guard moves is installed; no store was closed.',
}

/** Facts about one candidate store (every IDOF line ended before today). */
export type EndedStoreInput = {
  id: string
  name: string
  status: string
  isMainOffice: boolean
  /** detachments.start_date (YYYY-MM-DD) */
  startDate: string | null
  batchId: string | null
  /** latest idof_entries.end_date (YYYY-MM-DD) */
  lastEnd: string
  /** a non-terminated detachment has parent_detachment_id = this store */
  hasLiveSubs: boolean
  /** employees on this store whose status is NULL or not in EMPLOYEE_INACTIVE_STATUSES */
  postedGuardCount: number
  /** applied borrowed-duty loans of this store's guards not yet returned (prior_detachment_id = this store), minus the returns the
   *  roster / stats import filed (frozen rows that can neither be returned nor revert the guard) */
  onLoanCount: number
  /** how many of those loans are review_status 'acknowledged': an old record cancel / undo would revert, but the card must not steer there */
  onLoanLegacyCount: number
  /** flagged, applied movements that could write a not-inactive guard back onto this store (see the reader) */
  disputedCount: number
  /** pending/approved transfers + unapplied assignment orders / borrowed movements pointing here */
  incomingCount: number
  /** PHT date of the newest detachment_status_history row that REOPENED the store (old_status 'terminated' -> an active status, any
   *  kind: change / correction / reopen / undo); null = none. An operational <-> single_post flip and the job's own close are not one. */
  reactivatedOn: string | null
  /** an admin answered "No" to "Close this store automatically when this line ends?" on a line ending on lastEnd (any No among ALL of them) */
  keepOpenRequested: boolean
  /** the display name of the admin behind the earliest such No (earliest answered_at, NULL stamps last, then id); null = unknown */
  keepOpenBy: string | null
  /** PHT date of that No; null = unknown */
  keepOpenOn: string | null
  /** PHT date of the newest INSERT history row (old_status NULL); null = none (stores created before 2026-10-07 have none) */
  createdOn: string | null
}

export type AutoCloseHoldDetail = {
  postedGuardCount: number
  onLoanCount: number
  onLoanLegacyCount: number
  disputedCount: number
  incomingCount: number
  startDate: string | null
  /** keep_open_requested: who answered No (a name, admin audience only) and when (PHT date); null otherwise */
  keepOpenBy?: string | null
  keepOpenOn?: string | null
  /** the PHT date behind reactivated_after (the reopening) or created_after (the INSERT); null for every other reason */
  statusChangedOn: string | null
}

export type AutoCloseItem = { id: string; name: string; lastEnd: string; status: string }
export type AutoCloseHeld = {
  id: string
  name: string
  lastEnd: string
  reason: AutoCloseHoldKey
  /** For a store in `grace`: the first hold that WOULD apply once the waiting period is over (null = it would close). Null for every other reason. */
  secondary: AutoCloseHoldKey | null
  detail: AutoCloseHoldDetail
}
export type AutoCloseClassification = { close: AutoCloseItem[]; held: AutoCloseHeld[] }

function holdFor(s: EndedStoreInput, today: string, opts: { skipGrace?: boolean } = {}): AutoCloseHoldKey | null {
  // 1. fewer than GRACE full days since the last line ended (today-3 closes, today-2 holds)
  if (!opts.skipGrace && diffDaysPHT(s.lastEnd, today) < AUTO_CLOSE_GRACE_DAYS) return 'grace'
  // an admin said "keep it open" on a line that ends on the last day: never auto-closed, whatever else is true
  if (s.keepOpenRequested) return 'keep_open_requested'
  if (s.isMainOffice) return 'main_office'
  if (s.hasLiveSubs) return 'live_subs'
  if (s.postedGuardCount > 0) return 'guards_posted'
  if (s.onLoanCount > 0) return 'guard_on_loan'
  if (s.disputedCount > 0) return 'movement_disputed'
  if (s.incomingCount > 0) return 'incoming'
  // someone REOPENED the store after its lines ended (a flip between active statuses is not a reopening), then: the store row was
  // created after its lines ended (back-filled / re-created store about to get a new IDOF)
  if (s.reactivatedOn !== null && s.reactivatedOn > s.lastEnd) return 'reactivated_after'
  if (s.createdOn !== null && s.createdOn > s.lastEnd) return 'created_after'
  if (s.startDate !== null && s.startDate > s.lastEnd) return 'starts_after'
  return null
}

/** PURE: split candidate stores into "close now" and "held, with the first reason that applies". */
export function classifyEndedStores(input: EndedStoreInput[], today: string): AutoCloseClassification {
  const close: AutoCloseItem[] = []
  const held: AutoCloseHeld[] = []
  for (const s of input) {
    const reason = holdFor(s, today)
    if (reason === null) {
      close.push({ id: s.id, name: s.name, lastEnd: s.lastEnd, status: s.status })
    } else {
      held.push({
        id: s.id,
        name: s.name,
        lastEnd: s.lastEnd,
        reason,
        secondary: reason === 'grace' ? holdFor(s, today, { skipGrace: true }) : null,
        detail: {
          postedGuardCount: s.postedGuardCount,
          onLoanCount: s.onLoanCount,
          onLoanLegacyCount: s.onLoanLegacyCount,
          disputedCount: s.disputedCount,
          incomingCount: s.incomingCount,
          startDate: s.startDate,
          keepOpenBy: reason === 'keep_open_requested' ? s.keepOpenBy : null,
          keepOpenOn: reason === 'keep_open_requested' ? s.keepOpenOn : null,
          statusChangedOn: reason === 'reactivated_after' ? s.reactivatedOn : reason === 'created_after' ? s.createdOn : null,
        },
      })
    }
  }
  return { close, held }
}

// ── Plain-English text for the Anomalies card ────────────────────────────────────────────────────

const fmt = (iso: string) => formatShortDatePHT(iso, { year: true })

/** Who reads the line: the admin Anomalies card (may steer to an action) or the assigned SA (heads-up only, never a name, never an instruction to admins). */
export type HoldAudience = 'admin' | 'sa'

/** One plain-English line per held store, e.g. "Manhours ended Oct 25, 2026 · 3 guards still posted". */
export function holdReasonText(
  held: Pick<AutoCloseHeld, 'lastEnd' | 'reason' | 'detail'>,
  opts: { audience?: HoldAudience } = {},
): string {
  return `Manhours ended ${fmt(held.lastEnd)} · ${holdTail(held.reason, held.detail, opts.audience ?? 'admin')}`
}

/** The reason sentence alone (no "Manhours ended" head); the SA card reuses it after "then". */
function holdTail(reason: AutoCloseHoldKey, d: AutoCloseHoldDetail, audience: HoldAudience): string {
  switch (reason) {
    case 'grace':
      return `inside the ${AUTO_CLOSE_GRACE_DAYS}-day waiting period`
    case 'keep_open_requested':
      // The SA never gets a name; the admin card names who chose it ("an admin" when unknown).
      return audience === 'sa'
        ? `kept open by an admin${d.keepOpenOn ? ` on ${fmt(d.keepOpenOn)}` : ''}`
        : `kept open — ${d.keepOpenBy || 'an admin'} chose not to auto-close${d.keepOpenOn ? ` on ${fmt(d.keepOpenOn)}` : ''}`
    case 'main_office':
      return audience === 'sa' ? 'it is a main office, which is never closed automatically' : 'main office, never closed automatically'
    case 'live_subs':
      return 'it still has active sub-detachments'
    case 'guards_posted':
      return `${d.postedGuardCount} ${d.postedGuardCount === 1 ? 'guard' : 'guards'} still posted`
    case 'guard_on_loan':
      // Every held loan is an old 'acknowledged' record: it is not "due back" (nothing returns it) and cancelling / undoing it would
      // rewrite the guard's status and store from an old snapshot, so the card only says to look.
      if (d.onLoanLegacyCount > 0 && d.onLoanLegacyCount === d.onLoanCount) {
        const steer = audience === 'sa' ? '' : d.onLoanCount === 1 ? ' — check the movement before closing' : ' — check the movements before closing'
        return d.onLoanCount === 1
          ? `an old loan record still names this store as the guard's home store${steer}`
          : `${d.onLoanCount} old loan records still name this store as the guards' home store${steer}`
      }
      return d.onLoanCount === 1
        ? `a guard on loan is due back`
        : `${d.onLoanCount} guards on loan are due back`
    case 'movement_disputed':
      return d.disputedCount === 1
        ? `a flagged movement could put a guard back here`
        : `${d.disputedCount} flagged movements could put guards back here`
    case 'incoming':
      return d.incomingCount === 1
        ? `a guard is due to transfer in`
        : `${d.incomingCount} guards are due to transfer in`
    case 'reactivated_after':
      return `reopened${d.statusChangedOn ? ` on ${fmt(d.statusChangedOn)}` : ''} after being closed, so it stays open until an admin closes it by hand`
    case 'created_after':
      return `added after its manhours ended${d.statusChangedOn ? ` (${fmt(d.statusChangedOn)})` : ''}${audience === 'sa' ? '' : ' — close it by hand if that is right'}`
    case 'starts_after':
      return `its start date${d.startDate ? ` (${fmt(d.startDate)})` : ''} is after its manhours ended`
  }
}

// ── SA home card: "Manhours ended" (read-only heads-up) ─────────────────────────────────────────

/** The nightly cron's wall-clock time in PHT (02:30; vercel.json cron "30 18 * * *" UTC), minutes after midnight. */
export const AUTO_CLOSE_RUN_MINUTES_PHT = 2 * 60 + 30
export const AUTO_CLOSE_RUN_LABEL_PHT = '02:30 PHT'

/** PHT date (YYYY-MM-DD) of the next actual nightly run at or after `nowInstant` (epoch ms, from getRequestNow): today's date while the
 *  PHT time of day is before 02:30, otherwise tomorrow's. From the instant, never from the date alone. */
export function nextAutoCloseRun(nowInstant: number): string {
  const shifted = new Date(nowInstant + 8 * 3600 * 1000)
  const minutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
  const today = shifted.toISOString().slice(0, 10)
  return minutes < AUTO_CLOSE_RUN_MINUTES_PHT ? today : addDaysPHT(today, 1)
}

/** The sanitized projection the SA card gets: no people, no other stores, no hold keys. */
export type SaEndedStoreRow = { id: string; name: string; lastEnd: string; text: string }

/**
 * PURE: the SA-facing line for one ended store. Never promises what the job will not do: the kill switch applies to EVERY state
 * (`enabled:false` appends "switched off", an unreadable / invalid setting says it could not be checked and gives no date).
 */
function saEndedText(
  item: { lastEnd: string; held: Pick<AutoCloseHeld, 'reason' | 'secondary' | 'detail'> | null },
  setting: AutoCloseSetting,
  nextRun: string,
): string {
  const head = `Manhours ended ${fmt(item.lastEnd)}`
  const off = setting.ok && !setting.enabled
  const unknown = !setting.ok
  const parts: string[] = [head]
  const eligibleFrom = fmt(addDaysPHT(item.lastEnd, AUTO_CLOSE_GRACE_DAYS))
  const h = item.held
  if (h === null) {
    // close-ready
    if (unknown) { /* no promise */ } else if (off) parts.push('eligible now')
    else parts.push(`eligible now; next automatic run ${fmt(nextRun)} ${AUTO_CLOSE_RUN_LABEL_PHT}`)
  } else if (h.reason === 'grace') {
    const then = h.secondary ? holdTail(h.secondary, h.detail, 'sa') : null
    if (unknown) {
      parts.push(`inside the ${AUTO_CLOSE_GRACE_DAYS}-day waiting period${then ? `, then ${then}` : ''}`)
    } else if (then) {
      parts.push(`waiting period ends ${eligibleFrom}, then ${then}`)
    } else {
      parts.push(`eligible for automatic closing from ${eligibleFrom}`)
    }
  } else {
    parts.push(holdTail(h.reason, h.detail, 'sa'), 'an admin will review it')
  }
  if (unknown) parts.push('automatic closing status could not be checked')
  else if (off) parts.push('automatic closing is switched off')
  return parts.join(' · ')
}

/** PURE: classified stores -> the SA card's rows, sorted by name. `nowInstant` is the request's clock (getRequestNow). */
export function buildSaEndedStoreRows(c: AutoCloseClassification, setting: AutoCloseSetting, nowInstant: number): SaEndedStoreRow[] {
  const nextRun = nextAutoCloseRun(nowInstant)
  const rows: SaEndedStoreRow[] = [
    ...c.close.map((i) => ({ id: i.id, name: i.name || '(unnamed store)', lastEnd: i.lastEnd, text: saEndedText({ lastEnd: i.lastEnd, held: null }, setting, nextRun) })),
    ...c.held.map((h) => ({ id: h.id, name: h.name || '(unnamed store)', lastEnd: h.lastEnd, text: saEndedText({ lastEnd: h.lastEnd, held: h }, setting, nextRun) })),
  ]
  return rows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

// ── Reader ───────────────────────────────────────────────────────────────────────────────────────

/** Service-role client (createAdminClient()) passed in by the cron; typed loosely like sibling readers. */
type Sb = SupabaseClient

/** Constant text: the cron logs this, never the PostgREST message. */
export const AUTO_CLOSE_READ_FAILED = 'Auto-close read failed'

const ACTIVE_STATUSES = [...DETACHMENT_ACTIVE_STATUSES] as string[]
const INCOMING_REQUEST_STATUSES = ['approved', 'pending', 'flagged']
const INCOMING_MOVEMENT_REVIEW_STATUSES = ['pending', 'needs_review']
/** review_status values under which an on_duty_borrowed loan is APPLIED (the guard sits on the borrower): confirmed, flagged
 *  (flag applies like acknowledge and its exits revert), and legacy acknowledged. Mirrored in hold 4b of the SQL function. */
export const APPLIED_LOAN_REVIEW_STATUSES = ['borrowed', 'flagged', 'acknowledged'] as const
/** Movement types whose revert also writes the guard's prior store back (hold 4c (a)); every other type reverts status only. */
export const STORE_RESTORING_MOVEMENT_TYPES = ['assignment_order', 'on_duty_borrowed'] as const

type HistoryRow = { id: number; detachment_id: string; changed_at: string; old_status: string | null; new_status: string | null }
type IdofRow = {
  id: string; detachment_id: string; end_date: string | null
  auto_close_when_ended: boolean | null; auto_close_answered_by: string | null; auto_close_answered_at: string | null
}
type DetRow = { id: string; name: string | null; status: string; is_main_office: boolean | null; start_date: string | null; batch_id: string | null }

function bump(m: Map<string, number>, key: string | null | undefined): void {
  if (key) m.set(key, (m.get(key) ?? 0) + 1)
}

/**
 * Read every fact, then classify. Throws a constant-message Error on ANY failed read (a paged read that
 * fails midway included): a partial list could close a store on incomplete facts. (No payroll-period facts are read: the period hold was removed in
 * auto-close PR 2b; closed stores stay visible in DAR/DMC for their served days.)
 *
 * `opts.detachmentIds` narrows the scan to those stores (the SA card passes the subject's own scope): chunked `.in('detachment_id', …)`,
 * an empty list answers empty with no query, and nothing outside the list is read as a candidate or returned. Omitted = every store
 * (the nightly job, the Anomalies rule).
 */
export async function loadEndedStores(sb: Sb, today: string, opts?: { detachmentIds?: string[] }): Promise<AutoCloseClassification> {
  try {
    return await loadEndedStoresUnsafe(sb, today, opts?.detachmentIds)
  } catch {
    throw new Error(AUTO_CLOSE_READ_FAILED)
  }
}

async function loadEndedStoresUnsafe(sb: Sb, today: string, scopeIds?: string[]): Promise<AutoCloseClassification> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = sb as any

  // 1. IDOF rows of every active store (the embed filters on the store's status; one FK, so no hint needed).
  const idofQuery = () =>
    db
      .from('idof_entries')
      .select('id, detachment_id, end_date, auto_close_when_ended, auto_close_answered_by, auto_close_answered_at, detachments!inner(status)')
      .in('detachments.status', ACTIVE_STATUSES)
  let idof: IdofRow[]
  if (scopeIds === undefined) {
    idof = await fetchAllRows<IdofRow>(idofQuery)
  } else {
    const scope = [...new Set(scopeIds)]
    if (scope.length === 0) return { close: [], held: [] }
    idof = await selectAllInChunks<IdofRow>(scope, (chunk) => idofQuery().in('detachment_id', chunk))
  }
  const lastEndBy = new Map<string, string>()
  const blocked = new Set<string>() // has an open-ended or not-yet-ended row
  for (const r of idof) {
    if (!r.end_date || r.end_date >= today) {
      blocked.add(r.detachment_id)
      continue
    }
    const prev = lastEndBy.get(r.detachment_id)
    if (!prev || r.end_date > prev) lastEndBy.set(r.detachment_id, r.end_date)
  }
  const candidateIds = [...lastEndBy.keys()].filter((id) => !blocked.has(id))
  if (candidateIds.length === 0) return { close: [], held: [] }

  // keep_open_requested: ANY No among the rows that end on lastEnd; attribution = the earliest No (answered_at ascending, NULL stamps last,
  // then id). A Yes is never credited and never overrides a No. Mirrors the SQL (auto_close_ended_detachment).
  const keepOpen = new Map<string, IdofRow>()
  for (const r of idof) {
    if (r.auto_close_when_ended !== false || blocked.has(r.detachment_id)) continue
    if (r.end_date !== lastEndBy.get(r.detachment_id)) continue
    const cur = keepOpen.get(r.detachment_id)
    const rank = (x: IdofRow) => x.auto_close_answered_at ?? '\uffff'
    if (!cur || rank(r) < rank(cur) || (rank(r) === rank(cur) && r.id < cur.id)) keepOpen.set(r.detachment_id, r)
  }
  const keeperIds = [...new Set([...keepOpen.values()].map((r) => r.auto_close_answered_by).filter((x): x is string => !!x))]
  const keeperNames = new Map(
    (await selectAllInChunks<{ user_id: string | null; full_name: string | null }>(keeperIds, (chunk) =>
      db.from('employees').select('user_id, full_name').in('user_id', chunk), { tiebreak: 'user_id' }))
      .filter((e) => e.user_id && e.full_name).map((e) => [e.user_id as string, e.full_name as string]),
  )
  // An admin with no employees row (or linked through linked_user_ids, not user_id) has no name above: fall back to profiles.full_name,
  // the same source the IDOF "sent to Accounting by" display uses (IDOF_INFORMED_BY_EMBED).
  const unnamed = keeperIds.filter((id) => !keeperNames.has(id))
  for (const p of await selectAllInChunks<{ id: string; full_name: string | null }>(unnamed, (chunk) =>
    db.from('profiles').select('id, full_name').in('id', chunk), { tiebreak: 'id' })) {
    const name = p.full_name?.trim()
    if (name) keeperNames.set(p.id, name)
  }

  // 2. Per-candidate facts, chunks of <= 50 ids, every read paged and throwing.
  const [dets, children, employees, history, requests, movements, borrowed, loans, restoring] = await Promise.all([
    selectAllInChunks<DetRow>(candidateIds, (chunk) =>
      db.from('detachments').select('id, name, status, is_main_office, start_date, batch_id').in('id', chunk)),
    selectAllInChunks<{ id: string; parent_detachment_id: string }>(candidateIds, (chunk) =>
      db.from('detachments').select('id, parent_detachment_id').in('parent_detachment_id', chunk).neq('status', 'terminated')),
    // Hold 4: the employees still posted on the stores (status NULL or not inactive).
    selectAllInChunks<{ id: string; detachment_id: string }>(candidateIds, (chunk) =>
      db.from('employees').select('id, detachment_id').in('detachment_id', chunk)
        .or(`status.is.null,status.not.in.(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)),
    selectAllInChunks<HistoryRow>(candidateIds, (chunk) =>
      db.from('detachment_status_history').select('id, detachment_id, changed_at, old_status, new_status').in('detachment_id', chunk)),
    selectAllInChunks<{ id: string; subject_guard_id: string; admin_assigned_detachment_id: string }>(candidateIds, (chunk) =>
      db.from('guard_requests').select('id, subject_guard_id, admin_assigned_detachment_id')
        .eq('request_type', 'transfer').in('status', INCOMING_REQUEST_STATUSES)
        .is('materialized_movement_id', null).in('admin_assigned_detachment_id', chunk)),
    selectAllInChunks<{ id: string; detachment_id: string }>(candidateIds, (chunk) =>
      db.from('guard_movement_reports').select('id, detachment_id')
        .eq('movement_type', 'assignment_order').in('review_status', INCOMING_MOVEMENT_REVIEW_STATUSES)
        .eq('applied_to_status', false).in('detachment_id', chunk)),
    selectAllInChunks<{ id: string; borrowed_to_detachment_id: string }>(candidateIds, (chunk) =>
      db.from('guard_movement_reports').select('id, borrowed_to_detachment_id')
        .eq('movement_type', 'on_duty_borrowed').in('review_status', INCOMING_MOVEMENT_REVIEW_STATUSES)
        .eq('applied_to_status', false).in('borrowed_to_detachment_id', chunk)),
    // Outstanding loans OUT of the store: applied (any review_status that applies a loan), not yet returned, any expected_return.
    // The import-filed returns among them are removed below (R3-F1).
    selectAllInChunks<{ id: string; prior_detachment_id: string; review_status: string }>(candidateIds, (chunk) =>
      db.from('guard_movement_reports').select('id, prior_detachment_id, review_status')
        .eq('movement_type', 'on_duty_borrowed').eq('applied_to_status', true)
        .in('review_status', [...APPLIED_LOAN_REVIEW_STATUSES])
        .is('returned_at', null).in('prior_detachment_id', chunk)),
    // Hold 4c (a): flagged + applied assignment orders / loans whose prior store is this one. A loan that is still out is hold
    // 4b's (returned_at filtered below); a returned one is not in hold 4b but a flagged revert would still send the guard back.
    selectAllInChunks<{ id: string; movement_type: string; prior_detachment_id: string; returned_at: string | null }>(candidateIds, (chunk) =>
      db.from('guard_movement_reports').select('id, movement_type, prior_detachment_id, returned_at')
        .eq('review_status', 'flagged').eq('applied_to_status', true)
        .in('movement_type', [...STORE_RESTORING_MOVEMENT_TYPES]).in('prior_detachment_id', chunk)),
  ])

  // Hold 4b (R3-F1): a loan the roster / stats import filed as a RETURN (roster_import_movements.status_audit_id not null, the marker
  // behind isSystemFiledImportReturn and the lifecycle trigger) is frozen: returned_at is never written for it and no role can revert
  // it onto this store, so it holds nothing. Read just the provenance rows of the loans found.
  const filedReturns = new Set(
    (await selectAllInChunks<{ movement_id: string }>(loans.map((l) => l.id), (chunk) =>
      db.from('roster_import_movements').select('movement_id').not('status_audit_id', 'is', null).in('movement_id', chunk), { tiebreak: 'movement_id' }))
      .map((r) => r.movement_id),
  )
  const heldLoans = loans.filter((l) => !filedReturns.has(l.id))

  // Hold 4c (b): any other movement type, flagged + applied, whose guard still sits on a candidate store and whose snapshot status
  // is not inactive (NULL counts as not inactive). Read the other way round (R3-F2): the flagged + applied movements of the
  // non-store-restoring types are few (flagged is a short-lived review state), so read those first, keep the ones whose snapshot is
  // not inactive, then look up just those guards' store. A guard who is not inactive now is hold 4's, so counting him again here
  // changes nothing (guards_posted comes first); the result equals the SQL's.
  const inactive = new Set<string>(EMPLOYEE_INACTIVE_STATUSES)
  const flaggedOther = (await fetchAllRows<{ id: string; guard_id: string; prior_status: string | null }>(() =>
    db.from('guard_movement_reports').select('id, guard_id, prior_status')
      .eq('review_status', 'flagged').eq('applied_to_status', true)
      .not('movement_type', 'in', `(${STORE_RESTORING_MOVEMENT_TYPES.join(',')})`))
  ).filter((m) => m.prior_status === null || !inactive.has(m.prior_status))
  const flaggedGuardIds = [...new Set(flaggedOther.map((m) => m.guard_id))]
  const guardStore = new Map(
    (await selectAllInChunks<{ id: string; detachment_id: string | null }>(flaggedGuardIds, (chunk) =>
      db.from('employees').select('id, detachment_id').in('id', chunk))).map((e) => [e.id, e.detachment_id]),
  )
  const candidateSet = new Set(candidateIds)

  // (a) transfers count only when the subject guard exists and is not permanently out.
  const subjectIds = [...new Set(requests.map((r) => r.subject_guard_id))]
  const subjects = await selectAllInChunks<{ id: string; status: string | null }>(subjectIds, (chunk) =>
    db.from('employees').select('id, status').in('id', chunk))
  const subjectStatus = new Map(subjects.map((e) => [e.id, e.status]))

  const guardCount = new Map<string, number>()
  for (const e of employees) bump(guardCount, e.detachment_id)
  const disputed = new Map<string, number>()
  for (const m of restoring) {
    if (m.movement_type === 'on_duty_borrowed' && m.returned_at === null) continue // already hold 4b's
    bump(disputed, m.prior_detachment_id)
  }
  for (const m of flaggedOther) {
    const store = guardStore.get(m.guard_id)
    if (store && candidateSet.has(store)) bump(disputed, store)
  }
  const onLoan = new Map<string, number>()
  const onLoanLegacy = new Map<string, number>()
  for (const m of heldLoans) {
    bump(onLoan, m.prior_detachment_id)
    if (m.review_status === 'acknowledged') bump(onLoanLegacy, m.prior_detachment_id)
  }
  const subStores = new Set(children.map((c) => c.parent_detachment_id))
  const incoming = new Map<string, number>()
  for (const r of requests) {
    if (subjectStatus.has(r.subject_guard_id) && !isPermanentOutStatus(subjectStatus.get(r.subject_guard_id))) {
      bump(incoming, r.admin_assigned_detachment_id)
    }
  }
  for (const m of movements) bump(incoming, m.detachment_id)
  for (const m of borrowed) bump(incoming, m.borrowed_to_detachment_id)
  // T3: only a REAL reactivation (terminated -> an active status) or an INSERT counts; compared as PHT dates, EXISTS over every row.
  const reopenedAt = new Map<string, string>()
  const createdAt = new Map<string, string>()
  for (const h of history) {
    const target = h.old_status == null ? createdAt : h.old_status === 'terminated' && h.new_status != null && ACTIVE_STATUSES.includes(h.new_status) ? reopenedAt : null
    if (!target) continue
    const prev = target.get(h.detachment_id)
    if (!prev || h.changed_at > prev) target.set(h.detachment_id, h.changed_at)
  }

  const active = dets.filter((d) => ACTIVE_STATUSES.includes(d.status))

  const inputs: EndedStoreInput[] = active.map((d) => {
    const lastEnd = lastEndBy.get(d.id) as string
    const reopened = reopenedAt.get(d.id)
    const created = createdAt.get(d.id)
    return {
      id: d.id,
      name: d.name ?? '',
      status: d.status,
      isMainOffice: d.is_main_office === true,
      startDate: d.start_date,
      batchId: d.batch_id,
      lastEnd,
      hasLiveSubs: subStores.has(d.id),
      postedGuardCount: guardCount.get(d.id) ?? 0,
      onLoanCount: onLoan.get(d.id) ?? 0,
      onLoanLegacyCount: onLoanLegacy.get(d.id) ?? 0,
      disputedCount: disputed.get(d.id) ?? 0,
      incomingCount: incoming.get(d.id) ?? 0,
      reactivatedOn: reopened ? phtDateOf(reopened) : null,
      keepOpenRequested: keepOpen.has(d.id),
      keepOpenBy: keepOpen.get(d.id)?.auto_close_answered_by ? (keeperNames.get(keepOpen.get(d.id)!.auto_close_answered_by as string) ?? null) : null,
      keepOpenOn: keepOpen.get(d.id)?.auto_close_answered_at ? phtDateOf(keepOpen.get(d.id)!.auto_close_answered_at as string) : null,
      createdOn: created ? phtDateOf(created) : null,
    }
  })
  return classifyEndedStores(inputs, today)
}

// ── Manpower-page link ───────────────────────────────────────────────────────────────────────────

export const MANPOWER_LINK_READ_FAILED = 'Manpower link read failed'

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
const MANPOWER_LINK_COLUMNS = [
  'id', 'detachment_id', 'request_type', 'post_type', 'start_date', 'end_date',
  ...WEEKDAYS.flatMap((d) => [`${d}_ds_count`, `${d}_ns_count`]),
].join(', ')

/**
 * Which of `detachmentIds` the Manpower pages (McDonalds, Planet Sports) would list today: the SAME `hasLiveRequirement(idofs, today)`
 * they filter with (a store is listed only when its IDOF ledger nets a positive count on some day of today's Sun-Sat week), over the
 * store's own IDOF rows. The SA card links a store's row only for these ids, so the link never opens a page with no row to land on.
 * The count ledger adds the saved-count stand-in for an active store no permanent IDOF covers, so the link list matches the pages.
 * Callers pass a handful of ids (the card's preview rows); chunked and paged like every other read here. Any failed read throws a
 * constant-message Error (the card then shows no links).
 */
export async function loadManpowerListedIds(sb: Sb, detachmentIds: string[], today: string): Promise<Set<string>> {
  const ids = [...new Set(detachmentIds)]
  if (ids.length === 0) return new Set()
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = sb as any
    const rows = await selectAllInChunks<IdofEntry>(ids, (chunk) => db.from('idof_entries').select(MANPOWER_LINK_COLUMNS).in('detachment_id', chunk))
    const dets = await selectAllInChunks<{ id: string; ds_count: number | null; ns_count: number | null; status: string; start_date: string | null }>(
      ids, (chunk) => db.from('detachments').select('id, ds_count, ns_count, status, start_date').in('id', chunk))
    const byStore = new Map<string, IdofEntry[]>()
    for (const r of rows) {
      const list = byStore.get(r.detachment_id)
      if (list) list.push(r)
      else byStore.set(r.detachment_id, [r])
    }
    const detById = new Map(dets.map((d) => [d.id, d]))
    return new Set(ids.filter((id) => {
      const rows = byStore.get(id) ?? []
      const d = detById.get(id)
      // (a) the IDOF read above has no date filter, so idofCoversStore(rows) is the whole-store answer.
      const ledger = d ? countLedgerForStore(rows, { id, ds_count: d.ds_count, ns_count: d.ns_count, status: d.status, start_date: d.start_date }, idofCoversStore(rows)) : rows
      return hasLiveRequirement(ledger, today)
    }))
  } catch {
    throw new Error(MANPOWER_LINK_READ_FAILED)
  }
}
