'use server'

// app/dashboard/reports/admin/sa-payroll/correction-actions.ts
//
// Admin direct-fix server actions for SA sound-off corrections (PR 4a): preview, apply, revert, and the recovery path for a
// request stranded between the insert and the apply (cancel, or retry = preview + explicit apply).
//
// Gate order in EVERY export (controller ruling F7), because a server action is its own POST endpoint:
//   1. requireCorrectorTier()   admin tier + reports-admin EDIT + the service-role client. Needs no saId.
//   2. check the input's shape and read the target's sa_id with that client; a missing target is refused before anything
//      else. The saId is NEVER taken from the client.
//   3. assertNotOwnRecord(actor, sa_id read in step 2).
//   4. rateGate('sa_payroll_correction').
// Only then does an action preview, insert or call an RPC. Every write goes through the service role; the commit itself is
// the apply/revert RPC, which re-checks the actor, the fingerprint and the row state under the per-SA lock.
//
// An `unavailable` commit is AMBIGUOUS (the reply may have been lost after the RPC committed), so the correction row's
// status is re-read strictly before anything is cleaned up or reported as failed.
//
// Copy: every failure the caller sees is fixed text or the commit layer's mapped copy. Raw error text (Rule S) never leaves
// the server; logs take a constant first argument with allow-listed keys.

import { revalidatePath } from 'next/cache'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { canUseSaPayrollAdmin } from '@/lib/sa-payroll/admin-access'
import { AUDIT_ACTIONS } from '@/lib/audit-log'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { isoToPhtLocal, phtLocalToIso } from '@/lib/datetime/pht'
import { assertNotOwnRecord, requireCorrectorTier } from '@/lib/sa-payroll/corrections/gate'
import { approvalFingerprint } from '@/lib/sa-payroll/corrections/adjusted-fingerprint'
import { commitApply, commitRevert } from '@/lib/sa-payroll/corrections/commit'
import {
  applyStoredRequest, asWindows, audit, CHECK_FAILED, failureMessage, HANDLED, previewStoredRow, readOne, reconcile, recordApplied, revalidateAfterCommit,
  safeCommit, UNAVAILABLE_CORRECTIONS_PAGE, UNKNOWN_OUTCOME, CORRECTIONS, type OkPreview, type Windows,
} from '@/lib/sa-payroll/corrections/apply-stored'
import { toClientPreview, type ClientPreview } from '@/lib/sa-payroll/corrections/client-preview'
import { correctionsHref } from '@/lib/sa-payroll/corrections/links'
import { loadWaitingIds, requestedByOwnLogin } from '@/lib/sa-payroll/corrections/pending'
import { previewCorrection, previewRevertFingerprint, type CellEffect } from '@/lib/sa-payroll/corrections/preview'
import { resolveReviewerTime } from '@/lib/sa-payroll/corrections/reviewer-change'
import { REASON_MAX } from '@/lib/sa-payroll/corrections/rules'
import { CORRECTION_KINDS, type CorrectionKind } from '@/lib/sa-payroll/corrections/types'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { UUID_RE } from '@/lib/uuid'

const CORRECTIONS_PATH = correctionsHref()

const TIME_KINDS: readonly CorrectionKind[] = ['correct_time', 'add_end', 'add_start']

const LOAD_FAILED = "Couldn't load that — try again."
const SOUNDOFF_GONE = 'That sound-off no longer exists.'
const CORRECTION_GONE = 'That correction no longer exists.'
const REQUEST_GONE = 'That request no longer exists.'
const NOT_APPLIED = "This correction isn't in an applied state, so it can't be reverted."
const WAITING = 'A correction request is already waiting for this sound-off.'
const NOT_ALLOWED = 'Only admins can refresh the corrections lists.'
const STALE_PREVIEW = 'Sound-offs changed — re-check and try again.'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Admin = any
type Actor = { actorId: string; admin: Admin }
type Fail = { ok: false; error: string }
type StoredProposal = { kind: CorrectionKind; proposedLocal: string | null; reason: string }

export type ApplyResult = { error: string; waitingCorrectionId?: string } | { ok: true; windows: Windows }

type StoredRow = {
  id: string; sa_id: string; soundoff_id: string; kind: CorrectionKind; proposed_at: string | null; reason: string
  status: string; requested_by: string
  before: unknown; after: unknown; target_snapshot: unknown
}

// ---- shared helpers (not exported: a 'use server' file exports async actions and types only) --------------------------

/** A uuid-shaped string field of an untrusted input, or null (not an object, missing, not a string, not a uuid). */
function idField(input: unknown, key: string): string | null {
  if (typeof input !== 'object' || input === null) return null
  const v = (input as Record<string, unknown>)[key]
  return typeof v === 'string' && UUID_RE.test(v) ? v : null
}

/** Steps 3-4 of the gate: own-record check on the row's sa_id, then the rate gate. */
async function ownAndRate(actor: Actor, saId: string, resource: { type: string; id: string }): Promise<Fail | null> {
  const own = await assertNotOwnRecord(actor, saId)
  if (!own.ok) return { ok: false, error: own.error }
  const rl = await rateGate('sa_payroll_correction', `user:${actor.actorId}`, { userId: actor.actorId, resourceType: resource.type, resourceId: resource.id })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'sa_payroll_correction').message }
  return null
}

/** Gate for an action that names a SOUND-OFF. `input` is untrusted: shape and id are checked here, after the tier gate
 *  and before any read. */
async function gateOnSoundoff(input: unknown): Promise<Fail | { ok: true; actor: Actor; saId: string; soundoffId: string }> {
  const tier = await requireCorrectorTier()
  if (!tier.ok) return { ok: false, error: tier.error }
  const actor: Actor = { actorId: tier.actorId, admin: tier.admin }
  const soundoffId = idField(input, 'soundoffId')
  if (!soundoffId) return { ok: false, error: SOUNDOFF_GONE }
  const read = await readOne(actor.admin, 'sa_soundoffs', 'id, sa_id', [['id', soundoffId]])
  if (read.state === 'error') return { ok: false, error: LOAD_FAILED }
  if (read.state === 'missing') return { ok: false, error: SOUNDOFF_GONE }
  const saId = String(read.row.sa_id ?? '')
  const refused = await ownAndRate(actor, saId, { type: 'sa_soundoffs', id: soundoffId })
  return refused ?? { ok: true, actor, saId, soundoffId }
}

/** Gate for an action that names a STORED CORRECTION (the kind / time / reason come from the row, never from the client). */
async function gateOnCorrection(input: unknown, gone: string): Promise<Fail | { ok: true; actor: Actor; row: StoredRow }> {
  const tier = await requireCorrectorTier()
  if (!tier.ok) return { ok: false, error: tier.error }
  const actor: Actor = { actorId: tier.actorId, admin: tier.admin }
  const correctionId = idField(input, 'correctionId')
  if (!correctionId) return { ok: false, error: gone }
  const read = await readOne(actor.admin, CORRECTIONS, 'id, sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, before, after, target_snapshot', [['id', correctionId]])
  if (read.state === 'error') return { ok: false, error: LOAD_FAILED }
  if (read.state === 'missing') return { ok: false, error: gone }
  const row = read.row as unknown as StoredRow
  const refused = await ownAndRate(actor, String(row.sa_id ?? ''), { type: CORRECTIONS, id: correctionId })
  return refused ?? { ok: true, actor, row }
}

/** The dialog's input, validated. The reason is trimmed by the full whitespace CLASS (SQL btrim strips spaces only, so
 *  the app must be the stricter side); the time is a Manila wall-clock converted with phtLocalToIso, never new Date().
 *  Kinds that take no time (trash, mark_day_off) ignore any proposedLocal: proposedAt is forced to null. */
function parseInput(i: { kind: CorrectionKind; proposedLocal: string | null; reason: string }): Fail | { ok: true; kind: CorrectionKind; proposedAt: string | null; reason: string } {
  if (!(CORRECTION_KINDS as readonly string[]).includes(i.kind)) return { ok: false, error: 'That fix is not available.' }
  const reason = typeof i.reason === 'string' ? i.reason.trim() : ''
  if (reason.length === 0) return { ok: false, error: 'Give a reason for the correction.' }
  if (reason.length > REASON_MAX) return { ok: false, error: `Keep the reason to ${REASON_MAX} characters or fewer.` }
  let proposedAt: string | null = null
  if (TIME_KINDS.includes(i.kind)) {
    if (i.proposedLocal) {
      proposedAt = phtLocalToIso(i.proposedLocal)
      if (proposedAt === null) return { ok: false, error: 'Enter a valid date and time.' }
    }
    if (proposedAt === null) return { ok: false, error: 'Enter the time.' }
  }
  return { ok: true, kind: i.kind, proposedAt, reason }
}

function parseRevertReason(reason: unknown): { ok: true; reason: string } | Fail {
  const r = typeof reason === 'string' ? reason.trim() : ''
  if (r.length === 0) return { ok: false, error: 'Give a reason for the revert.' }
  if (r.length > REASON_MAX) return { ok: false, error: `Keep the reason to ${REASON_MAX} characters or fewer.` }
  return { ok: true, reason: r }
}

async function readSaName(admin: Admin, saId: string): Promise<string> {
  const read = await readOne(admin, 'employees', 'full_name', [['id', saId]])
  const name = read.state === 'ok' ? read.row.full_name : null
  return typeof name === 'string' && name.trim() ? name : 'This SA'
}

const iso = (v: string | null): string | null => (v ? new Date(v).toISOString() : null)

/** Best-effort removal of the request row a direct fix inserted. Conditional on `requested`, so it can never touch a row that
 *  an apply (or a cancel) already settled. 'removed' = exactly one row deleted; 'gone' = nothing deleted and the row is
 *  provably not waiting any more (cancelled, applied elsewhere, missing); 'stranded' = it may still be waiting (a failed
 *  delete, or a 0-row delete whose re-read says `requested` or fails). */
async function removeStrandedRequest(admin: Admin, correctionId: string): Promise<'removed' | 'gone' | 'stranded'> {
  try {
    const { data, error } = await Promise.resolve(admin.from(CORRECTIONS).delete().eq('id', correctionId).eq('status', 'requested').select('id'))
    if (error) {
      console.error('[sa-payroll/corrections] request cleanup failed', { recordId: correctionId, code: error.code, error })
      return 'stranded'
    }
    if (Array.isArray(data) && data.length === 1) return 'removed'
    // 0 rows and no error: is it still waiting? Only a row that reads `requested` (or an unreadable one) counts as stranded
    const after = await readOne(admin, CORRECTIONS, 'status', [['id', correctionId]])
    if (after.state === 'error' || (after.state === 'ok' && after.row.status === 'requested')) return 'stranded'
    return 'gone'
  } catch (error) {
    console.error('[sa-payroll/corrections] request cleanup threw', { recordId: correctionId, error })
    return 'stranded'
  }
}

// ---- actions ---------------------------------------------------------------------------------------------------------

// authz-ok: gated by requireCorrectorTier (lib/sa-payroll/corrections/gate.ts) = requireAdminSectionEdit('reports-admin'), then assertNotOwnRecord on the sa_id READ FROM THE TARGET ROW; read-only (no write).
export async function previewSoundoffCorrection(input: {
  soundoffId: string; kind: CorrectionKind; proposedLocal: string | null; reason: string
}): Promise<{ error: string } | { preview: ClientPreview }> {
  const g = await gateOnSoundoff(input)
  if (!g.ok) return { error: g.error }
  const p = parseInput(input)
  if (!p.ok) return { error: p.error }

  const preview = await previewCorrection(g.actor.admin, { saId: g.saId, soundoffId: g.soundoffId, kind: p.kind, proposedAt: p.proposedAt, reason: p.reason }, Date.now())
  if (!preview.ok) return { error: preview.message }
  return { preview: toClientPreview(preview, { saId: g.saId, saName: await readSaName(g.actor.admin, g.saId), kind: p.kind, proposedAt: p.proposedAt }) }
}

// authz-ok: gated by requireCorrectorTier (lib/sa-payroll/corrections/gate.ts) = requireAdminSectionEdit('reports-admin'), then assertNotOwnRecord on the sa_id READ FROM THE TARGET ROW; service-role writes happen only after both and the rate gate.
export async function applySoundoffCorrection(input: {
  soundoffId: string; kind: CorrectionKind; proposedLocal: string | null; reason: string; expectedFingerprint: string
}): Promise<ApplyResult> {
  const g = await gateOnSoundoff(input)
  if (!g.ok) return { error: g.error }
  const p = parseInput(input)
  if (!p.ok) return { error: p.error }
  const { admin, actorId } = g.actor
  const { soundoffId } = g

  // the server computes its own preview; the client's fingerprint only proves WHICH state it looked at
  const preview = await previewCorrection(admin, { saId: g.saId, soundoffId, kind: p.kind, proposedAt: p.proposedAt, reason: p.reason }, Date.now())
  if (!preview.ok) return { error: preview.message }
  if (preview.fingerprint !== input.expectedFingerprint) return { error: STALE_PREVIEW }

  // Decision 8: insert the request, then apply it. A crash between the two strands one row; the Corrections page recovers it.
  let correctionId: string
  try {
    const ins = await Promise.resolve(admin.from(CORRECTIONS).insert({
      sa_id: g.saId, soundoff_id: soundoffId, kind: p.kind, proposed_at: p.proposedAt, reason: p.reason,
      status: 'requested', requested_by: actorId, target_snapshot: preview.targetSnapshot,
    }).select('id').single())
    if (ins.error) {
      if (ins.error.code === '23505') {
        const waiting = await readOne(admin, CORRECTIONS, 'id', [['soundoff_id', soundoffId], ['status', 'requested']])
        return { error: WAITING, ...(waiting.state === 'ok' ? { waitingCorrectionId: String(waiting.row.id) } : {}) }
      }
      console.error('[sa-payroll/corrections] request insert failed', { soundoffId, code: ins.error.code, error: ins.error })
      return { error: "Couldn't save the correction — try again." }
    }
    correctionId = String(ins.data?.id ?? '')
    if (!correctionId) return { error: "Couldn't save the correction — try again." }
  } catch (error) {
    console.error('[sa-payroll/corrections] request insert threw', { soundoffId, error })
    return { error: "Couldn't save the correction — try again." }
  }

  let out = await safeCommit(() => commitApply(admin, { correctionId, actorId, expectedFingerprint: preview.fingerprint, note: null }))
  if (!out.ok && out.code === 'unavailable') {
    // the reply may have been lost AFTER the RPC committed: look before deleting anything
    const state = await reconcile(admin, correctionId, actorId, 'applied')
    if (state === 'unknown') {
      revalidateAfterCommit(soundoffId, p.kind !== 'trash')
      return { error: UNKNOWN_OUTCOME }
    }
    if (state === 'other') {
      // settled by someone else (a concurrent retry / revert): not this attempt, so no audit
      revalidateAfterCommit(soundoffId, p.kind !== 'trash')
      return { error: HANDLED }
    }
    if (state === 'done') out = { ok: true, windows: asWindows(preview.windows), createdSoundoffId: null }
  }
  if (!out.ok) {
    // the apply did not commit: remove the phantom request so it can't block the sound-off or clutter the 4b queue
    const cleanup = await removeStrandedRequest(admin, correctionId)
    const message = failureMessage(out, 'direct', p.kind)
    if (cleanup !== 'stranded') return { error: message }
    // F22: the request is still there, so it is audited as a request (never as applied) and the caller is told where to find it
    await audit(AUDIT_ACTIONS.sa_payroll.correction_requested, correctionId, { correctionId, kind: p.kind, soundoffId, saId: g.saId, direct: true, cleanup: 'failed' })
    return { error: `${message} A waiting request may remain — check the Corrections page.`, waitingCorrectionId: correctionId }
  }

  await audit(AUDIT_ACTIONS.sa_payroll.correction_requested, correctionId, { correctionId, kind: p.kind, soundoffId, saId: g.saId, direct: true })
  await recordApplied({ correctionId, kind: p.kind, soundoffId, saId: g.saId, windows: out.windows, cells: preview.cells, retried: false })
  return { ok: true, windows: out.windows }
}

/** The revert's fingerprint, derived server-side from the stored images (T5-I1 instants) and the canonical rows. */
function revertFingerprintOf(admin: Admin, row: StoredRow) {
  return previewRevertFingerprint(admin, { sa_id: row.sa_id, kind: row.kind, before: row.before, after: row.after, target_snapshot: row.target_snapshot })
}

// authz-ok: gated by requireCorrectorTier (lib/sa-payroll/corrections/gate.ts) = requireAdminSectionEdit('reports-admin'), then assertNotOwnRecord on the sa_id READ FROM THE STORED CORRECTION; read-only (no write), returns warnings only.
export async function previewRevertCorrection(input: { correctionId: string }): Promise<{ error: string } | { warnings: string[] }> {
  const g = await gateOnCorrection(input, CORRECTION_GONE)
  if (!g.ok) return { error: g.error }
  if (g.row.status !== 'applied') return { error: NOT_APPLIED }
  const fp = await revertFingerprintOf(g.actor.admin, g.row)
  if (!fp.ok) return { error: CHECK_FAILED }
  return { warnings: fp.warnings }
}

// authz-ok: gated by requireCorrectorTier (lib/sa-payroll/corrections/gate.ts) = requireAdminSectionEdit('reports-admin'), then assertNotOwnRecord on the sa_id READ FROM THE STORED CORRECTION; the revert fingerprint is recomputed server-side.
export async function revertSoundoffCorrection(input: { correctionId: string; reason: string }): Promise<{ error: string } | { ok: true }> {
  const g = await gateOnCorrection(input, CORRECTION_GONE)
  if (!g.ok) return { error: g.error }
  const { admin, actorId } = g.actor
  const row = g.row

  const r = parseRevertReason(input.reason)
  if (!r.ok) return { error: r.error }
  if (row.status !== 'applied') return { error: NOT_APPLIED }

  // the client never supplies the fingerprint
  const fp = await revertFingerprintOf(admin, row)
  if (!fp.ok) return { error: CHECK_FAILED }

  let out = await safeCommit(() => commitRevert(admin, { correctionId: row.id, actorId, expectedFingerprint: fp.fingerprint, reason: r.reason }))
  if (!out.ok && out.code === 'unavailable') {
    const state = await reconcile(admin, row.id, actorId, 'reverted')
    if (state === 'unknown') {
      revalidateAfterCommit(row.soundoff_id, true)
      return { error: UNKNOWN_OUTCOME }
    }
    if (state === 'other') {
      revalidateAfterCommit(row.soundoff_id, true)
      return { error: HANDLED }
    }
    if (state === 'done') out = { ok: true, windows: [], createdSoundoffId: null }
  }
  if (!out.ok) return { error: failureMessage(out, 'revert', row.kind) }

  await audit(AUDIT_ACTIONS.sa_payroll.correction_reverted, row.id, { correctionId: row.id, kind: row.kind, soundoffId: row.soundoff_id, saId: row.sa_id })
  // a reverted Trash makes the detail page exist again, so it is revalidated for every kind here
  revalidateAfterCommit(row.soundoff_id, true)
  return { ok: true }
}

// authz-ok: gated by requireCorrectorTier (lib/sa-payroll/corrections/gate.ts) = requireAdminSectionEdit('reports-admin'), then assertNotOwnRecord on the sa_id READ FROM THE STORED REQUEST; the write is a conditional requested -> cancelled update.
export async function cancelWaitingCorrection(input: { correctionId: string }): Promise<{ error: string } | { ok: true }> {
  const g = await gateOnCorrection(input, REQUEST_GONE)
  if (!g.ok) return { error: g.error }
  const { admin, actorId } = g.actor
  const row = g.row
  if (row.status !== 'requested') return { error: HANDLED }

  // A request the SA made themselves (4b) is theirs to withdraw; this path only recovers a stranded ADMIN request. Fails closed.
  const filed = await requestedByOwnLogin(admin, { requestedBy: row.requested_by, saId: row.sa_id })
  if (!filed.ok) return { error: 'Could not confirm who made this request — try again.' }
  if (filed.filed) return { error: "Only the request flow can cancel an SA's own request." }

  try {
    const { data, error } = await Promise.resolve(admin.from(CORRECTIONS)
      .update({ status: 'cancelled', decided_by: actorId, decided_at: new Date().toISOString(), decision_note: 'Cancelled by an admin from the Corrections page.' })
      .eq('id', row.id).eq('status', 'requested').select('id'))
    if (error) {
      console.error('[sa-payroll/corrections] cancel failed', { recordId: row.id, code: error.code, error })
      return { error: "Couldn't cancel that request — try again." }
    }
    // 0 rows = it was applied, cancelled or otherwise settled between the read and the write
    if (!Array.isArray(data) || data.length === 0) return { error: HANDLED }
  } catch (error) {
    console.error('[sa-payroll/corrections] cancel threw', { recordId: row.id, error })
    return { error: "Couldn't cancel that request — try again." }
  }

  await audit(AUDIT_ACTIONS.sa_payroll.correction_cancelled, row.id, { correctionId: row.id, kind: row.kind, soundoffId: row.soundoff_id, saId: row.sa_id })
  revalidatePath(CORRECTIONS_PATH)
  return { ok: true }
}

/** Preview of a STORED request (shared with applyStoredRequest, so the preview shown and the one re-checked cannot drift).
 *  `reviewerProposedAt` = the reviewer's edited time (ISO) or null for the SA's own. */
async function previewStored(actor: Actor, row: StoredRow, reviewerProposedAt: string | null = null): Promise<{ error: string; code: string } | { preview: OkPreview; proposedAt: string | null }> {
  return previewStoredRow(actor.admin, row, Date.now(), reviewerProposedAt)
}

// authz-ok: gated by requireCorrectorTier (lib/sa-payroll/corrections/gate.ts) = requireAdminSectionEdit('reports-admin'), then assertNotOwnRecord on the sa_id READ FROM THE STORED REQUEST; read-only. An optional reviewerProposedLocal previews a DIFFERENT time (parsed only after the gates).
export async function previewWaitingCorrection(input: { correctionId: string; reviewerProposedLocal?: string }): Promise<
  { error: string; code?: string; stored?: StoredProposal } | { preview: ClientPreview; stored: StoredProposal }
> {
  const g = await gateOnCorrection(input, REQUEST_GONE)
  if (!g.ok) return { error: g.error }
  if (g.row.status !== 'requested') return { error: HANDLED }
  // read from the row BEFORE the preview, so a refused preview can still show what was proposed (resume mode)
  const stored: StoredProposal = { kind: g.row.kind, proposedLocal: g.row.proposed_at ? isoToPhtLocal(iso(g.row.proposed_at)) : null, reason: g.row.reason }
  const t = resolveReviewerTime(g.row, input.reviewerProposedLocal)
  if (!t.ok) return { error: t.error, stored }
  const r = await previewStored(g.actor, g.row, t.reviewerProposedAt)
  if ('error' in r) return { error: r.error, code: r.code, stored }   // code: the card tells "no longer open" apart from other refusals
  const client = toClientPreview(r.preview, { saId: g.row.sa_id, saName: await readSaName(g.actor.admin, g.row.sa_id), kind: g.row.kind, proposedAt: r.proposedAt })
  // for an EDITED time the fingerprint the reviewer holds is the time-bound token (apply-stored compares it); for the SA's own time it is the plain hash
  return { preview: { ...client, fingerprint: approvalFingerprint(client.fingerprint, t.reviewerProposedAt) }, stored }
}

// authz-ok: gated by requireCorrectorTier (lib/sa-payroll/corrections/gate.ts) = requireAdminSectionEdit('reports-admin'), then assertNotOwnRecord on the sa_id READ FROM THE STORED REQUEST; commits only the effect the reviewer saw (fingerprint), and keeps the request on any failure.
export async function applyWaitingCorrection(input: { correctionId: string; expectedFingerprint: string }): Promise<ApplyResult> {
  const g = await gateOnCorrection(input, REQUEST_GONE)
  if (!g.ok) return { error: g.error }
  const res = await applyStoredRequest(g.actor.admin, {
    row: g.row, actorId: g.actor.actorId, expectedFingerprint: input.expectedFingerprint, note: null, nowMs: Date.now(), origin: 'stranded_retry',
  })
  return res.ok ? { ok: true, windows: res.windows } : { error: res.error }
}

// authz-ok: read-only effect (revalidatePath); gated by getAdminAccess() + canUseSaPayrollAdmin(access) (admin tier + reports-admin view)
export async function refreshCorrectionsLists(): Promise<{ ok: true } | { error: string }> {
  const access = await getAdminAccess()
  if (!canUseSaPayrollAdmin(access)) return { error: NOT_ALLOWED }
  revalidatePath(CORRECTIONS_PATH)
  return { ok: true }
}

// authz-ok: read-only; gated by getAdminAccess() + canUseSaPayrollAdmin(access) (admin tier + reports-admin view), the same gate as refreshCorrectionsLists. Returns request ids only (no names, no text).
export async function readWaitingRequestIds(): Promise<{ ids: string[] } | { error: string }> {
  const access = await getAdminAccess()
  if (!canUseSaPayrollAdmin(access)) return { error: 'Only admins can check the corrections lists.' }
  if (!hasAdminClient()) return { error: "Couldn't check for new requests." }
  const r = await loadWaitingIds(createAdminClient())
  return r.ok ? { ids: r.ids } : { error: "Couldn't check for new requests." }
}
