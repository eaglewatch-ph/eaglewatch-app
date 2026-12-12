'use server'

// app/dashboard/reports/securityassistant/payroll/correction-request-actions.ts
//
// The SA's side of a sound-off correction request (PR 4b): ask for a fix to one of their own open duties, and cancel a request
// that is still waiting. The SA writes only an INSERT, under RLS (migration 20261014140000); everything else is a checked
// service-role write. Every failure the caller sees is a fixed string from request-messages.ts (Rule S): a raw error goes to
// console.error server-side only.
//
// Gate order in both exports: parse the input (no I/O) -> signed in -> rate gate -> read the row under the caller's RLS ->
// ownership (alias-aware, fail closed, BEFORE any service-role read) -> the write.

import { revalidatePath } from 'next/cache'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { getRequestNow } from '@/lib/datetime/request-now'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { OWN_LOOKUP_ERROR, loadOwnEmployeeIds } from '@/lib/sa-payroll/own-employees'
import { notifyReviewersOfRequest } from '@/lib/sa-payroll/corrections/notify'
import { requestedByOwnLogin } from '@/lib/sa-payroll/corrections/pending'
import { previewCorrection } from '@/lib/sa-payroll/corrections/preview'
import { PREVIEW_REASON, toSaEffectCells, type SaEffectCell } from '@/lib/sa-payroll/corrections/sa-preview'
import { parseRequestInput } from '@/lib/sa-payroll/corrections/request-input'
import { REQUEST_ERRORS, type RequestFailureCode } from '@/lib/sa-payroll/corrections/request-messages'
import { CORRECTION_ADMIN_PATHS, CORRECTIONS_PAGE_PATH } from '@/lib/sa-payroll/corrections/revalidate-paths'
import type { CorrectionKind } from '@/lib/sa-payroll/corrections/types'

const CORRECTIONS = 'sa_soundoff_corrections'
const RATE_KEY = 'sa_soundoff_correction_request'

type Failure = { error: string; code: RequestFailureCode }
const fail = (error: string, code: RequestFailureCode = 'other'): Failure => ({ error, code })

/** preview.ts words some refusals for a reviewer ("send it back first"); the SA gets their own fixed copy for those. The other refusals are neutral rule messages. */
function saPreviewRefusal(p: { code: string; message: string }): string {
  switch (p.code) {
    case 'settled_window': return REQUEST_ERRORS.periodSettled
    case 'would_worsen': return REQUEST_ERRORS.wouldWorsen
    case 'not_open': return REQUEST_ERRORS.notOpenAny
    case 'unavailable': return REQUEST_ERRORS.couldNotSend
    default: return p.message
  }
}

/** The SA is not standing on any of these, and the SA payroll page itself is deliberately NOT revalidated (the provider holds the state). */
function revalidateAdminSurfaces() {
  for (const p of [...CORRECTION_ADMIN_PATHS, CORRECTIONS_PAGE_PATH]) revalidatePath(p)
}

type SessionClient = Awaited<ReturnType<typeof createClient>>

/** The ONE ownership gate for the SA actions that read or write a sound-off by id: the row must be visible under the caller's RLS AND its sa_id
 *  must be in loadOwnEmployeeIds (alias-aware, fail closed). A session read returning a row proves nothing for a `supervisor` (the live
 *  sa_soundoffs SELECT policy admits that role), so the set check is load-bearing. */
async function resolveOwnTarget(
  supabase: SessionClient, userId: string, soundoffId: string,
): Promise<{ ok: true; target: { id: string; sa_id: string }; admin: ReturnType<typeof createAdminClient> } | { ok: false; failure: Failure }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: target, error: readErr } = await (supabase as any).from('sa_soundoffs').select('id, sa_id, deleted_at').eq('id', soundoffId).maybeSingle()
  if (readErr) return { ok: false, failure: fail(REQUEST_ERRORS.couldNotSend) }
  if (!target || target.deleted_at) return { ok: false, failure: fail(REQUEST_ERRORS.notYours) }
  if (!hasAdminClient()) return { ok: false, failure: fail(REQUEST_ERRORS.unavailable) }
  const admin = createAdminClient()
  const own = await loadOwnEmployeeIds(admin, userId)
  if (!own.ok) return { ok: false, failure: fail(OWN_LOOKUP_ERROR) }
  if (!own.ids.has(target.sa_id)) return { ok: false, failure: fail(REQUEST_ERRORS.notYours) }
  return { ok: true, target: { id: target.id, sa_id: target.sa_id }, admin }
}

// authz-ok: gated by (1) a signed-in session, (2) ownership — the target sound-off is read under the caller's RLS and its sa_id must be in
// loadOwnEmployeeIds(admin, user.id) (alias-aware, fail closed), BEFORE any service-role read; (3) the INSERT itself runs under the caller's session
// and is admitted only by the "sa requests own" RLS policy (migration 20261014140000). No service-role write happens in requestSoundoffCorrection.
export async function requestSoundoffCorrection(input: {
  soundoffId: string; kind: CorrectionKind; proposedLocal: string | null; reason: string
}): Promise<Failure | { ok: true; correctionId: string; requestedAt: string }> {
  const parsed = parseRequestInput(input)   // pure, no I/O: malformed input never burns a rate token
  if (!parsed.ok) return fail(parsed.error)
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return fail(REQUEST_ERRORS.notSignedIn)
  const rl = await rateGate(RATE_KEY, `user:${user.id}`, { userId: user.id, resourceType: 'sa_soundoffs', resourceId: input.soundoffId })
  if (!rl.allowed) return fail(rateLimitError(rl, RATE_KEY).message)

  const owned = await resolveOwnTarget(supabase, user.id, input.soundoffId)
  if (!owned.ok) return owned.failure
  const { target, admin } = owned

  const preview = await previewCorrection(admin, { saId: target.sa_id, soundoffId: target.id, kind: parsed.kind, proposedAt: parsed.proposedAt, reason: parsed.reason }, getRequestNow())
  if (!preview.ok) return fail(saPreviewRefusal(preview))

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: row, error: insErr } = await (supabase as any).from(CORRECTIONS)
    .insert({ sa_id: target.sa_id, soundoff_id: target.id, kind: parsed.kind, proposed_at: parsed.proposedAt, reason: parsed.reason, status: 'requested', requested_by: user.id, target_snapshot: preview.targetSnapshot })
    .select('id, requested_at').single()
  if (insErr) {
    if (insErr.code === '23505') return fail(REQUEST_ERRORS.alreadyWaiting, 'already_waiting')
    if (insErr.message === 'sa_correction_cap') return fail(REQUEST_ERRORS.tooMany, 'too_many')   // the M-1 trigger's own error — no re-count heuristic
    console.error('[sa-payroll] correction request insert failed', insErr.code)
    return fail(REQUEST_ERRORS.couldNotSend)
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.sa_payroll.correction_requested, resourceType: CORRECTIONS, resourceId: row.id,
    metadata: { correctionId: row.id, kind: parsed.kind, saId: target.sa_id, soundoffId: target.id, direct: false },
  })
  // The request is saved; nothing below may turn that into a failure. The name lookup is cosmetic.
  let saName = 'A Security Assistant'
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: sa } = await (admin as any).from('employees').select('full_name').eq('id', target.sa_id).maybeSingle()
    if (typeof sa?.full_name === 'string' && sa.full_name.trim()) saName = sa.full_name
  } catch (error) {
    console.error('[sa-payroll] correction request: SA name lookup failed', { error })
  }
  // best effort and SWALLOWING — awaited so it runs before the serverless function ends (the request is saved either way, Review Focus 4)
  await notifyReviewersOfRequest({ correctionId: row.id, saId: target.sa_id, saName, soundoffId: target.id, kind: parsed.kind })
  revalidateAdminSurfaces()
  return { ok: true as const, correctionId: row.id, requestedAt: row.requested_at }
}

/** The preview wording: preview.ts words some refusals for a reviewer; "unavailable" must not say "could not send the request". */
function saPreviewNote(p: { code: string; message: string }): string {
  return p.code === 'unavailable' ? REQUEST_ERRORS.previewUnavailable : saPreviewRefusal(p)
}

// authz-ok: read-only; gated by (1) a signed-in session, (2) its own rate bucket, (3) ownership via resolveOwnTarget (the sound-off is read under the caller's
// RLS and its sa_id must be in loadOwnEmployeeIds(admin, user.id), alias-aware and fail closed) BEFORE any service-role read. Nothing is written; only the
// period / hour fields in SaEffectCell leave this function.
export async function previewMyCorrection(input: {
  soundoffId: string; kind: CorrectionKind; proposedLocal: string | null
}): Promise<Failure | { ok: true; cells: SaEffectCell[] }> {
  const parsed = parseRequestInput({ kind: input?.kind, proposedLocal: input?.proposedLocal, reason: PREVIEW_REASON })   // pure: malformed input never burns a token
  if (!parsed.ok) return fail(parsed.error)
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return fail(REQUEST_ERRORS.notSignedIn)
  const rl = await rateGate('sa_soundoff_correction_preview', `user:${user.id}`, { userId: user.id, resourceType: 'sa_soundoffs', resourceId: input.soundoffId })
  if (!rl.allowed) return fail(rateLimitError(rl, 'sa_soundoff_correction_preview').message)

  const owned = await resolveOwnTarget(supabase, user.id, input.soundoffId)
  if (!owned.ok) return owned.failure
  const { target, admin } = owned
  try {
    const preview = await previewCorrection(admin, { saId: target.sa_id, soundoffId: target.id, kind: parsed.kind, proposedAt: parsed.proposedAt, reason: PREVIEW_REASON }, getRequestNow())
    if (!preview.ok) return fail(saPreviewNote(preview))
    return { ok: true as const, cells: toSaEffectCells(preview.cells) }
  } catch (error) {
    console.error('[sa-payroll] correction preview threw', { error })
    return fail(REQUEST_ERRORS.previewUnavailable)
  }
}

// authz-ok: gated by (1) a signed-in session, (2) ownership — the request is read under the caller's RLS, its sa_id must be in
// loadOwnEmployeeIds(admin, user.id) and requested_by must be one of that SA's logins (requestedByOwnLogin), then a conditional
// service-role update (status 'requested' only), so an admin-started row or an already decided one is never touched.
export async function cancelCorrectionRequest(input: { correctionId: string }): Promise<Failure | { ok: true }> {
  const correctionId = input?.correctionId
  if (typeof correctionId !== 'string' || !correctionId) return fail(REQUEST_ERRORS.requestNotFound)
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return fail(REQUEST_ERRORS.notSignedIn)
  const rl = await rateGate(RATE_KEY, `user:${user.id}`, { userId: user.id, resourceType: CORRECTIONS, resourceId: correctionId })
  if (!rl.allowed) return fail(rateLimitError(rl, RATE_KEY).message)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: row, error: readErr } = await (supabase as any).from(CORRECTIONS)
    .select('id, sa_id, soundoff_id, kind, status, requested_by').eq('id', correctionId).maybeSingle()
  if (readErr) return fail(REQUEST_ERRORS.couldNotCancel)
  if (!row) return fail(REQUEST_ERRORS.requestNotFound)
  if (!hasAdminClient()) return fail(REQUEST_ERRORS.unavailable)
  const admin = createAdminClient()
  const own = await loadOwnEmployeeIds(admin, user.id)
  if (!own.ok) return fail(OWN_LOOKUP_ERROR)
  if (!own.ids.has(row.sa_id)) return fail(REQUEST_ERRORS.notYours)
  if (row.status !== 'requested') return fail(REQUEST_ERRORS.alreadyDecidedReload, 'handled')

  // An admin-started (stranded) row is the admin's to retry or cancel from the Corrections page, not the SA's.
  const filed = await requestedByOwnLogin(admin, { requestedBy: row.requested_by, saId: row.sa_id })
  if (!filed.ok) return fail(REQUEST_ERRORS.couldNotCancel)
  if (!filed.filed) return fail(REQUEST_ERRORS.notYourRequest)

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (admin as any).from(CORRECTIONS)
      .update({ status: 'cancelled', decided_by: user.id, decided_at: new Date(getRequestNow()).toISOString(), decision_note: null })
      .eq('id', row.id).eq('status', 'requested').select('id')
    if (error) {
      console.error('[sa-payroll] correction request cancel failed', { correctionId: row.id, code: error.code })
      return fail(REQUEST_ERRORS.couldNotCancel)
    }
    // 0 rows = a reviewer decided it between the read and the write
    if (!Array.isArray(data) || data.length === 0) return fail(REQUEST_ERRORS.alreadyDecidedReload, 'handled')
  } catch (error) {
    console.error('[sa-payroll] correction request cancel threw', { correctionId: row.id, error })
    return fail(REQUEST_ERRORS.couldNotCancel)
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.sa_payroll.correction_cancelled, resourceType: CORRECTIONS, resourceId: row.id,
    metadata: { correctionId: row.id, kind: row.kind, saId: row.sa_id, soundoffId: row.soundoff_id },
  })
  revalidateAdminSurfaces()
  return { ok: true as const }
}
