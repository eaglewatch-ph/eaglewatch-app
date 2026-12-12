// The client side of gm_file_movement (supabase/migrations/20261108120000_gm_file_movement.sql, #1623 PR 4): an admin movement is
// filed with ONE rpc call = ONE transaction (lock the guard, compare the status the app read, duplicate check, INSERT the movement,
// flip employees.status). This module has no I/O of its own: `buildFileMovementPayload` shapes the one argument,
// `mapFileMovementResult` reads the reply, `fileMovementViaRpc` is the one place that makes the call (used by submit.ts and
// createAOLikeMovement). Callers turn the outcome into their own result and log a CONSTANT line with `kind` + `code` only (h14).
//
// The reply shapes are the migration's, exactly:
//   {"status":"committed","id":<uuid>,"duplicate_of":<uuid>|null,"applied":<bool>}
//   {"status":"conflict","current_status":<text|null>}          nothing was written; NO automatic retry by any caller (Q2)
//   {"status":"conflict","reason":"store_closed","detachment_id","detachment_name","end_date"}
//                                                               the closed-store guard (#1778): the filing would put a working guard
//                                                               on a terminated store; nothing was written, never confirmable
//   {"status":"conflict","reason":"licence_blocked","licence_state","licence_expiry_date","can_override"}
//                                                               the expired-licence duty block (enforce mode): the filing would post a
//                                                               person whose security licence is expired / missing; nothing was written;
//                                                               `can_override` = a Deployment editor, who may re-file with a reason
// COVERAGE MODE (PR 4b, gm_file_relief_coverage: the same filing plus the DAR relief-coverage row in ONE transaction) adds
//   committed + "coverage_id":<uuid>,"relinked":<bool>          the movement was filed AND the coverage row written / re-linked
//   {"status":"already_recorded","id":<uuid>,"coverage_id":<uuid>}   a live earlier filing exists; nothing was written
//   {"status":"other_open_loan"}                                 the relief guard is on another active loan; nothing was written
// and the same errors. Outside coverage mode `already_recorded` / `other_open_loan` are not replies the RPC can give, so they are unknown.
// and its errors: 42501 (not an active admin), 22023 (payload refused), P0002 (guard not found / not updated), 55P03 (lock_timeout
// 5 s), plus whatever the table's CHECKs and the status triggers raise (23xxx, P0001) - every one of them rolls the filing back.
//
// ERROR MAPPING PRECEDENCE (plan §4 item 1, D15; Rev 2.2 item 2). The first match wins, so the CODE is read before the HTTP status:
//   1. transport failure: `status === 0` (supabase-js RESOLVES a lost reply as { error, status: 0 }), a throw, or no error and a reply
//      that is not a well-formed committed / conflict body                                        -> unknown  (the commit may have happened)
//   2. no error, `committed` / `conflict`                                                         -> committed / conflict
//   3. a code in the ROLLED-BACK set {55P03, 40P01, 40001, 57014} (isRolledBackDbError), at ANY HTTP status
//                                                                                                 -> busy     (proven rolled back)
//   4. isDefiniteDbRejection: a 4xx WITH a code (e.g. 404 PGRST202, the function is missing)      -> refused  (proven rejected)
//   5. everything else (5xx without a rolled-back code, 4xx without a code, gateway HTML)         -> unknown
// Only `unknown` may have committed, which is why callers show FILE_OUTCOME_UNKNOWN_MESSAGE and flag `outcomeUnknown` for it alone.
//
// The shared classifier and the first two messages live in commit-messages.ts (client-safe: status-transitions.ts imports server code and
// would taint the Borrowed Guards view; it re-exports them for gm_commit_transition's mapper). This file imports and re-exports them.

import { closedStoreMessage, parseClosedStoreReply, type ClosedStoreInfo } from '@/lib/movements/closed-store'
import {
  COMMIT_REFUSED_MESSAGE,
  GUARD_RECORD_BUSY_MESSAGE,
  GUARD_RECORD_NOT_UPDATED_MESSAGE,
  GUARD_STATUS_CHANGED_MESSAGE,
  isDefiniteDbRejection,
  isRolledBackDbError,
} from '@/lib/movements/commit-messages'
import { retiredRefMessage } from '@/lib/storage/retired-ref-error'
import { isLicenceBlockError, licenceBlockMessage, licenceRaisedMessage, parseLicenceConflict, type LicenceBlockedState } from '@/lib/movements/licence-gate'

export { GUARD_RECORD_BUSY_MESSAGE, GUARD_STATUS_CHANGED_MESSAGE }

/** gm_file_movement_if_unassigned (R1-B1, step (b) of "Reassign to an open store"): another admin gave the guard a store after the undo. Nothing was written. */
export const GUARD_HAS_STORE_MESSAGE = 'The guard changed since the undo (they have been given a store, or their status changed), so nothing was reassigned. Open the guard to reassign them.'

/** gm_file_movement with require_no_tracker_report (the tracker backfill): another admin filed a tracker report for the guard first. Nothing was written. */
export const GUARD_REPORT_EXISTS_MESSAGE = 'A report was filed for this guard since the page loaded. Refresh and review it instead.'

/** Coverage mode: the relief guard already has another open loan, so the filing was refused and nothing was saved (PR 4b O23).
 *  Declared here (return-borrowed.ts re-exports it with the other 4b messages) because this file cannot import that one: cycle. */
export const RELIEF_OTHER_LOAN_MESSAGE =
  'This guard is already on another active loan. Return or cancel that loan first, then record the relief.'

/** The reply cannot prove the filing was rejected or rolled back: it MAY have been saved (owner-confirmed 2026-11-06). */
export const FILE_OUTCOME_UNKNOWN_MESSAGE = "Outcome unknown — check the guard's movements before filing again."

/** The one argument of gm_file_movement. Status, detachment move, review status and the RPC-owned columns are DERIVED in SQL and
 *  never sent: no employee patch, no review status. */
export type FileMovementPayload = {
  row: Record<string, unknown>
  expected_status: string | null
  dup_notes: string | null
  /** The Deployment editor's reason for posting a person whose security licence is expired / missing (O5: 1-500 chars). Present ONLY when
   *  the caller supplied one; the database decides whether it counts (licence_override_actor_ok), never the client. */
  licence_override_reason?: string
  /** Opt-in (the tracker backfill): refuse under the guard's row lock when the guard already has a tracker report. Present ONLY when true. */
  require_no_tracker_report?: true
  /** Opt-in (#1751, assignment_order / for_interview / for_ojt only): the database hands out the AO control number; the row then carries no
   *  ao_control_no. Present ONLY when true. */
  assign_ao_control_no?: true
}

export function buildFileMovementPayload(args: {
  /** The movement columns (parseMovementPayload's, photo_urls, ao_*, training_warning ...). JSON nulls are dropped by the RPC so
   *  column defaults apply; it refuses any column it owns (22023). */
  row: Record<string, unknown>
  /** The employees.status the caller read (null = the guard had no status): compared under the row lock. REQUIRED. */
  expectedStatus: string | null
  /** reviewer_notes of a parked duplicate (DUP_AUTOFLAG_NOTES). */
  dupNotes?: string | null
  /** The licence override reason (already trimmed, non-blank), or undefined. */
  licenceOverrideReason?: string
  /** gm_file_movement only: refuse when the guard already has a tracker report (reply reason report_exists). */
  requireNoTrackerReport?: boolean
  /** gm_file_movement only: the database assigns the AO control number (the row must not carry one). */
  assignAoControlNo?: true
}): FileMovementPayload {
  return {
    row: args.row,
    expected_status: args.expectedStatus,
    dup_notes: args.dupNotes ?? null,
    ...(args.licenceOverrideReason ? { licence_override_reason: args.licenceOverrideReason } : {}),
    ...(args.requireNoTrackerReport ? { require_no_tracker_report: true as const } : {}),
    ...(args.assignAoControlNo ? { assign_ao_control_no: true as const } : {}),
  }
}

/** The `p_coverage` argument of gm_file_relief_coverage: the dar_relief_coverage columns the caller owns. The RPC owns `id`,
 *  `relief_movement_id`, `created_by`, `relief_lateness_minutes` (generated) and refuses any of them (22023). */
export type ReliefCoveragePayload = {
  dar_entry_id: string
  relief_guard_id: string
  source_detachment_id: string
  source_post_id: string | null
  relief_dispatched_at: string | null
  relief_expected_at: string | null
  relief_arrived_at: string
  relief_departed_at: string | null
  notes: string | null
}

export function buildReliefCoveragePayload(input: {
  darEntryId: string
  reliefGuardId: string
  sourceDetachmentId: string
  sourcePostId?: string | null
  reliefDispatchedAt?: string | null
  reliefExpectedAt?: string | null
  reliefArrivedAt: string
  reliefDepartedAt?: string | null
  notes?: string | null
}): ReliefCoveragePayload {
  return {
    dar_entry_id: input.darEntryId,
    relief_guard_id: input.reliefGuardId,
    source_detachment_id: input.sourceDetachmentId,
    source_post_id: input.sourcePostId ?? null,
    relief_dispatched_at: input.reliefDispatchedAt ?? null,
    relief_expected_at: input.reliefExpectedAt ?? null,
    relief_arrived_at: input.reliefArrivedAt,
    relief_departed_at: input.reliefDepartedAt ?? null,
    notes: input.notes ?? null,
  }
}

/** A database / PostgREST error as supabase-js reports it. Only `code` and `message` are read. */
export type RpcError = { code?: unknown; message?: unknown }

export type RpcErrorClass =
  /** Rolled back (lock timeout, deadlock, serialization failure, cancel): nothing was saved. */
  | { kind: 'busy'; code: string }
  /** A 4xx that carries a database code: the database rejected the call, nothing was saved. */
  | { kind: 'rejected'; code: string }
  /** Cannot tell: the commit may have happened. `code` is the SQLSTATE / PostgREST code when there was one, for the log. */
  | { kind: 'unknown'; code: string | null }

const codeOf = (error: RpcError | null | undefined): string | null =>
  typeof error?.code === 'string' && error.code.length > 0 ? error.code : null

/** Steps 1, 3, 4 and 5 of the precedence above for a reply that carries an error. Shared by the PR 4b RPC wrappers. */
export function classifyRpcError(reply: { error: RpcError; status: number | null | undefined }): RpcErrorClass {
  const code = codeOf(reply.error)
  if (reply.status === 0) return { kind: 'unknown', code }
  if (code !== null && isRolledBackDbError(reply.error)) return { kind: 'busy', code }
  if (code !== null && isDefiniteDbRejection(reply.error, reply.status)) return { kind: 'rejected', code }
  return { kind: 'unknown', code }
}

export type FileMovementOutcome =
  | {
      kind: 'committed'
      id: string
      /** The canonical movement this one was parked behind (needs_review, nothing applied), or null. */
      duplicateOf: string | null
      /** The guard's status was flipped. False exactly when `duplicateOf` is set. */
      applied: boolean
      /** The AO control number the database assigned (assign_ao_control_no filings only; absent otherwise). */
      aoControlNo?: string | null
      /** Coverage mode only: the dar_relief_coverage row written or re-linked, and whether it was an existing row re-linked (M2). */
      coverageId?: string
      relinked?: boolean
    }
  /** Coverage mode only: a live earlier filing exists (M2); nothing was written. */
  | { kind: 'already_recorded'; id: string; coverageId: string }
  | { kind: 'conflict'; currentStatus: string | null; message: typeof GUARD_STATUS_CHANGED_MESSAGE }
  /** requireNoStore filings only (gm_file_movement_if_unassigned): the guard has a store now; nothing was written. */
  | { kind: 'store_set'; currentStatus: string | null; message: typeof GUARD_HAS_STORE_MESSAGE }
  /** The target store is terminated (gm_closed_store_conflict): nothing was saved. A filing onto a closed store is a mistake, so
   *  there is no confirm; `message` tells the filer to pick an open store. `code` is the constant the callers log. */
  | ({ kind: 'store_closed'; message: string; code: 'store_closed' } & ClosedStoreInfo)
  /** The expired-licence duty block (enforce): the filing would post a person whose licence is expired / missing; nothing was saved.
   *  `canOverride`: the caller may re-file with a reason (a Deployment editor, decided in SQL). `message` is the fixed sentence. */
  | { kind: 'licence_blocked'; message: string; code: 'licence_blocked'; state: LicenceBlockedState; licenceDate: string | null; canOverride: boolean }
  /** requireNoTrackerReport filings only: the guard already has a tracker report; nothing was written. */
  | { kind: 'report_exists'; message: typeof GUARD_REPORT_EXISTS_MESSAGE }
  | { kind: 'busy'; message: typeof GUARD_RECORD_BUSY_MESSAGE; code: string }
  | { kind: 'refused'; message: string; code: string }
  | { kind: 'unknown'; message: typeof FILE_OUTCOME_UNKNOWN_MESSAGE; code: string | null }

/** The outcome of a call WITHOUT coverage: `already_recorded` is a coverage-mode reply only, so plain callers never see it. */
export type PlainFileMovementOutcome = Exclude<FileMovementOutcome, { kind: 'already_recorded' }>

const unknownOutcome = (code: string | null): FileMovementOutcome => ({ kind: 'unknown', message: FILE_OUTCOME_UNKNOWN_MESSAGE, code })

/** User-facing text for a proven rejection. P0002 and the refused-payload / privilege / integrity codes get fixed copy (the raw text
 *  names tables, columns and constraints); P0001 is a plain `RAISE EXCEPTION '<text>'` from a status trigger, authored for the user
 *  (lib/supabase/user-facing-error.ts), so its text passes through. The storage retirement codes (EW410 a retired attachment
 *  reference, EW411 a non-READ-COMMITTED write; migration 20261019121900) get their own fixed text (lib/storage/retired-ref-error.ts).
 *  Anything else (PGRST*, 42xxx ...) gets the fixed copy. */
function refusedMessage(code: string, dbMessage: unknown, coverage: boolean): string {
  if (code === 'P0002') return GUARD_RECORD_NOT_UPDATED_MESSAGE
  const retired = retiredRefMessage({ code, message: dbMessage })
  if (retired) return retired
  // The expired-licence trigger's safety net (EWL01): its own fixed sentence, like the other movement writers.
  if (isLicenceBlockError({ code })) return licenceRaisedMessage({ message: dbMessage })
  // Coverage mode: every RAISE in the RPC carries an explicit non-P0001 code, so a P0001 can only come from a trigger or a bug; its
  // text is not authored for this screen (P2-8), so it gets the fixed copy like every other code.
  if (!coverage && code === 'P0001' && typeof dbMessage === 'string' && dbMessage.trim().length > 0) return dbMessage.trim()
  return COMMIT_REFUSED_MESSAGE
}

type FileMovementReply = {
  data: unknown
  error: RpcError | null | undefined
  status: number | null | undefined
}

/** Reads the reply of gm_file_movement, or of gm_file_relief_coverage with `{ coverage: true }` (see the header for the precedence). */
export function mapFileMovementResult(reply: FileMovementReply): PlainFileMovementOutcome
export function mapFileMovementResult(reply: FileMovementReply, opts: { coverage: true }): FileMovementOutcome
export function mapFileMovementResult(reply: FileMovementReply, opts: { coverage?: boolean } = {}): FileMovementOutcome {
  const coverage = opts.coverage === true
  if (reply.error) {
    const c = classifyRpcError({ error: reply.error, status: reply.status })
    if (c.kind === 'busy') return { kind: 'busy', message: GUARD_RECORD_BUSY_MESSAGE, code: c.code }
    if (c.kind === 'rejected') return { kind: 'refused', message: refusedMessage(c.code, reply.error.message, coverage), code: c.code }
    return unknownOutcome(c.code)
  }
  // No error, but a transport-level status of 0 is not a reply to trust, whatever its body says.
  if (reply.status === 0) return unknownOutcome(null)

  const d = reply.data
  if (d !== null && typeof d === 'object' && !Array.isArray(d)) {
    const r = d as Record<string, unknown>
    if (r.status === 'conflict' && r.reason === 'store_closed') {
      const info = parseClosedStoreReply(r)
      return {
        kind: 'store_closed',
        code: 'store_closed',
        ...info,
        message: closedStoreMessage({ ...info, kind: 'apply', canConfirm: false, guardName: null }),
      }
    }
    if (r.status === 'conflict' && r.reason === 'licence_blocked') {
      const lic = parseLicenceConflict(r)
      if (lic) {
        return {
          kind: 'licence_blocked',
          code: 'licence_blocked',
          message: licenceBlockMessage(lic.info.state, lic.info.date),
          state: lic.info.state,
          licenceDate: lic.info.date,
          canOverride: lic.info.canOverride,
        }
      }
    }
    if (r.status === 'conflict' && r.reason === 'report_exists') {
      return { kind: 'report_exists', message: GUARD_REPORT_EXISTS_MESSAGE }
    }
    if (r.status === 'conflict' && r.reason === 'store_set') {
      return { kind: 'store_set', currentStatus: typeof r.current_status === 'string' ? r.current_status : null, message: GUARD_HAS_STORE_MESSAGE }
    }
    if (r.status === 'conflict') {
      return { kind: 'conflict', currentStatus: typeof r.current_status === 'string' ? r.current_status : null, message: GUARD_STATUS_CHANGED_MESSAGE }
    }
    if (coverage && r.status === 'other_open_loan') {
      return { kind: 'refused', message: RELIEF_OTHER_LOAN_MESSAGE, code: 'other_open_loan' }
    }
    if (coverage && r.status === 'already_recorded') {
      if (typeof r.id === 'string' && r.id.length > 0 && typeof r.coverage_id === 'string' && r.coverage_id.length > 0) {
        return { kind: 'already_recorded', id: r.id, coverageId: r.coverage_id }
      }
      return unknownOutcome(null)
    }
    if (r.status === 'committed') {
      const dup = r.duplicate_of
      const dupOk = dup === null || (typeof dup === 'string' && dup.length > 0)
      // `applied` must agree with `duplicate_of` (the RPC applies exactly when it did not park); a body that disagrees is not trusted.
      if (typeof r.id === 'string' && r.id.length > 0 && dupOk && typeof r.applied === 'boolean' && r.applied === (dup === null)) {
        const out: FileMovementOutcome = { kind: 'committed', id: r.id, duplicateOf: dup, applied: r.applied }
        if (typeof r.ao_control_no === 'string' && r.ao_control_no.length > 0) out.aoControlNo = r.ao_control_no
        if (coverage) {
          if (typeof r.coverage_id === 'string' && r.coverage_id.length > 0) out.coverageId = r.coverage_id
          if (typeof r.relinked === 'boolean') out.relinked = r.relinked
        }
        return out
      }
    }
  }
  return unknownOutcome(null)
}

/** The slice of a Supabase client the helper needs. Callers cast their typed client at the call site, as the rest of the codebase
 *  does at the Supabase boundary. */
export type FileMovementRpcClient = {
  rpc: (
    fn: string,
    args: { p: FileMovementPayload } | { p_movement: FileMovementPayload; p_coverage: ReliefCoveragePayload },
  ) => PromiseLike<{ data: unknown; error: RpcError | null; status?: number | null } | null | undefined>
}

/**
 * Files a movement with ONE rpc call to gm_file_movement (or, with `coverage`, to gm_file_relief_coverage: the movement AND the DAR
 * relief-coverage row in one transaction) and maps the reply. Never throws and NEVER retries (a conflict means
 * nothing was saved and the user re-files after re-checking the guard; a retry after an unknown outcome could file twice): a throw or
 * a rejected promise is `unknown`, because the request may have reached the database.
 */
export async function fileMovementViaRpc(
  supabase: FileMovementRpcClient,
  args: { row: Record<string, unknown>; expectedStatus: string | null; dupNotes?: string | null; coverage?: undefined; requireNoStore?: boolean; licenceOverrideReason?: string; requireNoTrackerReport?: boolean; assignAoControlNo?: true },
): Promise<PlainFileMovementOutcome>
export async function fileMovementViaRpc(
  supabase: FileMovementRpcClient,
  args: { row: Record<string, unknown>; expectedStatus: string | null; dupNotes?: string | null; coverage: ReliefCoveragePayload; requireNoStore?: undefined; licenceOverrideReason?: string; requireNoTrackerReport?: undefined; assignAoControlNo?: undefined },
): Promise<FileMovementOutcome>
export async function fileMovementViaRpc(
  supabase: FileMovementRpcClient,
  args: { row: Record<string, unknown>; expectedStatus: string | null; dupNotes?: string | null; coverage?: ReliefCoveragePayload; requireNoStore?: boolean; licenceOverrideReason?: string; requireNoTrackerReport?: boolean; assignAoControlNo?: true },
): Promise<FileMovementOutcome> {
  try {
    const p = buildFileMovementPayload(args)
    const reply = args.coverage
      ? await supabase.rpc('gm_file_relief_coverage', { p_movement: p, p_coverage: args.coverage })
      : await supabase.rpc(args.requireNoStore ? 'gm_file_movement_if_unassigned' : 'gm_file_movement', { p })
    if (!reply) return unknownOutcome(null)
    const r = { data: reply.data, error: reply.error, status: reply.status }
    return args.coverage ? mapFileMovementResult(r, { coverage: true }) : mapFileMovementResult(r)
  } catch {
    return unknownOutcome(null)
  }
}
