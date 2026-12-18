'use server'

// Admin decisions on supervisor-submitted renewals. Approval is the ONLY
// path that writes the record from a submission: never moves a date
// backwards (planRenewalApproval), stamps reminder tiers with the importer's
// own semantics, copies the scan out of the supervisor-writable renewals/
// prefix into the canonical path, and writes a submission-sourced
// employee_document_events row so manual renewals finally show in the
// Renewed feed / profile history.
//
// Concurrency note (claim-first approve): a naive "write the record, then
// close the submission" order lets two concurrent approves both pass the
// `status === 'pending'` read-check and both write — a double-write. Instead
// every status flip out of 'pending' is CLAIMED FIRST via a guarded UPDATE
// (`.eq('status','pending')` + `.select('id').maybeSingle()`); a concurrent
// second caller's claim matches zero rows and gets a clean "already
// decided" error before touching storage or the record. For the
// record-writing path (approve → write), the claim flips status to
// 'approved' as the FIRST write, then the storage copy runs, then the
// record upsert + LESC dual-write + event insert run TOGETHER as one
// atomic RPC call (doc201_apply_renewal, see below) — if any of those
// three sub-steps fails, Postgres rolls all three back together, so the
// record can never end up updated with its event silently lost. If the
// RPC call itself fails (network, or a rolled-back transaction), we
// best-effort revert the submission back to 'pending' so a retry is
// possible (and — since the RPC is atomic, a retry can never see a
// half-applied record — a retry's own planRenewalApproval call correctly
// resolves to 'write' again, not a mislabeled 'already_current').

import { revalidatePath } from 'next/cache'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { createAdminClient, createAdminClientAs } from '@/lib/supabase/admin'
import { logAuditEvent } from '@/lib/audit-log'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { todayPHT, addDaysPHT } from '@/lib/datetime/pht'
import {
  planRenewalApproval, isSelfSubmittedBy, RENEWAL_MAX_YEARS_OUT, normalizeCorrectedNumber,
  checkReopenEligibility, isStaleClaim, staleClaimCutoffIso,
  RENEWAL_CHANGED_WHILE_SAVING, RENEWAL_CHANGED_SINCE_OPENED,
} from '@/lib/doc201/renewal'
import { clearMarkerAndStub, recoverPendingMarker, stampPendingMarker } from '@/lib/doc201/renewal-server'
import { notifyGuardRenewalDecided, notifyGuardRenewalReopened } from '@/lib/doc201/renewal-notify'
import { isLicenseChanged } from '@/lib/doc201/license-changed'
import { UUID_RE } from '@/lib/doc201/copy-messages'
import { isDefiniteRefusal } from '@/lib/supabase/idempotency'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import {
  parseAddressDecision, parseApproverCheck, isAddressDocType, selectionKey, hasAnyAddressText,
  ADDRESS_CHECK_UNAVAILABLE, ADDRESS_CHANGED, ADDRESS_BULK_CONFIRM, ADDRESS_CHECK_NOT_RECORDED, ADDRESS_NONE_ON_FILE,
  type AddressDecisionInput, type AddressOutcome, type ParsedAddressDecision, type ApproverCheckInput, type ParsedApproverCheck,
} from '@/lib/doc201/renewal-address'
import { loadAddressOnFile, addressSnapshot } from '@/lib/doc201/renewal-address-server'
import {
  readAddressRow, readAddressRows, checkOnFileUnchanged, finishAddress,
  approverCheckPayload, callCheckedTransition, revertClaimChecked, type CheckedTransition,
} from './address-shared'

const BUCKET = 'employee-documents'
const ADMIN_PATH = '/dashboard/admin/deployment/expiring-files'
const PORTAL_PATH = '/dashboard/supervisors-portal/expiring-files'
const GUARD_DOCS_PATH = '/dashboard/documents'

const ALREADY_DECIDED_ERROR = 'This submission was already decided.'
const TAKEOVER_RETRY_ERROR = 'Could not reopen this stuck renewal. Please retry.'
const CHECK_ROW_ERROR = 'We could not confirm whether the renewal was applied. Reload the page and check the document before doing anything else.'
const ALREADY_APPLIED_ERROR = 'This renewal was already applied — approve it to finish, or ask HR.'
const NO_LONGER_HOLDS_ERROR = 'This submission no longer holds the document — reject it.'
const LICENSE_CHANGED_WHILE_APPROVING = 'The licence expiry changed while you were approving. Refresh and review this renewal again.'

/** Round-trips y/m/d through Date.UTC to reject calendar-impossible dates
 *  (e.g. 2026-13-45, 2026-02-30) that the `\d{4}-\d{2}-\d{2}` format check
 *  alone lets through — same pattern as lib/idof-import/dates.ts:toIso. */
function isValidCalendarDate(iso: string): boolean {
  const [y, m, d] = iso.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

type DecideResult =
  // `address` is present only when the renewal carried a different address: what became of the approver's decision (see finishAddress).
  | { ok: true; outcome: 'approved' | 'already_current' | 'rejected' | 'reopened'; address?: AddressOutcome }
  | { error: string }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadSubmission(admin: any, id: string) {
  // The id is caller text: a non-UUID is "not found" before any query, and is never logged (h14).
  if (!UUID_RE.test(id)) return null
  // `rev` is the database-kept revision (every UPDATE bumps it): the decisions below are bound to the revision they loaded.
  const { data, error } = await admin
    .from('doc201_renewal_submissions')
    .select(`id, status, rev, employee_id, document_type_id, detachment_id, submitted_by, submitted_at,
             proposed_expiry, issue_date, document_number, file_path, file_name, file_size, mime_type,
             rejected_reason, decided_by, decided_at, applied_claim_id, claim_id,
             document_types!document_type_id(key, label, reminder_days),
             employees!employee_id(full_name, user_id, linked_user_ids)`)
    .eq('id', id).maybeSingle()
  // A failed read (a stack where the rev column is not live yet included) must not look like "Submission not found.": say so in the log.
  if (error) console.error('[doc201] renewal submission read failed', { submissionId: id, code: error.code })
  return data
}

/** Fires the guard's personal "your renewal was decided" notification, but
 *  ONLY when this submission was self-filed by the subject guard (never for
 *  a supervisor-submitted row). Shared by approveRenewal + rejectRenewal so
 *  the isSelfSubmittedBy gate + notifyGuardRenewalDecided call shape lives
 *  in one place. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function notifyGuardIfSelf(
  admin: any, sub: any, outcome: 'approved' | 'rejected',
  extra: { newExpiry?: string; reason?: string; submittedExpiry?: string } = {},
): Promise<void> {
  if (!isSelfSubmittedBy(sub.submitted_by ?? null, {
    userId: sub.employees?.user_id ?? null,
    linkedUserIds: sub.employees?.linked_user_ids ?? null,
  })) return
  await notifyGuardRenewalDecided(admin as never, {
    employeeId: sub.employee_id,
    docLabel: sub.document_types?.label ?? 'Document',
    outcome,
    ...extra,
  }).catch(() => {})
}

/** Same self-submitted gate as `notifyGuardIfSelf`, for the reopen kind —
 *  kept separate because it fires a different notification kind
 *  (`doc201_renewal.reopened`, not `self_decided`) with different copy. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function notifyGuardReopenIfSelf(admin: any, sub: any): Promise<void> {
  if (!isSelfSubmittedBy(sub.submitted_by ?? null, {
    userId: sub.employees?.user_id ?? null,
    linkedUserIds: sub.employees?.linked_user_ids ?? null,
  })) return
  await notifyGuardRenewalReopened(admin as never, {
    employeeId: sub.employee_id,
    docLabel: sub.document_types?.label ?? 'Document',
  }).catch(() => {})
}

/**
 * Best-effort revert of a claimed approve back to 'pending' when a later
 * write-phase step fails. The revert is guarded by THIS attempt's claim id
 * (status still 'approved' AND claim_id = claimId): a committed apply
 * consumed the claim (claim_id NULL, applied_claim_id = claimId), so the
 * revert misses instead of undoing it, and it can never hit another
 * attempt's claim. It DOES log to the server console on failure (both a
 * thrown exception and a Postgrest-style `{ error }` response are failure
 * channels here — the query builder doesn't throw for ordinary query errors,
 * it resolves with `{ error }`), because a submission stuck in 'approved'
 * with its write phase unapplied needs a human to notice (the queue shows it as stuck after STALE_CLAIM_MINUTES and approve / reject take it over: takeOverStaleClaim).
 *
 * 'did THIS attempt commit?' is read from the submission row:
 * applied_claim_id = claimId. With `outcomeUnknown` (the apply RPC's outcome
 * is unknown: a lost response or a connection-class error, so it may have
 * COMMITTED) that read comes first; a failed read does not stop the revert
 * (it is safe either way: a commit that won made the revert miss, a revert
 * that won makes the in-flight apply raise doc201_claim_lost).
 *   'reverted': the revert returned the row, or it missed because the row is
 *               no longer this attempt's claim and this attempt never applied.
 *   'applied':  this attempt's apply committed; nothing was reverted and the
 *               caller finishes the success tail.
 *   'unknown':  the revert errored or threw (or missed with the applied read
 *               failing) and this attempt's commit cannot be ruled out: the
 *               caller tells the reviewer to reload and check.
 * Without `outcomeUnknown` (the copy failed before the RPC ran, or the RPC
 * definitely rolled back) the first read is skipped.
 */
async function revertClaimToPending(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  submissionId: string,
  claimId: string,
  outcomeUnknown: boolean,
): Promise<'reverted' | 'applied' | 'unknown'> {
  // Did THIS attempt's apply commit? (the row carries the id of the attempt that applied)
  const readApplied = async (): Promise<'applied' | 'not_applied' | 'unreadable'> => {
    try {
      const { data, error } = await admin
        .from('doc201_renewal_submissions')
        .select('applied_claim_id')
        .eq('id', submissionId).maybeSingle()
      if (error || !data) {
        console.error('[doc201] could not read whether this attempt applied', { submissionId, code: error?.code })
        return 'unreadable'
      }
      return data.applied_claim_id === claimId ? 'applied' : 'not_applied'
    } catch (err) {
      console.error('[doc201] could not read whether this attempt applied', { submissionId, error: err })
      return 'unreadable'
    }
  }
  if (outcomeUnknown && (await readApplied()) === 'applied') return 'applied'
  let failed = false
  try {
    const { data: reverted, error } = await admin
      .from('doc201_renewal_submissions')
      .update({ status: 'pending', claim_id: null, approved_expiry: null, decided_by: null, decided_at: null, updated_at: new Date().toISOString() })
      .eq('id', submissionId).eq('status', 'approved').eq('claim_id', claimId)
      .select('id').maybeSingle()
    if (!error && reverted) return 'reverted'
    if (error) {
      failed = true
      console.error('[doc201] failed to revert claim to pending', { submissionId, error })
    }
  } catch (err) {
    failed = true
    console.error('[doc201] failed to revert claim to pending', { submissionId, error: err })
  }
  // An error / throw, or a miss: only the row says whether this attempt's apply committed (it consumed the claim, so a miss may be that).
  const applied = await readApplied()
  if (applied === 'applied') return 'applied'
  // A miss with a readable row that is not ours: the row moved on, nothing of this attempt is pending. Anything else cannot be told apart from a stuck claim.
  return failed || applied === 'unreadable' ? 'unknown' : 'reverted'
}

/**
 * Takes over a STALE claim (approved + claim_id set, older than STALE_CLAIM_MINUTES: #2745, #2748): the claiming attempt died (a revert that
 * timed out behind the apply's lock, a claim whose response was lost and committed after the retry advice) and nothing was applied, so the
 * row would otherwise stay approved forever with approve and reject both refusing it. The take-over is the same guarded compare-and-swap back
 * to 'pending' as revertClaimToPending (status approved AND claim_id = the stale claim, plus the age guard), after which the caller runs its
 * normal pending flow unchanged. Safe against an apply still in flight (past the apply RPC's 30 s statement timeout, so only a wedged
 * session): doc201_apply_renewal consumes the claim with `UPDATE ... WHERE status = 'approved' AND claim_id = p.claim_id` and raises
 * doc201_claim_lost when it matches nothing (20270108100500), so once this put the row back (claim_id NULL) the late apply rolls back instead
 * of committing, and if the apply commits first it consumed the claim (claim_id NULL) so this swap misses and the row reads as decided.
 * An address document goes through the checked revert (it also drops the attempt's private check row and tombstones the attempt).
 * The stuck attempt's scan copy cannot be removed here: its destination key lived only in that attempt. The retry copies to a fresh key, so
 * nothing collides, and the old copy is an unreferenced file (the same leftover a crashed process leaves anywhere in this flow).
 * Returns the reloaded row; anything that is not pending afterwards (the row moved on, or the swap missed) is "already decided".
 */
async function takeOverStaleClaim(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  stale: any,
  actorId: string,
// eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ sub: any } | { error: string }> {
  const staleClaimId: string = stale.claim_id
  // Whether OUR swap put the row back (it clears the previous reviewer's decision, so it leaves an audit trail below).
  let swapped = false
  try {
    if (isAddressDocType(stale.document_types?.key)) {
      const reverted = await revertClaimChecked(admin, stale.id, staleClaimId)
      if (reverted === 'unknown') return { error: CHECK_ROW_ERROR }
      // 'cancelled' = someone else already cleared the claim: not ours to credit.
      swapped = reverted === 'reverted'
    } else {
      const { data, error } = await admin
        .from('doc201_renewal_submissions')
        .update({ status: 'pending', claim_id: null, approved_expiry: null, decided_by: null, decided_at: null, updated_at: new Date().toISOString() })
        .eq('id', stale.id).eq('status', 'approved').eq('claim_id', staleClaimId).lt('decided_at', staleClaimCutoffIso(Date.now()))
        .select('id').maybeSingle()
      // A transport error is an unknown outcome: the reload below decides how to proceed, but only a returned row proves this caller's swap committed.
      if (error) console.error('[doc201] failed to take over a stale claim', { submissionId: stale.id, error })
      swapped = !!data
    }
  } catch (err) {
    console.error('[doc201] failed to take over a stale claim', { submissionId: stale.id, error: err })
  }
  // The take-over cleared another reviewer's decision: record whose it was and who took it over. Logged right after our committed swap, before the reload can return early.
  if (swapped) {
    await logAuditEvent({
      action: 'doc201_renewal.take_over_stale_claim', resourceType: 'doc201_renewal_submissions', resourceId: stale.id,
      metadata: {
        claimId: staleClaimId, takenOverBy: actorId,
        previousDecidedBy: stale.decided_by ?? null, previousDecidedAt: stale.decided_at ?? null,
      },
    }).catch(() => {})
  }
  const fresh = await loadSubmission(admin, stale.id)
  if (!fresh) return { error: 'Submission not found.' }
  // The same stale claim still owns the row: the swap did not commit (a timeout), so this is retryable, not "already decided".
  if (fresh.status === 'approved' && fresh.claim_id === staleClaimId) return { error: TAKEOVER_RETRY_ERROR }
  if (fresh.status !== 'pending') return { error: ALREADY_DECIDED_ERROR }
  // Bound to the revision this take-over's own swap produced: the stale row's rev + 1 (the rev trigger adds exactly one per UPDATE, and the swap is one
  // UPDATE). A pending row at any other revision was rejected / reopened / edited in the gap, so the reviewer never saw it: refresh, never claim it.
  if (Number(fresh.rev) !== Number(stale.rev) + 1) return { error: RENEWAL_CHANGED_SINCE_OPENED }
  return { sub: fresh }
}

/**
 * Mirror of `revertClaimToPending`, for the opposite direction: a reopen's
 * claim (rejected → pending) succeeded but the marker restore after it
 * failed, so the claim must be undone back to 'rejected' with the ORIGINAL
 * decision fields (captured by the caller BEFORE the claim) — never left
 * half-reopened. Fenced on the reopen's OWN revision (`reopenRev`, handed back
 * by the guarded forward write): only a row still pending at exactly that
 * revision is reverted, so a later reject / reopen / promise edit / merge is
 * never undone, and the restored reason / actor / time are the ones read at
 * the rejected revision the reopen was fenced on (provably the latest).
 *   'reverted': the row went back to rejected.
 *   'missed':   zero rows matched: the row moved on and may be pending WITHOUT its marker (the caller runs the stamp recovery).
 *   'failed':   an error or a throw (logged): the row may or may not have reverted, nothing proves it moved on.
 * Same never-throw-to-the-caller contract as `revertClaimToPending`.
 */
async function revertReopenToRejected(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  submissionId: string,
  reopenRev: number,
  original: { rejectedReason: string | null; decidedBy: string | null; decidedAt: string | null },
): Promise<'reverted' | 'missed' | 'failed'> {
  try {
    const { data, error } = await admin
      .from('doc201_renewal_submissions')
      .update({
        status: 'rejected', rejected_reason: original.rejectedReason,
        decided_by: original.decidedBy, decided_at: original.decidedAt,
        updated_at: new Date().toISOString(),
      })
      .eq('id', submissionId).eq('status', 'pending').eq('rev', reopenRev)
      .select('id')
    if (error) {
      console.error('[doc201] failed to revert reopen to rejected', { submissionId, error })
      return 'failed'
    }
    return (data?.length ?? 0) > 0 ? 'reverted' : 'missed'
  } catch (err) {
    console.error('[doc201] failed to revert reopen to rejected', { submissionId, error: err })
    return 'failed'
  }
}

/** Best effort: remove the scan copied into the document store when the apply rolled back or the claim was lost (the renewals/ original stays on the submission). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function removeOrphanedCopyOf(admin: any, submissionId: string, destKey: string): Promise<void> {
  try {
    const { error: rmErr } = await admin.storage.from(BUCKET).remove([destKey])
    if (rmErr) console.error('[doc201] failed to remove the orphaned scan copy', { submissionId, error: rmErr })
  } catch (err) {
    console.error('[doc201] failed to remove the orphaned scan copy', { submissionId, error: err })
  }
}

type ApproveInput = {
  submissionId: string
  correctedExpiry?: string
  // `correctedNumber` ABSENT means "the admin didn't touch the number" and the
  // submitted value is kept; present-but-blank means "clear it". Same
  // absent-vs-present contract `correctedExpiry` already uses.
  correctedNumber?: string | null
  address?: AddressDecisionInput
  /** The approver's own address check (an address document whose uploader did not propose a different address). */
  addressCheck?: ApproverCheckInput
  /** The submission revision (`rev`) the reviewer's page showed (RenewalQueueRow.rev). When present the approval is refused unless the row is still at
   *  exactly that revision: a renewal rejected and reopened (or edited) after the panel opened is not approved. Absent = a caller that never read it
   *  (an older open tab): the approval binds only to the revision it loads itself. */
  expectedRev?: number
}

/** The answer of a checked transition as the approver reads it. `null` = it won (`ok`): carry on. */
function checkedFailure(t: CheckedTransition, over: { other?: string } = {}): string | null {
  switch (t.kind) {
    case 'ok': return null
    case 'already_decided': return ALREADY_DECIDED_ERROR
    case 'rev_changed': return RENEWAL_CHANGED_SINCE_OPENED
    case 'changed': return ADDRESS_CHANGED
    case 'refused': return ADDRESS_CHECK_NOT_RECORDED
    case 'unavailable': return ADDRESS_CHECK_UNAVAILABLE
    case 'uncertain': return CHECK_ROW_ERROR
    case 'no_event': return NO_LONGER_HOLDS_ERROR
    default: return over.other ?? ADDRESS_CHECK_UNAVAILABLE
  }
}

/** `bulk` is set ONLY by bulkApproveRenewals (through the module-private approveBulkRow): the public action passes null, so a caller can never claim a
 *  bulk confirmation or a bulk flag. */
async function approveCore(
  user: { id: string },
  input: ApproveInput,
  bulk: { addressChecked: boolean; stamp: string | null } | null,
): Promise<DecideResult> {
  const gateRes = await requireAdminSectionEdit('deployment', 'approve document renewals')
  if (!gateRes.ok) return { error: gateRes.error }
  const admin = createAdminClient()

  let sub = await loadSubmission(admin as any, input.submissionId)
  if (!sub) return { error: 'Submission not found.' }
  // The revision the reviewer OPENED, compared BEFORE any take-over (which bumps rev) and before every exit; the take-over then accepts only the
  // revision its own swap produced, and the claims and both already-current closers below bind to the revision loaded here (sub.rev), so a change
  // after this point is refused by the database write itself. A present value that is not a positive integer fails closed.
  if (input.expectedRev !== undefined && (!Number.isSafeInteger(input.expectedRev) || input.expectedRev < 1 || input.expectedRev !== Number(sub.rev))) {
    return { error: RENEWAL_CHANGED_SINCE_OPENED }
  }
  if (isStaleClaim(sub, Date.now())) {
    const took = await takeOverStaleClaim(admin, sub, user.id)
    if ('error' in took) return took
    sub = took.sub
  }
  if (sub.status !== 'pending') return { error: ALREADY_DECIDED_ERROR }

  // ---- address check (plan F5, R11). Right after the status check and BEFORE every exit (the lost-response recovery, the already-current close,
  // the write path), so no exit can close a row that proposes a different address without a validated decision. ANY failed read of the address
  // row (a missing table included) approves nothing. The decision itself is applied AFTER the approval commits (finishAddress below).
  const addrRead = await readAddressRow(admin, sub.id)
  if (!addrRead.ok) return { error: ADDRESS_CHECK_UNAVAILABLE }
  let addressPlan: ParsedAddressDecision | null = null
  if (addrRead.row?.address_check === 'different') {
    const parsed = parseAddressDecision(input.address)
    if ('error' in parsed) return { error: parsed.error }
    addressPlan = parsed.value
    if (addressPlan.decision === 'applied') {
      // Fast feedback only: the RPC repeats this compare-and-swap atomically with the write.
      const fresh = await checkOnFileUnchanged(sub.employee_id, addressPlan.expected, 'approveRenewal: requireAdminSectionEdit(deployment)')
      if (fresh === 'changed') return { error: ADDRESS_CHANGED }
      if (fresh === 'unavailable') return { error: ADDRESS_CHECK_UNAVAILABLE }
    }
  }

  // ---- the approver's own check (F5): an address document whose uploader did NOT propose a different address is not approved until the approver
  // ticked "matches" or typed the address shown. Nothing is claimed or written before it parses and its baseline is fresh.
  const typeKey: string = sub.document_types?.key
  const needsCheck = typeof typeKey === 'string' && isAddressDocType(typeKey) && addrRead.row?.address_check !== 'different'
  let checkPlan: ParsedApproverCheck | null = null
  if (needsCheck) {
    if (bulk) {
      // Bulk: only a "matches" against the CURRENT address on file, and only with the confirmation of exactly this id set (checked by the caller),
      // bound to the stamp of the address the reviewer's page was loaded with.
      if (bulk.addressChecked !== true || !bulk.stamp) return { error: ADDRESS_BULK_CONFIRM }
      let current: Awaited<ReturnType<typeof loadAddressOnFile>> = null
      try { current = await loadAddressOnFile(sub.employee_id, 'approveRenewal: requireAdminSectionEdit(deployment)') } catch { return { error: ADDRESS_CHECK_UNAVAILABLE } }
      if (!current) return { error: ADDRESS_CHECK_UNAVAILABLE }
      if (!hasAnyAddressText(current)) return { error: ADDRESS_NONE_ON_FILE }
      // An edit between the page load and this read would otherwise become the row's expected value and pass the database compare.
      if (addressSnapshot(sub.employee_id, current) !== bulk.stamp) return { error: ADDRESS_CHANGED }
      checkPlan = { kind: 'matches', expected: current }
    } else {
      const parsed = parseApproverCheck(input.addressCheck)
      if (!('ok' in parsed)) return { error: parsed.error }
      checkPlan = parsed.value
      // Fast feedback only: the database repeats this compare atomically with the claim.
      const fresh = await checkOnFileUnchanged(sub.employee_id, checkPlan.expected, 'approveRenewal: requireAdminSectionEdit(deployment)')
      if (fresh === 'changed') return { error: ADDRESS_CHANGED }
      if (fresh === 'unavailable') return { error: ADDRESS_CHECK_UNAVAILABLE }
    }
  }
  const checkJson = checkPlan ? approverCheckPayload(checkPlan, bulk !== null) : null
  // After the approval committed: the F4 decision of a proposed address, or the save of an approver's correction (the database logged the check
  // itself, at publication; nothing here logs it).
  const finishAfterApproval = async (): Promise<AddressOutcome | undefined> => {
    if (addressPlan) return finishAddress(admin, { submissionId: sub.id, employeeId: sub.employee_id, userId: user.id, plan: addressPlan })
    if (checkPlan?.kind === 'corrected') {
      return finishAddress(admin, {
        submissionId: sub.id, employeeId: sub.employee_id, userId: user.id, source: 'correction',
        plan: { decision: 'applied', value: checkPlan.value, expected: checkPlan.expected, scanChecked: true },
      })
    }
    return undefined
  }

  const today = todayPHT()
  if (input.correctedExpiry !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.correctedExpiry)) {
      return { error: 'Invalid corrected expiry date.' }
    }
    if (!isValidCalendarDate(input.correctedExpiry)) {
      return { error: 'That date does not exist — check the year, month, and day.' }
    }
    if (input.correctedExpiry <= today) {
      return { error: 'The corrected expiry date must be in the future.' }
    }
  }
  const effectiveExpiry: string = input.correctedExpiry ?? sub.proposed_expiry

  const submittedNumber: string | null = sub.document_number ?? null
  let effectiveNumber: string | null = submittedNumber
  if (input.correctedNumber !== undefined) {
    const norm = normalizeCorrectedNumber(input.correctedNumber)
    if (!norm.ok) return { error: norm.error }
    effectiveNumber = norm.value
  }
  const numberCorrected = effectiveNumber !== submittedNumber

  const isLesc = typeKey === 'security_license'

  // Current authoritative expiry: the record for the record-backed doc types; the
  // employees column for LESC (its record row is a stub until now).
  const { data: rec, error: recErr } = await (admin as any)
    .from('employee_document_records')
    .select('id, expiry_date, file_path, pending_renewal_id')
    .eq('employee_id', sub.employee_id).eq('document_type_id', sub.document_type_id).maybeSingle()
  // A failed read is not "no record": without this the marker guard below would tell HR to reject a
  // submission that is fine. Retryable, and nothing has been claimed yet.
  if (recErr) return { error: 'Could not verify the document. Please retry.' }
  // The submission must still hold the document: every legitimate pending
  // submission has its marker stamped on the (employee, type) record (submit and
  // reopen both stamp it, and compensate when they can't). A missing record or a
  // different marker means a hand type change moved the document away (or the
  // stamp failed and its cleanup did too) — approving would write a record at
  // the old type. Runs before ANY claim, including the already-current close.
  //
  // One exception: doc201_apply_renewal can COMMIT (record written, marker
  // cleared, a 'renewed'/'new_record' event inserted with this submission_id,
  // LESC dual-write included) and still lose its response. The rpcErr handler
  // below then puts the submission back to pending and asks for a retry, which
  // would land here with the marker gone and tell HR to reject a renewal that
  // was in fact applied. So before refusing, look for that event: if it exists
  // the write already happened — just close the submission as approved (no
  // storage copy, no second RPC). Only with no such event is the refusal right.
  // The durable event of this submission (the proof that an apply committed), or why it cannot be read.
  const readAppliedEvent = async (): Promise<{ ok: true; applied: { new_expiry: string | null } | null } | { ok: false }> => {
    const { data: applied, error: appliedErr } = await (admin as any)
      .from('employee_document_events')
      .select('id, new_expiry')
      .eq('submission_id', sub.id).limit(1).maybeSingle()
    // Only a successful lookup that finds no event may refuse; a failed one could be hiding the very
    // event that proves the renewal was applied.
    return appliedErr ? { ok: false } : { ok: true, applied: applied ?? null }
  }
  // The lost-response recovery: the apply committed, so close the submission as approved (no storage copy, no second RPC). For an address document the
  // close and its check row are ONE database transaction (a plain UPDATE could approve it with no check).
  const recoverApplied = async (applied: { new_expiry: string | null }): Promise<DecideResult> => {
    const recoveredExpiry: string = applied.new_expiry ?? sub.proposed_expiry
    if (checkPlan) {
      const t = await callCheckedTransition(admin, 'doc201_renewal_recover_approved_checked', {
        p_submission: sub.id, p_actor: user.id, p_attempt: crypto.randomUUID(), p_expiry: recoveredExpiry, p_check: checkJson,
      })
      // One transaction: either it committed with its published row, or nothing happened (a retry stops at the status guard).
      const fail = checkedFailure(t)
      if (fail) return { error: fail }
    } else {
      const { data: recovered, error: recoverErr } = await (admin as any)
        .from('doc201_renewal_submissions')
        .update({ status: 'approved', approved_expiry: recoveredExpiry, decided_by: user.id, decided_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq('id', sub.id).eq('status', 'pending')
        .select('id').maybeSingle()
      if (recoverErr || !recovered) return { error: ALREADY_DECIDED_ERROR }
    }
    if (sub.detachment_id) {
      await notifySupervisors({
        allFailed: 'queue',
        type: 'doc201_renewal.decided', priority: 'medium', detachmentId: sub.detachment_id,
        filerUserId: sub.submitted_by,
        title: `Renewal approved — ${sub.employees?.full_name}`,
        body: `${sub.document_types?.label} renewal (new expiry ${recoveredExpiry}) was verified and applied.`,
        payload: { submissionId: sub.id, outcome: 'approved' },
      }).catch(() => {})
    }
    await notifyGuardIfSelf(admin, sub, 'approved', {
      newExpiry: recoveredExpiry,
      ...(recoveredExpiry !== sub.proposed_expiry ? { submittedExpiry: sub.proposed_expiry } : {}),
    })
    await logAuditEvent({
      action: 'doc201_renewal.approve', resourceType: 'doc201_renewal_submissions', resourceId: sub.id,
      metadata: { employeeId: sub.employee_id, newExpiry: recoveredExpiry, recoveredAfterLostResponse: true },
    }).catch(() => {})
    const address = await finishAfterApproval() // the durable event proves the renewal was applied: the address decision is allowed
    revalidatePath(ADMIN_PATH); revalidatePath(PORTAL_PATH); revalidatePath(GUARD_DOCS_PATH)
    return { ok: true, outcome: 'approved', ...(address ? { address } : {}) }
  }
  if (!rec || rec.pending_renewal_id !== sub.id) {
    const ev = await readAppliedEvent()
    if (!ev.ok) return { error: 'Could not verify the renewal. Please retry.' }
    if (!ev.applied) return { error: NO_LONGER_HOLDS_ERROR }
    return recoverApplied(ev.applied)
  }
  let currentExpiry: string | null = rec?.expiry_date ?? null
  // The RAW licence read for LESC (may be null): the compare-and-swap baseline sent to the RPC as prev_license.
  let licenseRead: string | null = null
  if (isLesc) {
    const { data: emp, error: empErr } = await (admin as any)
      .from('employees').select('license_expiry_date').eq('id', sub.employee_id).maybeSingle()
    // A failed read is not a null column, and a missing employee row is not a NULL licence: both are retryable and
    // nothing has been claimed yet.
    if (empErr || !emp) return { error: 'Could not verify the licence expiry. Please retry.' }
    // The licence is the authority for LESC (the record is only the attached scan): its value, INCLUDING null,
    // drives the plan, old_expiry and the CAS baseline. No fallback to the record's expiry — a cleared licence
    // beside a dated record must not close as already_current.
    licenseRead = emp.license_expiry_date ?? null
    currentExpiry = licenseRead
  }

  const plan = planRenewalApproval({
    currentExpiry,
    proposedExpiry: effectiveExpiry,
    today,
    reminderDays: sub.document_types?.reminder_days ?? [60, 30, 7],
  })

  if (plan.action === 'already_current') {
    // Now that the write path applies atomically via the RPC below, a
    // failed/retried approve can never land here with a half-applied
    // record — this branch is reachable only for its spec-intended
    // purpose: a genuine race where the biweekly importer or another admin
    // already carried the expiry forward before this approve ran. The close is
    // ONE transaction in doc201_close_submission_already_current: the guarded
    // claim (a concurrent second decision matches zero rows → already_decided),
    // the marker/stub clear (clearMarkerAndStub's work) and the carry of the
    // submission's hard-copy promise, receipts and collected marks to the
    // record's current generation (plan R9-1, R9-11a).
    if (checkPlan) {
      // An address document: the close and its check row are ONE transaction (the existing closer is called unchanged inside it).
      const t = await callCheckedTransition(admin, 'doc201_close_already_current_checked', {
        p_submission_id: sub.id, p_actor: user.id, p_attempt: crypto.randomUUID(),
        // expected_rev binds the close to the revision loaded above, as the claim below: a reject + reopen after the check cannot be confirmed.
        p_effective_expiry: effectiveExpiry, p_current_expiry: currentExpiry, p_check: { ...checkJson, expected_rev: sub.rev },
      })
      // The closer's own other statuses (no_longer_holds, changed, not_found, invalid) keep today's wording.
      const fail = checkedFailure(t, { other: 'Could not close the renewal. Please retry.' })
      if (fail) return { error: fail }
    } else {
      let closed: { data: any; error: any }
      try {
        closed = await (admin as any).rpc('doc201_close_submission_already_current', {
          p_submission_id: sub.id,
          p_actor: user.id,
          p_effective_expiry: effectiveExpiry,
          p_current_expiry: currentExpiry,
          p_expected_rev: sub.rev, // bound to the revision loaded above (a reject + reopen after the check is rev_changed, never confirmed)
        })
      } catch {
        return { error: 'Could not close the renewal. Please retry.' }
      }
      if (closed.error) return { error: 'Could not close the renewal. Please retry.' }
      const closeStatus = (closed.data as { status?: string } | null)?.status
      if (closeStatus === 'already_decided') return { error: ALREADY_DECIDED_ERROR }
      if (closeStatus === 'rev_changed') return { error: RENEWAL_CHANGED_SINCE_OPENED }
      if (closeStatus !== 'ok') return { error: 'Could not close the renewal. Please retry.' }
    }
    const address = await finishAfterApproval() // closed as confirmed_by_import: decidable
    revalidatePath(ADMIN_PATH); revalidatePath(PORTAL_PATH); revalidatePath(GUARD_DOCS_PATH)
    return { ok: true, outcome: 'already_current', ...(address ? { address } : {}) }
  }

  // ---- write-path plausibility gate: the date about to be WRITTEN — the
  // guard/supervisor's proposed date on a plain Approve, or the admin's
  // correction — must be future and inside the sanity ceiling. Checking
  // `effectiveExpiry` (not just correctedExpiry) closes the fast-path hole
  // where a row/bulk Approve would write a typo'd proposed date (e.g. 2199)
  // that only ever got validated as "future" at submit time. Runs AFTER the
  // already_current branch on purpose: a stale proposal an import already
  // overtook still closes cleanly as confirmed.
  if (effectiveExpiry <= today) {
    return { error: 'The proposed expiry is not in the future anymore — correct the date in the review panel or reject.' }
  }
  if (effectiveExpiry > addDaysPHT(today, RENEWAL_MAX_YEARS_OUT * 365)) {
    return { error: `The expiry to be written is more than ${RENEWAL_MAX_YEARS_OUT} years out — correct the date in the review panel or reject.` }
  }

  // ---- claim-first: flip pending → approved BEFORE any record/storage
  // write. This is the FIRST write of the write-path so a concurrent second
  // approve can never also pass — its own claim below will match zero rows.
  const claimId = crypto.randomUUID() // this attempt's identity: the apply RPC and the revert are bound to it
  // The revert of THIS attempt's claim. An address document goes through the checked revert (one transaction under the submission lock: it undoes the
  // claim AND deletes the private check row, and tombstones the attempt so a delayed or redelivered claim can never land); the rest through today's.
  const removeOrphanedCopy = (destKey: string) => removeOrphanedCopyOf(admin, sub.id, destKey)
  const revertClaim = (outcomeUnknown: boolean): Promise<'reverted' | 'cancelled' | 'applied' | 'unknown'> =>
    checkPlan ? revertClaimChecked(admin, sub.id, claimId) : revertClaimToPending(admin as any, sub.id, claimId, outcomeUnknown)
  if (checkPlan) {
    // Winning the claim and recording the check are ONE database transaction; the row stays private until the apply below commits.
    const t = await callCheckedTransition(admin, 'doc201_renewal_claim_approve_checked', {
      // expected_rev binds the claim to the revision loaded above: a reject / clear / reopen in between always invalidates this paused approval.
      p_submission: sub.id, p_actor: user.id, p_claim_id: claimId, p_expiry: effectiveExpiry, p_check: { ...checkJson, expected_rev: sub.rev },
    })
    if (t.kind === 'already_applied') {
      // The apply of this submission committed after we read it (a pending row with a durable event): only the recovery may approve it.
      const ev = await readAppliedEvent()
      if (!ev.ok) return { error: 'Could not verify the renewal. Please retry.' }
      if (!ev.applied) return { error: ALREADY_DECIDED_ERROR }
      return recoverApplied(ev.applied)
    }
    if (t.kind === 'uncertain') {
      // The reply was lost: the claim may have committed. Only the checked revert (under the lock, with a tombstone) can settle it.
      const settled = await revertClaimChecked(admin, sub.id, claimId)
      return { error: settled === 'reverted' || settled === 'cancelled' ? ADDRESS_CHECK_UNAVAILABLE : CHECK_ROW_ERROR }
    }
    // A definite refusal (incl. the RPC not existing yet) committed nothing: no revert call.
    const fail = checkedFailure(t)
    if (fail) return { error: fail }
  } else {
    const { data: claimed, error: claimErr } = await (admin as any)
      .from('doc201_renewal_submissions')
      .update({ status: 'approved', claim_id: claimId, approved_expiry: effectiveExpiry, decided_by: user.id, decided_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', sub.id).eq('status', 'pending').eq('rev', sub.rev)
      .select('id').maybeSingle()
    if (claimErr) {
      // A transport error may follow a COMMITTED claim (only its response was lost): undo it with this attempt's own claim id,
      // or the row stays approved with nothing applied. 'applied' cannot happen (the RPC never ran).
      if ((await revertClaimToPending(admin as any, sub.id, claimId, false)) === 'reverted') {
        return { error: 'Could not start the approval. Please retry.' }
      }
      return { error: CHECK_ROW_ERROR }
    }
    if (!claimed) {
      // The claim is bound to the revision loaded above. A miss is "decided" only when the row left pending; a row that is still pending
      // changed under the approver (a reject + reopen, a promise edit, a detachment merge): refresh, not "already decided".
      const { data: now, error: nowErr } = await (admin as any).from('doc201_renewal_submissions').select('status').eq('id', sub.id).maybeSingle()
      if (nowErr) console.error('[doc201] renewal status re-read failed', { submissionId: sub.id, code: nowErr.code })
      return { error: nowErr || now?.status === 'pending' ? RENEWAL_CHANGED_SINCE_OPENED : ALREADY_DECIDED_ERROR }
    }
  }

  // 1. Copy the scan out of the supervisor-writable renewals/ prefix into the
  //    canonical per-record path (the record must never point where a
  //    supervisor can delete). The renewals/ original stays on the submission.
  const destKey = `${sub.employee_id}/${sub.document_type_id}/${crypto.randomUUID()}-${(sub.file_name ?? 'scan').replace(/[^a-zA-Z0-9._-]+/g, '_')}`
  const { error: copyErr } = await admin.storage.from(BUCKET).copy(sub.file_path, destKey)
  if (copyErr) {
    // 'applied' cannot happen (the RPC never ran); 'unknown' means the claim may still be stuck approved.
    if ((await revertClaim(false)) === 'unknown') return { error: CHECK_ROW_ERROR }
    return { error: 'Could not copy the scan into the document store. Please retry.' }
  }

  // 2. Record upsert + LESC dual-write + submission-sourced event, ATOMIC.
  //    doc201_apply_renewal is a dumb writer (no decision logic — the plan
  //    above already decided what to write); it exists purely so these
  //    three statements commit or roll back together inside one Postgres
  //    transaction. Doing this as three separate JS round-trips (the
  //    original shape) let a failure between the record write and the
  //    event insert leave the record silently updated with its event lost
  //    — undetectable until someone notices the Renewed feed is missing a
  //    row. See migration 20260727090001_doc201_apply_renewal_rpc.sql.
  const { error: rpcErr, status: rpcStatus } = await (createAdminClientAs(user.id) as any).rpc('doc201_apply_renewal', {
    p: {
      employee_id: sub.employee_id,
      document_type_id: sub.document_type_id,
      submission_id: sub.id,
      expiry_date: effectiveExpiry,
      // Only set when the submitter entered an issue date rather than a
      // printed expiry. The RPC COALESCEs it, so a renewal without one never
      // erases an issue date already on the record.
      issue_date: sub.issue_date ?? null,
      document_number: effectiveNumber,
      file_path: destKey,
      file_name: sub.file_name,
      file_size: sub.file_size,
      mime_type: sub.mime_type,
      // The claim made above: the RPC locks the submission and refuses (doc201_claim_lost) unless it is still approved with this attempt's claim_id, expiry and reviewer.
      claim_id: claimId,
      claim_expiry: effectiveExpiry,
      reminded_thresholds: plan.remindedThresholds,
      updated_by: user.id,
      is_lesc: isLesc,
      event_kind: plan.eventKind,
      old_expiry: currentExpiry,
      new_expiry: effectiveExpiry,
      // Licence compare-and-swap (LESC only; the key is omitted otherwise): the RAW licence read above, never the
      // record's expiry. The RPC raises doc201_license_changed when the licence moved since this read.
      ...(isLesc ? { prev_license: { expiry_date: licenseRead } } : {}),
    },
  })
  // A lost response or connection-class error may follow a COMMITTED apply; a definite refusal (isDefiniteRefusal) rolled back.
  let appliedAfterLostResponse = false
  if (rpcErr && rpcErr.code === 'P0001' && rpcErr.message === 'doc201_claim_lost' && isDefiniteRefusal(rpcErr, rpcStatus)) {
    // The claim is no longer ours, or this payload was delivered twice and the first delivery committed (it consumed the claim and
    // the record points at destKey). The row says which: this attempt's applied_claim_id means the success tail, without deleting the scan.
    let appliedRead: { applied_claim_id: string | null } | null = null
    try {
      const { data, error } = await (admin as any).from('doc201_renewal_submissions').select('applied_claim_id').eq('id', sub.id).maybeSingle()
      if (!error && data) appliedRead = data
    } catch { /* an unreadable row is handled below */ }
    // Unreadable: keep the scan (it may be the record's) and have the reviewer check.
    if (!appliedRead) return { error: CHECK_ROW_ERROR }
    if (appliedRead.applied_claim_id === claimId) {
      appliedAfterLostResponse = true
    } else {
      // The row is someone else's now (a revert, reject or another reviewer got there first): the RPC wrote nothing, so NO plain revert
      // (it would hit their claim). The checked revert only ever touches THIS attempt (its private row and its tombstone), so it is safe here.
      if (checkPlan && (await revertClaimChecked(admin, sub.id, claimId)) === 'applied') {
        appliedAfterLostResponse = true
      } else {
        await removeOrphanedCopy(destKey)
        return { error: ALREADY_DECIDED_ERROR }
      }
    }
  } else if (rpcErr) {
    const outcome = await revertClaim(!isDefiniteRefusal(rpcErr, rpcStatus))
    if (outcome === 'unknown') return { error: CHECK_ROW_ERROR }
    // 'applied': the apply committed and only its response was lost, so fall through to the success tail below.
    if (outcome === 'applied') appliedAfterLostResponse = true
  }
  if (rpcErr && !appliedAfterLostResponse) {
    if (isLicenseChanged(rpcErr, rpcStatus)) {
      // A routine outcome now (a hand sync landed inside the approval round trip): the RPC rolled everything back, so
      // the scan copied above would be orphaned. Best effort; the renewals/ original stays on the submission.
      await removeOrphanedCopy(destKey)
      return { error: LICENSE_CHANGED_WHILE_APPROVING }
    }
    if (checkPlan && rpcErr.message === 'doc201_address_changed_before_apply' && isDefiniteRefusal(rpcErr, rpcStatus)) {
      // HR changed the address during the file copy: the publish trigger refused inside the apply, so the apply rolled back and the claim was reverted above.
      await removeOrphanedCopy(destKey)
      return { error: ADDRESS_CHANGED }
    }
    return { error: 'Could not apply the renewal. Please retry.' }
  }

  // Name every field the admin actually changed. An uncorrected approval keeps
  // the original wording verbatim, so only corrected approvals read differently.
  const expiryCorrected = effectiveExpiry !== sub.proposed_expiry
  const corrections: string[] = []
  if (expiryCorrected) corrections.push(`expiry — submitted ${sub.proposed_expiry}, recorded ${effectiveExpiry}`)
  if (numberCorrected) {
    corrections.push(`document no. — submitted ${submittedNumber ?? '(blank)'}, recorded ${effectiveNumber ?? '(blank)'}`)
  }

  if (sub.detachment_id) {
    await notifySupervisors({
      allFailed: 'queue',
      type: 'doc201_renewal.decided', priority: 'medium', detachmentId: sub.detachment_id,
      filerUserId: sub.submitted_by,
      title: `Renewal approved — ${sub.employees?.full_name}`,
      body: corrections.length > 0
        ? `${sub.document_types?.label} renewal was approved, with a correction: ${corrections.join('; ')}.`
        : `${sub.document_types?.label} renewal (new expiry ${effectiveExpiry}) was verified and applied.`,
      payload: {
        submissionId: sub.id, outcome: 'approved',
        ...(corrections.length > 0 ? { corrected: true } : {}),
      },
    }).catch(() => {})
  }
  await notifyGuardIfSelf(admin, sub, 'approved', {
    newExpiry: effectiveExpiry,
    ...(expiryCorrected ? { submittedExpiry: sub.proposed_expiry } : {}),
  })
  await logAuditEvent({
    action: 'doc201_renewal.approve', resourceType: 'doc201_renewal_submissions', resourceId: sub.id,
    metadata: {
      employeeId: sub.employee_id, newExpiry: effectiveExpiry, eventKind: plan.eventKind,
      ...(appliedAfterLostResponse ? { recoveredAfterLostResponse: true } : {}),
      correctedFrom: input.correctedExpiry ? sub.proposed_expiry : undefined,
      numberCorrectedFrom: numberCorrected ? submittedNumber : undefined,
      numberCorrectedTo: numberCorrected ? effectiveNumber : undefined,
    },
  }).catch(() => {})
  // doc201_apply_renewal committed (its event row exists): only now may the address decision be taken.
  const address = await finishAfterApproval()
  revalidatePath(ADMIN_PATH); revalidatePath(PORTAL_PATH); revalidatePath(GUARD_DOCS_PATH)
  return { ok: true, outcome: 'approved', ...(address ? { address } : {}) }
}

export const approveRenewal = withRateLimit(null, (user, input: ApproveInput): Promise<DecideResult> => approveCore(user, input, null))

/** One bulk row: the same per-row rate-limit accounting as before (a bulk call of N rows is 1 + N), with the bulk marker set by the server. NOT exported. */
const approveBulkRow = withRateLimit(null, (user, input: ApproveInput, bulk: { addressChecked: boolean; stamp: string | null }): Promise<DecideResult> => approveCore(user, input, bulk))

export const rejectRenewal = withRateLimit(null, async (
  user,
  input: { submissionId: string; reason: string },
): Promise<DecideResult> => {
  const gateRes = await requireAdminSectionEdit('deployment', 'reject document renewals')
  if (!gateRes.ok) return { error: gateRes.error }
  const reason = input.reason.trim()
  if (!reason) return { error: 'A rejection reason is required.' }
  const admin = createAdminClient()

  let sub = await loadSubmission(admin as any, input.submissionId)
  if (!sub) return { error: 'Submission not found.' }
  if (isStaleClaim(sub, Date.now())) {
    const took = await takeOverStaleClaim(admin, sub, user.id)
    if ('error' in took) return took
    sub = took.sub
  }
  if (sub.status !== 'pending') return { error: ALREADY_DECIDED_ERROR }

  // A pending row whose apply already committed must not be rejected: the employee would keep the applied data. Fail closed.
  // applied_claim_id is the apply's own stamp on the row; the event is the durable evidence for rows applied before it existed.
  if (sub.applied_claim_id) return { error: ALREADY_APPLIED_ERROR }
  const { data: applied, error: appliedErr } = await (admin as any)
    .from('employee_document_events')
    .select('id')
    .eq('submission_id', sub.id).limit(1).maybeSingle()
  if (appliedErr) return { error: 'Could not verify the renewal. Please retry.' }
  if (applied) return { error: ALREADY_APPLIED_ERROR }

  // Claim-first: reject's post-claim work (clearMarkerAndStub) is idempotent
  // (it matches on `pending_renewal_id = sub.id`, a no-op once already
  // cleared), so claiming before it is safe — there's no partial-write
  // scenario to revert here, unlike approve's storage-copy + record-upsert
  // sequence.
  const { data: claimed, error: claimErr } = await (admin as any)
    .from('doc201_renewal_submissions')
    .update({ status: 'rejected', rejected_reason: reason, decided_by: user.id, decided_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', sub.id).eq('status', 'pending')
    .select('id').maybeSingle()
  if (claimErr || !claimed) return { error: ALREADY_DECIDED_ERROR }

  // Guard returns to Expired; scan retained for audit. The claim above is the decision, so a cleanup failure
  // (already logged by the helper) does not change what the admin sees; a marker left behind blocks the guard's next submission until cleared by hand (#2619).
  await clearMarkerAndStub(admin as any, sub)

  if (sub.detachment_id) {
    await notifySupervisors({
      allFailed: 'queue',
      type: 'doc201_renewal.decided', priority: 'medium', detachmentId: sub.detachment_id,
      filerUserId: sub.submitted_by,
      title: `Renewal rejected — ${sub.employees?.full_name}`,
      body: `${sub.document_types?.label} renewal was rejected: ${reason}`,
      payload: { submissionId: sub.id, outcome: 'rejected', reason },
    }).catch(() => {})
  }
  await notifyGuardIfSelf(admin, sub, 'rejected', { reason })
  await logAuditEvent({
    action: 'doc201_renewal.reject', resourceType: 'doc201_renewal_submissions', resourceId: sub.id,
    metadata: { reason },
  }).catch(() => {})
  revalidatePath(ADMIN_PATH); revalidatePath(PORTAL_PATH); revalidatePath(GUARD_DOCS_PATH)
  return { ok: true, outcome: 'rejected' }
})

// Recovery affordance: a submission REJECTED for a typo'd date (or any other
// fixable reason) can be reopened instead of forcing the guard/supervisor to
// resubmit a scan we already hold — see docs on `checkReopenEligibility`
// (lib/doc201/renewal.ts) for the exact rules. Mirrors rejectRenewal's shape
// (single guarded UPDATE claim, no multi-table RPC), plus a marker-restore
// step after the claim and a best-effort revert if that step fails.
export const reopenRenewal = withRateLimit(null, async (
  user,
  input: { submissionId: string },
): Promise<DecideResult> => {
  const gateRes = await requireAdminSectionEdit('deployment', 'reopen document renewals')
  if (!gateRes.ok) return { error: gateRes.error }
  const admin = createAdminClient()

  const sub = await loadSubmission(admin as any, input.submissionId)
  if (!sub) return { error: 'Submission not found.' }

  // A later submission for the same (employee, document type) pair means the
  // guard/supervisor already resubmitted — reopening this stale row would let
  // two submissions for the same document coexist.
  const { data: newer } = await (admin as any)
    .from('doc201_renewal_submissions')
    .select('id')
    .eq('employee_id', sub.employee_id).eq('document_type_id', sub.document_type_id)
    .gt('submitted_at', sub.submitted_at)
    .limit(1)

  // Current record state decides both the "foreign pending marker" refusal
  // AND (below, post-claim) whether the marker restore is an UPDATE or an
  // INSERT — loaded once and reused for both.
  const { data: rec } = await (admin as any)
    .from('employee_document_records')
    .select('id, pending_renewal_id')
    .eq('employee_id', sub.employee_id).eq('document_type_id', sub.document_type_id).maybeSingle()

  const eligibility = checkReopenEligibility({
    status: sub.status,
    hasNewerSubmission: (newer?.length ?? 0) > 0,
    foreignPendingMarker: Boolean(rec?.pending_renewal_id && rec.pending_renewal_id !== sub.id),
  })
  if (!eligibility.ok) return { error: eligibility.error }

  // Captured BEFORE the claim so a failed marker-restore can put the row back
  // exactly as it was.
  const originalReason: string | null = sub.rejected_reason ?? null
  const originalDecidedBy: string | null = sub.decided_by ?? null
  const originalDecidedAt: string | null = sub.decided_at ?? null

  // Claim-first: flip rejected → pending BEFORE the marker write, mirroring
  // approve/reject's claim-first discipline — a concurrent second reopen (or
  // any other concurrent decision) can never also pass; its own claim below
  // matches zero rows.
  const { data: claimed, error: claimErr } = await (admin as any)
    .from('doc201_renewal_submissions')
    .update({ status: 'pending', rejected_reason: null, decided_by: null, decided_at: null, updated_at: new Date().toISOString() })
    .eq('id', sub.id).eq('status', 'rejected').eq('rev', sub.rev)
    .select('rev').maybeSingle()
  if (claimErr || !claimed) return { error: ALREADY_DECIDED_ERROR }

  // Restore the pending marker exactly the way a fresh submission stamps it
  // (recreating the stub when clearMarkerAndStub deleted it on reject).
  const markerRes = await stampPendingMarker(admin, {
    submissionId: sub.id, actorUserId: user.id,
  })
  if ('error' in markerRes) {
    const reverted = await revertReopenToRejected(admin as any, sub.id, claimed.rev, {
      rejectedReason: originalReason, decidedBy: originalDecidedBy, decidedAt: originalDecidedAt,
    })
    // A revert that matched nothing: the row moved on after the reopen and may be pending WITHOUT its marker. Repair only (the locked, idempotent stamp).
    if (reverted === 'missed') await recoverPendingMarker(admin as any, { submissionId: sub.id, actorUserId: user.id })
    // the stamp's first write may have committed with its response lost: release the marker the now-rejected submission
    // would otherwise hold (a no-op while the submission is pending, i.e. if the revert did not take)
    await clearMarkerAndStub(admin as any, sub)
    // Neutral on a miss: the row's state is not ours to describe, and no success notification or attribution follows.
    return { error: reverted === 'missed' ? RENEWAL_CHANGED_WHILE_SAVING : 'Could not reopen the submission. Please retry.' }
  }

  if (sub.detachment_id) {
    await notifySupervisors({
      allFailed: 'queue',
      type: 'doc201_renewal.decided', priority: 'medium', detachmentId: sub.detachment_id,
      filerUserId: sub.submitted_by,
      title: `Renewal reopened — ${sub.employees?.full_name}`,
      body: `${sub.document_types?.label} renewal was reopened for review — the earlier rejection was undone. No new photo is needed.`,
      payload: { submissionId: sub.id, outcome: 'reopened' },
    }).catch(() => {})
  }
  await notifyGuardReopenIfSelf(admin, sub)
  await logAuditEvent({
    action: 'doc201_renewal.reopen', resourceType: 'doc201_renewal_submissions', resourceId: sub.id,
    metadata: { previousReason: originalReason },
  }).catch(() => {})
  revalidatePath(ADMIN_PATH); revalidatePath(PORTAL_PATH); revalidatePath(GUARD_DOCS_PATH)
  return { ok: true, outcome: 'reopened' }
})

export type BulkApproveResult = {
  ok: true
  approved: number
  alreadyCurrent: number
  /** Rows left for a single approval because they propose a different address (the approver must choose per row). */
  needSingleApproval: number
  failed: { submissionId: string; error: string }[]
} | { error: string }

export const bulkApproveRenewals = withRateLimit(null, async (
  _user,
  // `addressCheckedFor`: the ids the approver ticked "I checked the address on every selected document" for, each with the stamp of the address on
  // file the page was loaded with (RenewalQueueRow.addressStamp). It counts only when it is EXACTLY the submitted set (a hidden row that reappeared,
  // or a stale tick, is a different set); a row whose address changed since the stamp is refused per row by approveCore.
  // `expectedRevs`: the revision each row showed on the reviewer's page (RenewalQueueRow.rev); a row whose revision moved is refused per row.
  input: { submissionIds: string[]; addressCheckedFor?: { id: string; stamp: string | null }[]; expectedRevs?: { id: string; rev: number | null }[] },
): Promise<BulkApproveResult> => {
  const gateRes = await requireAdminSectionEdit('deployment', 'approve document renewals')
  if (!gateRes.ok) return { error: gateRes.error }
  if (input.submissionIds.length === 0) return { ok: true, approved: 0, alreadyCurrent: 0, needSingleApproval: 0, failed: [] }
  if (input.submissionIds.length > 100) return { error: 'Approve at most 100 at a time.' }

  // One chunked read of the address rows BEFORE the loop. A row that proposes a different address needs its own decision, so it is SKIPPED (counted,
  // not failed); a failed read (missing table included) approves nothing at all.
  const admin = createAdminClient()
  const addressRows = await readAddressRows(admin, input.submissionIds)
  if (!addressRows) return { error: ADDRESS_CHECK_UNAVAILABLE }

  const stampById = new Map<string, string | null>()
  if (Array.isArray(input.addressCheckedFor)) for (const c of input.addressCheckedFor) if (c && typeof c.id === 'string') stampById.set(c.id, typeof c.stamp === 'string' ? c.stamp : null)
  const revById = new Map<string, number>()
  if (Array.isArray(input.expectedRevs)) for (const c of input.expectedRevs) if (c && typeof c.id === 'string' && c.rev != null) revById.set(c.id, c.rev)
  const confirmed = Array.isArray(input.addressCheckedFor) && selectionKey(input.addressCheckedFor.map((c) => String(c?.id))) === selectionKey(input.submissionIds)
  // Does the selection hold a pending address document the approver must check? Without the confirmation nothing at all is approved (a refusal here is
  // one message, not N failures). approveCore refuses such a row again by itself, for a row that only became eligible after this read.
  let subRows: { id: string; status: string; claim_id: string | null; decided_at: string | null; document_types: { key: string } | { key: string }[] | null }[]
  try {
    subRows = await selectAllInChunks<(typeof subRows)[number]>(
      [...new Set(input.submissionIds)],
      (chunk) => (admin as any).from('doc201_renewal_submissions').select('id, status, claim_id, decided_at, document_types!document_type_id(key)').in('id', chunk),
      { tiebreak: 'id' },
    )
  } catch {
    console.error('[doc201] bulk approve submissions read failed')
    return { error: ADDRESS_CHECK_UNAVAILABLE }
  }
  const nowMs = Date.now()
  const needsCheckAmong = subRows.some((r) => {
    // a stale claim is taken over to pending by approveCore, so it needs the same confirmation as a pending row
    if (r.status !== 'pending' && !isStaleClaim(r, nowMs)) return false
    const key = Array.isArray(r.document_types) ? r.document_types[0]?.key : r.document_types?.key
    return typeof key === 'string' && isAddressDocType(key) && addressRows.get(r.id)?.address_check !== 'different'
  })
  if (needsCheckAmong && !confirmed) return { error: ADDRESS_BULK_CONFIRM }

  let approved = 0; let alreadyCurrent = 0; let needSingleApproval = 0
  const failed: { submissionId: string; error: string }[] = []
  // Sequential on purpose: each approval does a storage copy + several writes;
  // 100 parallel would stampede storage. ~100 × ~300ms is fine for an action.
  for (const submissionId of input.submissionIds) {
    const a = addressRows.get(submissionId)
    if (a?.address_check === 'different' && a.address_decision == null) { needSingleApproval += 1; continue }
    const res = await approveBulkRow({ submissionId, ...(revById.has(submissionId) ? { expectedRev: revById.get(submissionId) } : {}) }, { addressChecked: confirmed, stamp: stampById.get(submissionId) ?? null })
    if ('error' in res) failed.push({ submissionId, error: res.error })
    else if (res.outcome === 'already_current') alreadyCurrent += 1
    else approved += 1
  }
  return { ok: true, approved, alreadyCurrent, needSingleApproval, failed }
})

export type BulkReopenResult = {
  ok: true
  reopened: number
  failed: { submissionId: string; error: string }[]
} | { error: string }

export const bulkReopenRenewals = withRateLimit(null, async (
  _user,
  input: { submissionIds: string[] },
): Promise<BulkReopenResult> => {
  const gateRes = await requireAdminSectionEdit('deployment', 'reopen document renewals')
  if (!gateRes.ok) return { error: gateRes.error }
  if (input.submissionIds.length === 0) return { ok: true, reopened: 0, failed: [] }
  if (input.submissionIds.length > 100) return { error: 'Reopen at most 100 at a time.' }

  let reopened = 0
  const failed: { submissionId: string; error: string }[] = []
  // Sequential, same reasoning as bulkApproveRenewals: each reopen is a
  // guarded claim + a marker write; 100 parallel would stampede the table.
  for (const submissionId of input.submissionIds) {
    const res = await reopenRenewal({ submissionId })
    if ('error' in res) failed.push({ submissionId, error: res.error })
    else reopened += 1
  }
  return { ok: true, reopened, failed }
})
