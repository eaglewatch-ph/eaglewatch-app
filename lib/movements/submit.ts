import 'server-only'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { parseMovementPayload, uploadAttachment } from './payload'
import { uploadPhotoFiles } from './upload-photo-files'
import { MOVEMENT_DOCUMENTS_BUCKET, parseAttachmentRef } from './attachment-ref'
import { DUP_AUTOFLAG_NOTES } from './duplicate'
import { submitMovementViaRpc, type SubmitMovementRpcClient } from './submit-rpc'
import { rbtdLeaveDurationDays } from './rbtd-duration'
import {
  fileMovementViaRpc,
  GUARD_STATUS_CHANGED_MESSAGE,
  type FileMovementRpcClient,
  type ReliefCoveragePayload,
} from './file-movement'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { COMMIT_REFUSED_MESSAGE, statusForMovement, transitionMovement } from '@/lib/movements/status-transitions'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { fireMovementNotification } from './notifications'
import { getPendingRbtdForGuard } from './links'
import { isGuardOnRoster } from '@/lib/guard-requests/guard-scope'
import { gateMovementSubmit, checkMovementQuotaBeforeUpload, type MovementQuotaReservation } from '@/lib/movements/quota-reservation'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import {
  canSupervisorFileMovement,
  isMovementBlockedForTerminalGuard,
  terminalGuardBlockMessage,
} from '@/lib/quick-file/available-types'
import type { AssignmentTrainingWarning } from '@/lib/training/retro-gate'
import { LICENCE_REASON_MAX, licenceBlockMessage, normalizeLicenceReason, precheckLicencePosting, type LicenceBlockedState } from '@/lib/movements/licence-gate'

// Unified server-side write for guard_movement_reports. Both the admin
// path (adminSubmitMovement) and the supervisor path (submitGuardMovement)
// funnel through here so cross-cutting rules — validation, scope checks,
// duplicate detection, employees.status side-effects, audit logging —
// land in one place.
//
// An admin filing of a movement that carries a status (every type but
// request_back_to_duty) is ONE rpc call to gm_file_movement = ONE transaction:
// lock the guard, compare the status this function read, duplicate check,
// INSERT the movement, flip employees.status (#1623). A supervisor's filing and
// an admin's request_back_to_duty apply no status, so they keep the plain
// single-row insert.
//
// The AO-style printable flow (createAOLikeMovement) stays standalone
// because it has its own control-number sequencing and special columns;
// the duplicate-detection + audit-log calls there mirror this function's
// shape so adding a rule still touches two predictable call sites.

export type SubmitMovementOptions = {
  audience: 'admin' | 'supervisor'
  /** Pre-computed advisory training warnings, keyed by guard id. Bulk callers
   *  that file many Assignment Orders in a loop pass one batch lookup here so
   *  the per-row check doesn't re-query settings + enrollments N times. When
   *  provided, an absent guard means "no warning" — no fallback query. */
  trainingWarnings?: Map<string, AssignmentTrainingWarning>
  /** Default true. Pass false when the caller router.refresh()es on success —
   *  a revalidatePath here would make that click render the page twice. Also
   *  passed to the nested RBTD transition below. */
  revalidate?: boolean
  /** The guard status the CALLER loaded in the same query that proved its case open (AWOL confirm, batch approve, clear-with-leave).
   *  `undefined` = not supplied: the status submitMovement reads itself is the filing's expected_status. A value (a string, or null for
   *  "the caller saw no status") REPLACES that read as the payload's expected_status; when it differs from the read status the filing
   *  stops with GUARD_STATUS_CHANGED_MESSAGE and the RPC is not called (the RPC's own compare under the row lock stays authoritative).
   *  Pass `row?.status ?? null`, never `undefined`: an empty embed must fail closed, not skip the check. Ignored on the non-RPC path
   *  (a supervisor's filing, an admin's request_back_to_duty). */
  expectedGuardStatus?: string | null
  /** Step (b) of "Reassign to an open store" (R1-B1): file through gm_file_movement_if_unassigned, which under the guard's row lock also requires
   *  that the guard still has NO store; a guard who was given a store meanwhile answers `guardChanged` and nothing is written. Admin RPC path only:
   *  anywhere else (or with reliefCoverage) the call FAILS CLOSED (COMMIT_REFUSED_MESSAGE) before anything is written. */
  requireNoStore?: boolean
  /** DAR relief coverage (PR 4b): file the movement AND this dar_relief_coverage row in ONE rpc (gm_file_relief_coverage), all or nothing.
   *  Admin RPC path only: on any other path the call FAILS CLOSED (COMMIT_REFUSED_MESSAGE) before anything is written. */
  reliefCoverage?: ReliefCoveragePayload
  /** Which admin section's EDIT right narrows an admin filer here. Default 'deployment' (the Guard Movement queue, the AWOL
   *  flows and the supervisors-portal roster: the key follows the DATA, since an admin filing applies the movement at once).
   *  Only the Manhour DAR relief path passes 'manhour', because it already gated itself on that key and builds a fixed relief
   *  movement. Anything else fails closed at runtime, and 'manhour' is only honoured together with `reliefCoverage`: without it the call
   *  is refused (COMMIT_REFUSED_MESSAGE) right after the payload parses, so the Manhour key can only ever file a relief loan.
   *  This module is server-only (not a server action), so a browser cannot pick the section; the runtime allowlist guards a future caller that forwards user input. */
  gatedBy?: 'manhour'
  /** Step (b) of "Reassign to an open store" (R1-B1): the reservation its pre-check got from reserveMovementQuota, so the movement_submit
   *  token is spent once for the two steps. An unforgeable server-side object (lib/movements/quota-reservation.ts), single-use and
   *  bound to the filing user; anything else is ignored and the quota is gated as usual. Every other check here still runs. */
  quotaReservation?: MovementQuotaReservation
  /** The Deployment editor's reason for posting a person whose security licence is expired / missing (plan 2026-11-17-licence-duty-block, O5:
   *  1-500 characters). Forwarded to gm_file_movement only; WHO may override is decided in SQL (licence_override_actor_ok), a reason from
   *  anyone else changes nothing. Ignored off the admin RPC path. */
  licenceOverrideReason?: string
  /** The tracker backfill (bulkBackfillMovements): file only if the guard still has NO tracker report, checked in gm_file_movement under the
   *  guard's row lock (two admins can both pass the app-side re-check). A guard that has one answers `guardChanged` and nothing is written.
   *  Plain admin RPC path only: anywhere else (or with reliefCoverage / requireNoStore) the call FAILS CLOSED (COMMIT_REFUSED_MESSAGE). */
  requireNoTrackerReport?: boolean
  /** A NON-admin filer's detachment ids (the supervisor portal passes access.detachmentIds). A movement of ANY type for a guard outside it
   *  is refused with the same sentence before any guard-specific read (a request_back_to_duty whether or not that guard has an open request);
   *  none passed = denied (fail closed). Admins skip it. */
  supervisorScopeIds?: readonly string[]
}

export type SubmitMovementResult =
  | {
      ok: true
      id: string
      isDuplicate: boolean
      /** reliefCoverage filings only: the dar_relief_coverage row written or re-linked. */
      coverageId?: string
      /** reliefCoverage filings only: a live, same-home earlier filing already holds this relief (nothing was written; the earlier
       *  attempt owns the audit event, the notice and the revalidation, so this call skipped them). */
      alreadyRecorded?: true
      /** Report mode (O4): the person's security licence is expired / missing and this filing posted them anyway; nothing was refused.
       *  The caller words a warning. Absent when the licence is fine or the filing is not a posting. */
      licenceWarning?: { state: LicenceBlockedState; date: string | null }
      /** Enforce mode, supervisor filing (design 3b): the person's security licence is expired / missing, so the filing was NOT refused
       *  but held for review (`needs_review`, the licence sentence in the reviewer notes); the admin who commits it gets the check and
       *  the reason box. The caller words a warning. */
      licenceHeld?: { state: LicenceBlockedState; date: string | null }
    }
  | {
      ok: false
      error: string
      /** request_back_to_duty refused because the guard already has an open one, ADMIN filers only: the open request's id (the form links to it). */
      openRbtdId?: string
      /** Set ONLY on a PROVEN conflict decided before or under the guard's lock (status changed, or with requireNoStore a store was set):
       *  nothing was written and the guard is not as the caller last saw them. */
      guardChanged?: true
      /** Set ONLY when the admin filing's reply could not prove the movement was
       *  rejected or rolled back (lost reply, gateway error): it MAY have been
       *  saved, so a caller that loops over many filings must not file the same
       *  one again blindly. Never set for a conflict, a busy guard or a refusal
       *  (those are proven rollbacks). Same name and meaning as
       *  TransitionResult.outcomeUnknown (status-transitions.ts). */
      outcomeUnknown?: true
      /** Set ONLY when the expired-licence duty block refused the filing (nothing was written): the form shows the message and, when
       *  `canOverride`, a required reason box. */
      licenceBlocked?: { state: LicenceBlockedState; date: string | null; canOverride: boolean }
    }

const GATED_BY_ALLOWLIST: Record<string, 'manhour'> = { manhour: 'manhour' }

/** undefined -> 'deployment'; an allowlisted key -> itself; anything else -> null (deny). Own-property check so
 *  'constructor' / '__proto__' cannot match. */
function resolveGateKey(gatedBy: unknown): 'deployment' | 'manhour' | null {
  if (gatedBy === undefined) return 'deployment'
  if (typeof gatedBy === 'string' && Object.prototype.hasOwnProperty.call(GATED_BY_ALLOWLIST, gatedBy)) return GATED_BY_ALLOWLIST[gatedBy]
  return null
}

/** The refusal for "this guard already has an open back-to-duty request" (the pre-check or the unique index). A supervisor may not be allowed to
 *  see the open row (spec §9.3): no link, no status. An admin gets the id (one best-effort re-read when it is not known yet) and the guard's name. */
// Takes back the private objects THIS call uploaded server-side (typed attachments, legacy multipart photos) when gm_submit_movement proved it saved nothing: the session has no delete
// policy on the bucket, so the service client removes them. Best effort: a failure leaves an unreferenced private object (the orphan sweep's job), never a changed reply.
async function discardUploadedObjects(refs: string[]): Promise<void> {
  const keys = refs.flatMap((r) => { const p = parseAttachmentRef(r); return p?.kind === 'private' ? [p.key] : [] })
  if (keys.length === 0) return
  try {
    const { error } = await createAdminClient().storage.from(MOVEMENT_DOCUMENTS_BUCKET).remove(keys)
    if (error) console.error('[movements] could not remove the uploads of a refused filing', { count: keys.length })
  } catch {
    console.error('[movements] could not remove the uploads of a refused filing', { count: keys.length })
  }
}

async function openRbtdRefusal(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any, guardId: string, isAdminFiler: boolean, knownId?: string,
): Promise<{ ok: false; error: string; openRbtdId?: string }> {
  if (!isAdminFiler) return { ok: false, error: 'Deployment already has an open back-to-duty request for this guard.' }
  let id = knownId
  if (!id) {
    const again = await getPendingRbtdForGuard(supabase, guardId)
    if (again.ok && again.rbtd) id = again.rbtd.id
  }
  let name = 'this guard'
  const { data: emp } = await supabase.from('employees').select('full_name').eq('id', guardId).maybeSingle()
  if (emp?.full_name) name = String(emp.full_name)
  return { ok: false, error: `A back-to-duty request for ${name} is already open.`, ...(id ? { openRbtdId: id } : {}) }
}

export async function submitMovement(
  formData: FormData,
  opts: SubmitMovementOptions,
): Promise<SubmitMovementResult> {
  // Fail closed on a section key outside the allowlist (the type is not a runtime check).
  const gateKey = resolveGateKey(opts.gatedBy)
  if (!gateKey) return { ok: false, error: 'Not permitted' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // Rate limit: 300/hr per user (covers admin + supervisor audiences). A filing that ends in gm_submit_movement is counted INSIDE that function, once
  // (R1-B7: a direct RPC call cannot skip the quota), so it is not gated here. That is every filing of a type with no status of its own and every filing by a
  // non-admin; the admin portal's status types take the admin filing rpc and gate here, up front, exactly as before. A server-minted reservation
  // (reserveMovementQuota) from a caller that already spent this token in its pre-check is redeemed here instead of spending a second one (R1-B1, #2139).
  const gatedUpFront = opts.audience === 'admin' && statusForMovement(String(formData.get('movementType') ?? '')) !== null
  if (gatedUpFront) {
    const quota = await gateMovementSubmit(user.id, opts.quotaReservation)
    if (!quota.ok) return { ok: false, error: quota.error }
  } else if (!opts.quotaReservation) {
    // Not counted here, so look (without spending) before any server-side upload: the refusal inside gm_submit_movement comes too late to take a stored file back (R2-B4).
    const quota = await checkMovementQuotaBeforeUpload(user.id)
    if (!quota.ok) return { ok: false, error: quota.error }
  }

  // RBAC v2: admins with a deployment-write restriction are blocked here.
  // Supervisors / SAs bypass (rbacGate is admin-classification scoped).
  const rbacGate = await requireSectionEdit(gateKey)
  if (!rbacGate.ok) return rbacGate

  // Whether the *filer* is an admin-tier user (access.isAdmin = isAdminRole: admin /
  // super_admin / department_manager — it no longer depends on the legacy 'admin' bit
  // mergeAdminRoles() injects; a regular supervisor is not). This — NOT the portal `opts.audience` — is
  // what decides immediate-apply. An admin filing from the supervisors-portal
  // roster (which calls submitMovement with audience='supervisor') must still
  // acknowledge + flip employees.status right away, exactly like the admin
  // Guard Movement form; a real supervisor's submission stays pending for
  // admin review. This moves the auto-acknowledge intent of the old
  // enforce_admin_movement_acked DB trigger into the app layer where the full
  // apply (status flip + applied_to_status + prior_status snapshot + RBTD
  // lifecycle) actually runs. The trigger promoted review_status WITHOUT any
  // of that, leaving acknowledged-but-unapplied rows (guard still On Duty) —
  // it is dropped in the same migration that ships this change.
  const isAdminFiler = rbacGate.access.isAdmin

  // A non-admin filer (a supervisor) may file ONLY for a guard on their roster, for EVERY movement type, into the supervised detachment that
  // holds them there: the guard's own detachment or the home of an open loan (a guard / supervisor / sa). Checked before any guard-specific read, so the answer is the same whether or not the guard has an open request,
  // a prior AWOL or a terminal status. No scope ids passed = refused (fail closed). The RLS policy "gmv: supervisor insert on roster" is
  // the second layer. The parsed payload must name the same guard (checked after parse).
  const formGuardId = String(formData.get('guardId') ?? '')
  const formDetachmentId = String(formData.get('detachmentId') ?? '')
  if (!isAdminFiler && !(opts.supervisorScopeIds && (await isGuardOnRoster(formGuardId, opts.supervisorScopeIds, formDetachmentId)))) {
    return { ok: false, error: 'You can only file for guards on your roster.' }
  }

  // RBTD discipline-case detection needs (1) prior AWOL flag — DB lookup,
  // can't be derived from FormData alone — and (2) the active leave's
  // duration in days — needed by countRbtdViolations on the payload side.
  // Set both as reserved FormData keys so the pure parseMovementPayload
  // can read them without acquiring a DB connection itself.
  const earlyMovementType = String(formData.get('movementType') ?? '')
  if (earlyMovementType === 'request_back_to_duty') {
    const earlyGuardId = String(formData.get('guardId') ?? '')

    // Block re-filing while an open RBTD already exists for this guard
    // (pending, flagged, or approved_back_to_duty — i.e. approved but still
    // awaiting the Assignment Order that advances it to back_to_duty). The
    // filer must withdraw the existing one first. This is
    // a per-guard gate (not per-parent-leave) — one active RBTD per guard at
    // a time is the cleanest invariant and matches admin expectations.
    if (earlyGuardId) {
      const pre = await getPendingRbtdForGuard(supabase, earlyGuardId)
      if (!pre.ok) return { ok: false, error: 'Could not check for an open back-to-duty request. Nothing was filed; try again.' }
      if (pre.rbtd) return openRbtdRefusal(supabase, earlyGuardId, isAdminFiler, pre.rbtd.id)
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: priorAwolRow } = await (supabase as any)
      .from('guard_movement_reports')
      .select('id')
      .eq('guard_id', earlyGuardId)
      .eq('movement_type', 'awol_confirmed')
      .eq('review_status', 'acknowledged')
      .order('effective_date', { ascending: false })
      .limit(1)
      .maybeSingle()
    formData.set('__prior_awol__', String(!!priorAwolRow))

    // leave duration — derive from rbtdLeaveStart + rbtdLeaveEnd that the
    // form already sets (existing form behavior).
    const start = formData.get('rbtdLeaveStart')
    const end   = formData.get('rbtdLeaveEnd')
    if (start && end) {
      formData.set('rbtd_leave_duration_days', String(rbtdLeaveDurationDays(String(start), String(end))))
    }
  }

  const parsed = parseMovementPayload(formData)
  if (!parsed.ok) return parsed

  // The roster check above read the guard id off the form; the row is written for the id the payload parsed. They must be the same guard,
  // or a supervisor's check would have passed for one guard while the row names another. (The detachment is read from the same form key
  // by parseMovementPayload, so it cannot differ.)
  if (!isAdminFiler && String(parsed.payload.guard_id) !== formGuardId) {
    console.error('[movements] supervisor filing refused: parsed guard differs from the roster-checked guard', { kind: 'refused' })
    return { ok: false, error: COMMIT_REFUSED_MESSAGE }
  }

  const movementType  = String(parsed.payload.movement_type)
  const detachmentId  = String(parsed.payload.detachment_id)
  const guardId       = String(parsed.payload.guard_id)
  const effectiveDate = String(parsed.payload.effective_date ?? '')

  // An admin filing of a movement that carries a status takes the atomic RPC; see below for why a supervisor / request_back_to_duty does not.
  const viaRpc = isAdminFiler && statusForMovement(movementType) !== null

  // An admin filing from the supervisors portal (audience 'supervisor') is only known to take the admin filing rpc here: it gates now (a non-viaRpc filing is counted in gm_submit_movement).
  if (viaRpc && !gatedUpFront) {
    const quota = await gateMovementSubmit(user.id, opts.quotaReservation)
    if (!quota.ok) return { ok: false, error: quota.error }
  }

  // requireNoStore only exists on the plain admin RPC path: elsewhere the "no store" condition would silently not be checked.
  if (opts.requireNoStore && (!viaRpc || opts.reliefCoverage)) {
    console.error('[movements] require-no-store filing refused: not the plain admin rpc path', { kind: 'refused', guardId })
    return { ok: false, error: COMMIT_REFUSED_MESSAGE }
  }

  // requireNoTrackerReport is a key of plain gm_file_movement only: elsewhere the check would silently not run.
  if (opts.requireNoTrackerReport && (!viaRpc || opts.reliefCoverage || opts.requireNoStore)) {
    console.error('[movements] require-no-tracker-report filing refused: not the plain admin rpc path', { kind: 'refused', guardId })
    return { ok: false, error: COMMIT_REFUSED_MESSAGE }
  }

  // reliefCoverage only exists on the RPC path (the coverage row is written inside gm_file_relief_coverage): anywhere else it would
  // silently drop the coverage row, so refuse before any upload or write.
  if (opts.reliefCoverage && !viaRpc) {
    console.error('[movements] relief coverage refused: not the admin rpc path', { kind: 'refused', guardId })
    return { ok: false, error: COMMIT_REFUSED_MESSAGE }
  }

  // The Manhour key exists for the DAR relief loan alone: without reliefCoverage this call would take plain gm_file_movement with whatever
  // movementType the FormData carries (a resignation, an assignment order) under only the Manhour edit right. Refuse before any upload or write.
  if (gateKey === 'manhour' && !opts.reliefCoverage) {
    console.error('[movements] manhour-gated filing refused: no relief coverage', { kind: 'refused', guardId })
    return { ok: false, error: COMMIT_REFUSED_MESSAGE }
  }

  // Supervisors may only file the supervisor-filable movement types (the
  // pre-unification roster menu set). The client menu enforces this, but
  // enforce server-side too so a crafted request can't file an admin-only
  // type — the AO family, enrollment (new_guard), terminal HR states
  // (resigned/dismissed/deceased/awol_permanent), suspension, the AWOL
  // lifecycle past confirmation, or on_vacation_leave (supervisors go through
  // the VL *request* workflow). `on_duty_borrowed` IS supervisor-filable and
  // stays allowed. Source of truth: lib/quick-file/available-types.
  if (opts.audience === 'supervisor' && !canSupervisorFileMovement(movementType)) {
    return {
      ok: false,
      error: movementType === 'assignment_order'
        ? 'Supervisors cannot file Assignment Orders. Ask an admin to issue the deployment.'
        : 'Supervisors cannot file this movement type. Ask an admin to make this change.',
    }
  }

  // Terminal-status pre-check. A guard whose employees.status is one of the
  // five permanent-out statuses must never go operational again — a returning
  // guard is re-enrolled as a NEW guard with a NEW guard code, so the old
  // record only accepts exit corrections and the re-enrolment types (owner
  // decision 2026-08-12; rule lives in lib/quick-file/available-types).
  //
  // This is the hole that let an `on_sick_leave` be filed against a
  // guard who had resigned years earlier — the filing FORMS were never
  // the gap (EmployeePicker defaults to activeOnly:true), the daily-sheet
  // importer was, and it matches by guard code with no picker. Every caller
  // inherits the block from here; the importer additionally flags the row at
  // preview time so it never reaches this point mid-commit.
  //
  // The status is read once and reused as the filing's `expected_status`:
  // gm_file_movement compares it under the row lock, so a flip made by anyone
  // between this read and the filing (the roster import, another admin) is a
  // conflict, not a filing on a stale snapshot.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: guardNow } = await (supabase as any)
    .from('employees').select('status').eq('id', guardId).maybeSingle()
  const guardStatus: string | null = guardNow?.status ?? null
  if (isMovementBlockedForTerminalGuard(movementType, guardStatus)) {
    return { ok: false, error: terminalGuardBlockMessage(movementType, guardStatus) }
  }

  // Admin-only: block assignment_order if guard has unresolved blocking
  // non-conforming tag(s). Supervisor menu doesn't expose assignment_order,
  // so this never fires for them — but check defensively in case a request
  // arrives with that movement type anyway.
  if (opts.audience === 'admin' && movementType === 'assignment_order') {
    // Service-role client: has_blocking_tag is SECURITY DEFINER, gates only on
    // is_active_user() (any active guard passes) and no longer carries the
    // `authenticated` grant. This branch is admin-only twice over — the
    // `audience === 'admin'` condition, and canSupervisorFileMovement() above
    // already rejects assignment_order for supervisors — and every caller that
    // passes audience:'admin' gates on requireAdmin()/requireAdminSectionEdit
    // first. The supervisor path never reaches this line.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: blockData, error: blockErr } = await (createAdminClient() as any).rpc('has_blocking_tag', {
      p_employee_id: guardId,
    })
    if (blockErr) return { ok: false, error: userFacingDbError(blockErr, 'Could not check this guard for blocking tags. Please try again.') }
    if (blockData === true) {
      return { ok: false, error: 'Cannot issue Assignment Order: this guard has unresolved blocking non-conforming tag(s). Resolve the tag first.' }
    }
  }

  // The guard-status and expired-licence checks run BEFORE any upload, so a refused filing (and each reason retry) leaves nothing in storage.
  let movementId: string
  let isDup: boolean
  let rbtdDiscipline: { count: number | null; flag: boolean | null } | undefined   // the database's own RBTD count / flag (gm_submit_movement); absent on the admin RPC path
  let coverageId: string | undefined
  let licenceWarning: { state: LicenceBlockedState; date: string | null } | undefined
  let licenceHeld: { state: LicenceBlockedState; date: string | null } | undefined
  let licenceOverrideUsed = false
  const licenceOverrideReason = normalizeLicenceReason(opts.licenceOverrideReason)
  let expectedStatus: typeof guardStatus = guardStatus

  if (viaRpc) {
    // A caller that proved its case open against a status it loaded (opts.expectedGuardStatus) expects THAT status, not the one read
    // above: if the guard moved in between, stop here (nothing was written, no round trip). undefined = not supplied.
    expectedStatus = opts.expectedGuardStatus === undefined ? guardStatus : opts.expectedGuardStatus
    if (expectedStatus !== guardStatus) {
      console.error('[movements] admin movement filing not committed', { kind: 'conflict', guardId })
      return { ok: false, error: GUARD_STATUS_CHANGED_MESSAGE, guardChanged: true }
    }

    // Expired-licence duty block, the friendly first line (the SQL under the guard's lock is the authority, and the trigger behind it).
    // Ask whether this filing would POST the guard and what their licence verdict is: in `enforce` a blocked filing without a reason stops
    // here with the fixed sentence and the override flag (nothing written, no upload); in `report` it goes through with a warning (O4).
    // A failed check fails CLOSED: it never reads as "not blocked".
    const targetStatus = statusForMovement(movementType)
    const targetStore =
      movementType === 'assignment_order' ? detachmentId
      : movementType === 'on_duty_borrowed' ? String(parsed.payload.borrowed_to_detachment_id ?? '')
      : ''
    const pre = await precheckLicencePosting(supabase as never, guardId, {
      status: targetStatus,
      ...(targetStore ? { detachment_id: targetStore } : {}),
    })
    if (!pre.ok) {
      console.error('[movements] licence pre-check failed, nothing filed', { kind: 'licence_check', guardId })
      return { ok: false, error: pre.message }
    }
    if (pre.check.blocked) {
      // Refused here, before any upload, whenever the database would refuse it anyway: no reason, a reason over the cap (counted in code points, like SQL char_length), or a filer who may not override.
      if (pre.check.enforced && (!licenceOverrideReason || [...licenceOverrideReason].length > LICENCE_REASON_MAX || !pre.check.canOverride)) {
        return {
          ok: false,
          error: licenceBlockMessage(pre.check.state as LicenceBlockedState, pre.check.date),
          licenceBlocked: { state: pre.check.state as LicenceBlockedState, date: pre.check.date, canOverride: pre.check.canOverride },
        }
      }
      if (!pre.check.enforced) licenceWarning = { state: pre.check.state as LicenceBlockedState, date: pre.check.date }
      else licenceOverrideUsed = true
    }
  }

  // Upload typed-column attachments (marriage cert, birth cert, ticket).
  const uploadedHere: string[] = []   // what this call stored server-side: taken back if gm_submit_movement proves it saved nothing (R3-B4)
  for (const a of parsed.attachments) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const url = await uploadAttachment(supabase as any, user.id, a.files[0], a.column.replace(/_url$/, ''))
    if (url) { parsed.payload[a.column] = url; uploadedHere.push(url) }
  }

  // Photos: prefer browser-direct URLs (`photo_urls` JSON array). Fall back
  // to legacy server-side multipart upload if the form still ships files.
  let photoUrls: string[] = []
  const photoUrlsJson = formData.get('photo_urls') as string | null
  if (photoUrlsJson) {
    try {
      const arr = JSON.parse(photoUrlsJson)
      if (Array.isArray(arr)) photoUrls = arr.filter((s: unknown): s is string => typeof s === 'string')
    } catch { /* fall through */ }
  }
  if (photoUrls.length === 0) {
    const photos = formData.getAll('photos') as File[]
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    photoUrls = await uploadPhotoFiles(supabase as any, user.id, photos)
    uploadedHere.push(...photoUrls)
  }

  // Assemble the row. No review status, reviewer, applied flag, prior snapshot
  // or duplicate link here for an admin filing: gm_file_movement derives and
  // writes every one of them (it refuses a row that carries one).
  const row: Record<string, unknown> = {
    ...parsed.payload,
    photo_urls: photoUrls,
  }

  // Advisory training-eligibility snapshot (spec: training-assignment-gate).
  // Never blocks — any failure files the AO without a snapshot. Covers every
  // caller (form, tracker Returned, importer, request-materialization cron)
  // because this is the single entry point. Bulk callers pass opts.trainingWarnings
  // so the loop pays one batch lookup instead of one query per row.
  // Runs for duplicate-flagged rows too — the snapshot is an audit fact either way.
  if (movementType === 'assignment_order') {
    try {
      const w = opts.trainingWarnings
        ? opts.trainingWarnings.get(guardId)
        : await (async () => {
            const { getAssignmentTrainingWarnings } = await import('@/lib/training/retro-admin')
            return (await getAssignmentTrainingWarnings([guardId])).get(guardId)
          })()
      if (w) {
        row.training_warning = {
          reason: w.reason,
          curriculum_id: w.curriculumId,
          curriculum_name: w.curriculumName,
          worst_due_at: w.worstDueAt,
          grace_ends_at: w.graceEndsAt,
          past_grace: w.severity === 'past_grace',
          mode: w.mode,
          checked_at: new Date().toISOString(),
        }
      }
    } catch (e) {
      console.error('[movements] training-eligibility check failed for guard (filing continues)', { guardId, error: e })
    }
  }

  // An admin filer applies the matching employees.status immediately (whichever
  // portal filed it) — through the atomic RPC, for every type that carries a
  // status. A real supervisor's submission defers: the status flips when an
  // admin acknowledges it in the queue (transitionMovement). request_back_to_duty
  // has no status of its own (statusForMovement is null), so an admin's RBTD
  // also takes the plain insert below.
  if (viaRpc) {
    // ONE call, NO retry: the RPC takes the guard's row lock, compares the status
    // read above, checks for a duplicate under that lock (parks it in
    // needs_review, applying nothing), INSERTs, and flips employees.status.
    // Anything but `committed` means the filing was rejected, or its outcome
    // cannot be proven; either way there are no post-commit effects below. A
    // conflict was decided under the lock and nothing was written; the user
    // re-files after re-checking the guard. A retry after an unknown outcome
    // could file twice.
    const rpcClient = supabase as unknown as FileMovementRpcClient
    const outcome = opts.reliefCoverage
      ? await fileMovementViaRpc(rpcClient, { row, expectedStatus, dupNotes: DUP_AUTOFLAG_NOTES, coverage: opts.reliefCoverage, licenceOverrideReason })
      : await fileMovementViaRpc(rpcClient, { row, expectedStatus, dupNotes: DUP_AUTOFLAG_NOTES, requireNoStore: opts.requireNoStore, licenceOverrideReason, requireNoTrackerReport: opts.requireNoTrackerReport })
    // A live earlier filing already holds this relief (M2): nothing was written here, so no audit event, notice or revalidation
    // (the earlier attempt owns them). Only a coverage filing can get this reply.
    if (outcome.kind === 'already_recorded') {
      return { ok: true, id: outcome.id, isDuplicate: false, coverageId: outcome.coverageId, alreadyRecorded: true }
    }
    if (outcome.kind !== 'committed') {
      // Constant message; ids / enums only (h14): the database's own text never leaves the mapper.
      console.error('[movements] admin movement filing not committed', {
        kind: outcome.kind,
        code: outcome.kind === 'conflict' || outcome.kind === 'store_set' || outcome.kind === 'report_exists' ? undefined : (outcome.code ?? undefined),
        guardId,
      })
      if (outcome.kind === 'licence_blocked') {
        // The database refused under the guard's lock (the pre-check above read an older state, or the caller is not an editor).
        return { ok: false, error: outcome.message, licenceBlocked: { state: outcome.state, date: outcome.licenceDate, canOverride: outcome.canOverride } }
      }
      return outcome.kind === 'unknown'
        ? { ok: false, error: outcome.message, outcomeUnknown: true }
        : outcome.kind === 'conflict' || outcome.kind === 'store_set' || outcome.kind === 'report_exists'
          ? { ok: false, error: outcome.message, guardChanged: true }
          : { ok: false, error: outcome.message }
    }
    movementId = outcome.id
    isDup = outcome.duplicateOf !== null
    coverageId = outcome.coverageId
  } else {
    // A supervisor's filing, or an admin's request_back_to_duty: ONE call to gm_submit_movement. The database takes the guard's row lock and DERIVES submitted_by,
    // review_status (pending, or needs_review for a duplicate or an enforced licence hold), duplicate_of, applied_to_status and the RBTD violation count / discipline flag;
    // the row carries none of them (a caller duplicate_of is refused). The checks above stay as the friendly first line. ONE call, NO retry (an unknown outcome may have saved).
    // Licence (plan 2026-11-17-licence-duty-block, design 3b): a supervisor's posting is never refused. In `enforce` a person whose licence is expired / missing is HELD for review
    // by the database (the admin's commit asks for the reason); in `report` it files as usual with the warning decided here. A failed pre-check files as usual: the commit checks again.
    if (!isAdminFiler) {
      const supTarget = statusForMovement(movementType)
      if (supTarget !== null) {
        const supStore = movementType === 'on_duty_borrowed' ? String(parsed.payload.borrowed_to_detachment_id ?? '') : ''
        const supPre = await precheckLicencePosting(supabase as never, guardId, {
          status: supTarget,
          ...(supStore ? { detachment_id: supStore } : {}),
        })
        if (!supPre.ok) {
          console.error('[movements] licence pre-check failed on a supervisor filing, filed for the usual review', { kind: 'licence_check', guardId })
        } else if (supPre.check.blocked && !supPre.check.enforced) {
          licenceWarning = { state: supPre.check.state as LicenceBlockedState, date: supPre.check.date }
        }
      }
    }

    const submitted = await submitMovementViaRpc(supabase as unknown as SubmitMovementRpcClient, { row })
    // Nothing was saved (a refusal, a busy guard, the one-open-RBTD index): the files uploaded for this filing are unreferenced, take them back. An unknown outcome (a lost reply) may
    // have committed the row that names them, so those stay.
    if (submitted.kind !== 'committed' && submitted.kind !== 'unknown') await discardUploadedObjects(uploadedHere)
    if (submitted.kind === 'one_open_rbtd') return openRbtdRefusal(supabase, guardId, isAdminFiler)
    if (submitted.kind !== 'committed') {
      // Constant message; ids / enums only (h14): the database's own text never leaves the mapper.
      console.error('[movements] movement submission not committed', { kind: submitted.kind, code: submitted.code ?? undefined, guardId })
      return submitted.kind === 'unknown'
        ? { ok: false, error: submitted.message, outcomeUnknown: true }
        : { ok: false, error: submitted.message }
    }
    movementId = submitted.id
    isDup = submitted.duplicateOf !== null
    if (submitted.licenceHold) licenceHeld = submitted.licenceHold
    rbtdDiscipline = { count: submitted.rbtdViolationCount, flag: submitted.rbtdIsDisciplineCase }
  }

  // RBTD lifecycle (F6/R3/R6): filing an Assignment Order for a guard with an
  // open approved_back_to_duty RBTD advances that RBTD to back_to_duty and links
  // it to this AO. Routed through transitionMovement so the audit + revalidate
  // fan-out fire (no inlined review_status side-effects in submit). Runs AFTER
  // the filing committed, so the guard is already On Duty when the RBTD closes.
  // A duplicate was parked unapplied, so it advances nothing.
  if (viaRpc && !isDup && movementType === 'assignment_order') {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: openRbtd } = await (supabase as any)
      .from('guard_movement_reports')
      .select('id')
      .eq('guard_id', guardId)
      .eq('movement_type', 'request_back_to_duty')
      .eq('review_status', 'approved_back_to_duty')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (openRbtd?.id) {
      const adv = await transitionMovement({
        movementId: openRbtd.id,
        fromStatus: 'approved_back_to_duty',
        toStatus: 'back_to_duty',
        actorId: user.id,
        actorRole: 'admin',
        resultingMovementId: movementId,
        revalidate: opts.revalidate,
      })
      if (!adv.ok) {
        console.error('[rbtd] AO filed but RBTD advance failed', { rbtdId: openRbtd.id, error: adv.error })
      }
    }
  }

  // App-level audit log (separate from the DB column-diff trigger on
  // guard_movement_reports — that one captures every UPDATE automatically;
  // this captures app-level intent + audience).
  void logAuditEvent({
    action:       AUDIT_ACTIONS.movement.create,
    resourceType: 'guard_movement_report',
    resourceId:   movementId,
    metadata: {
      movement_type: movementType,
      guard_id:      guardId,
      detachment_id: detachmentId,
      is_duplicate:  isDup,
      audience:      opts.audience,
    },
  }).catch(() => {})

  // Discipline-case notification: fire when the server-computed
  // rbtd_is_discipline_case is true (violation count > 0 OR prior AWOL on
  // record). This supersedes the old rbtd_violation free-text proxy from
  // Phase 7 — the flag is now authoritative: the database's own value when the
  // row went through gm_submit_movement, else the one parseMovementPayload set.
  // Fire-and-forget: a slow/erroring fan-out must never block the submit.
  if (
    movementType === 'request_back_to_duty' &&
    (rbtdDiscipline ? rbtdDiscipline.flag === true : parsed.payload.rbtd_is_discipline_case === true)
  ) {
    void fireMovementNotification('movement_discipline_case_filed', {
      movementId,
      guardId,
      detachmentId:   detachmentId || null,
      movementType,
      actorUserId:    user.id,
      violationCount: Number((rbtdDiscipline ? rbtdDiscipline.count : parsed.payload.rbtd_violation_count) ?? 0),
    })
  }

  // A committed licence override (a Deployment editor's reason on an enforced block): the app-level intent event. The database already
  // recorded the movement's display columns, the transition-audit row and the override event; the reason text itself is never logged here.
  if (licenceOverrideUsed && !isDup) {
    void logAuditEvent({
      action:       AUDIT_ACTIONS.movement.licence_override,
      resourceType: 'guard_movement_report',
      resourceId:   movementId,
      metadata:     { movement_type: movementType, guard_id: guardId },
    }).catch(() => {})
  }

  if (opts.revalidate !== false) {
    revalidatePath('/dashboard/admin/deployment/guard-movement')
    revalidatePath('/dashboard/supervisors-portal/roster')
  }
  return {
    ok: true,
    id: movementId,
    isDuplicate: isDup,
    ...(coverageId !== undefined ? { coverageId } : {}),
    ...(licenceWarning ? { licenceWarning } : {}),
    ...(licenceHeld ? { licenceHeld } : {}),
  }
}
