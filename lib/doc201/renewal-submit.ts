// lib/doc201/renewal-submit.ts
//
// Shared submit/withdraw core for doc201 renewal submissions — the
// role-agnostic ~95 lines that were previously inlined in the supervisors-
// portal actions, extracted so the guard self-service surface reuses ONE
// implementation of the invariants (path/MIME/date validation, LESC
// resolution, one-pending enforcement, marker+stub stamping, rollback
// pairing). Each surface keeps a thin 'use server' action that does ONLY its
// own authorization (detachment scope vs "this is my own row") and its own
// notifications/revalidates, then delegates here.
//
// Server-only on purpose (NOT 'use server'): these functions take the
// service-role admin client as a parameter — a normal export from a
// 'use server' file becomes a remotely-invokable action with an
// attacker-fillable admin-client slot. Same rationale as renewal-server.ts.
import 'server-only'

import { logAuditEvent } from '@/lib/audit-log'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { todayPHT, addDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import { promiseDateMessage, promiseDateProblem, type HardCopyChoice } from './promise-dates'
import { isPathUnderScope } from '@/lib/storage/path-scope'
import { isDefiniteRefusal } from '@/lib/supabase/idempotency'
import { DOC201_DOC_KEYS, DOC201_LESC_KEY, type Doc201GridKey } from './expiry'
import { RENEWAL_CHANGED_WHILE_SAVING, RENEWAL_MAX_YEARS_OUT } from './renewal'
import { clearMarkerAndStub, recoverPendingMarker, stampPendingMarker } from './renewal-server'
import {
  ADDRESS_CHANGED_AT_UPLOAD, ADDRESS_CONFIRM, ADDRESS_NONE_ON_FILE, ADDRESS_SAME_AS_ON_FILE, hasAnyAddressText, isAddressDoc, normalizeAddress, sameAddress, validateProposedAddress,
  type HomeAddress, type RenewalAddressInfo, type RenewalSubmitAddress,
} from './renewal-address'
import { addressSnapshot, NOT_IN_DETACHMENT_SCOPE, readScopedGateRow } from './renewal-address-server'

// Withdraw-core errors that mean "the list on screen is stale": the submission is already gone or
// already decided, so nothing was written but the client's rows are wrong until a repaint. They
// travel with `stale: true` (the clients repaint once on the flag, never on the message text).
const RENEWAL_NOT_FOUND = 'Submission not found.'
const RENEWAL_NOT_PENDING = 'Only pending submissions can be withdrawn.'
const RENEWAL_ALREADY_DECIDED = 'This submission was already decided.'
// The scan path is another submission's: the guard must pick the file again (a fresh upload gets a fresh path).
const SCAN_IN_USE = 'That file is already attached to another submission — choose the file again.'
const SAVE_FAILED = 'Could not save the submission. Please try again.'
// A scan older than 24h is refused (see the freshness check in performRenewalSubmit). The guard uploads again.
const SCAN_TOO_OLD = 'This scan was uploaded too long ago — please upload it again.'
const RENEWAL_MAX_FILE_BYTES = 10 * 1024 * 1024
const RENEWAL_ALLOWED_MIME = new Set([
  'application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif',
])

export type RenewalSubmitInput = {
  employeeId: string
  docKey: Doc201GridKey
  proposedExpiry: string // YYYY-MM-DD
  /** Date printed on the document as its issue/transaction date, when the
   *  document shows one instead of an expiry. NULL is normal and expected —
   *  police and NBI clearances print "VALID UNTIL" and nothing else. */
  issueDate: string | null
  documentNumber: string | null
  filePath: string       // already uploaded by the browser under renewals/
  fileName: string
  fileSize: number
  mimeType: string
  /**
   * What the submitter promised about the paper copy (plan R9-1: the promise columns go IN the submission INSERT; it is materialised
   * into the ledger once at confirmation). Absent / 'none' = no promise. Only the wrapper's `promiserFor` decides WHO promises.
   */
  hardCopy?: HardCopyChoice
  /** The address answer; REQUIRED for an address document (NBI / barangay / police clearance, LESP licence), ignored for any other. */
  address?: RenewalSubmitAddress | null
}

/** Who is making a submission's promise (server-derived by the wrapper, never from the client). */
export type SubmissionPromiser =
  | { role: 'guard'; employeeId: string }
  | { role: 'supervisor'; userId: string }

const COLLECTED_NEEDS_SUPERVISOR = "Only an assigned or covering supervisor of this guard's detachment can mark the original as collected."
const BAD_HARD_COPY = 'Unknown hard-copy choice.'

/** The employee columns performRenewalSubmit reads in ONE row: the gate fields, plus the address on file for an address document only (see the authorize step). */
const EMPLOYEE_GATE_SELECT = 'id, full_name, detachment_id, status'
const EMPLOYEE_GATE_ADDRESS_SELECT = `${EMPLOYEE_GATE_SELECT}, street, barangay, city, province`

export type SubmitEmployee = { id: string; full_name: string; detachment_id: string | null; status: string }

export type RenewalSubmitResult =
  | { ok: true; submissionId: string; employee: SubmitEmployee }
  /**
   * `submissionMayExist`: a submission row may point at the client's uploaded scan, so the client must
   * NOT delete it. That is the case when the insert errored without a verdict (a lost or timed-out
   * response: even a successful rollback delete cannot rule out a late commit), when the marker stamp
   * failed and the checked rollback delete failed too, or when the scan path is already another
   * submission's (`scanInUse`, which also tells the client not to claim a renewal was submitted), or is too
   * old to submit (same flags: a concurrent submit of the same path may have committed).
   * Every other `{ error }` precedes the insert, is a definite database refusal (nothing committed),
   * or follows a verified rollback.
   */
  | { error: string; submissionMayExist?: true; scanInUse?: true; code?: 'address_changed'; freshAddress?: RenewalAddressInfo }

/**
 * Validate + write one renewal submission. `authorize` runs AFTER the
 * employee row is loaded and the inactive-status check has passed, and
 * decides whether THIS caller may submit for THIS employee. The core never
 * notifies or revalidates — surface wrappers own that.
 */
export async function performRenewalSubmit(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  input: RenewalSubmitInput,
  opts: {
    submittedBy: string
    /** May be async: a surface re-reads the caller's scope on every call, and it runs again after a filing refusal before any address leaves. */
    authorize: (emp: SubmitEmployee) => { ok: true } | { error: string } | Promise<{ ok: true } | { error: string }>
    /** A supervisor caller: the guard's row (and address) is read TOGETHER with this user's scope over its detachment in ONE statement
     *  (doc201_employee_gate_for_user), on the first read and the refusal re-read, so no address leaves for a guard they were not scoped to when it was read. */
    supervisorUserId?: string
    /** Who promises for a hard-copy choice on this submission; absent = the wrapper does not take promises. */
    promiserFor?: (kind: 'guard_will_pass' | 'collected', emp: SubmitEmployee) => SubmissionPromiser | { error: string }
  },
): Promise<RenewalSubmitResult> {
  // ---- input validation (order preserved from the original action) ----
  const validKeys: readonly string[] = [...DOC201_DOC_KEYS, DOC201_LESC_KEY]
  if (!validKeys.includes(input.docKey)) return { error: 'Unknown document type.' }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.proposedExpiry)) return { error: 'Invalid expiry date.' }
  if (input.proposedExpiry <= todayPHT()) return { error: 'The new expiry date must be in the future.' }
  if (input.proposedExpiry > addDaysPHT(todayPHT(), RENEWAL_MAX_YEARS_OUT * 365)) {
    return { error: `That expiry date is more than ${RENEWAL_MAX_YEARS_OUT} years away — check the year.` }
  }
  if (input.issueDate !== null) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.issueDate)) return { error: 'Invalid issue date.' }
    // No office prints a future issue date, and an issue date after the
    // expiry it supposedly produced is self-contradictory. Both are cheap to
    // check and impossible to fix later without the paper in hand.
    if (input.issueDate > todayPHT()) return { error: 'The issue date cannot be in the future.' }
    if (input.issueDate >= input.proposedExpiry) {
      return { error: 'The issue date must come before the expiry date.' }
    }
  }
  // Scoped to this employee's AND this document type's folder under `renewals/` (exactly the key
  // RenewalSubmitDialog builds: renewals/<guardId>/<docKey>/<uuid>-<name>), not
  // `isEmployeeDocumentPath`: this flow only ever writes there, and a submission must not be able
  // to point at a record file the guard is not allowed to replace or at another document's scan.
  if (!isPathUnderScope(input.filePath, `renewals/${input.employeeId}/${input.docKey}`)) return { error: 'Invalid file location.' }
  if (input.fileSize > RENEWAL_MAX_FILE_BYTES) return { error: 'File is larger than 10 MB.' }
  if (!RENEWAL_ALLOWED_MIME.has(input.mimeType)) return { error: 'Only PDF or image files are accepted.' }

  // ---- employee + inactive check, then caller-supplied authorization ----
  // ONE row read carries the gate fields AND the address on file, and the caller is authorized on THAT row (no second read can hand a former
  // supervisor an address saved after a transfer). `emp` keeps only the four gate fields; the address stays in empRow.
  const employeeSelect = isAddressDoc(input.docKey) ? EMPLOYEE_GATE_ADDRESS_SELECT : EMPLOYEE_GATE_SELECT
  let empRow: (SubmitEmployee & Partial<HomeAddress>) | null
  let inScope = true
  if (opts.supervisorUserId) {
    const g = await readScopedGateRow(admin, input.employeeId, opts.supervisorUserId, isAddressDoc(input.docKey))
    if (!g.read) return { error: SAVE_FAILED }
    empRow = g.row
    inScope = g.row?.in_scope === true
  } else {
    // pii-read: service-role — the surface's own authorize() runs on this very row (below) before any address leaves; not the pii-lookup helper, which cannot return the gate columns.
    empRow = (await admin.from('employees').select(employeeSelect).eq('id', input.employeeId).maybeSingle()).data
  }
  if (!empRow) return { error: 'Guard not found.' }
  const emp: SubmitEmployee = { id: empRow.id, full_name: empRow.full_name, detachment_id: empRow.detachment_id, status: empRow.status }
  // Scope first: an out-of-scope supervisor learns nothing about the guard, not even that they are inactive.
  if (!inScope) return { error: NOT_IN_DETACHMENT_SCOPE }
  if ((EMPLOYEE_INACTIVE_STATUSES as readonly string[]).includes(emp.status)) return { error: 'This guard is no longer active.' }
  const authz = await opts.authorize(emp as SubmitEmployee)
  if ('error' in authz) return { error: authz.error }

  // ---- the address answer (address documents only), validated BEFORE anything is written ----
  // The uploader attests to the address THEY SAW: the server recomputes the snapshot of what is on file now and refuses a mismatch with the fresh
  // address (the dialog asks again). The stored hash is the server's value, never the client's.
  let addressPayload: Record<string, string | null> | null = null
  let addressCheck: 'same' | 'different' | null = null
  if (isAddressDoc(input.docKey)) {
    const a = input.address
    if (!a || (a.check !== 'same' && a.check !== 'different') || typeof a.seenSnapshot !== 'string') return { error: ADDRESS_CONFIRM }
    const onFile = normalizeAddress(empRow)
    const snapshot = addressSnapshot(input.employeeId, onFile)
    if (snapshot !== a.seenSnapshot) {
      return { error: ADDRESS_CHANGED_AT_UPLOAD, code: 'address_changed', freshAddress: { address: hasAnyAddressText(onFile) ? onFile : null, snapshot } }
    }
    let proposed = null as { street: string | null; barangay: string | null; city: string | null; province: string | null } | null
    if (a.check === 'same') {
      if (!hasAnyAddressText(onFile)) return { error: ADDRESS_NONE_ON_FILE }
    } else {
      const v = validateProposedAddress(a.proposed)
      if ('error' in v) return { error: v.error }
      // A "different" answer that equals the address on file decides nothing (the approver would get a proposal with nothing to apply).
      if (sameAddress(v.value, onFile)) return { error: ADDRESS_SAME_AS_ON_FILE }
      proposed = v.value
    }
    addressCheck = a.check
    addressPayload = {
      address_check: a.check,
      proposed_street: proposed?.street ?? null, proposed_barangay: proposed?.barangay ?? null,
      proposed_city: proposed?.city ?? null, proposed_province: proposed?.province ?? null,
      address_on_file_hash: snapshot,
      // What the server read: the filing transaction re-checks it against the employee row (an HR change after this read refuses the filing).
      expected_street: onFile.street, expected_barangay: onFile.barangay, expected_city: onFile.city, expected_province: onFile.province,
      // ... and the gate it authorized on (detachment, status): a transfer or dismissal before the lock refuses the filing the same way.
      expected_detachment_id: emp.detachment_id, expected_status: emp.status,
      // A supervisor caller: the filing transaction re-checks their scope (an unassignment after the gate read refuses it); null = no scope check.
      scope_user_id: opts.supervisorUserId ?? null,
    }
  }

  // ---- the hard-copy promise, validated BEFORE anything is written ----
  // The window is judged against the PHT day of the instant stamped as made_at, so the row's CHECK (promised_by - made_at day in 0..30)
  // can never be what refuses it at a PHT midnight.
  let promise: Record<string, unknown> | null = null
  let promiseMeta: { kind: string; promisedBy: string; role: string } | null = null
  const choice = input.hardCopy
  if (choice && choice.kind !== 'none') {
    if (choice.kind !== 'guard_will_pass' && choice.kind !== 'collected') return { error: BAD_HARD_COPY }
    const madeAt = new Date()
    const problem = promiseDateProblem(choice.promisedBy, phtDateOf(madeAt.toISOString()))
    if (problem) return { error: promiseDateMessage(problem) }
    const who = opts.promiserFor?.(choice.kind, emp as SubmitEmployee)
    if (!who) return { error: BAD_HARD_COPY }
    if ('error' in who) return { error: who.error }
    if (who.role === 'guard' && who.employeeId !== input.employeeId) return { error: 'A guard can only set a due date for their own documents.' }
    if (choice.kind === 'collected') {
      if (who.role !== 'supervisor') return { error: COLLECTED_NEEDS_SUPERVISOR }
      // The same rule as the writers' doc201_hard_copy_check_promise: assigned, or covering today (PHT) -- one SQL helper.
      const { data: ok, error: okErr } = await admin.rpc('doc201_hard_copy_supervisor_ok', {
        p_user_id: who.userId, p_detachment_id: emp.detachment_id, p_today: phtDateOf(madeAt.toISOString()),
      })
      if (okErr) return { error: SAVE_FAILED }
      if (ok !== true) return { error: COLLECTED_NEEDS_SUPERVISOR }
    }
    promise = {
      hard_copy_promise_id: crypto.randomUUID(),   // minted server-side, never taken from the client
      hard_copy_promised_by: choice.promisedBy,
      hard_copy_promise_made_at: madeAt.toISOString(),
      hard_copy_promise_kind: choice.kind === 'collected' ? 'collected' : 'will_submit',
      hard_copy_collected_on: choice.kind === 'collected' ? phtDateOf(madeAt.toISOString()) : null,
      hard_copy_promiser_role: who.role,
      hard_copy_promiser_employee_id: who.role === 'guard' ? who.employeeId : null,
      hard_copy_promiser_user_id: who.role === 'supervisor' ? who.userId : null,
      hard_copy_promise_recorded_by: opts.submittedBy,
    }
    promiseMeta = { kind: choice.kind, promisedBy: choice.promisedBy, role: who.role }
  }

  // ---- resolve document type (lesc → security_license) ----
  const typeKey = input.docKey === DOC201_LESC_KEY ? 'security_license' : input.docKey
  const { data: docType } = await admin
    .from('document_types').select('id').eq('key', typeKey).maybeSingle()
  if (!docType) return { error: 'Document type not configured.' }

  // ---- current record (old_expiry snapshot; stub for missing/LESC) ----
  const { data: rec } = await admin
    .from('employee_document_records')
    .select('id, expiry_date, pending_renewal_id')
    .eq('employee_id', input.employeeId).eq('document_type_id', docType.id).maybeSingle()
  if (rec?.pending_renewal_id) return { error: 'A renewal for this document is already awaiting review.' }

  // For LESC the old expiry lives on the employee row, not the (stub) record.
  let oldExpiry: string | null = rec?.expiry_date ?? null
  if (input.docKey === DOC201_LESC_KEY) {
    const { data: lic } = await admin
      .from('employees').select('license_expiry_date').eq('id', input.employeeId).maybeSingle()
    oldExpiry = lic?.license_expiry_date ?? null
  }

  // ---- the scan must not already belong to another submission (any status) ----
  // Two rows must never share one scan path: the nightly sweeper deletes a scan once nothing live
  // references it, and the client never deletes its scan after the server answered. Nothing is written
  // here. The scan is another row's, so the flag tells the client the scan is in use and no renewal of ours was written; the same goes
  // for a lookup that fails: the path cannot be proven free.
  // uq_drs_file_path backs this check against a racing submit (see the 23505 branch below).
  {
    const { data: taken, error: takenErr } = await admin
      .from('doc201_renewal_submissions').select('id').eq('file_path', input.filePath).limit(1).maybeSingle()
    if (takenErr) return { error: SAVE_FAILED, submissionMayExist: true }
    if (taken) return { error: SCAN_IN_USE, submissionMayExist: true, scanInUse: true }
  }

  // ---- the scan must be YOUNGER than 24h (database clock) ----
  // INVARIANT: /api/cron/renewal-scan-sweep deletes only scans OLDER than 48h that nothing references, and a
  // submission is accepted only for a scan younger than 24h. The two sets are disjoint and a scan's age only
  // grows, so a delayed submit can never reference a scan the sweeper has already selected, and no claim
  // protocol is needed. Every path here is under renewals/ (isPathUnderScope above), which the RPC requires.
  // Nothing is written yet, but the refusal carries the SAME keep-scan flags as SCAN_IN_USE (submissionMayExist +
  // scanInUse; the dialog shows the message verbatim, repaints, and does NOT delete): a concurrent submit of this
  // same path may have passed the 24h check a moment earlier and committed a row pointing at the scan, and a plain
  // error would make this caller's dialog delete it. A stale scan nothing references is left to the 48h sweeper.
  // An RPC error or anything but a literal true is unproven too, so fail closed and keep the scan likewise.
  {
    let fresh: unknown = null
    let freshErr: unknown = true
    try {
      const res = await admin.rpc('renewal_scan_is_fresh', { p_name: input.filePath })
      fresh = res?.data
      freshErr = res?.error
    } catch { /* freshErr stays set: fail closed below */ }
    if (freshErr) return { error: SAVE_FAILED, submissionMayExist: true }
    if (fresh === false) return { error: SCAN_TOO_OLD, submissionMayExist: true, scanInUse: true }
    if (fresh !== true) return { error: SAVE_FAILED, submissionMayExist: true }
  }

  // ---- create submission (partial unique index enforces one-pending) ----
  // The id is generated HERE, before the insert, so a failed insert can be rolled back by the one key
  // only this call knows. (file_path is unique now — uq_drs_file_path — but the row that owns a path
  // may be ANOTHER caller's committed one, so a delete keyed on it could remove their row.)
  const submissionId = crypto.randomUUID()
  // Address documents go through ONE RPC (the submission and its address row in one transaction; a 23505 keeps its SQLSTATE for the branch below);
  // every other document keeps the plain insert.
  const row = {
      id: submissionId,
      employee_id: input.employeeId,
      document_type_id: docType.id,
      detachment_id: emp.detachment_id,
      old_expiry: oldExpiry,
      proposed_expiry: input.proposedExpiry,
      issue_date: input.issueDate,
      document_number: input.documentNumber,
      file_path: input.filePath,
      file_name: input.fileName,
      file_size: input.fileSize,
      mime_type: input.mimeType,
      submitted_by: opts.submittedBy,
      ...(promise ?? {}),
  }
  let sub: { id: string } | null, subErr: { code?: string; message?: string } | null, subStatus: number | undefined
  if (addressPayload) {
    const r = await admin.rpc('doc201_file_renewal_with_address', { p_submission: row, p_address: addressPayload })
    subErr = r.error ?? null
    subStatus = r.status
    sub = !r.error && r.data?.status === 'ok' && typeof r.data.submission_id === 'string' ? { id: r.data.submission_id } : null
  } else {
    const r = await admin.from('doc201_renewal_submissions').insert(row).select('id').single()
    sub = r.data ?? null; subErr = r.error ?? null; subStatus = r.status
  }
  if (subErr || !sub) {
    // The filing transaction refused: the address on file (doc201_address_changed) or the guard's detachment / status (doc201_filing_gate_changed)
    // moved since this call read them, and nothing of ours was written. Constant code + message match only, on a real response.
    // A concurrent submit of the SAME scan path may commit at any moment (no lookup here can prove the path stays free), so every answer below keeps
    // the scan, exactly as SCAN_TOO_OLD does; an unreferenced scan is left to the 48h sweeper.
    // ONE row read (gate fields + address): the inactive check and the caller's authorize run again on that row (authorize re-reads the caller's scope
    // itself), and no address leaves unless both pass (a supervisor the guard was transferred away from, or unassigned, gets a plain error, never the new address).
    if (subErr?.code === 'P0001' && (subErr.message === 'doc201_address_changed' || subErr.message === 'doc201_filing_gate_changed') && isDefiniteRefusal(subErr, subStatus)) {
      const keep = { submissionMayExist: true, scanInUse: true } as const
      let row: (SubmitEmployee & HomeAddress) | null = null
      let rowInScope = true
      try {
        if (opts.supervisorUserId) {
          const g = await readScopedGateRow(admin, input.employeeId, opts.supervisorUserId, true)
          row = g.read ? g.row as (SubmitEmployee & HomeAddress) | null : null
          rowInScope = g.read && g.row?.in_scope === true
        } else {
          // pii-read: service-role — the inactive check and opts.authorize re-run on this very row before its address is returned.
          const r = await admin.from('employees').select(employeeSelect).eq('id', input.employeeId).maybeSingle()
          row = r.error ? null : r.data ?? null
        }
      } catch { console.error('[doc201] submit gate re-read failed') }
      if (!row) return { error: SAVE_FAILED, ...keep }
      if (!rowInScope) return { error: NOT_IN_DETACHMENT_SCOPE, ...keep }
      if ((EMPLOYEE_INACTIVE_STATUSES as readonly string[]).includes(row.status)) return { error: 'This guard is no longer active.', ...keep }
      const again = await opts.authorize({ id: row.id, full_name: row.full_name, detachment_id: row.detachment_id, status: row.status })
      if ('error' in again) return { error: again.error, ...keep }
      const fresh = normalizeAddress(row)
      return { error: ADDRESS_CHANGED_AT_UPLOAD, code: 'address_changed', freshAddress: { address: hasAnyAddressText(fresh) ? fresh : null, snapshot: addressSnapshot(input.employeeId, fresh) }, ...keep }
    }
    // 23505: a unique index refused the insert, so nothing of ours committed and there is no rollback.
    // Two indexes can refuse it (uq_drs_pending, uq_drs_file_path) and when a racing submit violates BOTH
    // Postgres reports only one, so the index name cannot decide whether the scan is someone else's.
    // Ask who owns the path. Owned (or unknown) → the client must KEEP the scan.
    if (subErr?.code === '23505') {
      const { data: owner, error: ownerErr } = await admin
        .from('doc201_renewal_submissions').select('id').eq('file_path', input.filePath).limit(1).maybeSingle()
      if (ownerErr) return { error: SAVE_FAILED, submissionMayExist: true }
      if (owner) return { error: SCAN_IN_USE, submissionMayExist: true, scanInUse: true }
      return { error: 'A renewal for this document is already awaiting review.' }
    }
    // A database refusal (a check or foreign-key violation, a denied statement) carries an error code and
    // nothing committed: PostgREST ran the statement in one transaction. No rollback is needed, and the
    // scan stays for the sweeper like every other answer.
    if (isDefiniteRefusal(subErr, subStatus)) return { error: SAVE_FAILED }
    // Anything else (a lost or timed-out response, supabase-js status 0, a gateway timeout, a dropped
    // connection) may follow a COMMITTED insert whose row points at the client's scan, and a timed-out
    // INSERT can even commit AFTER a delete issued now. Delete the row by the id this call generated
    // (removes exactly that row if it exists), but ALWAYS flag the result so the client keeps the scan:
    // an orphan scan is harmless, a deleted backing scan is not.
    // The delete only removes the row in the state its own insert created (pending, rev 1: the database sets rev 1 on every insert and bumps it
    // on every update): a late undo must never remove a row a reject, reopen, edit or merge has moved on (R4b). A real zero-row miss (no error)
    // is told apart from an error: either the insert never committed, or a surviving row may be pending WITHOUT its marker, so the locked
    // idempotent stamp runs once to repair it. It only repairs: not_found keeps SAVE_FAILED, any other answer is the neutral "changed" sentence.
    let missed = false
    try {
      const { data: gone, error: goneErr } = await admin.from('doc201_renewal_submissions').delete()
        .eq('id', submissionId).eq('status', 'pending').eq('rev', 1).select('id')
      missed = !goneErr && (gone?.length ?? 0) === 0
    } catch { /* the flag below covers it either way */ }
    if (missed) {
      const outcome = await recoverPendingMarker(admin, { submissionId, actorUserId: opts.submittedBy })
      if (outcome !== 'not_found') return { error: RENEWAL_CHANGED_WHILE_SAVING, submissionMayExist: true }
    }
    return { error: SAVE_FAILED, submissionMayExist: true }
  }

  // ---- stamp the marker (upsert stub when no record exists) ----
  const markerRes = await stampPendingMarker(admin, {
    submissionId: sub.id, actorUserId: opts.submittedBy,
  })
  if ('error' in markerRes) {
    // roll the submission back — the queue and the marker must never disagree. Only while it is still pending: the import
    // may have confirmed it since (#2664), and a confirmed submission is never deleted by a failed stamp.
    // …but a rollback that itself fails (error or throw) leaves the row, and its pointer at the
    // client's scan, behind. Say so: the caller must keep the scan.
    let rolledBack = false
    let missed = false
    try {
      // Only the revision this call's own insert created (rev 1): a reject, reopen, promise edit or merge since then bumps rev and the undo misses.
      const { data: delRows, error: delErr } = await admin.from('doc201_renewal_submissions').delete().eq('id', sub.id).eq('status', 'pending').eq('rev', 1).select('id')
      // zero rows deleted (the import confirmed it, or a later change moved it on) is NOT a rollback: the row survives
      rolledBack = !delErr && (delRows?.length ?? 0) > 0
      missed = !delErr && !rolledBack
    } catch { rolledBack = false }
    if (rolledBack) return { error: markerRes.error }
    // A surviving row may be pending WITHOUT its marker (the stamp failed): repair it once; never after an error (the row may still be ours to delete).
    if (missed) await recoverPendingMarker(admin, { submissionId: sub.id, actorUserId: opts.submittedBy })
    return { error: missed ? RENEWAL_CHANGED_WHILE_SAVING : markerRes.error, submissionMayExist: true }
  }

  await logAuditEvent({
    action: 'doc201_renewal.submit', resourceType: 'doc201_renewal_submissions', resourceId: sub.id,
    metadata: { employeeId: input.employeeId, docKey: input.docKey, proposedExpiry: input.proposedExpiry, ...(addressCheck ? { addressCheck } : {}) },
  }).catch(() => {})
  if (promise && promiseMeta) {
    await logAuditEvent({
      action: promiseMeta.kind === 'collected' ? 'doc201.hard_copy.collected' : 'doc201.hard_copy.promised',
      resourceType: 'doc201_renewal_submissions', resourceId: sub.id,
      metadata: { employee_id: input.employeeId, doc_key: input.docKey, lane: 'pending', promise_id: promise.hard_copy_promise_id as string,
        promised_by: promiseMeta.promisedBy, promiser_role: promiseMeta.role },
    }).catch(() => {})
  }
  return { ok: true, submissionId: sub.id, employee: emp as SubmitEmployee }
}

export type WithdrawnSubmission = {
  id: string
  employee_id: string
  document_type_id: string
  detachment_id: string | null
  submitted_by: string
  file_path: string
  /** For the wrapper's "was it self-submitted?" check. */
  employees: { user_id: string | null; linked_user_ids: string[] | null } | null
  document_types: { label: string } | null
}

export type RenewalWithdrawResult =
  | { ok: true; sub: WithdrawnSubmission }
  /** `stale`: nothing was written because the submission is gone or already decided; the list
   *  on screen is wrong until the client repaints. Authorisation errors never carry it. */
  | { error: string; stale?: true }

/** Withdraw one pending submission. `authorize` runs after the row is loaded.
 *  `opts.reason` (optional — supervisor/admin withdrawals of a guard's own
 *  submission require one at the wrapper layer) lands in the audit event. */
export async function performRenewalWithdraw(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  submissionId: string,
  authorize: (sub: WithdrawnSubmission) => { ok: true } | { error: string },
  opts: { reason?: string | null } = {},
): Promise<RenewalWithdrawResult> {
  const { data: sub } = await admin
    .from('doc201_renewal_submissions')
    .select(`id, status, employee_id, document_type_id, detachment_id, submitted_by, file_path,
             employees!employee_id(user_id, linked_user_ids),
             document_types!document_type_id(label)`)
    .eq('id', submissionId).maybeSingle()
  if (!sub) return { error: RENEWAL_NOT_FOUND, stale: true }
  if (sub.status !== 'pending') return { error: RENEWAL_NOT_PENDING, stale: true }
  const authz = authorize(sub as WithdrawnSubmission)
  if ('error' in authz) return { error: authz.error }

  const { data: updated, error: updErr } = await admin
    .from('doc201_renewal_submissions')
    .update({ status: 'withdrawn', decided_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', submissionId).eq('status', 'pending')
    .select('id').maybeSingle()
  // A guarded UPDATE matching zero rows is NOT an error in PostgREST — if an
  // admin decided this submission between our read above and this write
  // (e.g. approved it concurrently), `updated` comes back null here. Without
  // this check we'd fall through and clear the marker of an APPROVED submission
  // and log a bogus withdraw event.
  if (updErr || !updated) return { error: RENEWAL_ALREADY_DECIDED, stale: true }

  // The status claim above is the decision; a cleanup failure is already logged by the helper (Sentry), so continue (a marker it could not clear blocks the next submission until cleared by hand; #2619).
  await clearMarkerAndStub(admin, sub)
  // The scan is deliberately NOT removed here. It stays in storage until /api/cron/renewal-scan-sweep
  // finds it referenced only by withdrawn rows older than 48h (get_orphan_renewal_scans reads the
  // updated_at the UPDATE above sets). A reference check at withdraw time would race a delayed
  // same-path insert; a submit cannot arrive 48h late. The sweeper is the only place a renewal scan
  // is deleted. Rejected scans are retained for audit.
  await logAuditEvent({
    action: 'doc201_renewal.withdraw', resourceType: 'doc201_renewal_submissions', resourceId: submissionId,
    ...(opts.reason ? { metadata: { reason: opts.reason } } : {}),
  }).catch(() => {})
  return { ok: true, sub: sub as WithdrawnSubmission }
}
