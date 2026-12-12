// lib/sa-payroll/corrections/apply-stored.ts  (SERVER-ONLY: service-role client, the apply RPC)
//
// Applies a STORED correction request (status `requested`) for a caller that has ALREADY passed its own gate (tier + never-your-own-
// record + rate gate). This is the body of PR 4a's applyWaitingCorrection, moved here so the two callers share ONE implementation:
//   - origin 'stranded_retry': an admin retries a request the admin-direct-fix flow left behind (Corrections page, Waiting list);
//   - origin 'sa_request':     a reviewer approves a request the SA filed (Approve on the Corrections page).
// The origin partition keeps the two lists apart server-side: a stranded retry may never apply an SA's request, and Approve may never
// apply an admin-started one (the SA never saw / asked for that effect).
//
// Order inside: still waiting -> origin -> preview rebuilt from the STORED fields -> fingerprint the reviewer looked at -> stored snapshot
// (the request is about what the SA SAW; never refreshed) -> the RPC (which re-checks everything under the per-SA lock). A failure of any
// step KEEPS the request. Every failure is fixed text or the commit layer's mapped copy (Rule S).
//
// An optional reviewer time (approve with a different time) previews and commits THAT instant; see adjusted-fingerprint.ts.
//
// The helpers a direct fix / revert also need (readOne, reconcile, safeCommit, failureMessage, audit, revalidate, recordApplied) live here
// and are imported by correction-actions.ts, so there is one copy of each.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { revalidatePath } from 'next/cache'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { readFailed } from '../read-failed'
import { approvalFingerprint } from './adjusted-fingerprint'
import { commitApply, commitApplyAdjusted, type CommitOutcome } from './commit'
import { requestedByOwnLogin } from './pending'
import { previewCorrection, type CellEffect, type CorrectionPreview } from './preview'
import { REQUEST_ERRORS, REQUEST_INPUT_ERRORS, REVIEW_ERRORS } from './request-messages'
import { CORRECTION_ADMIN_PATHS, CORRECTIONS_PAGE_PATH } from './revalidate-paths'
import { snapshotMatches } from './snapshot'
import type { CorrectionKind } from './types'

const LIST_PATH = '/dashboard/reports/admin/sa-payroll'
const OPEN_DUTIES_PATH = `${LIST_PATH}/open-duties`
export const SOUNDOFF_DETAIL_PATH = '/dashboard/reports/securityassistant/soundoff'
export const CORRECTIONS = 'sa_soundoff_corrections'

export const UNAVAILABLE = "Couldn't confirm the result — reopen the sound-off to check before trying again."
/** For contexts where the sound-off page may not exist (a Trash fix) or the admin is not on it (Retry / Revert run from the Corrections page). */
export const UNAVAILABLE_CORRECTIONS_PAGE = "Couldn't confirm the result — check the Corrections page before trying again."
export const UNKNOWN_OUTCOME = "We couldn't confirm whether the fix was saved — check the Corrections page."
export const HANDLED = 'That request was already handled.'
/** A preview whose read failed (the one wording for the Corrections page cards and the Preview / Retry actions). */
export const CHECK_FAILED = "Couldn't check the sound-offs right now — try again."

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Admin = any
export type Windows = { start: string; end: string }[]
export type OkPreview = Extract<CorrectionPreview, { ok: true }>

export type StoredRequestRow = {
  id: string; sa_id: string; soundoff_id: string; kind: CorrectionKind; proposed_at: string | null; reason: string
  status: string; requested_by: string; target_snapshot: unknown
}

export type ApplyStoredResult =
  | { ok: true; windows: Windows; kind: CorrectionKind }
  | { ok: false; error: string; code?: 'stale' | 'stale_snapshot' | 'not_open' | 'handled' | 'wrong_origin' }

// ---- the image of the target the SA saw ---------------------------------------------------------------------------------

// SNAPSHOT_KEYS / snapshotMatches live in ./snapshot (pure); re-exported so existing importers keep working.
export { SNAPSHOT_KEYS, snapshotMatches } from './snapshot'

// ---- shared helpers -------------------------------------------------------------------------------------------------

/** One-row read with the service role. A failed read is `error`, never `missing`. */
export async function readOne(admin: Admin, table: string, cols: string, matches: [string, string][]): Promise<{ state: 'ok'; row: Record<string, unknown> } | { state: 'missing' } | { state: 'error' }> {
  try {
    let q = admin.from(table).select(cols)
    for (const [col, val] of matches) q = q.eq(col, val)
    const { data, error, status } = await Promise.resolve(q.maybeSingle())
    // A network failure resolves as status 0 with no error: it is a failed read, never "missing".
    if (readFailed({ error, status })) {
      console.error('[sa-payroll/corrections] read failed', { table, code: error?.code, status, error })
      return { state: 'error' }
    }
    return data ? { state: 'ok', row: data as Record<string, unknown> } : { state: 'missing' }
  } catch (error) {
    console.error('[sa-payroll/corrections] read threw', { table, error })
    return { state: 'error' }
  }
}

const iso = (v: string | null): string | null => (v ? new Date(v).toISOString() : null)

export const asWindows = (ws: { startDate: string; endDate: string }[]): Windows => ws.map((w) => ({ start: w.startDate, end: w.endDate }))

/** Preview of a STORED request: the same canonical preview, fed only from the row (caller has checked it is still `requested`).
 *  `reviewerProposedAt` (ISO) replaces the SA's proposed time when a reviewer approves a DIFFERENT time; `proposedAt` in the result is the
 *  EFFECTIVE instant (what the preview was computed for). */
export async function previewStoredRow(
  admin: Admin, row: Pick<StoredRequestRow, 'sa_id' | 'soundoff_id' | 'kind' | 'proposed_at' | 'reason'>, nowMs: number, reviewerProposedAt: string | null = null,
): Promise<{ error: string; code: string } | { preview: OkPreview; proposedAt: string | null }> {
  const proposedAt = reviewerProposedAt ?? iso(row.proposed_at)
  const preview = await previewCorrection(admin, { saId: row.sa_id, soundoffId: row.soundoff_id, kind: row.kind, proposedAt, reason: String(row.reason ?? '').trim() }, nowMs)
  return preview.ok ? { preview, proposedAt } : { error: preview.message, code: preview.code }
}

/** Copy for a failed commit. commit.ts already maps every code to short actionable text (never raw error text); this adds the
 *  facts only the caller knows: who just inserted the request, and where the admin is standing. */
export function failureMessage(out: Extract<CommitOutcome, { ok: false }>, ctx: 'direct' | 'retry' | 'revert', kind: CorrectionKind): string {
  // direct fix: we inserted the request a moment ago, so "not requested" can only mean someone cancelled it
  if (out.code === 'not_requested' && ctx === 'direct') return 'That request was cancelled.'
  if (out.code === 'rows_changed' && out.ids && out.ids.length > 0) {
    return `${out.message} (${out.ids.length} sound-off${out.ids.length === 1 ? '' : 's'} affected)`
  }
  // "reopen the sound-off" is wrong advice when that page may not exist (Trash) or the admin is on the Corrections page
  if (out.code === 'unavailable' && (ctx !== 'direct' || kind === 'trash')) return UNAVAILABLE_CORRECTIONS_PAGE
  return out.message
}

export async function safeCommit(run: () => Promise<CommitOutcome>): Promise<CommitOutcome> {
  try {
    return await run()
  } catch (error) {
    console.error('[sa-payroll/corrections] commit threw', { error })
    return { ok: false, code: 'unavailable', message: UNAVAILABLE }
  }
}

/** An `unavailable` commit may have committed (lost reply). Re-read the correction, strictly:
 *  'done' = it reached `doneStatus` AND was done by THIS actor (decided_by / reverted_by); 'other' = it reached
 *  `doneStatus` by someone else (not this attempt: no audit); 'unknown' = the read itself failed; 'not_done' = anything else.
 *  When `effective` is given it ALSO compares the same effective time AND the same (trimmed) decision note: a different committed time or note is `other`. */
/** Same instant at millisecond precision (the precision resolveReviewerTime, the SQL function and the approval token use). */
function sameEffectiveTime(persisted: unknown, mine: string | null): 'done' | 'other' | 'unknown' {   // (time only; the note is compared in reconcile)
  if (persisted === null) return mine === null ? 'done' : 'other'   // applied as the SA asked vs. this attempt's different time
  if (typeof persisted !== 'string') return 'unknown'
  if (mine === null) return 'other'                                   // the other tab committed a reviewer time; this plain attempt did not
  const a = Math.floor(Date.parse(persisted)); const b = Math.floor(Date.parse(mine))
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 'unknown'   // never guess which time is in the database
  return a === b ? 'done' : 'other'
}

/** Trimmed, empty = none: the action trims before it calls, and the RPC stores what it is given. */
const normNote = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

export async function reconcile(
  admin: Admin, correctionId: string, actorId: string, doneStatus: 'applied' | 'reverted',
  effective?: { reviewerProposedAt: string | null; note: string | null },
): Promise<'done' | 'other' | 'unknown' | 'not_done'> {
  const r = await readOne(admin, CORRECTIONS, effective ? 'status, decided_by, reverted_by, reviewer_proposed_at, decision_note' : 'status, decided_by, reverted_by', [['id', correctionId]])
  if (r.state === 'error') return 'unknown'
  if (r.state !== 'ok' || r.row.status !== doneStatus) return 'not_done'
  if ((doneStatus === 'applied' ? r.row.decided_by : r.row.reverted_by) !== actorId) return 'other'
  if (!effective) return 'done'
  const t = sameEffectiveTime(r.row.reviewer_proposed_at, effective.reviewerProposedAt)
  if (t !== 'done') return t
  // Codex r2 #5: the same time is not the same decision. A different persisted note means ANOTHER tab's decision won; this attempt's note was never saved.
  return normNote(r.row.decision_note) === normNote(effective.note) ? 'done' : 'other'
}

/** After a committed write. The caller never also router.refresh()es (repo rule: one re-render, from this response). `detail`
 *  is false only for a Trash fix, where there is no point refreshing a page that is about to be gone. NOTE this does not by
 *  itself prevent the 404: a server action's response re-renders the route the user is standing on regardless of revalidatePath
 *  (hard-rules h21, probed on Next 16.4.3), so the dialog's immediate router.push to the Corrections page is what keeps the admin off the now-deleted
 *  detail page. */
export function revalidateAfterCommit(soundoffId: string, detail: boolean): void {
  revalidatePath(LIST_PATH)
  revalidatePath(OPEN_DUTIES_PATH)
  revalidatePath(CORRECTIONS_PAGE_PATH)
  if (detail) revalidatePath(`${SOUNDOFF_DETAIL_PATH}/${soundoffId}`)
}

/** An Approve runs ON the Corrections page: that page is revalidated once, by its own action, and the approving action revalidates
 *  the admin surfaces itself after a clean success. This is only for the ambiguous endings inside applyStoredRequest. */
function revalidateForOrigin(origin: 'stranded_retry' | 'sa_request', soundoffId: string, detail: boolean): void {
  if (origin === 'stranded_retry') return revalidateAfterCommit(soundoffId, detail)
  for (const p of CORRECTION_ADMIN_PATHS) revalidatePath(p)
  if (detail) revalidatePath(`${SOUNDOFF_DETAIL_PATH}/${soundoffId}`)
}

export async function audit(action: string, correctionId: string, metadata: Record<string, unknown>): Promise<void> {
  await logAuditEvent({ action, resourceType: CORRECTIONS, resourceId: correctionId, metadata })
}

const sumCells = (cells: CellEffect[], key: 'openBefore' | 'openAfter') => cells.reduce((n, c) => n + c[key], 0)

/** The audit row of a committed apply. No reason / note text and no email in the metadata, ever. `flag` says how it was applied. */
export async function auditApplied(a: {
  correctionId: string; kind: CorrectionKind; soundoffId: string; saId: string; windows: Windows; cells: CellEffect[]
  flag: { retried: true } | { fromRequest: true } | null
  adjusted?: { proposedAt: string | null; reviewerProposedAt: string } | null
}): Promise<void> {
  await audit(AUDIT_ACTIONS.sa_payroll.correction_applied, a.correctionId, {
    correctionId: a.correctionId, kind: a.kind, soundoffId: a.soundoffId, saId: a.saId, windows: a.windows,
    openBefore: sumCells(a.cells, 'openBefore'), openAfter: sumCells(a.cells, 'openAfter'),
    ...(a.adjusted ? { adjusted: true, proposedAt: a.adjusted.proposedAt, reviewerProposedAt: a.adjusted.reviewerProposedAt } : {}),
    ...(a.flag ?? {}),
  })
}

/** Audit + revalidate for a committed apply (direct or retried). */
export async function recordApplied(a: { correctionId: string; kind: CorrectionKind; soundoffId: string; saId: string; windows: Windows; cells: CellEffect[]; retried: boolean }): Promise<void> {
  await auditApplied({ ...a, flag: a.retried ? { retried: true } : null })
  revalidateAfterCommit(a.soundoffId, a.kind !== 'trash')
}

// ---- the move -------------------------------------------------------------------------------------------------------

export async function applyStoredRequest(admin: Admin, a: {
  row: StoredRequestRow; actorId: string; expectedFingerprint: string; note: string | null; nowMs: number; origin: 'stranded_retry' | 'sa_request'; reviewerProposedAt?: string | null
}): Promise<ApplyStoredResult> {
  const { row, actorId, origin } = a
  const adjustedAt = a.reviewerProposedAt ?? null
  if (row.status !== 'requested') return { ok: false, code: 'handled', error: HANDLED }

  // A different time: only for an SA's request, only for a kind that has a time, and ONLY with a note. All checked before any lookup or preview.
  if (adjustedAt !== null) {
    if (origin !== 'sa_request') return { ok: false, code: 'wrong_origin', error: REVIEW_ERRORS.adjustNotAllowed }
    if (!row.proposed_at) return { ok: false, error: REQUEST_INPUT_ERRORS.timeNotAllowed }
    if (!a.note?.trim()) return { ok: false, error: REVIEW_ERRORS.adjustedNoteRequired }   // whitespace is no note (the SQL guard is btrim too); `a.note` itself is forwarded unchanged, the action already trims it
  }

  // Origin partition, server-side: the SA's own requests and the admin's stranded ones are two lists. Fails CLOSED on a failed lookup.
  const filed = await requestedByOwnLogin(admin, { requestedBy: row.requested_by, saId: row.sa_id })
  if (!filed.ok) return { ok: false, error: REQUEST_ERRORS.unavailable }
  if (origin === 'stranded_retry' && filed.filed) return { ok: false, code: 'wrong_origin', error: REVIEW_ERRORS.saFiled }
  if (origin === 'sa_request' && !filed.filed) return { ok: false, code: 'wrong_origin', error: REVIEW_ERRORS.notSaFiled }

  // R2-2: never apply an effect nobody has seen. The preview is rebuilt now FOR THE EFFECTIVE TIME; if its token is not the one the reviewer looked at, stop.
  const r = await previewStoredRow(admin, row, a.nowMs, adjustedAt)
  if ('error' in r) return { ok: false, error: r.error, ...(r.code === 'not_open' ? { code: 'not_open' as const } : {}) }
  if (approvalFingerprint(r.preview.fingerprint, adjustedAt) !== a.expectedFingerprint) return { ok: false, code: 'stale', error: REVIEW_ERRORS.changedSinceLooked }

  // The request is about what the SA SAW: the stored image must still be the live one. Checked AFTER the fingerprint (whose verdict is
  // the more specific one) and BEFORE the RPC. The snapshot is never refreshed here.
  if (!snapshotMatches(row.target_snapshot, r.preview.targetSnapshot)) return { ok: false, code: 'stale_snapshot', error: REVIEW_ERRORS.requestOutOfDate }

  let out = await safeCommit(() => (adjustedAt === null
    ? commitApply(admin as SupabaseClient, { correctionId: row.id, actorId, expectedFingerprint: r.preview.fingerprint, note: a.note })
    : commitApplyAdjusted(admin as SupabaseClient, { correctionId: row.id, actorId, expectedFingerprint: r.preview.fingerprint, note: a.note, reviewerProposedAt: adjustedAt })))
  if (!out.ok && out.code === 'unavailable') {
    const state = await reconcile(admin, row.id, actorId, 'applied', { reviewerProposedAt: adjustedAt, note: a.note })
    if (state === 'unknown') {
      revalidateForOrigin(origin, row.soundoff_id, row.kind !== 'trash')
      return { ok: false, error: UNKNOWN_OUTCOME }
    }
    if (state === 'other') {
      revalidateForOrigin(origin, row.soundoff_id, row.kind !== 'trash')
      return { ok: false, code: 'handled', error: HANDLED }
    }
    if (state === 'done') out = { ok: true, windows: asWindows(r.preview.windows), createdSoundoffId: null }
  }
  // a retry NEVER deletes the request: whatever went wrong, it stays waiting for another look
  if (!out.ok) return { ok: false, ...(out.code === 'not_requested' ? { code: 'handled' as const } : {}), error: failureMessage(out, 'retry', row.kind) }

  await auditApplied({
    correctionId: row.id, kind: row.kind, soundoffId: row.soundoff_id, saId: row.sa_id, windows: out.windows, cells: r.preview.cells,
    flag: origin === 'stranded_retry' ? { retried: true } : { fromRequest: true },
    adjusted: adjustedAt ? { proposedAt: iso(row.proposed_at), reviewerProposedAt: adjustedAt } : null,
  })
  if (origin === 'stranded_retry') revalidateAfterCommit(row.soundoff_id, row.kind !== 'trash')
  return { ok: true, windows: out.windows, kind: row.kind }
}
