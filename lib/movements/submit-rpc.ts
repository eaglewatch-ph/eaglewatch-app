// The client side of gm_submit_movement (supabase/migrations/20270128150000_gm_submit_movement.sql, #2900 PR 6): a supervisor's filing, or an admin's
// request_back_to_duty, is ONE rpc call that derives submitted_by, created_at, review_status, duplicate_of (and its standard note), applied_to_status, the RBTD leave facts and discipline fields in SQL under the
// guard's lock, and spends the movement_submit quota token itself (the app does not gate a filing that ends here). This module has no I/O of its own besides the call: `buildSubmitMovementArgs` shapes the arguments, `mapSubmitMovementResult` reads the reply,
// `submitMovementViaRpc` makes the call. Reply: {"status":"committed","id","duplicate_of","review_status","licence_hold":{state,date}|null,"rbtd_violation_count","rbtd_is_discipline_case"}.
// Error mapping (the same precedence as file-movement.ts): a lost reply is `unknown`; 55P03 / 40P01 busy; 23505 on the one-open-RBTD index is `one_open_rbtd`;
// 54000 with the text 'rate_limited' is the spent quota (the app's usual rate-limit sentence); 42501 / 22023 / P0002 / others are `refused` with FIXED copy (the database text names columns and policies and never reaches the user).
import { COMMIT_REFUSED_MESSAGE, GUARD_RECORD_BUSY_MESSAGE, GUARD_RECORD_NOT_UPDATED_MESSAGE } from '@/lib/movements/commit-messages'
import { classifyRpcError, FILE_OUTCOME_UNKNOWN_MESSAGE, type RpcError } from '@/lib/movements/file-movement'
import { isOneOpenRbtdViolation } from '@/lib/movements/links'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { USER_MESSAGES } from '@/lib/rate-limit/limits'
import type { LicenceBlockedState } from '@/lib/movements/licence-gate'

export const BLOCKING_TAG_MESSAGE = 'Cannot issue Assignment Order: this guard has unresolved blocking non-conforming tag(s). Resolve the tag first.'
export const TERMINAL_GUARD_RACE_MESSAGE = "This guard's record is permanently out, so this movement cannot be filed. Re-enrol the guard as a new guard first."

export type SubmitMovementArgs = { p_row: Record<string, unknown> }

/** The row is parseMovementPayload's payload plus photo_urls (and training_warning): NO submitted_by, review_status, duplicate_of or applied state, the database derives them. */
export function buildSubmitMovementArgs(row: Record<string, unknown>): SubmitMovementArgs {
  return { p_row: row }
}

export type SubmitMovementOutcome =
  | {
      kind: 'committed'
      id: string
      /** The canonical movement this one was parked behind (needs_review), or null. */
      duplicateOf: string | null
      reviewStatus: 'pending' | 'needs_review'
      /** Enforce mode: the person's licence is expired / missing, so the row was held for review. */
      licenceHold: { state: LicenceBlockedState; date: string | null } | null
      /** request_back_to_duty only: the database's own count and flag. */
      rbtdViolationCount: number | null
      rbtdIsDisciplineCase: boolean | null
    }
  | { kind: 'one_open_rbtd'; code: '23505' }
  | { kind: 'busy'; message: typeof GUARD_RECORD_BUSY_MESSAGE; code: string }
  | { kind: 'refused'; message: string; code: string }
  | { kind: 'unknown'; message: typeof FILE_OUTCOME_UNKNOWN_MESSAGE; code: string | null }

const unknownOutcome = (code: string | null): SubmitMovementOutcome => ({ kind: 'unknown', message: FILE_OUTCOME_UNKNOWN_MESSAGE, code })

/** Fixed copy for a proven rejection. The two raises this function authors (blocking_tag, terminal_guard) and P0002 get their own sentence; everything else goes through
 *  userFacingDbError exactly as the direct INSERT did (a P0001 business-rule raise from a status trigger, EWL01, a retired attachment reference pass as authored text; the rest is fixed). */
function refusedMessage(error: RpcError, code: string): string {
  if (code === 'P0002') return GUARD_RECORD_NOT_UPDATED_MESSAGE
  const text = typeof error.message === 'string' ? error.message.trim() : ''
  if (code === '54000' && text === 'rate_limited') return USER_MESSAGES.movement_submit ?? COMMIT_REFUSED_MESSAGE
  if (code === '22023' && text === 'blocking_tag') return BLOCKING_TAG_MESSAGE
  if (code === '22023' && text === 'terminal_guard') return TERMINAL_GUARD_RACE_MESSAGE
  if (code === '42501' || code === '22023') return COMMIT_REFUSED_MESSAGE
  return userFacingDbError({ code, message: typeof error.message === 'string' ? error.message : undefined }, 'Could not file the movement. Please try again.')
}

export function mapSubmitMovementResult(reply: { data: unknown; error: RpcError | null | undefined; status: number | null | undefined }): SubmitMovementOutcome {
  if (reply.error) {
    if (isOneOpenRbtdViolation(reply.error as { code?: unknown; message?: unknown; details?: unknown })) return { kind: 'one_open_rbtd', code: '23505' }
    const c = classifyRpcError({ error: reply.error, status: reply.status })
    if (c.kind === 'busy') return { kind: 'busy', message: GUARD_RECORD_BUSY_MESSAGE, code: c.code }
    if (c.kind === 'rejected') return { kind: 'refused', message: refusedMessage(reply.error, c.code), code: c.code }
    return unknownOutcome(c.code)
  }
  if (reply.status === 0) return unknownOutcome(null)
  const d = reply.data
  if (d !== null && typeof d === 'object' && !Array.isArray(d)) {
    const r = d as Record<string, unknown>
    const dup = r.duplicate_of
    const dupOk = dup === null || (typeof dup === 'string' && dup.length > 0)
    if (r.status === 'committed' && typeof r.id === 'string' && r.id.length > 0 && dupOk && (r.review_status === 'pending' || r.review_status === 'needs_review')) {
      const hold = r.licence_hold
      let licenceHold: { state: LicenceBlockedState; date: string | null } | null = null
      if (hold !== null && typeof hold === 'object' && !Array.isArray(hold)) {
        const h = hold as Record<string, unknown>
        licenceHold = { state: h.state === 'missing' ? 'missing' : 'expired', date: typeof h.date === 'string' && h.date.length > 0 ? h.date : null }
      }
      return {
        kind: 'committed',
        id: r.id,
        duplicateOf: dup,
        reviewStatus: r.review_status,
        licenceHold,
        rbtdViolationCount: typeof r.rbtd_violation_count === 'number' ? r.rbtd_violation_count : null,
        rbtdIsDisciplineCase: typeof r.rbtd_is_discipline_case === 'boolean' ? r.rbtd_is_discipline_case : null,
      }
    }
  }
  return unknownOutcome(null)
}

export type SubmitMovementRpcClient = {
  rpc: (fn: string, args: SubmitMovementArgs) => PromiseLike<{ data: unknown; error: RpcError | null; status?: number | null } | null | undefined>
}

/** ONE rpc call, NO retry; never throws (a throw or a rejected promise is `unknown`: the request may have reached the database). */
export async function submitMovementViaRpc(supabase: SubmitMovementRpcClient, args: { row: Record<string, unknown> }): Promise<SubmitMovementOutcome> {
  try {
    const reply = await supabase.rpc('gm_submit_movement', buildSubmitMovementArgs(args.row))
    if (!reply) return unknownOutcome(null)
    return mapSubmitMovementResult({ data: reply.data, error: reply.error, status: reply.status })
  } catch {
    return unknownOutcome(null)
  }
}
