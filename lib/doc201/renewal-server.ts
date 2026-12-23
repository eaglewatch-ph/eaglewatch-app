// Server-only shared helper for the doc201 renewal workflow. Lives outside any
// 'use server' actions file on purpose: a normal export from a 'use server'
// file becomes a remotely-invokable server action, and this helper takes an
// admin (service-role) Supabase client as an argument — a shape a real caller
// could never legitimately supply, but Next.js would still happily try to
// deserialize an attacker-controlled arg into that parameter slot. Keeping it
// in a plain module makes it import-only, never a network-reachable action.
//
// Imported by the supervisors-portal actions (withdraw) and the admin
// renewals actions (reject) — see docs/superpowers/plans/2026-07-26-doc201-renewal.md Task 5/8.
import 'server-only'
import { logAuditEvent } from '@/lib/audit-log'

const CLEANUP_FAILED = 'Could not clear the renewal marker.'

/** One pass of the cleanup: a single call to doc201_clear_renewal_marker (migration 20270105100000), which in ONE
 *  transaction locks the record carrying this submission's marker, then the submission row, and does nothing while the
 *  submission is pending. Two PostgREST statements could not do that: a reopen (reject -> pending, same id re-stamped as
 *  the marker) between the reject and this cleanup was indistinguishable from a marker still to be cleared, so a late
 *  cleanup (first pass or retry) deleted the reopened stub or cleared its marker (#2621 R1-B2). The function also keeps
 *  the earlier guards: a stub a proof save has filled is kept (only the marker is cleared), and a marker re-pointed at a
 *  newer submission is left alone. A second pass after a failure is harmless. */
async function clearMarkerAndStubOnce(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  sub: { id: string; employee_id: string; document_type_id: string },
): Promise<{ ok: true } | { error: string }> {
  const { error } = await admin.rpc('doc201_clear_renewal_marker', { p_submission: sub.id })
  if (error) return { error: CLEANUP_FAILED }
  return { ok: true }
}

/** Clear the record's pending marker; delete the row entirely when it was a
 *  bare stub this submission created (no expiry, no file, no number, no issue
 *  date, no remarks). Shared by withdraw (supervisors-portal actions) and
 *  reject (admin renewals actions). Retries once straight away on a failed
 *  statement (no delay: a pause would widen the reject -> reopen window); a
 *  second failure is logged and returned. The callers have already committed
 *  their decision, so they log-and-continue. A marker left behind is NOT
 *  harmless: performRenewalSubmit refuses any non-null pending_renewal_id, so
 *  the guard's next submission for that document is blocked until the marker
 *  is cleared by hand (the logged submissionId identifies it). Self-healing is
 *  issue #2619. */
export async function clearMarkerAndStub(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  sub: { id: string; employee_id: string; document_type_id: string },
): Promise<{ ok: true } | { error: string }> {
  let res = await clearMarkerAndStubOnce(admin, sub)
  if ('error' in res) res = await clearMarkerAndStubOnce(admin, sub)
  if ('error' in res) console.error('[doc201] renewal marker cleanup failed', { submissionId: sub.id })
  return res
}

/** What doc201_stamp_renewal_marker answered, or `failed` (an error, a throw or an unknown answer, after the one retry). */
export type RawStampOutcome = 'stamped' | 'already_stamped' | 'not_pending' | 'not_found' | 'marker_taken' | 'failed'
const RAW_STAMP_OUTCOMES: readonly string[] = ['stamped', 'already_stamped', 'not_pending', 'not_found', 'marker_taken']

/**
 * ONE call of doc201_stamp_renewal_marker (migration 20270121100300, #2664) with the database's own answer returned as is. The function takes
 * the marker lock, locks the record and reads the submission's status FOR SHARE, then writes only while the submission is still pending and
 * the marker is free or its own (it inserts the bare stub when no record exists); the key (employee, type) is derived from the submission row.
 * A late, duplicate or retried call re-checks all of that itself, so a decided submission's id is never written back.
 *
 * An error or a throw is retried ONCE straight away (idempotent: a first call that committed with its response lost answers already_stamped,
 * or not_pending when the submission was decided since); a second failure, or an answer outside the known set, is `failed`.
 */
export async function stampPendingMarkerRaw(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  args: {
    submissionId: string
    /** Written as created_by and updated_by when the function inserts the stub. */
    actorUserId: string
  },
): Promise<RawStampOutcome> {
  const callOnce = async (): Promise<{ outcome: unknown } | { failed: true }> => {
    try {
      const { data, error } = await admin.rpc('doc201_stamp_renewal_marker', { p_submission: args.submissionId, p_actor: args.actorUserId })
      return error ? { failed: true } : { outcome: data }
    } catch {
      return { failed: true }
    }
  }
  let res = await callOnce()
  if ('failed' in res) res = await callOnce()
  if ('failed' in res) return 'failed'
  return typeof res.outcome === 'string' && RAW_STAMP_OUTCOMES.includes(res.outcome) ? (res.outcome as RawStampOutcome) : 'failed'
}

/**
 * Stamp the record's `pending_renewal_id` marker for a PENDING submission (stampPendingMarkerRaw, collapsed to ok / error).
 *
 * Shared by a fresh submission (`performRenewalSubmit`) and reopening a rejected one (admin renewals `reopenRenewal`).
 * `stamped`, `already_stamped` and `not_pending` return ok (not_pending = someone decided it meanwhile; the submit rollback deletes only a
 * pending row); `marker_taken`, `not_found`, any other answer or a second failure return `{ error }` and the callers compensate (submit
 * deletes the submission, reopen reverts to rejected).
 */
export async function stampPendingMarker(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  args: {
    submissionId: string
    /** Written as created_by and updated_by when the function inserts the stub. */
    actorUserId: string
  },
): Promise<{ ok: true } | { error: string }> {
  const outcome = await stampPendingMarkerRaw(admin, args)
  return outcome === 'stamped' || outcome === 'already_stamped' || outcome === 'not_pending'
    ? { ok: true }
    : { error: 'Could not save the submission. Please try again.' }
}

/**
 * The repair after an undo (a compensating delete, or the revert of a reopen) matched ZERO rows: the row it was meant to remove has moved on
 * (rejected, reopened, edited, merged) and may be pending WITHOUT its marker (e.g. the stamp failed, then an edit bumped its revision). One
 * call of the locked, idempotent stamp repairs that. It ONLY repairs: the caller still answers with its neutral "changed" sentence and sends no
 * success side effects, whatever this returns. A repair (stamped / already_stamped) writes one constant audit event; a failed, not_found or
 * marker_taken outcome logs a constant message with the submission id (nothing else). Never throws.
 */
export async function recoverPendingMarker(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  args: { submissionId: string; actorUserId: string },
): Promise<RawStampOutcome> {
  const outcome = await stampPendingMarkerRaw(admin, args)
  if (outcome === 'stamped' || outcome === 'already_stamped') {
    await Promise.resolve(logAuditEvent({
      action: 'doc201_renewal.recovered', resourceType: 'doc201_renewal_submissions', resourceId: args.submissionId,
    })).catch(() => {})
  } else if (outcome === 'failed' || outcome === 'not_found' || outcome === 'marker_taken') {
    console.error('[doc201] renewal marker recovery did not repair', { submissionId: args.submissionId, status: outcome })
  }
  return outcome
}
