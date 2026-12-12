// lib/sa-payroll/corrections/commit.ts  (SERVER-ONLY)
//
// Thin wrappers over the commit RPCs (apply_sa_soundoff_correction / apply_sa_soundoff_correction_adjusted / revert_sa_soundoff_correction, and — via guarded-trash.ts —
// trash_sa_soundoffs_guarded; all service_role only). Every status the SQL can return is mapped here; an unknown status or a malformed reply is `unavailable`
// (fail closed: never "ok", never a thrown error). A deadlock aborts the whole RPC transaction (nothing was written), so
// exactly one retry is safe; any other error is not retried.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { ONE_DAY_OFF_MESSAGE } from '@/lib/soundoff/day-off-rule'
import { REVIEW_ERRORS, REQUEST_INPUT_ERRORS } from './request-messages'

export type CommitFailCode =
  | 'conflict' | 'submitted_window' | 'invalid' | 'time_clash' | 'day_off_conflict' | 'not_requested' | 'not_applied'
  | 'forbidden' | 'own_record' | 'rows_changed' | 'later_correction' | 'not_found' | 'unavailable'
  | 'one_day_off'

export type CommitOutcome =
  | { ok: true; windows: { start: string; end: string }[]; createdSoundoffId: string | null; /** only the guarded Trash reply carries it */ count?: number
      /** Edit / retag replies: the before and after images exactly as the SQL returned them (an object for Edit, a pair for retag). */
      images?: { before: unknown; after: unknown } }
  | { ok: false; code: CommitFailCode; message: string; periods?: string[]; ids?: string[] }

const UNAVAILABLE = "Couldn't confirm the result — reopen the sound-off to check before trying again."
const CONFLICT = 'Sound-offs changed — re-check and try again.'

/** User-facing copy per code (a `detail` from the SQL can refine it, see DETAIL_COPY). */
const COPY: Record<Exclude<CommitFailCode, 'submitted_window'>, string> = {
  conflict: CONFLICT,
  invalid: 'That change is no longer valid for this sound-off — re-check and try again.',
  time_clash: 'This SA already has a sound-off at exactly that time.',
  day_off_conflict: ONE_DAY_OFF_MESSAGE,
  not_requested: 'This request was already handled.',
  not_applied: "This correction isn't in an applied state, so it can't be reverted.",
  forbidden: 'Only an active admin can do this.',
  own_record: "You can't correct your own sound-offs — another admin has to.",
  rows_changed: "Something changed these sound-offs after the fix (for example it was restored from Trash) — it can't be reverted automatically.",
  later_correction: 'A later correction depends on this one — revert that first.',
  not_found: 'That correction no longer exists.',
  unavailable: UNAVAILABLE,
  one_day_off: ONE_DAY_OFF_MESSAGE,
}
const DETAIL_COPY: Record<string, string> = {
  'conflict/target_missing': 'That sound-off changed or no longer exists — re-check and try again.',
  'conflict/target changed': 'That sound-off changed — re-check and try again.',
  'conflict/sound-offs changed': CONFLICT,
  'conflict/correction moved': 'That correction moved to another SA — reload and try again.',
  'invalid/time_in_future': 'The time cannot be in the future.',
  // apply_sa_soundoff_correction_adjusted (migration 20261029100000)
  'invalid/note_required': REVIEW_ERRORS.adjustedNoteRequired,
  'invalid/no_time_to_adjust': REQUEST_INPUT_ERRORS.timeNotAllowed,
  // sa_soundoffs guarded Edit / retag / own Trash (migration 20261020100001)
  'conflict/version': 'This sound-off was changed since you opened it — reload and try again.',
  'conflict/trashed': 'This sound-off was moved to Trash — reload and check before trying again.',
  'invalid/version': 'This page is out of date — reload it and try again.',
  'invalid/shape': "Those details can't be saved — check the type, shift and city, then try again.",
  'invalid/ids': 'Those sound-offs can no longer be changed — reload and check.',
}
const FAIL_CODES = new Set<string>(Object.keys(COPY))

/** 4a's refusal copy for a settled window (the RPCs return the codes; the app-level checks pass them here). */
export const submittedPeriodsMessage = (periods: string[]): string =>
  `Period ${periods.length > 0 ? periods.join(', ') : 'in this range'} is already submitted — send it back first.`

const fail = (code: CommitFailCode, message: string, extra: { periods?: string[]; ids?: string[] } = {}): CommitOutcome => ({ ok: false, code, message, ...extra })
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

export type OkStatus = 'applied' | 'reverted' | 'trashed' | 'edited' | 'retagged'

/** Pure: the RPC's jsonb reply → an outcome. `okStatus` is the ONE success status the caller's RPC returns (apply: 'applied', revert:
 *  'reverted', guarded Trash: 'trashed'); any other one is a wrong-function reply and fails closed. Exported for tests. */
export function mapRpcResult(raw: unknown, okStatus: OkStatus): CommitOutcome {
  if (typeof raw !== 'object' || raw === null) return fail('unavailable', UNAVAILABLE)
  const r = raw as Record<string, unknown>
  const status = r.status
  if (status === okStatus) {
    const windows = (Array.isArray(r.windows) ? r.windows : [])
      .filter((w): w is { start: string; end: string } => typeof w?.start === 'string' && typeof w?.end === 'string')
      .map((w) => ({ start: w.start, end: w.end }))
    return {
      ok: true, windows, createdSoundoffId: typeof r.created_soundoff_id === 'string' ? r.created_soundoff_id : null,
      ...(typeof r.count === 'number' ? { count: r.count } : {}),
      ...(r.before !== undefined && r.after !== undefined ? { images: { before: r.before, after: r.after } } : {}),
    }
  }
  if (status === 'submitted_window') {
    const periods = strings(r.periods)
    return fail('submitted_window', submittedPeriodsMessage(periods), { periods })
  }
  if (typeof status === 'string' && FAIL_CODES.has(status) && status !== 'unavailable') {
    const detail = typeof r.detail === 'string' ? r.detail : null
    const message = (detail && DETAIL_COPY[`${status}/${detail}`]) || COPY[status as keyof typeof COPY]
    return fail(status as CommitFailCode, message, status === 'rows_changed' ? { ids: strings(r.ids) } : {})
  }
  return fail('unavailable', UNAVAILABLE)
}

const isDeadlock = (e: { code?: string; message?: string } | null) => !!e && (e.code === '40P01' || /deadlock detected/i.test(e.message ?? ''))

/** One RPC call: never throws, one retry ONLY on a deadlock (40P01 aborts the whole transaction, so nothing was written). */
export async function callRpc(admin: SupabaseClient, fn: string, okStatus: OkStatus, args: Record<string, unknown>): Promise<CommitOutcome> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    let res: { data: unknown; error: { code?: string; message?: string } | null }
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      res = await Promise.resolve((admin as any).rpc(fn, args))
    } catch (error) {
      console.error('[sa-payroll/corrections] commit rpc threw', { kind: fn, error })
      return fail('unavailable', UNAVAILABLE)
    }
    if (!res.error) return mapRpcResult(res.data, okStatus)
    if (attempt === 1 && isDeadlock(res.error)) continue
    console.error('[sa-payroll/corrections] commit rpc failed', { kind: fn, attempt, code: res.error.code, error: res.error })
    return fail('unavailable', UNAVAILABLE)
  }
  return fail('unavailable', UNAVAILABLE)
}

export function commitApply(admin: SupabaseClient, a: { correctionId: string; actorId: string; expectedFingerprint: string; note: string | null }): Promise<CommitOutcome> {
  return callRpc(admin, 'apply_sa_soundoff_correction', 'applied', {
    p_correction_id: a.correctionId, p_actor: a.actorId, p_expected_fingerprint: a.expectedFingerprint, p_decision_note: a.note,
  })
}

/** Approve at a DIFFERENT time: the reviewer instant and the decision are written and applied in ONE locked call. `expectedFingerprint` is the PLAIN
 *  row hash the SQL recomputes (the time-bound approval token is checked in applyStoredRequest, never sent here). */
export function commitApplyAdjusted(
  admin: SupabaseClient,
  a: { correctionId: string; actorId: string; expectedFingerprint: string; note: string | null; reviewerProposedAt: string },
): Promise<CommitOutcome> {
  return callRpc(admin, 'apply_sa_soundoff_correction_adjusted', 'applied', {
    p_correction_id: a.correctionId, p_actor: a.actorId, p_expected_fingerprint: a.expectedFingerprint,
    p_decision_note: a.note, p_reviewer_proposed_at: a.reviewerProposedAt,
  })
}

export function commitRevert(admin: SupabaseClient, a: { correctionId: string; actorId: string; expectedFingerprint: string; reason: string }): Promise<CommitOutcome> {
  return callRpc(admin, 'revert_sa_soundoff_correction', 'reverted', {
    p_correction_id: a.correctionId, p_actor: a.actorId, p_expected_fingerprint: a.expectedFingerprint, p_reason: a.reason,
  })
}
