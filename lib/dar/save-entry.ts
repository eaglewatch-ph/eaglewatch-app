'use server'
// lib/dar/save-entry.ts
//
// Shared draft-save action for both:
//   - DARMobileCards (supervisor portal, debounced 5s save-as-you-go)
//   - DARForm matrix (admin desktop, draft button)
//
// Uses dar_save_entry_locked RPC for deterministic optimistic-lock semantics.
// Stamps is_late at save time when the current PHT moment exceeds the
// detachment's dar_submit_deadline_minutes.
//
// A CONFLICT IS DATA, NOT AN ERROR (since 20260911090000). The RPC used to
// `RAISE EXCEPTION … ERRCODE '40001'`, which aborted the transaction and —
// because 40001 is serialization_failure, the "this is transient, retry me"
// SQLSTATE — made PostgREST retry the statement without bound. Eleven of its
// backends did exactly that for six days from 2026-09-04, pinning production
// CPU while 98.5% of all database transactions rolled back, long after the
// browser that started them had gone. It now returns `conflict = true` plus the
// row as the server holds it, on a committed transaction, in the same round
// trip. See docs/ship-reports/2026-09-11-dar-conflict-storm-audit-review.html.

import { createClient } from '@/lib/supabase/server'
import { requireSupervisorCoverageOrAdmin } from '@/lib/dar-scope'
import { periodLockState, periodLockMessage } from '@/lib/dtr-scope'
import { isLate } from '@/lib/dar/deadline'
import {
  planFromRows, isFromSchedule, SCHEDULE_DETACHMENT_COLUMNS, SCHEDULE_POST_COLUMNS,
} from '@/lib/dar/schedule-plan'
import { canonicalIsoTimestamp, normalizeShiftTimesForSave, endsBeforeStart, exceedsStorableHours } from '@/lib/dar/pht-time'
import { darWriteErrorMessage, withDeadlockRetry } from '@/lib/dar/db-error'
import {
  isDarClaimRefusal, loadExistingGuardClaims, loadGuardNames, loadPayrollClaimingCodes,
} from '@/lib/dar/duplicate-guard'
import { claimRefusalMessage, claimRefusalMessageFromDb, notifyMoveRefusedClosedPeriod, type ClaimAttempt } from '@/lib/dar/claim-clash-record'
import { claimsPayrollRow } from '@/lib/dar/status-codes'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { GUARD_ID_INVALID, canonicalUuid } from '@/lib/dtr/own-record'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { resultFromRpcRow } from '@/lib/dar/save-entry-result'
import { loadReportClosedHolds } from '@/lib/dar/closed-cell-holds'
import type { SaveDarEntryResult } from '@/lib/dar/save-entry-result'

// DarEntrySnapshot and SaveDarEntryResult now live in lib/dar/save-entry-result.ts
// and are NOT re-exported from here. `export type { X }` inside a 'use server'
// module is not erased by Next's SWC transform — it emits a runtime binding and
// `npm run build` logs a ReferenceError during "Collecting page data" while still
// exiting 0, so it ships as permanent build noise (#1010). Consumers import from
// the type's real home instead.

export type SaveDarEntryInput = {
  detachmentId: string
  workDate: string             // 'YYYY-MM-DD'
  postId: string
  shift: 'DS' | 'NS'
  guardId: string | null
  statusCode: string
  // ISO timestamp, or a bare 'HH:MM' / 'HH:MM:SS' schedule pre-fill straight
  // off the roster — normalizeTimeForSave anchors the bare form to workDate
  // before it reaches the timestamptz parameter (see the action body).
  timeIn: string | null
  timeOut: string | null
  unmannedReason?: string | null
  photoUrls?: string[] | null
  clientUpdatedAt: string | null  // optimistic lock; null on first insert
}

export async function saveDarEntry(input: SaveDarEntryInput): Promise<SaveDarEntryResult> {
  const access = await requireSupervisorCoverageOrAdmin(input.detachmentId, input.workDate)

  // Per-user cap on the debounced autosave. This is the cheapest point that
  // still has an identity: it runs before any DB work, so a client stuck in a
  // save loop is turned away without touching dar_entries. Sized in
  // lib/rate-limit/limits.ts well above any real encoding sitting.
  const limit = await gate('dar_draft_save', `user:${access.userId}`, {
    userId: access.userId,
    resourceType: 'dar_entries',
    resourceId: `${input.detachmentId}:${input.workDate}:${input.postId}:${input.shift}`,
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'dar_draft_save').message }

  const supabase = await createClient()

  // admin-literal-ok: DarRole enum, derived from the admin tier in lib/dar-scope.ts
  if (access.role !== 'admin') {
    const lock = await periodLockState(supabase, input.detachmentId, input.workDate)
    if (lock === 'closed') return { error: 'Payroll period is closed for this date.' }
    const lockError = periodLockMessage(lock)
    if (lockError) return { error: lockError }
  }

  // The detachment's duty windows anchor BOTH the deadline (§5.10 — minutes
  // after the last shift ends, not minutes past the work date's midnight) and
  // the schedule this row's times are compared against (§5.9). The post row
  // rides along because a post may override the site default for its shift.
  const [{ data: det }, { data: postRow }] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('detachments')
      .select(`dar_submit_deadline_minutes, ${SCHEDULE_DETACHMENT_COLUMNS}`)
      .eq('id', input.detachmentId)
      .maybeSingle(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('detachment_posts')
      .select(SCHEDULE_POST_COLUMNS)
      .eq('id', input.postId)
      .maybeSingle(),
  ])
  const schedulePlan = planFromRows(det, postRow ? [postRow] : [])
  const deadlineMin = det?.dar_submit_deadline_minutes
  const lateFlag = typeof deadlineMin === 'number' && deadlineMin > 0
    ? isLate(new Date(), input.workDate, deadlineMin, schedulePlan.detachment)
    : false

  // The guard id is judged and written in its canonical (lowercase, hyphenated) spelling: the database answers with that spelling, and the claim-clash record matches the caller's id against it.
  // Any other spelling is refused, as createDtrEntry does.
  if (input.guardId) {
    const canonical = canonicalUuid(input.guardId)
    if (!canonical) return { error: GUARD_ID_INVALID }
    input = { ...input, guardId: canonical }
  }

  // Look up the prior row state — if it was already submitted/amended this
  // edit is a post-submission amendment (e.g. guard X actually went on EL
  // after the DAR was filed). We capture the prior values + audit-stamp the
  // amendment so the change is traceable.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: priorRow } = await (supabase as any)
    .from('dar_entries')
    .select('guard_id, status_code, draft_or_submitted, signed_at')
    .eq('detachment_id', input.detachmentId)
    .eq('work_date', input.workDate)
    .eq('post_id', input.postId)
    .eq('shift', input.shift)
    .maybeSingle()
  const wasSubmitted = priorRow
    && (priorRow.draft_or_submitted === 'submitted' || priorRow.draft_or_submitted === 'amended')
  const sameCell = (k: { detachmentId: string; postId: string; shift: string }) =>
    k.detachmentId === input.detachmentId && k.postId === input.postId && k.shift === input.shift

  // A roster cell can still be holding its schedule pre-fill, which is a bare
  // 'HH:MM' (or Postgres' 'HH:MM:SS') because `detachments.duty_*` are `time`
  // columns. Handing that to the RPC's timestamptz parameter is a raw 22007.
  // Idempotent for an already-ISO value, so this is safe to apply at the choke
  // point regardless of what the client sent. The pair is normalised together
  // so a night-shift pre-fill (19:00 → 07:00) rolls its end to the next day
  // instead of landing before its own start.
  const shiftTimes = normalizeShiftTimesForSave(input.timeIn, input.timeOut, input.workDate)
  // Store the canonical instant the span check below reads, not the string the client sent (a non-ISO one is refused there).
  const timeIn = shiftTimes.timeIn && (canonicalIsoTimestamp(shiftTimes.timeIn) ?? shiftTimes.timeIn)
  const timeOut = shiftTimes.timeOut && (canonicalIsoTimestamp(shiftTimes.timeOut) ?? shiftTimes.timeOut)

  // The line a refused amendment is recorded with, if the office has to sort it out (stored as passed).
  const claimAttempt: ClaimAttempt[] = input.guardId
    ? [{ guardId: input.guardId, detachmentId: input.detachmentId, postId: input.postId, shift: input.shift,
         statusCode: input.statusCode, timeIn: timeIn || null, timeOut: timeOut || null }]
    : []

  // From here down, only the AMENDMENT path is policed. A draft asserts nothing
  // to payroll — `upsert_dtr_from_dar` early-returns on one — so refusing a
  // draft would break the ordinary "assign, look again, move them" edit and buy
  // nothing. `dar_save_entry_locked` promotes submitted/amended rows back to
  // 'amended', which DOES reach dtr_entries, and that is what these two guard.
  if (wasSubmitted) {
    // A pair that still ends before it starts after normalisation was typed by
    // the user (the night-shift pre-fill is already rolled to the next day).
    // Since 20260911180000 dtr_entries refuses the negative hours_worked it
    // would produce, so without this the amendment fails as a mapped 23514.
    // A span past numeric(5,2) hours cannot be stored: refuse it by name rather than let the DTR derive hours from it (#2450). First, so a non-ISO string is never mislabelled "backwards".
    if (exceedsStorableHours(timeIn, timeOut)) return { error: 'The time in or time out is not a valid date and time, or the time out is more than 999 hours after the time in, which the timesheet cannot hold. Check the dates.' }
    if (endsBeforeStart(timeIn, timeOut)) {
      return {
        error: 'The time out is at or before the time in. For a night shift the time out is the NEXT day — check the date on the time out.',
      }
    }

    // §5.3 — dtr_entries is UNIQUE(guard_id, work_date). Moving a guard onto
    // this post when a signed row somewhere already names them for this date
    // does not create a second payroll row, it overwrites the first. See
    // lib/dar/duplicate-guard.ts.
    // A BORROWED row claims nothing — the guard is at another detachment that
    // day and THAT site's DAR owns their payroll row (20260911200000) — so
    // neither this row nor an existing BORROWED row elsewhere is a clash.
    if (input.guardId && claimsPayrollRow(input.statusCode)) {
      const probe = hasAdminClient() ? createAdminClient() : supabase
      const claims = await loadExistingGuardClaims(probe, {
        workDate: input.workDate,
        guardIds: [input.guardId],
        payrollCodes: await loadPayrollClaimingCodes(probe),
        detachmentId: input.detachmentId,
        ignore: sameCell,
      })
      if (claims.length > 0) {
        const nameOf = await loadGuardNames(probe, [input.guardId])
        return {
          error: await claimRefusalMessage({
            adminClient: hasAdminClient() ? probe : null, workDate: input.workDate, claims,
            attempts: claimAttempt, attemptedBy: access.userId, via: 'card', nameOf,
          }),
        }
      }
    }
  }

  // A deadlock (two saves touching the same guard-day in opposite order) is retried (3 tries in all); the loser rolled back whole.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await withDeadlockRetry(async () => await (supabase as any).rpc('dar_save_entry_locked', {
    p_detachment_id: input.detachmentId,
    p_work_date: input.workDate,
    p_post_id: input.postId,
    p_shift: input.shift,
    p_guard_id: input.guardId,
    p_status_code: input.statusCode,
    p_time_in: timeIn,
    p_time_out: timeOut,
    p_unmanned_reason: input.unmannedReason ?? null,
    // dar_entries.photo_urls is NOT NULL. The RPC coalesces NULL → '{}' but
    // defaulting here keeps the wire payload predictable + matches what the
    // admin form's submitDAR / saveDARDraft actions already do.
    p_photo_urls: input.photoUrls ?? [],
    p_updated_by: access.userId,
    p_is_late: lateFlag,
    p_client_updated_at: input.clientUpdatedAt,
    // §5.9 — derived from the post's own window, never from the client. A row
    // still holding its pre-fill is marked here so that when this save promotes
    // a signed row to 'amended', upsert_dtr_from_dar carries the mark onto the
    // payroll row rather than presenting a schedule as an observation.
    p_time_from_schedule: isFromSchedule(schedulePlan, {
      postId: input.postId, shift: input.shift,
      timeIn, timeOut, workDate: input.workDate,
    }),
  }), 'dar-save-entry')

  if (error) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const code = (error as any).code
    // The optimistic lock does NOT arrive here any more — 20260911090000 turned
    // it into a `conflict` column on a committed 200 (see the file header). Two
    // things can still land in this branch, and both are handled the same way:
    //   * a genuine serialization failure raised by Postgres itself, which IS
    //     transient and is not evidence about the row's contents;
    //   * the pre-20260911090000 RAISE, if this code ever runs against a
    //     database that has not had the migration applied yet.
    // Neither yields a snapshot we would trust enough to re-arm the lock from,
    // so we return the conflict with no `current`. The client's recovery loop
    // breaks on a missing `current`, so this degrades to the reload banner
    // rather than replaying an edit against a lock we invented.
    if (code === '40001' || /optimistic lock conflict/i.test(error.message)) {
      return { error: 'Another user updated this row. Please reload.', conflict: true }
    }
    // Invariant #7 — anything that is not the recoverable lock conflict gets a
    // sentence, not a SQLSTATE. The raw error goes to the server log.
    // The database's own refusal: another site already counts this guard for the day (a race the check above could not see).
    if (isDarClaimRefusal(error)) {
      return {
        error: await claimRefusalMessageFromDb({
          adminClient: hasAdminClient() ? createAdminClient() : null, workDate: input.workDate,
          attempts: claimAttempt, attemptedBy: access.userId, via: 'card', ignore: sameCell,
        }),
      }
    }
    // The move was refused for a closed payroll period nobody has allowed yet: the admins get one generic bell per decision.
    await notifyMoveRefusedClosedPeriod(hasAdminClient() ? createAdminClient() : null, error)
    // admin-literal-ok: DarRole enum, derived from the admin tier in lib/dar-scope.ts
    return { error: darWriteErrorMessage(error, 'saveDarEntry', { isAdmin: access.role === 'admin' }) }
  }

  const result = resultFromRpcRow(data, lateFlag)
  // A conflict changed nothing, so there is no save or amendment to audit.
  // Returning here also keeps the audit trail free of entries for writes that
  // did not happen — which is what made the six-day storm invisible in it.
  if (!result.ok) return result

  await logAuditEvent({
    action: wasSubmitted ? AUDIT_ACTIONS.dar.amend : AUDIT_ACTIONS.dar.entry_saved,
    actor: { id: access.userId },
    resourceId: input.detachmentId,
    metadata: {
      work_date: input.workDate,
      post_id: input.postId,
      shift: input.shift,
      role: access.role,
      is_late: lateFlag,
      // For post-submission edits, capture the prior values so a future
      // dispute (e.g. "this guard didn't actually report") can be resolved
      // against the audit trail.
      ...(wasSubmitted && priorRow ? {
        was_submitted: true,
        prior_guard_id: priorRow.guard_id,
        prior_status_code: priorRow.status_code,
        prior_signed_at: priorRow.signed_at,
      } : {}),
    },
  }).catch(() => {})

  // An amended (already submitted) line is the only save that reaches payroll, so the only one that can be held for the office. Which line was written is
  // read back (the RPC does not return its id); a failed read or lookup shows nothing and never fails the save.
  if (wasSubmitted && input.guardId) {
    const held = await heldForWrittenLine(supabase, input)
    if (held.length > 0) return { ...result, held }
  }
  return result
}

async function heldForWrittenLine(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  input: SaveDarEntryInput,
) {
  try {
    const { data: line } = await supabase.from('dar_entries').select('id')
      .eq('detachment_id', input.detachmentId).eq('work_date', input.workDate)
      .eq('post_id', input.postId).eq('shift', input.shift).maybeSingle()
    return line?.id ? await loadReportClosedHolds(input.detachmentId, input.workDate, [line.id as string]) : []
  } catch (e) {
    console.error('[saveDarEntry] held lookup failed', { error: e })
    return []
  }
}
