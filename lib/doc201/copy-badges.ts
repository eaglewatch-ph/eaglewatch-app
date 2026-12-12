// lib/doc201/copy-badges.ts
// Client-safe types of the hard / soft copy projection (doc201_copy_status, 20261109150100) and the PURE helpers that turn one
// projection row into badge view-models. Every date is a PHT day key formatted through lib/datetime (invariant #5); `today` is a
// required parameter (never read from the clock here).

import { diffDaysPHT, formatShortDatePHT } from '@/lib/datetime/pht'

export type SoftState = 'none' | 'unverified' | 'current' | 'old' | 'pending'
export type Possession = 'with_hr' | 'with_supervisor' | 'with_guard'
export type Deadline = 'none' | 'due' | 'overdue'
export type CopyLane = 'current' | 'pending'
export type LaneState = 'active' | 'cancelled'
export type PromiserRole = 'guard' | 'supervisor' | 'hr'

/** One row of doc201_copy_status (snake_case, as PostgREST returns it). */
export type CopyStatusRow = {
  employee_id: string
  guard_name: string | null
  guard_code: string | null
  detachment_id: string | null
  detachment_name: string | null
  document_type_id: string | null
  doc_key: string
  doc_label: string | null
  record_id: string | null
  issue_date: string | null
  expiry_date: string | null
  generation: string | null
  is_expired: boolean
  soft_state: SoftState
  hard_receipt_id: number | null
  hard_received_on: string | null
  hard_received_by: string | null
  hard_received_by_name: string | null
  hard_note: string | null
  hard_stale: boolean
  lane: CopyLane
  submission_id: string | null
  lane_state: LaneState
  possession: Possession
  deadline: Deadline
  due_date: string | null
  overdue_days: number | null
  promise_id: string | null
  promise_kind: 'will_submit' | 'collected' | null
  promised_by: string | null
  promise_made_at: string | null
  promise_ledger_id: number | null
  promise_source: string | null
  promiser_role: PromiserRole | null
  promiser_name: string | null
  promise_recorded_by: string | null
  promise_recorded_by_name: string | null
  collected_by_name: string | null
  collected_on: string | null
  promise_version_check: 'match' | 'mismatch' | null
}

/** One element of doc201_copy_status_list (20270128100200, #3381): the 23 columns the list / pack readers use, a Pick of the full row
 *  (same names, types and null-vs-present as doc201_copy_status_snapshot). The records CSV export alone needs the full CopyStatusRow. */
export type CopyListRow = Pick<CopyStatusRow,
  | 'employee_id' | 'guard_name' | 'guard_code' | 'detachment_id' | 'detachment_name' | 'doc_key' | 'doc_label' | 'record_id'
  | 'is_expired' | 'soft_state' | 'hard_receipt_id' | 'lane' | 'lane_state' | 'possession' | 'deadline' | 'due_date' | 'overdue_days'
  | 'promise_id' | 'promised_by' | 'promiser_role' | 'promiser_name' | 'collected_by_name' | 'collected_on'>

/** One row of doc201_hard_copy_counts_by_detachment. */
export type HardCopyCountsRow = {
  detachment_id: string
  doc_key: string
  lane: CopyLane
  hard_missing: number
  promised: number
  overdue: number
  with_supervisor: number
}

/** One row of doc201_cancelled_paper (paper received for a rejected / withdrawn renewal). */
export type CancelledPaperRow = {
  employee_id: string
  guard_name: string | null
  guard_code: string | null
  detachment_id: string | null
  detachment_name: string | null
  doc_key: string
  doc_label: string | null
  submission_id: string
  submission_status: string
  decided_at: string | null
  possession: Possession
  hard_receipt_id: number | null
  hard_received_on: string | null
  hard_received_by_name: string | null
  promise_id: string | null
  collected_by_name: string | null
  collected_on: string | null
  resubmission_id: string | null
  already_carried: boolean
}

/** One row of doc201_promise_delivery_state (HR sees whether a promise reminder was delivered; admin-gated inside the function). */
export type PromiseDeliveryRow = {
  promise_id: string
  state: 'pending' | 'sending' | 'sent' | 'failed' | 'suppressed'
  sent_at: string | null
  attempts: number
}

export type BadgeTone = 'ok' | 'warn' | 'bad' | 'muted'
export type Badge = { label: string; tone: BadgeTone }

export type SoftBadge = Badge & { state: SoftState }
export type HardBadge = Badge & {
  possession: Possession
  deadline: Deadline
  /** The lane the badge describes; a pending-lane badge also reads "· awaiting approval". */
  lane: CopyLane
  /** The promise's version check was 'mismatch': HR owes a Keep / Cancel decision (R8-2). */
  mismatch: boolean
  /** A receipt exists, but for an OLDER version of the document (the renewal made it stale). */
  staleReceipt: boolean
}

const day = (iso: string) => formatShortDatePHT(iso)
const plural = (n: number) => `${n} day${n === 1 ? '' : 's'}`

export function softBadge(row: Pick<CopyStatusRow, 'soft_state'>): SoftBadge {
  switch (row.soft_state) {
    case 'current': return { state: 'current', label: 'Soft ✓', tone: 'ok' }
    case 'old': return { state: 'old', label: 'Soft: old scan', tone: 'warn' }
    case 'unverified': return { state: 'unverified', label: 'Soft: unverified', tone: 'warn' }
    case 'pending': return { state: 'pending', label: 'Soft: awaiting approval', tone: 'muted' }
    default: return { state: 'none', label: 'Soft —', tone: 'bad' }
  }
}

/** Whole days a promise is overdue: the row's own count, else derived from the due date and the caller's PHT today. */
export function overdueDays(row: Pick<CopyStatusRow, 'overdue_days' | 'due_date'>, today: string): number {
  if (row.overdue_days != null) return row.overdue_days
  if (!row.due_date) return 0
  return Math.max(0, diffDaysPHT(row.due_date, today))
}

const ROLE_WORD: Record<PromiserRole, string> = { guard: 'guard', supervisor: 'supervisor', hr: 'HR' }

/** Hard-copy possession x deadline as one badge ("Hard ✓ 12 Nov", "With Cruz since 6 Nov · overdue 3 days", ...). */
export function hardBadge(row: CopyStatusRow, today: string): HardBadge {
  const pending = row.lane === 'pending'
  const meta = {
    possession: row.possession, deadline: row.deadline, lane: row.lane,
    mismatch: row.promise_version_check === 'mismatch',
    staleReceipt: row.hard_stale === true && row.hard_receipt_id == null,
  }
  const suffix = pending ? ' · awaiting approval' : ''
  if (row.lane_state === 'cancelled') return { ...meta, label: 'Cancelled — renewal not accepted', tone: 'muted' }

  if (row.possession === 'with_hr') {
    return { ...meta, label: `Hard ✓${row.hard_received_on ? ` ${day(row.hard_received_on)}` : ''}${suffix}`, tone: 'ok' }
  }
  if (row.possession === 'with_supervisor') {
    const who = row.collected_by_name?.trim() || 'supervisor'
    const since = row.collected_on ? ` since ${day(row.collected_on)}` : ''
    const dl = row.deadline === 'overdue' ? ` · overdue ${plural(overdueDays(row, today))}`
      : row.deadline === 'due' && row.due_date ? ` · due ${day(row.due_date)}` : ''
    return { ...meta, label: `With ${who}${since}${dl}${suffix}`, tone: row.deadline === 'overdue' ? 'bad' : 'warn' }
  }
  const role = row.promiser_role ? ` (${ROLE_WORD[row.promiser_role]})` : ''
  if (row.deadline === 'overdue') {
    return { ...meta, label: `Overdue ${plural(overdueDays(row, today))}${role}${suffix}`, tone: 'bad' }
  }
  if (row.deadline === 'due' && row.due_date) {
    return { ...meta, label: `Due ${day(row.due_date)}${role}${suffix}`, tone: 'warn' }
  }
  return { ...meta, label: `Hard missing${suffix}`, tone: 'bad' }
}

export type CopyBadges = { soft: SoftBadge; hard: HardBadge }
export const copyBadges = (row: CopyStatusRow, today: string): CopyBadges => ({ soft: softBadge(row), hard: hardBadge(row, today) })
