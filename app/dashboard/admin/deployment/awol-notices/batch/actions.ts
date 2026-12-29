// app/dashboard/admin/deployment/awol-notices/batch/actions.ts
'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, createAdminClientAs } from '@/lib/supabase/admin'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { submitMovement } from '@/lib/movements/submit'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { todayPHT } from '@/lib/datetime/pht'
import { computeWhoIsDue, getMondayOfWeek } from '@/lib/awol/batch-due'
import { loadDueItems } from '@/lib/awol/batch-queries'
import { generateAndStoreLetter } from '@/lib/awol/letter-generate'
import { generateAndStoreTransmittal } from '@/lib/awol/transmittal-generate'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { approvalDeadline } from '@/lib/awol/deadline'
import { createIasFromAwolCase } from '@/lib/awol/discipline-link'
import { isDefiniteRefusal } from '@/lib/supabase/idempotency'

type Result<T = void> = { ok: true; data?: T } | { ok: false; error: string }

/** Create the week's batch or return the existing draft. */
export async function createOrGetBatch(): Promise<Result<{ batchId: string; weekOf: string }>> {
  const gate = await requireAdminSectionEdit('deployment', 'create AWOL notice batches')
  if (!gate.ok) return gate

  const sb = await createClient()
  const sbAdmin: any = createAdminClient()
  const { data: { user } } = await sb.auth.getUser()

  const weekOf = getMondayOfWeek(todayPHT())

  // The one non-cancelled batch for this week, if any. Excludes 'cancelled' to
  // match the partial unique index (awol_batches_one_active_per_week): a
  // cancelled week can be re-created, and an approved/printed batch is returned
  // as-is instead of spawning a duplicate draft.
  const findActive = () =>
    sbAdmin
      .from('awol_batches')
      .select('id, week_of, status')
      .eq('week_of', weekOf)
      .neq('status', 'cancelled')
      .maybeSingle()

  // Finding 3 — surface (not swallow) the read error; a swallowed multiple-rows
  // error here is what left the page in a perpetual empty state.
  const { data: existing, error: existingErr } = await findActive()
  if (existingErr) return { ok: false, error: existingErr.message }
  if (existing) return { ok: true, data: { batchId: existing.id, weekOf: existing.week_of } }

  const { data: created, error } = await sbAdmin.from('awol_batches')
    .insert({ week_of: weekOf, status: 'draft', created_by: user?.id ?? null })
    .select('id, week_of')
    .single()

  if (error) {
    // 23505 = unique_violation: a concurrent call inserted this week's batch
    // between our SELECT and INSERT (the unique index now blocks the dup).
    // Re-read and return the winner instead of erroring.
    if (error.code === '23505') {
      const { data: raced } = await findActive()
      if (raced) return { ok: true, data: { batchId: raced.id, weekOf: raced.week_of } }
    }
    return { ok: false, error: error.message }
  }
  return { ok: true, data: { batchId: created.id, weekOf: created.week_of } }
}

export type GenerateBatchLettersFailure = {
  caseId: string
  guardName: string
  error: string
  /** True when the failure was the partial-address skip (street + city not
   *  both present, but not fully blank) — the caller can offer a "generate
   *  anyway" retry with `allowPartialAddress: true` + `onlyCaseIds`. */
  partialAddress?: boolean
  /** True when this failure is a re-mail rider, not a sequence-due letter. */
  remail?: boolean
}

/**
 * Generate PDFs for all due cases in the batch.
 * Creates awol_notices rows if they don't exist, then calls generateAndStoreLetter.
 */
export async function generateBatchLetters(
  batchId: string,
  opts?: {
    /** Allow a partial (non-mailable but not fully blank) address to
     *  generate — used by the "generate anyway" retry after the officer
     *  confirms the address is real (e.g. informal settlement areas). */
    allowPartialAddress?: boolean
    /** Restrict this run to only these case IDs (the "generate anyway" retry
     *  re-runs just the confirmed partial-address cases, not the whole
     *  due list, so it doesn't regenerate everything). */
    onlyCaseIds?: string[]
  }
): Promise<Result<{ generated: number; riders: number; failed: GenerateBatchLettersFailure[] }>> {
  const gate = await requireAdminSectionEdit('deployment', 'generate AWOL notice letters')
  if (!gate.ok) return gate

  const sbAdmin: any = createAdminClient()
  const { data: batch } = await sbAdmin
    .from('awol_batches').select('id, week_of, status, ready_notified_at').eq('id', batchId).maybeSingle()
  if (!batch) return { ok: false, error: 'Batch not found' }
  if (batch.status !== 'draft') return { ok: false, error: 'Batch already approved or printed' }

  const dueItems = await loadDueItems(batch.week_of)
  const dueAll = computeWhoIsDue(dueItems, batch.week_of)
  const due = opts?.onlyCaseIds ? dueAll.filter((d) => opts.onlyCaseIds!.includes(d.caseId)) : dueAll

  let generated = 0
  const failed: GenerateBatchLettersFailure[] = []

  for (const item of due) {
    // Upsert the awol_notices row (idempotent — UNIQUE(case_id, sequence))
    const { data: notice, error: upsertErr } = await sbAdmin.from('awol_notices')
      .upsert(
        { case_id: item.caseId, sequence: item.nextSequence, awol_batch_id: batchId },
        { onConflict: 'case_id,sequence', ignoreDuplicates: false }
      )
      .select('id')
      .single()
    if (upsertErr || !notice) {
      failed.push({ caseId: item.caseId, guardName: item.employeeName, error: upsertErr?.message ?? 'upsert failed' })
      continue
    }

    const result = await generateAndStoreLetter({
      noticeId: notice.id,
      batchId,
      allowPartialAddress: opts?.allowPartialAddress,
    })
    if (!result.ok) {
      failed.push({ caseId: item.caseId, guardName: item.employeeName, error: result.error, partialAddress: result.partialAddress })
      continue
    }
    generated++
  }

  // ── Re-mail riders (PR8): attach every queued re-mail on an open case to
  // this batch and generate its PDF with the LIVE (corrected) address. Not
  // week-gated like due letters — every active queued rider rides whichever
  // batch generates next.
  let ridersGenerated = 0
  const { data: riders } = await sbAdmin
    .from('awol_notice_remails')
    .select('id, notice_id, pdf_path, awol_notices(id, sequence, case_id, awol_cases(id, closed_at, employees(full_name, guard_code)))')
    .is('remailed_at', null)
  const activeRiders = ((riders as any[]) ?? []).filter((r) => r.awol_notices?.awol_cases && !r.awol_notices.awol_cases.closed_at)
  const riderRun = opts?.onlyCaseIds
    ? activeRiders.filter((r) => opts.onlyCaseIds!.includes(r.awol_notices.case_id))
    : activeRiders

  for (const rider of riderRun) {
    const caseId = rider.awol_notices.case_id
    const guardName = rider.awol_notices.awol_cases?.employees?.full_name ?? '(unnamed guard)'
    // TOCTOU guard: the rider could be cancelled (cancelNoticeRemail deletes the
    // sidecar row) or already re-mailed by a concurrent approve between the
    // outer select above and here. .select('id') tells the two cases apart:
    // an error is a real failure; 0 rows back means the rider is gone/done —
    // skip silently (not a failure, there's nothing left to generate).
    const { data: attached, error: attachErr } = await sbAdmin.from('awol_notice_remails')
      .update({ batch_id: batchId }).eq('id', rider.id).is('remailed_at', null).select('id')
    if (attachErr) {
      failed.push({ caseId, guardName, error: attachErr.message, remail: true })
      continue
    }
    if (!attached || attached.length === 0) continue // cancelled/mailed concurrently — nothing to do
    const result = await generateAndStoreLetter({
      noticeId: rider.notice_id,
      batchId,
      remailId: rider.id,
      allowPartialAddress: opts?.allowPartialAddress,
    })
    if (!result.ok) {
      // Detach so an unfixed rider doesn't linger attached to an approved batch;
      // it stays remail_queued and re-rides the next Generate.
      await sbAdmin.from('awol_notice_remails').update({ batch_id: null }).eq('id', rider.id).is('remailed_at', null)
      failed.push({ caseId, guardName, error: result.error, partialAddress: result.partialAddress, remail: true })
      continue
    }
    ridersGenerated++
  }
  generated += ridersGenerated

  void logAuditEvent({
    action: AUDIT_ACTIONS.awol.notice_generate,
    resourceType: 'awol_batch',
    resourceId: batchId,
    metadata: { generated, failed: failed.length, riders: ridersGenerated },
  }).catch(() => {})

  // Notify admins once the batch is ready — gate on ready_notified_at to prevent
  // re-spam when Generate is re-run (e.g. after fixing a failed letter).
  if (generated > 0 && batch.ready_notified_at == null) {
    try {
      await notifyAdmins({
        allFailed: 'queue',
        type: 'awol.batch_ready',
        priority: 'high',
        title: `Weekly AWOL batch ready — ${generated} letter(s) to approve`,
        body: `Approve by Friday ${approvalDeadline(batch.week_of)} so the letters mail on time. Open AWOL Notices → Weekly Batch.`,
        payload: { batch_id: batchId, week_of: batch.week_of, generated, deadline: approvalDeadline(batch.week_of) },
      })
      await sbAdmin.from('awol_batches').update({ ready_notified_at: new Date().toISOString() }).eq('id', batchId)
    } catch (notifyErr) {
      console.error('[generateBatchLetters] notify failed', notifyErr)
    }
  }

  // no revalidatePath — BatchClient router.refresh()es after every settled attempt (one render per click).
  return { ok: true, data: { generated, riders: ridersGenerated, failed } }
}

// Owner-confirmed wording (Q-D, 2026-11-06 s15): a fixed constant, never interpolated.
const BATCH_MOVEMENT_CHANGED_MESSAGE =
  "This notice's movement was changed after it was filed — review it in Guard Movement, then approve again."
// Owner-confirmed wording (2026-11-06 s16, chat): both messages below are fixed constants too, never interpolated (nothing was sent / the movement is filed or reused).
const BATCH_MOVEMENT_CHECK_FAILED_MESSAGE =
  "Could not check whether this notice's movement was already filed — nothing was sent for it. Try approving again."
// Public issue #345 (the one-call record below): fixed constants too, never interpolated.
const BATCH_NOTICE_STALE_MESSAGE =
  'This letter no longer matches its case, so nothing was sent for it. The next batch picks up the right letter.'
const BATCH_APPLY_UNVERIFIED_MESSAGE =
  'Could not confirm that this letter was recorded. If it was, it stays in this batch; if not, it comes back in the next batch.'
const BATCH_APPLY_REFUSED_MESSAGE =
  'The database refused to record this letter, so nothing was sent for it. Try approving again.'
const OFF_RAMPED_LATE_EVENT_TEXT = 'case closed before the notice was recorded; no letter sent'

type EpisodeMovement = { kind: 'applied'; id: string } | { kind: 'unapplied' } | { kind: 'none' } | { kind: 'error' }

/**
 * The movement an earlier, unknown-outcome attempt may already have filed for this notice (PR 4 T23, "Rev 2.4 detail A" item 2).
 * Looks at the guard's movements of this type from the case's episode start on, ignoring the two terminal statuses (cancelled and
 * withdrawn: the same rows duplicate detection ignores). It deliberately has NO `duplicate_of` filter: a parked duplicate an admin
 * accepted keeps its pointer and IS an applied filing; the applied check decides. 'applied' = the earliest row that is applied now
 * (applied_to_status and acknowledged / flagged); 'unapplied' = rows exist but none is applied (an acknowledge undone to pending,
 * needs_review ...): a person has to resolve it, the caller fails closed; 'error' = the read failed (also fail closed: filing blind
 * could add a second row). A heuristic on (guard, type, episode start), not a durable operation key (follow-up issue #1711).
 */
async function findEpisodeMovement(
  sbAdmin: any,
  { guardId, movementType, caseOpenedAt }: { guardId: string; movementType: string; caseOpenedAt: string | null | undefined },
): Promise<EpisodeMovement> {
  if (!caseOpenedAt) return { kind: 'error' } // no episode start to bound the search: never guess
  const { data, error } = await sbAdmin
    .from('guard_movement_reports')
    .select('id, review_status, applied_to_status')
    .eq('guard_id', guardId)
    .eq('movement_type', movementType)
    .not('review_status', 'in', '(cancelled,withdrawn)')
    .gte('created_at', caseOpenedAt)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(5)
  if (error) return { kind: 'error' }
  const rows = (data ?? []) as { id: string; review_status: string; applied_to_status: boolean | null }[]
  const applied = rows.find((r) => r.applied_to_status === true && (r.review_status === 'acknowledged' || r.review_status === 'flagged'))
  if (applied) return { kind: 'applied', id: applied.id }
  return rows.length > 0 ? { kind: 'unapplied' } : { kind: 'none' }
}

type ApplyNoticeOutcome = 'applied' | 'off_ramped' | 'stale' | 'refused' | 'unverified'
type ApplyNoticeArgs = { p_notice_id: string; p_batch_id: string; p_approved_by: string | null; p_approved_at: string; p_closing_movement_id: string | null }

/**
 * Record one approved letter through the database function awol_apply_notice: ONE all-or-nothing, idempotent call (it stamps the notice and
 * moves / closes the case together; a closed case, a notice of another batch, a wrong sequence or a 1st / 4th notice whose filing no longer stands writes nothing). Asked up to 3 times while the
 * call itself errors: an attempt whose reply was lost is simply asked again (a replay answers already_applied), and the row locks make a retry
 * wait for an earlier attempt still in flight. Three definite database refusals (isDefiniteRefusal) are 'refused': nothing was written. Any
 * other three errors, or an answer this code does not know, is 'unverified': the record may or may not exist.
 */
async function applyNotice(sbActor: any, args: ApplyNoticeArgs): Promise<ApplyNoticeOutcome> {
  let refusals = 0
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, error, status } = await sbActor.rpc('awol_apply_notice', args)
    if (error) {
      if (isDefiniteRefusal(error, status)) refusals++
      continue
    }
    if (data === 'applied' || data === 'already_applied') return 'applied'
    if (data === 'off_ramped') return 'off_ramped'
    if (data === 'stale' || data === 'not_found') return 'stale'
    return 'unverified'
  }
  return refusals === 3 ? 'refused' : 'unverified'
}

/**
 * Approve the batch. Resilient by design (findings 1, 2, 4):
 * - Atomic claim: flips draft→approved in one conditional UPDATE so two
 *   simultaneous approvals can't both run (status is the lock; released back to
 *   draft on a total failure so a retry is possible, never while a letter's record is unconfirmed: a draft does not load a recorded
 *   notice again).
 * - Movement-first: for the 1st/4th notice the status movement is filed BEFORE
 *   the notice is recorded, so a failed movement never leaves a "sent" notice
 *   with the guard's status unchanged.
 * - One record per notice (public issue #345): every notice (1st to 4th) is then recorded by ONE call to the database function
 *   awol_apply_notice: the notice stamp and the case move (the 4th also closes the case, permanent) commit together or not at all, and a
 *   case that closed meanwhile (the roster import's off-ramp) writes nothing (`offRampedLate`, for the 2nd / 3rd notice too). The call is
 *   idempotent and retried up to 3 times when it errors, so a reply lost after the commit is simply asked again; after three errors the
 *   notice is asked once more when the others are done, and still unconfirmed it counts in `unknownOutcome`. One the database refused on
 *   every attempt of both askings wrote nothing: a plain failure (`failed`), which does not keep the batch from going back to draft.
 * - Partial approve: notices with no generated PDF (e.g. missing address) or a
 *   failed movement are DEFERRED — detached from this batch so they re-surface
 *   in a later batch — instead of blocking the whole batch. The detach is conditional (`approved_at IS NULL` and still in THIS
 *   batch): a notice that WAS recorded (an unverified one whose first attempt committed) stays in its batch and is mailed with its record,
 *   and a notice another batch took is never pulled out of it.
 * - Re-mail riders (PR8): a bounced letter back in the mail is NOT a notice —
 *   no movement, no sequence bump, no case close. Ready riders are stamped
 *   `remailed_at` + the notice flips back to delivery_status='mailed'; riders
 *   with no PDF / an off-ramped case / a stamp failure are DETACHED the same
 *   way deferred notices are, so they re-ride a future batch. Counted in
 *   postage alongside approved notices.
 * - Unknown outcomes (PR 4): a filing whose reply was lost MAY have committed, so before filing the 1st / 4th notice's movement the
 *   batch looks for the one an earlier attempt may have filed and REUSES it when it is applied (never a second row); a candidate that
 *   is not applied, a duplicate-parked result or a failed read FAILS CLOSED.
 * Returns counts of { approved, deferred, failed (definite failures), unknownOutcome, offRampedLate, remailed, ... }.
 */
export async function approveBatch(
  batchId: string,
): Promise<Result<{ approved: number; deferred: number; failed: number; unknownOutcome: number; offRampedLate: number; remailed: number; disciplineFiled: number; disciplineFailed: number }>> {
  const gate = await requireAdminSectionEdit('deployment', 'approve AWOL notice batches')
  if (!gate.ok) return gate

  const sb = await createClient()
  const sbAdmin: any = createAdminClient()
  // The notice sequence writes below reach employees.awol_notice_sequence through awol_sync_seq_trg: sent as the approver, so the edit history names them.
  const sbActor: any = createAdminClientAs(gate.access.userId)
  const { data: { user } } = await sb.auth.getUser()
  const now = new Date().toISOString()

  // Finding 4 — atomic claim. Flip draft→approved in a single conditional
  // UPDATE; the loser of a concurrent race sees no claimed row and bails, so we
  // never double-file movements / double-notify. On a total failure below the
  // claim is released back to 'draft' so the officer can retry.
  const { data: claimedRows } = await sbAdmin
    .from('awol_batches')
    .update({ status: 'approved', approved_by: user?.id ?? null, approved_at: now })
    .eq('id', batchId)
    .eq('status', 'draft')
    .select('id, week_of')
  const batch = (claimedRows as any[])?.[0]
  if (!batch) {
    const { data: b } = await sbAdmin.from('awol_batches').select('status').eq('id', batchId).maybeSingle()
    if (!b) return { ok: false, error: 'Batch not found' }
    return { ok: false, error: 'This batch is already being approved or is no longer a draft.' }
  }

  const release = () =>
    sbAdmin.from('awol_batches')
      .update({ status: 'draft', approved_by: null, approved_at: null })
      .eq('id', batchId)

  // `all` and `succeeded` are shared with the catch block below: on an
  // unexpected throw mid-approve they decide whether the claim can be released
  // (nothing sent) or the bookkeeping must be finished (some letters sent).
  // `allRiders`/`succeededRiders` mirror them for re-mail riders (PR8).
  let all: any[] = []
  const succeeded: any[] = []
  let allRiders: any[] = []
  const succeededRiders: any[] = []
  let riderStampFailures = 0
  let firstRiderError: string | undefined
  const failed: { noticeId: string; employeeId: string; sequence: number; error: string; outcomeUnknown?: true }[] = []
  // Notices whose record three errors left open (applyNotice 'refused' / 'unverified'): each is asked once more after the loop, and one still
  // listed after that means "a record may exist" (`refused: false`). Declared here, with the closures below, because the catch block reads them too.
  const held: { notice: any; args: ApplyNoticeArgs; refused: boolean }[] = []
  // A failed notice stays unrecorded (approved_at NULL) and is detached below, unless it turns out to be recorded; a movement whose reply was lost carries the flag so the
  // report never calls it a plain failure.
  // `code`: a constant that lets a person find a specific residue in the audit log (only the unverified notice record sets one).
  const failureFor = (notice: any) => (error: string, unknown = false, code?: string) => {
    void logAuditEvent({
      action: AUDIT_ACTIONS.awol.notice_movement_error,
      resourceType: 'awol_notice',
      resourceId: notice.id,
      metadata: { sequence: notice.sequence, error, ...(unknown ? { outcome: 'unknown' } : {}), ...(code ? { code } : {}) },
    }).catch(() => {})
    failed.push({ noticeId: notice.id, employeeId: notice.awol_cases.employee_id, sequence: notice.sequence, error, ...(unknown ? { outcomeUnknown: true as const } : {}) })
  }
  // Residue: the record may exist (an attempt committed and its reply was lost). It stays in the batch if it does (the detach only takes
  // unrecorded notices), so a person finds it by this code.
  const failUnverified = (notice: any) => {
    console.error('[awol-batch] notice record unverified', { noticeId: notice.id, caseId: notice.case_id, code: 'notice_apply_unverified' })
    failureFor(notice)(BATCH_APPLY_UNVERIFIED_MESSAGE, true, 'notice_apply_unverified')
  }
  // The database refused every attempt: nothing was written, so this is a plain failure.
  const failRefused = (notice: any) => {
    console.error('[awol-batch] notice record refused', { noticeId: notice.id, caseId: notice.case_id, code: 'notice_apply_refused' })
    failureFor(notice)(BATCH_APPLY_REFUSED_MESSAGE)
  }
  // Detaching: one retry for a transient blip; a second failure is only logged and never fails the approval (the mailing lists take recorded rows only).
  const detachNotices = async (ids: string[]) => {
    // Conditional: only a notice still unrecorded and still in THIS batch. One that awol_apply_notice DID record (an unverified one whose
    // first attempt committed) stays and is mailed with its record; one another batch took is never pulled out of it.
    const detach = () => sbAdmin.from('awol_notices').update({ awol_batch_id: null })
      .in('id', ids).eq('awol_batch_id', batchId).is('approved_at', null)
    let { error } = await detach()
    if (error) ({ error } = await detach())
    if (error) console.error('[awol-batch] notice detach failed', { batchId, code: 'notice_detach_failed' })
  }
  const detachRiderRows = async (ids: string[]) => {
    // Still in THIS batch only, like detachNotices: Generate may have given an unmailed rider to another batch meanwhile.
    const detach = () => sbAdmin.from('awol_notice_remails').update({ batch_id: null }).in('id', ids).eq('batch_id', batchId).is('remailed_at', null)
    let { error } = await detach()
    if (error) ({ error } = await detach())
    if (error) console.error('[awol-batch] rider detach failed', { batchId, code: 'rider_detach_failed' })
  }

  try {
    // Load the batch's un-approved notices + their case off-ramp state.
    const { data: notices } = await sbAdmin
      .from('awol_notices')
      .select('id, sequence, case_id, pdf_path, awol_cases(employee_id, detachment_id, current_notice_sequence, closed_at, created_at, employees(status))')
      .eq('awol_batch_id', batchId)
      .is('approved_at', null)

    all = (notices as any[]) ?? []

    // Re-mail riders (PR8) attached to this batch: a bounced letter back in the
    // mail. NO movement, NO sequence bump, NO case close — just a delivery-status
    // flip. Load next to `all` so the empty-batch guard below can see them.
    const { data: riderRows } = await sbAdmin
      .from('awol_notice_remails')
      .select('id, notice_id, pdf_path, awol_notices(id, sequence, case_id, awol_cases(employee_id, closed_at))')
      .eq('batch_id', batchId)
      .is('remailed_at', null)
    allRiders = (riderRows as any[]) ?? []
    const activeRiders = allRiders.filter((r) => r.awol_notices?.awol_cases && !r.awol_notices.awol_cases.closed_at)
    const readyRiders  = activeRiders.filter((r) => r.pdf_path)
    const detachRiders = allRiders.filter((r) => !r.pdf_path || !r.awol_notices?.awol_cases || r.awol_notices.awol_cases.closed_at)

    // Guards who off-ramped (returned/cleared) between Generate and Approve are
    // not mailed — and must be DETACHED below, or they'd still show up on the
    // transmittal/envelope sheet/CSV (those list every attached notice) and
    // inflate the postage recount in generateAndStoreTransmittal.
    const active = all.filter((n) => n.awol_cases && !n.awol_cases.closed_at)
    const offRamped = all.filter((n) => !n.awol_cases || n.awol_cases.closed_at)

    // Finding 2 — don't let one guard without a generated letter (e.g. missing
    // address) block the whole batch. Approve the ready ones; defer the rest.
    const ready = active.filter((n) => n.pdf_path)
    const deferred = active.filter((n) => !n.pdf_path)

    if (ready.length === 0 && readyRiders.length === 0) {
      await release()
      return {
        ok: false,
        error: deferred.length
          ? `No letters are ready — ${deferred.length} still need a generated PDF (check mailing addresses, then run Generate).`
          : 'No notices in this batch to approve.',
      }
    }

    // Notices whose case closed after the batch loaded it (the movement may be filed or reused, but nothing was stamped / bumped / closed; a 2nd / 3rd notice has no movement): in neither
    // `failed` nor `succeeded`, counted and reported on their own.
    const offRampedLate: any[] = []
    let reusedMovements = 0
    const permanentGuards: { employeeId: string; detachmentId: string | null; caseId: string }[] = []

    // Exit sub-reason carry-forward (Experience D5): the reason a guard gave
    // usually surfaces at CONFIRMATION time and is recorded on their
    // awol_confirmed movement. The 4th notice auto-files awol_permanent —
    // the movement that actually closes the episode — so copy the sub-reason
    // onto it here or the analytics never see it. Batched lookup (latest
    // non-void awol_confirmed per guard, ≤1 year — a prior stint's AWOL must
    // not leak onto this one); chunked at 50 per the wide-.in() repo rule.
    // A lookup failure degrades to "no sub-reason", never blocks the batch.
    const seq4Ids = [...new Set(ready.filter(n => n.sequence === 4).map(n => n.awol_cases.employee_id as string))]
    const subReasonByGuard = new Map<string, string>()
    try {
      const yearAgo = new Date(Date.now() - 365 * 86_400_000).toISOString()
      for (let i = 0; i < seq4Ids.length; i += 50) {
        const { data: confirmedMoves } = await sbAdmin
          .from('guard_movement_reports')
          .select('guard_id, exit_sub_reason, created_at')
          .eq('movement_type', 'awol_confirmed')
          .not('exit_sub_reason', 'is', null)
          .not('review_status', 'in', '(cancelled,withdrawn,needs_review)')
          .gte('created_at', yearAgo)
          .in('guard_id', seq4Ids.slice(i, i + 50))
          .order('created_at', { ascending: false })
        for (const m of (confirmedMoves ?? []) as { guard_id: string; exit_sub_reason: string }[]) {
          if (!subReasonByGuard.has(m.guard_id)) subReasonByGuard.set(m.guard_id, m.exit_sub_reason)
        }
      }
    } catch (e) {
      console.error('[awol-batch] sub-reason carry-forward lookup failed', e)
    }

    // What one answer of awol_apply_notice means for a notice: used by the loop and by the second asking after it.
    const settle = (notice: any, outcome: ApplyNoticeOutcome) => {
      const c = notice.awol_cases
      const seq: number = notice.sequence
      if (outcome === 'off_ramped') {
        // The case closed after the batch loaded it: nothing was stamped, bumped or closed; the off-ramp's outcome stands.
        void logAuditEvent({
          action: AUDIT_ACTIONS.awol.notice_movement_error,
          resourceType: 'awol_notice',
          resourceId: notice.id,
          metadata: { sequence: seq, error: OFF_RAMPED_LATE_EVENT_TEXT },
        }).catch(() => {})
        offRampedLate.push(notice)
        return
      }
      if (outcome === 'stale') {
        console.error('[awol-batch] notice no longer matches its case', { noticeId: notice.id, caseId: notice.case_id, code: 'notice_stale' })
        failureFor(notice)(BATCH_NOTICE_STALE_MESSAGE)
        return
      }
      if (outcome === 'unverified') {
        failUnverified(notice)
        return
      }
      if (outcome === 'refused') {
        failRefused(notice)
        return
      }
      if (seq === 4) {
        void logAuditEvent({
          action: AUDIT_ACTIONS.awol.permanent,
          resourceType: 'awol_case',
          resourceId: notice.case_id,
          metadata: { employee_id: c.employee_id, batch_id: batchId },
        }).catch(() => {})
        permanentGuards.push({ employeeId: c.employee_id, detachmentId: c.detachment_id ?? null, caseId: notice.case_id })
      }
      succeeded.push(notice)
    }

    for (const notice of ready) {
      const c = notice.awol_cases
      const seq: number = notice.sequence
      const failMovement = failureFor(notice)

      // Finding 1 — file the status movement BEFORE stamping the notice. The 1st
      // notice advances awol_confirmed → awol_notice_sent; the 4th → awol_permanent.
      // On failure, skip the notice (leave approved_at NULL) and defer it below so
      // it re-surfaces in a later batch — never a "sent" notice without the move.
      let filedMovementId: string | null = null // the filing behind a 1st or 4th notice; the record checks it still stands
      if (seq === 1 || seq === 4) {
        const movementType = seq === 1 ? 'awol_notice_sent' : 'awol_permanent'

        // Reconcile first: an earlier attempt whose reply was lost may already have filed this movement. Reuse it only while it is
        // applied; anything else we cannot classify fails closed (a person resolves it in Guard Movement).
        const found = await findEpisodeMovement(sbAdmin, { guardId: c.employee_id, movementType, caseOpenedAt: c.created_at })
        if (found.kind === 'error') {
          console.error('[awol-batch] movement check failed', { noticeId: notice.id, code: 'movement_check_failed' })
          failMovement(BATCH_MOVEMENT_CHECK_FAILED_MESSAGE)
          continue
        }
        if (found.kind === 'unapplied') {
          console.error('[awol-batch] movement changed after filing', { noticeId: notice.id, code: 'movement_changed' })
          failMovement(BATCH_MOVEMENT_CHANGED_MESSAGE)
          continue
        }

        if (found.kind === 'applied') {
          // Reuse. A cheap extra check, NOT the protection (it is not atomic with the record; awol_apply_notice is): the
          // guard must still be at this movement's status.
          const { data: guardNow, error: guardErr } = await sbAdmin.from('employees').select('status').eq('id', c.employee_id).maybeSingle()
          if (guardErr) {
            console.error('[awol-batch] movement check failed', { noticeId: notice.id, code: 'movement_check_failed' })
            failMovement(BATCH_MOVEMENT_CHECK_FAILED_MESSAGE)
            continue
          }
          if (guardNow?.status !== movementType) {
            console.error('[awol-batch] movement changed after filing', { noticeId: notice.id, code: 'movement_changed' })
            failMovement(BATCH_MOVEMENT_CHANGED_MESSAGE)
            continue
          }
          filedMovementId = found.id
          reusedMovements++
        } else {
          const fd = new FormData()
          fd.set('guardId', c.employee_id)
          fd.set('movementType', movementType)
          fd.set('detachmentId', c.detachment_id ?? '')
          fd.set('effectiveDate', batch.week_of)
          // Carry the confirmation-stage sub-reason onto the episode-closing
          // awol_permanent movement (see the lookup above). Never on seq 1 —
          // awol_notice_sent can't carry one (DB CHECK).
          if (seq === 4) {
            const sub = subReasonByGuard.get(c.employee_id)
            if (sub) fd.set('exitSubReason', sub)
          }
          // revalidate:false — BatchClient.handleApprove router.refresh()es after every settled attempt (one render per click).
          // expectedGuardStatus: the guard status as of this batch's load (the same read that proved the case open). A guard that moved
          // while the loop worked through earlier notices conflicts: the notice stays unstamped and the sequence is not bumped. An empty
          // embed is null = fail closed.
          const mvResult = await submitMovement(fd, { audience: 'admin', revalidate: false, expectedGuardStatus: c.employees?.status ?? null })
          if (!mvResult?.ok) {
            const unknown = (mvResult as any)?.outcomeUnknown === true
            failMovement((mvResult as any)?.error ?? 'movement failed', unknown)
            continue
          }
          if (mvResult.isDuplicate === true) {
            // The RPC parked the new row behind a LIVE canonical (needs_review): nothing was applied and the guard never reached this status.
            // Stamping would mail a letter for a movement that did not happen.
            console.error('[awol-batch] movement changed after filing', { noticeId: notice.id, code: 'movement_changed' })
            failMovement(BATCH_MOVEMENT_CHANGED_MESSAGE)
            continue
          }
          filedMovementId = mvResult.id
        }
      }

      // Record the notice: one all-or-nothing, idempotent database call for every sequence (see applyNotice). Sent as the approver, so the
      // employee edit history that awol_sync_seq_trg writes names them.
      const args: ApplyNoticeArgs = {
        p_notice_id: notice.id,
        p_batch_id: batchId,
        p_approved_by: user?.id ?? null,
        p_approved_at: now,
        p_closing_movement_id: filedMovementId, // null for the 2nd and 3rd; only the 4th stores it on the case
      }
      const outcome = await applyNotice(sbActor, args)
      if (outcome === 'unverified' || outcome === 'refused') held.push({ notice, args, refused: outcome === 'refused' })
      else settle(notice, outcome)
    }

    // The three attempts run back to back, so a short outage or a lock timeout fails all three and may be over by now: ask once more (the
    // call is idempotent) before anything below decides on these notices.
    for (const h of [...held]) {
      const wasRefused = h.refused
      h.refused = false // until this asking answers, its outcome is not known (the catch block reads this)
      let outcome = await applyNotice(sbActor, h.args)
      if (outcome === 'refused' && !wasRefused) outcome = 'unverified' // a later refusal never clears an earlier lost reply
      settle(h.notice, outcome)
      if (outcome !== 'unverified') held.splice(held.indexOf(h), 1)
    }

    // Re-mail riders (PR8): a bounced letter is simply back in the mail — no
    // movement, no sequence bump, no case close. Stamp `remailed_at` on the
    // rider row and flip the notice's delivery status back to 'mailed'.
    for (const rider of readyRiders) {
      const stampRider = () =>
        sbAdmin.from('awol_notice_remails')
          .update({ remailed_at: batch.week_of, updated_at: now }).eq('id', rider.id)
      let { error: rErr } = await stampRider()
      if (rErr) ({ error: rErr } = await stampRider()) // one retry — transient blip
      if (rErr) {
        void logAuditEvent({
          action: AUDIT_ACTIONS.awol.notice_movement_error,
          resourceType: 'awol_notice', resourceId: rider.notice_id,
          metadata: { remail_id: rider.id, error: `rider stamp failed: ${rErr.message}` },
        }).catch(() => {})
        detachRiders.push(rider) // stays queued, re-rides a future batch
        riderStampFailures++
        firstRiderError ??= rErr.message
        continue
      }
      // Letter is (re-)in the mail: back to 'mailed'; resolution records the re-mail.
      // The sidecar is already stamped (the letter genuinely re-mailed), so this
      // rider COUNTS as succeeded regardless of the flip — a flip failure only
      // leaves a stale delivery pill. Retry + audit like the bumpErr branch so
      // there's a breadcrumb (needsFollowUp won't re-queue a 'remailed' notice).
      const flipNotice = () =>
        sbAdmin.from('awol_notices').update({
          delivery_status: 'mailed',
          returned_resolution: 'remailed',
          resolved_by: user?.id ?? null,
          resolved_at: now,
          returned_at: null,
          returned_reason: null,
        }).eq('id', rider.notice_id)
      let { error: flipErr } = await flipNotice()
      if (flipErr) ({ error: flipErr } = await flipNotice()) // one retry — transient blip
      if (flipErr) {
        void logAuditEvent({
          action: AUDIT_ACTIONS.awol.notice_movement_error,
          resourceType: 'awol_notice', resourceId: rider.notice_id,
          metadata: { remail_id: rider.id, error: `rider notice flip failed: ${flipErr.message}` },
        }).catch(() => {})
      }
      succeededRiders.push(rider)
    }

    // `failed` counts the movements that failed (unknown ones included); `unknownCount` of them may have been filed.
    const unknownCount = failed.filter((f) => f.outcomeUnknown).length
    const failureCount = failed.length + riderStampFailures

    // Finding 1 — if every ready notice failed its movement (systemic problem),
    // nothing was committed; release the claim so the batch stays retryable.
    // (Off-ramped-late notices are in neither list: they are counted here, or an all-zero-row batch would read "0 movement(s) failed".)
    // Never while a record is unconfirmed: then carry on below, so a recorded letter stays in an approved batch and an unrecorded one is
    // detached for the next.
    if (succeeded.length === 0 && succeededRiders.length === 0 && held.length === 0) {
      await release()
      let error: string
      if (failureCount === 0 && offRampedLate.length > 0) {
        error = `Could not send any letters — ${offRampedLate.length} guard(s) returned or were cleared meanwhile. Batch left open.`
      } else if (unknownCount > 0 && unknownCount === failureCount) {
        error = `Could not send any letters — ${unknownCount} movement(s) have an unknown outcome (they may have been filed). Batch left open; each one is re-checked before it is filed again. First error: ${failed[0].error}`
      } else {
        error = `Could not send any letters — ${failureCount} movement(s) failed. Batch left open to retry. First error: ${failed[0]?.error ?? firstRiderError ?? 'unknown'}`
        if (unknownCount > 0) error += ` ${unknownCount} of them have an unknown outcome and are re-checked before they are filed again.`
      }
      if (failureCount > 0 && offRampedLate.length > 0) error += ` ${offRampedLate.length} guard(s) returned or were cleared meanwhile.`
      return { ok: false, error }
    }

    // Detach every notice we did NOT approve (deferred = no PDF; failed =
    // movement error, unknown ones included; off-ramped = case closed, before or
    // after the load) from this now-approved batch, so
    // the transmittal/envelope/CSV list only approved letters. Deferred/failed
    // cases were never sequence-bumped, so computeWhoIsDue re-selects them and
    // the UNIQUE(case_id,sequence) upsert re-attaches the row in a future batch;
    // off-ramped cases are closed and simply retire.
    const detachIds = [
      ...deferred.map((n) => n.id),
      ...failed.map((f) => f.noticeId),
      ...offRamped.map((n) => n.id),
      ...offRampedLate.map((n) => n.id),
    ]
    if (detachIds.length > 0) await detachNotices(detachIds)

    // Rider mirror of the detach above — built/run after the rider stamping loop
    // so it also catches riders pushed there on a stamp failure. Duplicate ids
    // (shouldn't happen, but harmless) collapse fine under `.in()`.
    if (detachRiders.length > 0) await detachRiderRows(detachRiders.map((r) => r.id))

    const postageCount = succeeded.length + succeededRiders.length
    await sbAdmin.from('awol_batches').update({ postage_count: postageCount }).eq('id', batchId)

    void logAuditEvent({
      action: AUDIT_ACTIONS.awol.notice_approve,
      resourceType: 'awol_batch',
      resourceId: batchId,
      metadata: {
        postage_count: postageCount,
        permanent_count: permanentGuards.length,
        deferred: deferred.length,
        failed: failed.length - unknownCount,
        unknown_outcome: unknownCount,
        off_ramped_late: offRampedLate.length,
        reused_movements: reusedMovements,
        remailed: succeededRiders.length,
      },
    }).catch(() => {})

    // PR11 — file a discipline (IAS) record for every guard declared permanent.
    // NEVER blocks the approve: the movement + case close above are the
    // load-bearing acts. A failure here is audited loudly and the case simply
    // shows unlinked — the "File discipline case" button on Active/Resolved is
    // the retry path (self-healing, no extra machinery). Runs BEFORE the notify
    // block so the per-guard permanent notification can cite the blotter no.
    const disciplineByCase = new Map<string, { iasId: string; blotterCaseNo: string }>()
    let disciplineFailed = 0
    // Intentionally sequential + bounded — one batch's 4th-notice guards, which
    // is typically a handful. If permanentGuards ever grows large this could be
    // parallelized with Promise.all (createIasFromAwolCase is 23505-race-safe).
    for (const g of permanentGuards) {
      try {
        const r = await createIasFromAwolCase(g.caseId, user?.id ?? null, { auto: true })
        if (r.ok) {
          disciplineByCase.set(g.caseId, { iasId: r.iasId, blotterCaseNo: r.blotterCaseNo })
        } else {
          disciplineFailed++
          void logAuditEvent({
            action: AUDIT_ACTIONS.awol.discipline_file,
            resourceType: 'awol_case',
            resourceId: g.caseId,
            metadata: { employee_id: g.employeeId, auto: true, error: r.error },
          }).catch(() => {})
        }
      } catch (e) {
        disciplineFailed++
        void logAuditEvent({
          action: AUDIT_ACTIONS.awol.discipline_file,
          resourceType: 'awol_case',
          resourceId: g.caseId,
          metadata: { employee_id: g.employeeId, auto: true, error: e instanceof Error ? e.message : 'unexpected error' },
        }).catch(() => {})
      }
    }

    // Notify admins: batch approved + per-guard permanent notices
    try {
      // An unconfirmed record may sit in the batch, so the count is not definite then.
      const unconfirmed = held.length
      await notifyAdmins({
        allFailed: 'queue',
        type: 'awol.batch_approved',
        priority: 'medium',
        title: unconfirmed
          ? `Weekly AWOL batch approved — ${postageCount} confirmed, ${unconfirmed} unconfirmed`
          : `Weekly AWOL batch approved — ${postageCount} for mailing`,
        body: unconfirmed
          ? `${postageCount} letter(s) confirmed for mailing and ${unconfirmed} could not be confirmed. Check which letters are listed in the batch and mail those, then enter the registry receipt numbers. Open AWOL Notices → Weekly Batch.`
          : 'Print the full pack (or the mailing list only), then enter the registry receipt numbers. Open AWOL Notices → Weekly Batch.',
        payload: { batch_id: batchId, week_of: batch.week_of, postage_count: postageCount, permanent_count: permanentGuards.length, ...(unconfirmed ? { unconfirmed_count: unconfirmed } : {}) },
      })
      if (permanentGuards.length > 0) {
        const { data: names } = await sbAdmin
          .from('employees')
          .select('id, full_name, guard_code')
          .in('id', permanentGuards.map((g) => g.employeeId))
        const nameMap = new Map<string, { full_name: string; guard_code: string | null }>(
          ((names ?? []) as any[]).map((e: any) => [e.id as string, { full_name: e.full_name, guard_code: e.guard_code ?? null }]),
        )
        for (const g of permanentGuards) {
          const nm = nameMap.get(g.employeeId)
          const disc = disciplineByCase.get(g.caseId)
          await notifyAdmins({
            allFailed: 'queue',
            type: 'awol.guard_permanent',
            priority: 'high',
            detachmentId: g.detachmentId ?? undefined,
            resourceType: 'awol_case',
            resourceId: g.caseId,
            title: `${nm?.full_name ?? 'A guard'} advanced to AWOL Permanent`,
            body: `Reached the 4th notice — case closed.${disc ? ` Discipline case ${disc.blotterCaseNo} filed.` : ''} View in AWOL Notices → Resolved.`,
            payload: { employee_id: g.employeeId, guard_code: nm?.guard_code ?? null, batch_id: batchId, ias_id: disc?.iasId ?? null, blotter_case_no: disc?.blotterCaseNo ?? null },
          })
        }
      }
    } catch (notifyErr) {
      console.error('[approveBatch] notify failed', notifyErr)
    }

    // no revalidatePath — BatchClient.handleApprove router.refresh()es after every settled attempt (one render per click).

    // Generate transmittal PDF (fire-and-forget — don't block approval on PDF failure).
    // Runs after the detach so it lists only the approved letters.
    void generateAndStoreTransmittal(batchId).catch(() => {})

    return { ok: true, data: { approved: succeeded.length, deferred: deferred.length, failed: failed.length - unknownCount, unknownOutcome: unknownCount, offRampedLate: offRampedLate.length, remailed: succeededRiders.length, disciplineFiled: disciplineByCase.size, disciplineFailed } }
  } catch (err) {
    // Framework control-flow errors must propagate (invariant #7).
    if (err && typeof err === 'object' && 'digest' in err && String((err as any).digest).startsWith('NEXT_REDIRECT')) throw err
    const msg = err instanceof Error ? err.message : 'unexpected error'
    console.error('[approveBatch] interrupted', err)
    try {
      // An interruption can land before the second asking: a notice still held leaves the same trace.
      for (const { notice, refused } of held) {
        if (!failed.some((f) => f.noticeId === notice.id)) (refused ? failRefused : failUnverified)(notice)
      }
      if (succeeded.length === 0 && succeededRiders.length === 0 && held.every((h) => h.refused)) {
        // Nothing was sent — release the claim so the batch stays retryable
        // (without this, a crash here left the batch stuck in 'approved').
        await release()
        return { ok: false, error: `Approve failed before any letter was sent (${msg}). The batch stays open — retry once the issue clears.` }
      }
      // Some letters were sent (movements filed), or one may be recorded — the batch must stay approved.
      // Finish the bookkeeping: detach everything unsent so it re-surfaces in a
      // future batch, fix the postage count, and regenerate the transmittal.
      const sentIds = new Set(succeeded.map((n) => n.id))
      const leftoverIds = all.map((n) => n.id).filter((id) => !sentIds.has(id))
      // Same conditional detach as above: a notice recorded just before the throw stays in its batch.
      if (leftoverIds.length > 0) await detachNotices(leftoverIds)
      // Rider mirror: leftover (un-remailed) riders detach the same way.
      const sentRiderIds = new Set(succeededRiders.map((r) => r.id))
      const leftoverRiderIds = allRiders.map((r) => r.id).filter((id) => !sentRiderIds.has(id))
      if (leftoverRiderIds.length > 0) await detachRiderRows(leftoverRiderIds)
      const sent = succeeded.length + succeededRiders.length
      await sbAdmin.from('awol_batches').update({ postage_count: sent }).eq('id', batchId)
      void generateAndStoreTransmittal(batchId).catch(() => {})
      const done = sent > 0
        ? `${sent} letter(s) were sent`
        : 'no letter could be confirmed as recorded. Any that was recorded stays in this batch'
      return { ok: false, error: `Approve was interrupted (${msg}) — ${done}; the rest will re-appear in a future batch.` }
    } catch {
      return { ok: false, error: `Approve failed (${msg}). Check the batch status before retrying.` }
    }
  }
}

/** Returns a short-lived signed URL for a stored notice PDF. */
export async function getSignedLetterUrl(pdfPath: string): Promise<string | null> {
  if (!pdfPath) return null
  // Finding 6 — this action was ungated: any authenticated caller could mint a
  // signed URL to any letter PDF by path. Gate on deployment-section view access.
  const access = await getAdminAccess()
  // canViewSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access || !access.isAdmin || !canViewSection(access, 'deployment')) return null
  const sbAdmin: any = createAdminClient()
  const { data } = await sbAdmin.storage
    .from('awol-letters').createSignedUrl(pdfPath, 600) // 10 min
  return data?.signedUrl ?? null
}

/**
 * Encode the post-office registry receipt numbers for a batch's notices.
 * First entry stamps registry_entered_*; a change stamps registry_prev_value +
 * registry_edited_*. Then regenerates the transmittal with real receipts and
 * marks the batch 'printed' (spec §18 step 5b).
 */
export async function encodeRegistryReceipts(
  batchId: string,
  entries: { noticeId?: string; remailId?: string; receiptNo: string }[],
): Promise<Result<{ updated: number; transmittalRegenerated: boolean }>> {
  const gate = await requireAdminSectionEdit('deployment', 'encode AWOL registry receipts')
  if (!gate.ok) return gate

  const sb = await createClient()
  const sbAdmin: any = createAdminClient()
  const { data: { user } } = await sb.auth.getUser()
  const now = new Date().toISOString()

  // Fix 1: batch precondition guard — encoding is only valid once approved or printed
  const { data: batch } = await sbAdmin
    .from('awol_batches').select('id, status').eq('id', batchId).maybeSingle()
  if (!batch) return { ok: false, error: 'Batch not found' }
  if (batch.status !== 'approved' && batch.status !== 'printed') {
    return { ok: false, error: 'Batch must be approved before encoding receipts' }
  }

  // Exactly one id set per entry — notices and riders (PR8 re-mail sidecar
  // rows) are encoded via the same form but write to different tables.
  const noticeEntries = entries.filter((e) => e.noticeId && !e.remailId) as { noticeId: string; receiptNo: string }[]
  const remailEntries = entries.filter((e) => e.remailId && !e.noticeId) as { remailId: string; receiptNo: string }[]
  const ids = noticeEntries.map((e) => e.noticeId)
  const remailIds = remailEntries.map((e) => e.remailId)
  if (ids.length === 0 && remailIds.length === 0) return { ok: true, data: { updated: 0, transmittalRegenerated: false } }

  const [{ data: current }, { data: currentRiders }] = await Promise.all([
    ids.length
      ? sbAdmin.from('awol_notices').select('id, registry_receipt_no').eq('awol_batch_id', batchId).not('approved_at', 'is', null).in('id', ids)
      : Promise.resolve({ data: [] as any[] }),
    remailIds.length
      ? sbAdmin.from('awol_notice_remails').select('id, registry_receipt_no').eq('batch_id', batchId).not('remailed_at', 'is', null).in('id', remailIds)
      : Promise.resolve({ data: [] as any[] }),
  ])
  const prevById = new Map<string, string | null>(
    ((current ?? []) as any[]).map((n) => [n.id as string, (n.registry_receipt_no ?? null) as string | null]),
  )
  const prevByRemailId = new Map<string, string | null>(
    ((currentRiders ?? []) as any[]).map((n) => [n.id as string, (n.registry_receipt_no ?? null) as string | null]),
  )

  let updated = 0
  for (const { noticeId, receiptNo } of noticeEntries) {
    if (!prevById.has(noticeId)) continue // not in this batch — skip
    const prev = prevById.get(noticeId) ?? null
    const next = receiptNo.trim() || null
    if (prev === next) continue // unchanged

    // Fix 2: check update errors before counting/auditing
    if (prev === null) {
      const { error: upErr } = await sbAdmin.from('awol_notices').update({
        registry_receipt_no: next,
        registry_entered_by: user?.id ?? null,
        registry_entered_at: now,
      }).eq('id', noticeId)
      if (upErr) continue
      void logAuditEvent({
        action: AUDIT_ACTIONS.awol.registry_enter,
        resourceType: 'awol_notice',
        resourceId: noticeId,
        metadata: { batch_id: batchId, receipt_no: next },
      }).catch(() => {})
    } else {
      const { error: upErr } = await sbAdmin.from('awol_notices').update({
        registry_receipt_no: next,
        registry_prev_value: prev,
        registry_edited_by: user?.id ?? null,
        registry_edited_at: now,
      }).eq('id', noticeId)
      if (upErr) continue
      void logAuditEvent({
        action: AUDIT_ACTIONS.awol.registry_edit,
        resourceType: 'awol_notice',
        resourceId: noticeId,
        metadata: { batch_id: batchId, from: prev, to: next },
      }).catch(() => {})
    }
    updated++
  }

  // Riders (re-mail sidecar rows) — same first-write-vs-change distinction via
  // the pre-read map, but the sidecar has no registry_entered_by/at stamp
  // columns by design, so only registry_receipt_no is written. Audit reuses
  // the same registry_enter/registry_edit keys, carrying remail_id in metadata.
  for (const { remailId, receiptNo } of remailEntries) {
    if (!prevByRemailId.has(remailId)) continue // not in this batch — skip
    const prev = prevByRemailId.get(remailId) ?? null
    const next = receiptNo.trim() || null
    if (prev === next) continue // unchanged

    const { error: upErr } = await sbAdmin.from('awol_notice_remails')
      .update({ registry_receipt_no: next }).eq('id', remailId)
    if (upErr) continue
    void logAuditEvent({
      action: prev === null ? AUDIT_ACTIONS.awol.registry_enter : AUDIT_ACTIONS.awol.registry_edit,
      resourceType: 'awol_notice_remail',
      resourceId: remailId,
      metadata: prev === null
        ? { batch_id: batchId, remail_id: remailId, receipt_no: next }
        : { batch_id: batchId, remail_id: remailId, from: prev, to: next },
    }).catch(() => {})
    updated++
  }

  // Regenerate the transmittal when there's anything left to finalize: either
  // receipts changed this call (updated > 0), OR the batch isn't 'printed' yet
  // (covers retrying after a prior regen failure — receipts are already saved,
  // so updated would be 0, but the stale placeholder transmittal still needs a
  // regen + the batch still needs to flip to 'printed'). When the batch is
  // already 'printed' and nothing changed, there's genuinely nothing to do.
  if (updated === 0 && batch.status === 'printed') {
    return { ok: true, data: { updated: 0, transmittalRegenerated: false } }
  }

  // Only flip the batch to 'printed' once the transmittal actually regenerated
  // with the real receipt numbers — otherwise the printed (legal) transmittal
  // would keep the "Notice #N" placeholders. A failed regen leaves the batch
  // 'approved' so the officer can retry from the UI.
  const pdfPath = await generateAndStoreTransmittal(batchId)
  if (pdfPath !== null) {
    await sbAdmin.from('awol_batches').update({ status: 'printed' }).eq('id', batchId)
  }

  revalidatePath('/dashboard/admin/deployment/awol-notices/batch')
  revalidatePath('/dashboard/admin/deployment/awol-notices/active')
  return { ok: true, data: { updated, transmittalRegenerated: pdfPath !== null } }
}
