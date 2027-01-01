// lib/doc201/renewal.ts
//
// Client-safe pure core for the renewal-submission workflow. No xlsx, no
// server imports — mirrors expiry.ts's role. Server actions and the cron
// route call these; UI components import the types.

import { crossedReminderTiers } from '@/lib/employees/documents-pure'
import { daysBetween } from './import-reminder'
import type { Doc201GridKey } from './expiry'

/** Submission statuses (DB CHECK mirror). */
export type Doc201RenewalStatus =
  | 'pending' | 'approved' | 'rejected' | 'withdrawn' | 'confirmed_by_import'

/** An approved submission, as selected from doc201_renewal_submissions. */
export interface Doc201ApprovedSubmission {
  id: string
  employee_id: string
  document_type_id: string
  proposed_expiry: string
  /** Set when HR corrected the date on approval. */
  approved_expiry: string | null
  decided_at: string | null
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * The date HR approved, per `${employee_id}:${document_type_id}`: corrected, else as proposed, of the LATEST approval
 * (decided_at, then id). Pass approved rows only.
 */
export function latestApprovedExpiry(approved: Doc201ApprovedSubmission[]): Map<string, string> {
  const oldestFirst = [...approved].sort((a, b) => byText(a.decided_at ?? '', b.decided_at ?? '') || byText(a.id, b.id))
  return new Map(oldestFirst.map((s) => [`${s.employee_id}:${s.document_type_id}`, s.approved_expiry ?? s.proposed_expiry]))
}

/** One submission, shaped for portal/admin UI (plain data). */
export type Doc201PendingSubmission = {
  id: string
  employeeId: string
  docKey: Doc201GridKey
  status: Doc201RenewalStatus
  oldExpiry: string | null
  proposedExpiry: string
  documentNumber: string | null
  fileName: string | null
  submittedAt: string // ISO timestamp
  rejectedReason: string | null
  /** Admin who approved/rejected it, resolved to a display name. null while
   *  still pending, or when the deciding account has no matching employee row
   *  (see lib/employees/user-names). */
  decidedByName?: string | null
  decidedAt?: string | null
  /** True when the submitter is the subject employee themself (guard
   *  self-service) — matched against user_id OR linked_user_ids, never
   *  submitted_by equality alone (multi-login guards). */
  selfSubmitted?: boolean
}

/** Map key for per-cell pending lookups: `${employeeId}:${docKey}`. */
export function pendingKey(employeeId: string, docKey: Doc201GridKey): string {
  return `${employeeId}:${docKey}`
}

/** Sanity ceiling for ANY expiry entering the register through the renewal
 *  path — guard-proposed at submit, and the effective (proposed-or-corrected)
 *  date at approval. Every doc type here (NBI, drug test, neuro-psych,
 *  barangay/police clearance, APE, chest X-ray, LESC) has a validity far
 *  shorter than this, so it only ever catches a year-typo (e.g. 2062 for
 *  2026), never a legitimate date. Client date inputs mirror it as `max`;
 *  the server checks are the real gate. Owner-tunable. */
export const RENEWAL_MAX_YEARS_OUT = 15

/** The two neutral answers of the revision fences (the row's database-kept `rev`). They live HERE, not in renewal-server: the submit and
 *  approve tests mock that module wholesale. The first answers an undo that matched nothing (the row moved on while it was being saved);
 *  the second a decision (approve claim) whose loaded revision is no longer the row's. Neither says "decided": the row may still be pending. */
export const RENEWAL_CHANGED_WHILE_SAVING = 'This renewal changed while it was being saved — refresh to see where it stands.'
export const RENEWAL_CHANGED_SINCE_OPENED = 'This renewal changed since you opened it — refresh and try again.'

/** The refusal / hint for deleting a record whose marker belongs to a live renewal (the database's delete branch refuses it with this sentence). */
export const RENEWAL_DELETE_BLOCKED = 'A renewal for this document is awaiting review — approve or reject it before deleting the document.'

/** Submission statuses whose marker is STALE: the record may be deleted. Any other status, and a marker whose status could not be read, blocks (the server stays the authority). */
const STALE_MARKER_STATUSES: readonly string[] = ['rejected', 'withdrawn', 'confirmed_by_import']

/** Should the Delete action be hidden for a record carrying this marker? `status` = the marked submission's status (null/undefined = unknown).
 *  `claimId` = that submission's claim_id: an approved submission with NO claim (null) is a completed approval's leftover, so it is stale like the
 *  rejected ones (the database's delete gate says the same); undefined = not read = unknown = blocked. */
export function markerBlocksDelete(markerId: string | null | undefined, status: string | null | undefined, claimId?: string | null): boolean {
  if (!markerId) return false
  if (status === 'approved' && claimId === null) return false
  return !(typeof status === 'string' && STALE_MARKER_STATUSES.includes(status))
}

/** Soft entry-time sanity floor. Every 201 document type is issued with at
 *  least ~6 months of validity (NBI/police/barangay clearances run a year,
 *  drug/neuro-psych 6-12 months, APE/chest X-ray a year, LESC three years),
 *  so a proposed expiry inside this window is almost always a mis-typed date
 *  rather than a real one. The 2026-08-18 adoption audit found every single
 *  bad submission in the queue proposed *the day after it was filed* — which
 *  is exactly the date input's own `min`, i.e. someone tapped the first
 *  allowed value. This is a WARNING, never a block: a genuinely short-dated
 *  document (a re-issued clearance about to lapse again) must still be
 *  fileable. */
export const RENEWAL_SHORT_VALIDITY_DAYS = 60

export type RenewalDateWarning = {
  /** `very_soon` = inside RENEWAL_SHORT_VALIDITY_DAYS; `not_later` = the
   *  proposed date does not extend the expiry already on file (approval
   *  would close it as already-current, so it helps nobody). */
  kind: 'very_soon' | 'not_later'
  /** Days from today to the proposed expiry (0 = today, negative = past). */
  days: number
  message: string
}

/**
 * Soft sanity check on a proposed renewal expiry, shown under the date field
 * as the supervisor/guard types. Pure so both the dialog and any later
 * reviewer-side surface read the same rule. Returns null when the date looks
 * ordinary (or is not yet a complete date).
 *
 * `not_later` outranks `very_soon`: a date that doesn't extend the record is
 * the more actionable problem, and the two nearly always co-occur.
 */
export function renewalDateWarning(input: {
  /** YYYY-MM-DD as typed; '' / partial while the user is still entering. */
  proposedExpiry: string
  /** Expiry currently on file, or null when the guard has no dated record. */
  currentExpiry: string | null
  /** PHT today (YYYY-MM-DD). */
  today: string
}): RenewalDateWarning | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.proposedExpiry)) return null
  const days = daysBetween(input.today, input.proposedExpiry)
  if (input.currentExpiry && input.proposedExpiry <= input.currentExpiry) {
    return {
      kind: 'not_later',
      days,
      message:
        'That date is not later than the expiry already on file. A renewal has to extend the '
        + 'expiry — check the date printed on the new document.',
    }
  }
  if (days <= RENEWAL_SHORT_VALIDITY_DAYS) {
    const when = days <= 0 ? 'today' : days === 1 ? 'tomorrow' : `only ${days} days away`
    return {
      kind: 'very_soon',
      days,
      message:
        `That is ${when}. Renewed 201 documents are normally valid for months — please check `
        + 'this is the expiry date printed on the new document, not the date you filed it.',
    }
  }
  return null
}

export type RenewalApprovalPlan =
  | { action: 'already_current' }
  | { action: 'write'; eventKind: 'renewed' | 'new_record'; remindedThresholds: number[] }

/**
 * Decide what an approval writes. Never moves a date backwards: if the
 * record's current expiry already >= the proposed one (an import or another
 * admin got there first), the submission closes as confirmed instead.
 * remindedThresholds reuses the importer's stamp semantics so a near-date
 * renewal can't flood the reminder sweep and a future date re-arms cleanly.
 */
export function planRenewalApproval(input: {
  currentExpiry: string | null
  proposedExpiry: string
  today: string
  reminderDays: number[]
}): RenewalApprovalPlan {
  if (input.currentExpiry != null && input.currentExpiry >= input.proposedExpiry) {
    return { action: 'already_current' }
  }
  return {
    action: 'write',
    eventKind: input.currentExpiry == null ? 'new_record' : 'renewed',
    remindedThresholds: crossedReminderTiers(input.proposedExpiry, input.today, input.reminderDays, []),
  }
}

/** A renewal claim (status 'approved' + claim_id set, stamped decided_at) older than this is STUCK: its apply never committed (a committed apply
 *  consumes the claim: claim_id NULL). Far past the apply RPC's 30 s statement timeout, so an in-flight apply is never mistaken for a stuck one. */
export const STALE_CLAIM_MINUTES = 5

/** The decided_at cutoff (ISO) before which a claim is stale at `nowMs`. */
export function staleClaimCutoffIso(nowMs: number): string {
  return new Date(nowMs - STALE_CLAIM_MINUTES * 60_000).toISOString()
}

/** True for a claimed-but-never-applied submission (approved, claim_id still set) whose claim is older than STALE_CLAIM_MINUTES. */
export function isStaleClaim(row: { status: string; claim_id: string | null; decided_at: string | null }, nowMs: number): boolean {
  if (row.status !== 'approved' || !row.claim_id || !row.decided_at) return false
  return Date.parse(row.decided_at) < Date.parse(staleClaimCutoffIso(nowMs))
}

/** Queue-aging tripwire: nudge when the oldest pending submission has waited
 *  longer than this. */
export const RENEWAL_AGING_THRESHOLD_DAYS = 3
/** Re-nudge cadence while the queue stays aged. */
export const RENEWAL_AGING_RENUDGE_DAYS = 7

export type Doc201RenewalAgingDecision =
  | { kind: 'fresh' }
  | { kind: 'skip_renudge' }
  | { kind: 'nudge'; oldestDays: number; pendingCount: number }

/** Same decide-shape as decideDoc201ImportReminder (fresh / skip / nudge). */
export function decideDoc201RenewalAging(input: {
  /** PHT date (YYYY-MM-DD) of the oldest pending submission, or null when none. */
  oldestPendingSubmittedOn: string | null
  pendingCount: number
  /** app_settings cursor `doc201.renewal_aging.last_nudge_date`, '' = never. */
  lastNudgeDate: string
  today: string
}): Doc201RenewalAgingDecision {
  if (!input.oldestPendingSubmittedOn || input.pendingCount === 0) return { kind: 'fresh' }
  const oldestDays = daysBetween(input.oldestPendingSubmittedOn, input.today)
  if (oldestDays <= RENEWAL_AGING_THRESHOLD_DAYS) return { kind: 'fresh' }
  const lastNudge = (input.lastNudgeDate ?? '').trim()
  if (lastNudge && daysBetween(lastNudge, input.today) < RENEWAL_AGING_RENUDGE_DAYS) {
    return { kind: 'skip_renudge' }
  }
  return { kind: 'nudge', oldestDays, pendingCount: input.pendingCount }
}

/** Whether a submission was filed by the subject employee themself.
 *  Match against BOTH user_id and linked_user_ids — a guard can sign in via
 *  any linked Google account (aliasMatchOr invariant), so comparing
 *  submitted_by to a single id under-detects. */
export function isSelfSubmittedBy(
  submittedBy: string | null,
  employee: { userId: string | null; linkedUserIds: string[] | null },
): boolean {
  if (!submittedBy) return false
  if (employee.userId === submittedBy) return true
  return (employee.linkedUserIds ?? []).includes(submittedBy)
}

/** Adds `years` calendar years to a `YYYY-MM-DD` date string.
 *
 *  Clamps a 29 Feb base onto 28 Feb when the target year is not a leap year
 *  — a naive `setUTCFullYear` round-trip silently rolls it to 1 March
 *  instead, which is the wrong month on a document. Used by the renewal
 *  review presets, whose whole point is a one-tap "same day, N years on".
 *
 *  Returns null for anything that is not a complete date string, so a caller
 *  can render nothing rather than a bogus preset. */
export function plusYearsIso(iso: string | null, years: number): string | null {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null
  const [y, m, d] = iso.split('-').map(Number)
  const targetYear = y + years
  // Day 0 of month `m` (1-based) is the last day of month `m` — so this is
  // the day count of the target month in the TARGET year.
  const daysInTargetMonth = new Date(Date.UTC(targetYear, m, 0)).getUTCDate()
  const day = Math.min(d, daysInTargetMonth)
  return `${String(targetYear).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** How the submitter says the document states its own validity. Which one
 *  applies is a property of the paper, not a preference: a police or NBI
 *  clearance prints "VALID UNTIL <date>", while a barangay clearance usually
 *  prints only "Given this __ day of __" and leaves the expiry to be worked
 *  out from the issuing office's validity period. */
export type RenewalDateBasis = 'printed_expiry' | 'issue_date'

export type RenewalIssueDateProblem =
  /** An issue date in the future is not a date any office can have printed. */
  | { kind: 'future'; message: string }
  /** Issue + validity has already passed: the document is spent. Caught here
   *  so the submitter is told to fetch a new one instead of waiting days for
   *  a rejection that says the same thing. Six of the 27 renewals rejected on
   *  8–10 September 2026 were expired paper submitted in good faith. */
  | { kind: 'already_expired'; message: string; expiredOn: string }

/**
 * Check an issue date the way the reviewer eventually will, while the
 * submitter can still do something about it. Pure: the dialog and any
 * server-side re-check read one rule.
 *
 * `validityMonths` is the document type's own validity; when it is null
 * nothing can be computed and only the future check applies.
 */
export function renewalIssueDateProblem(input: {
  /** YYYY-MM-DD as typed; '' / partial while the user is still entering. */
  issueDate: string
  /** Expiry computed from issueDate + the type's validity, or null. */
  computedExpiry: string | null
  /** PHT today (YYYY-MM-DD). */
  today: string
}): RenewalIssueDateProblem | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.issueDate)) return null
  if (input.issueDate > input.today) {
    return {
      kind: 'future',
      message: 'That date is in the future. Enter the date printed on the document as the day it was issued.',
    }
  }
  if (input.computedExpiry && input.computedExpiry <= input.today) {
    return {
      kind: 'already_expired',
      expiredOn: input.computedExpiry,
      message:
        'This document has already expired — it ran out on '
        + `${input.computedExpiry}. Sending it in will not renew anything; you need a new one from the issuing office.`,
    }
  }
  return null
}

export type ReopenEligibility =
  | { ok: true }
  | { ok: false; error: string }

/**
 * Whether a rejected submission may be reopened (returned to `pending`).
 * Pure so the DB-reading server action and its tests share one rule set.
 *
 *  - Only a `rejected` submission can be reopened — approving, withdrawing or
 *    confirming-by-import are all terminal in the other direction already.
 *  - A newer submission for the same (employee, document type) pair means
 *    someone already resubmitted; reopening the stale rejected row would let
 *    two submissions for the same document coexist.
 *  - A foreign pending marker means another renewal for this document is
 *    already awaiting review — reopening would flip a second row to
 *    `pending` and violate `uq_drs_pending`, the partial unique index on
 *    `doc201_renewal_submissions (employee_id, document_type_id) WHERE
 *    status = 'pending'`, which the record's marker shadows.
 */
export function checkReopenEligibility(input: {
  status: Doc201RenewalStatus
  hasNewerSubmission: boolean
  foreignPendingMarker: boolean
}): ReopenEligibility {
  if (input.status !== 'rejected') return { ok: false, error: 'Only a rejected submission can be reopened.' }
  if (input.hasNewerSubmission) {
    return { ok: false, error: 'A newer submission exists for this document — reopen that one instead.' }
  }
  if (input.foreignPendingMarker) {
    return { ok: false, error: 'Another renewal for this document is already awaiting review.' }
  }
  return { ok: true }
}

/** Sanity ceiling for a document/licence number entering the register through
 *  the renewal path. The column is unbounded `text` and nothing validates the
 *  format at submit time, so this length check is the only gate; every real
 *  201 document number is an order of magnitude shorter. Mirrored as
 *  `maxLength` on the admin's input. */
export const RENEWAL_MAX_NUMBER_LENGTH = 100

export type CorrectedNumberResult =
  | { ok: true; value: string | null }
  | { ok: false; error: string }

/** Normalises an admin's correction to a submission's document number.
 *
 *  Blank (or whitespace-only) means "clear it" and becomes null — an admin
 *  who empties the field is saying the document carries no number, which is
 *  a legitimate state for several 201 types. The length cap is measured
 *  after trimming so trailing spaces pasted from a PDF can't fail it.
 *
 *  "The admin didn't touch this field at all" is NOT represented here — the
 *  caller signals that by omitting the input, and keeps the submitted value. */
export function normalizeCorrectedNumber(raw: string | null): CorrectedNumberResult {
  const trimmed = (raw ?? '').trim()
  if (trimmed.length === 0) return { ok: true, value: null }
  if (trimmed.length > RENEWAL_MAX_NUMBER_LENGTH) {
    return { ok: false, error: `The document number is too long — keep it under ${RENEWAL_MAX_NUMBER_LENGTH} characters.` }
  }
  return { ok: true, value: trimmed }
}
