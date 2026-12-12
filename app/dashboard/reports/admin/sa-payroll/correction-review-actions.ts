'use server'

// app/dashboard/reports/admin/sa-payroll/correction-review-actions.ts
//
// The reviewer's side of an SA-filed correction request (PR 4b): Approve (applies it) and Reject (with a note). Both are their own POST
// endpoints, so each one gates before it writes: the row is read with the CALLER'S session (RLS: an admin sees every request, an SA only
// their own, so a non-admin learns nothing it could not already read), then requireCorrector(row.sa_id) = the reports-admin EDIT tier +
// never-your-own-record decides, then the rate gate. Only after both do the service-role writes happen. The saId is always the stored row's.
//
// Both only ever touch SA-filed requests (the admin's stranded ones are retried / cancelled from the Waiting list). A decision that did not
// commit sends NO notification; one that did is never undone by a failed notification (Review Focus 4: `notified: false`, the UI says
// "Decision saved, but the SA could not be notified.").
//
// The admin is standing ON the Corrections page, so neither action revalidates it: the card is removed client-side and the page is
// refreshed once by its own action. Every failure the caller sees is a fixed string (Rule S).

import { revalidatePath } from 'next/cache'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { getRequestNow } from '@/lib/datetime/request-now'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createClient } from '@/lib/supabase/server'
import { applyStoredRequest, CORRECTIONS, SOUNDOFF_DETAIL_PATH, type StoredRequestRow } from '@/lib/sa-payroll/corrections/apply-stored'
import { requireCorrector } from '@/lib/sa-payroll/corrections/gate'
import { notifySaOfDecision, type SaDecisionResult } from '@/lib/sa-payroll/corrections/notify'
import { requestedByOwnLogin } from '@/lib/sa-payroll/corrections/pending'
import { REQUEST_ERRORS, REVIEW_ERRORS } from '@/lib/sa-payroll/corrections/request-messages'
import { resolveReviewerTime } from '@/lib/sa-payroll/corrections/reviewer-change'
import { CORRECTION_ADMIN_PATHS } from '@/lib/sa-payroll/corrections/revalidate-paths'
import { UUID_RE } from '@/lib/uuid'

const NOTE_MAX = 500

/** The card reads `code` to drop itself / re-fetch without parsing text. */
type ReviewFailureCode = 'handled' | 'stale_snapshot' | 'not_open' | 'stale'
type Failure = { error: string; code?: ReviewFailureCode }
const fail = (error: string, code?: ReviewFailureCode): Failure => ({ error, ...(code ? { code } : {}) })

/** One-row read with the caller's SESSION client (RLS). `error` is a failed read, never "missing". */
async function loadStoredRequest(correctionId: unknown): Promise<{ state: 'ok'; row: StoredRequestRow } | { state: 'missing' } | { state: 'error' }> {
  if (typeof correctionId !== 'string' || !UUID_RE.test(correctionId)) return { state: 'missing' }
  try {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).from(CORRECTIONS)
      .select('id, sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, target_snapshot')
      .eq('id', correctionId).maybeSingle()
    if (error) {
      console.error('[sa-payroll] correction request read failed', { correctionId, code: error.code })
      return { state: 'error' }
    }
    return data ? { state: 'ok', row: data as StoredRequestRow } : { state: 'missing' }
  } catch (error) {
    console.error('[sa-payroll] correction request read threw', { correctionId, error })
    return { state: 'error' }
  }
}

/** The instant of the sound-off the SA saw (for the notification's day). Empty when the snapshot is unreadable; the copy then prints a dash. */
function targetAtOf(row: StoredRequestRow): string {
  const at = (row.target_snapshot as { submitted_at?: unknown } | null)?.submitted_at
  return typeof at === 'string' ? at : (row.proposed_at ?? '')
}

/** The admin surfaces a decided request changes. NOT the Corrections page (see the file header). */
function revalidateDecided(soundoffId: string) {
  for (const p of [...CORRECTION_ADMIN_PATHS, `${SOUNDOFF_DETAIL_PATH}/${soundoffId}`]) revalidatePath(p)
}

/** What the reviewer is told about the SA notice. `skipped` is present only when nothing went out because the SA (or the kind) switched it off. */
type Told = { notified: boolean; skipped?: Exclude<SaDecisionResult['skipped'], null> }

/** Best effort and SWALLOWING: the decision is already committed. `notified` = at least one login got the in-app notice. */
async function tellSa(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any, row: StoredRequestRow, decision: 'approved' | 'rejected', note: string | null, reviewerProposedAt: string | null = null,
): Promise<Told> {
  try {
    const n = await notifySaOfDecision(admin, {
      saId: row.sa_id, correctionId: row.id, soundoffId: row.soundoff_id, decision, kind: row.kind,
      targetAt: targetAtOf(row), proposedAt: row.proposed_at, note, reviewerProposedAt,
    })
    return n.notified > 0 ? { notified: true } : { notified: false, ...(n.skipped ? { skipped: n.skipped } : {}) }
  } catch (e) {
    console.error('[sa-payroll] decision notification failed', e)
    return { notified: false }
  }
}

// authz-ok: gated by requireCorrector(row.sa_id) (lib/sa-payroll/corrections/gate.ts) = requireAdminSectionEdit('reports-admin') + never-your-own-record; service-role writes happen only after it.
export async function approveCorrectionRequest(input: { correctionId: string; expectedFingerprint: string; note: string | null; reviewerProposedLocal?: string }):
  Promise<Failure | ({ ok: true; windows: { start: string; end: string }[] } & Told)> {
  const read = await loadStoredRequest(input?.correctionId)
  if (read.state === 'error') return fail(REVIEW_ERRORS.couldNotDecide)
  if (read.state === 'missing') return fail(REQUEST_ERRORS.requestNotFound)
  const row = read.row
  const g = await requireCorrector(row.sa_id)
  if (!g.ok) return fail(g.error)
  const rl = await rateGate('sa_payroll_correction', `user:${g.actorId}`, { userId: g.actorId, resourceType: CORRECTIONS, resourceId: row.id })
  if (!rl.allowed) return fail(rateLimitError(rl, 'sa_payroll_correction').message)
  const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim() : null
  if (note && note.length > NOTE_MAX) return fail(REVIEW_ERRORS.noteTooLong)
  // A different time (after the gates): converted here, never in the browser. The same minute the SA asked for is NOT a change.
  const t = resolveReviewerTime(row, input.reviewerProposedLocal)
  if (!t.ok) return fail(t.error)
  if (t.reviewerProposedAt !== null && !note) return fail(REVIEW_ERRORS.adjustedNoteRequired)   // the server's rule; applyStoredRequest re-checks it

  const res = await applyStoredRequest(g.admin, {
    row, actorId: g.actorId, expectedFingerprint: String(input.expectedFingerprint ?? ''), note, nowMs: getRequestNow(), origin: 'sa_request',
    reviewerProposedAt: t.reviewerProposedAt,
  })
  if (!res.ok) {
    // the card reacts to the code; the copy for "handled" and "no longer open" is the review flow's own
    if (res.code === 'handled') return fail(REQUEST_ERRORS.alreadyHandled, 'handled')
    if (res.code === 'not_open') return fail(REVIEW_ERRORS.noLonger, 'not_open')
    if (res.code === 'stale' || res.code === 'stale_snapshot') return fail(res.error, res.code)
    return fail(res.error)
  }

  const told = await tellSa(g.admin, row, 'approved', note, t.reviewerProposedAt)
  revalidateDecided(row.soundoff_id)
  return { ok: true as const, windows: res.windows, ...told }
}

// authz-ok: gated by requireCorrector(row.sa_id) (lib/sa-payroll/corrections/gate.ts) = requireAdminSectionEdit('reports-admin') + never-your-own-record; the write is a conditional requested -> rejected service-role update after it.
export async function rejectCorrectionRequest(input: { correctionId: string; note: string }):
  Promise<Failure | ({ ok: true } & Told)> {
  const read = await loadStoredRequest(input?.correctionId)
  if (read.state === 'error') return fail(REVIEW_ERRORS.couldNotDecide)
  if (read.state === 'missing') return fail(REQUEST_ERRORS.requestNotFound)
  const row = read.row
  const g = await requireCorrector(row.sa_id)
  if (!g.ok) return fail(g.error)
  const rl = await rateGate('sa_payroll_correction', `user:${g.actorId}`, { userId: g.actorId, resourceType: CORRECTIONS, resourceId: row.id })
  if (!rl.allowed) return fail(rateLimitError(rl, 'sa_payroll_correction').message)
  const note = typeof input.note === 'string' ? input.note.trim() : ''
  if (!note) return fail(REVIEW_ERRORS.noteRequired)
  if (note.length > NOTE_MAX) return fail(REVIEW_ERRORS.noteTooLong)
  if (row.status !== 'requested') return fail(REQUEST_ERRORS.alreadyHandled, 'handled')

  // Only the SA's own requests are decided here; an admin-started (stranded) one is retried / cancelled from the Waiting list. Fails closed.
  const filed = await requestedByOwnLogin(g.admin, { requestedBy: row.requested_by, saId: row.sa_id })
  if (!filed.ok) return fail(REQUEST_ERRORS.unavailable)
  if (!filed.filed) return fail(REVIEW_ERRORS.notSaFiled)

  try {
    const { data, error } = await Promise.resolve(g.admin.from(CORRECTIONS)
      .update({ status: 'rejected', decided_by: g.actorId, decided_at: new Date(getRequestNow()).toISOString(), decision_note: note })
      .eq('id', row.id).eq('status', 'requested').select('id'))
    if (error) {
      console.error('[sa-payroll] correction reject failed', { correctionId: row.id, code: error.code })
      return fail(REVIEW_ERRORS.couldNotDecide)
    }
    // 0 rows = the SA cancelled it, or another reviewer decided it, between the read and the write: no audit, no notification
    if (!Array.isArray(data) || data.length === 0) return fail(REQUEST_ERRORS.alreadyHandled, 'handled')
  } catch (error) {
    console.error('[sa-payroll] correction reject threw', { correctionId: row.id, error })
    return fail(REVIEW_ERRORS.couldNotDecide)
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.sa_payroll.correction_rejected, resourceType: CORRECTIONS, resourceId: row.id,
    metadata: { correctionId: row.id, kind: row.kind, saId: row.sa_id, soundoffId: row.soundoff_id, noteLength: note.length },
  })
  const told = await tellSa(g.admin, row, 'rejected', note)
  for (const p of CORRECTION_ADMIN_PATHS) revalidatePath(p)
  return { ok: true as const, ...told }
}
