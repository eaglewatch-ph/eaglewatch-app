// lib/employees/documents.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireDocumentEdit } from '@/lib/admin-rbac/document-edit'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { requireAdmin } from '@/lib/auth'
import { isPathUnderScope, isEmployeeDocumentPath } from '@/lib/storage/path-scope'
import { logAuditEvent } from '@/lib/audit-log'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { DOCUMENT_ALLOWED_MIME, DOCUMENT_MAX_FILE_BYTES } from '@/lib/employees/document-file'
import { writeFailure } from '@/lib/supabase/action-failure'
import { isDefiniteRefusal } from '@/lib/supabase/idempotency'
import { getDoc201EventTypeMap } from '@/lib/doc201/read'
import { isLicenseChanged } from '@/lib/doc201/license-changed'
import { DOC201_LESC_KEY } from '@/lib/doc201/expiry'
import { RENEWAL_DELETE_BLOCKED } from '@/lib/doc201/renewal'
import { SECURITY_LICENSE_DOC_KEY, RESIGNATION_LETTER_DOC_KEY, RESIGNATION_TERMINAL_STATUSES } from '@/lib/employees/documents-pure'
import { STALE_DOCUMENT_ERROR, UUID_RE } from '@/lib/doc201/copy-messages'

const BUCKET = 'employee-documents'

/**
 * Validate a browser-uploaded scan before it is stamped onto a record.
 *
 * The browser uploads DIRECTLY to storage (no server hop — that's the whole
 * point, phone photos blow past the Server Action body cap), so these three
 * facts arrive as client-supplied strings and numbers. The path check is the
 * important one: without it a caller could point employee A's record at
 * employee B's scan, and `getDocumentSignedUrl` would happily mint a URL for
 * it. Mirrors `lib/doc201/renewal-submit.ts`, which does the same three checks
 * on the `renewals/` prefix.
 *
 * Scoped to the FLAT `<employeeId>/…` convention specifically, not
 * `isEmployeeDocumentPath`: uploads from the Documents tab land there, and
 * `renewals/…` is written only by the renewal flow, which does its own check.
 */
function validateFileFields(
  employeeId: string,
  f: { filePath: string; fileSize?: number | null; mimeType?: string | null },
): { ok: true } | { ok: false; error: string } {
  if (!isPathUnderScope(f.filePath, employeeId)) return { ok: false, error: 'Invalid file location.' }
  if ((f.fileSize ?? 0) > DOCUMENT_MAX_FILE_BYTES) return { ok: false, error: 'File is larger than 10 MB.' }
  if (!DOCUMENT_ALLOWED_MIME.has(f.mimeType ?? '')) return { ok: false, error: 'Only PDF or image files are accepted.' }
  return { ok: true }
}

export type DocumentRecord = {
  id: string
  employee_id: string
  document_type_id: string
  document_number: string | null
  issue_date: string | null
  expiry_date: string | null
  file_path: string | null
  file_name: string | null
  file_size: number | null
  mime_type: string | null
  remarks: string | null
  /** The renewal submission awaiting review for this record, if any (a type change is refused while it is set). */
  pending_renewal_id?: string | null
  /** Status of that submission (null = no marker, or unreadable): with the marker it decides whether Delete is offered (markerBlocksDelete). */
  pending_renewal_status?: string | null
  /** That submission's claim_id (null = none; undefined = not read): an approved submission with no claim is a leftover, not a live approval. */
  pending_renewal_claim_id?: string | null
  /**
   * The record's version token (uuid) as the loader read it. Every file-writing path sends it back as the compare-and-swap key
   * (`expectedGeneration`): a write made on a stale view is refused `stale`. Absent = the loader could not supply it (no check).
   */
  generation?: string | null
  /** The record generation / licence token the attached scan was made for (null = unverified). Differing from the current one = an older scan. */
  file_generation?: string | null
  file_license_generation?: string | null
  /** A resignation letter only: the filing the loader saw (a rehire + re-save mints a new one without moving the generation); a letter attach sends it back. */
  filing_id?: string | null
  /** A resignation letter only: false = its filing is not live (from a previous employment, or after an exit), true = live, absent = not a letter / unknown. */
  letter_live?: boolean
}

// `uncertain: true` = a WRITE failure that may follow a COMMITTED write (the server→database connection died, house
// rule S): the row may exist, so a caller must not delete an uploaded scan that row may point at. A failure without it
// is a DEFINITE refusal — nothing was written.
// `stale: true` = a definite refusal because the document changed since the caller loaded it (the generation compare-and-swap
// missed): the caller refreshes that row and, for a file write, removes the object it just uploaded (nothing points at it).
type Result<T = undefined> = { ok: true; data?: T } | { ok: false; error: string; uncertain?: true; stale?: true }

export async function listEmployeeDocuments(employeeId: string): Promise<DocumentRecord[]> {
  // The one export in this file with no gate — upsertDocumentRecord,
  // deleteDocumentRecord and getDocumentSignedUrl all call requireDocumentEdit()
  // or requireAdmin(). It read employee_document_records by client-supplied
  // employeeId behind nothing, and `edr_read` is `USING (true)`, so RLS was not
  // a backstop: any signed-in guard could enumerate any employee's 201 file —
  // document numbers, issue/expiry dates, storage file_path, remarks.
  //
  // Gated on VIEW of the sections this action is actually used from rather than
  // requireDocumentEdit, which is an edit gate and would wrongly refuse
  // read-only admins.
  //
  // EITHER section, mirroring requireDocumentEdit's own deployment-OR-HR pair:
  // the HR employee profile's Documents tab reads it, and so does the
  // Deployment > Expiring Files queue (bulk attach needs to know which document
  // types the guard already has a record for, or it would try to create a
  // duplicate). Admitting deployment here protects nothing less — that queue
  // already renders these very rows, file_path included, to deployment admins.
  const access = await getAdminAccess()
  if (!canViewSection(access, 'human-resources') && !canViewSection(access, 'deployment')) return []

  const supabase = await createClient()
  const { data, error } = await (supabase as any)
    .from('employee_document_records')
    .select('id, employee_id, document_type_id, document_number, issue_date, expiry_date, file_path, file_name, file_size, mime_type, remarks, pending_renewal_id, generation, filing_id, file_generation, file_license_generation, doc201_renewal_submissions!pending_renewal_id(status, claim_id)')
    .eq('employee_id', employeeId)
  if (error) throw error
  // The embed carries the marker's submission status (h26: disambiguated by the marker column); flatten it so only plain strings cross the RSC boundary.
  const rows = ((data ?? []) as any[]).map(({ doc201_renewal_submissions: sub, ...r }) => ({ ...r, pending_renewal_status: sub?.status ?? null, pending_renewal_claim_id: sub ? (sub.claim_id ?? null) : undefined })) as DocumentRecord[]
  return withLetterLiveness(supabase, rows)
}

/**
 * Marks the resignation letter row live / not live for the Edit dialog ("From a previous employment"). The filing columns are read in their OWN guarded
 * reads, never in the list's select: a deploy that lands before migration 20270108100300 must not break the Documents tab. Any failure = no mark.
 */
async function withLetterLiveness(supabase: any, rows: DocumentRecord[]): Promise<DocumentRecord[]> {
  try {
    const { data: type } = await supabase.from('document_types').select('id').eq('key', RESIGNATION_LETTER_DOC_KEY).maybeSingle()
    const rec = type?.id ? rows.find((r) => r.document_type_id === type.id) : undefined
    if (!rec) return rows
    const [filing, emp, epoch] = await Promise.all([
      supabase.from('employee_document_records').select('filing_id, filing_epoch').eq('id', rec.id).maybeSingle(),
      supabase.from('employees').select('status').eq('id', rec.employee_id).maybeSingle(),
      supabase.from('employee_resignation_epochs').select('epoch').eq('employee_id', rec.employee_id).maybeSingle(),
    ])
    if (filing.error || emp.error || epoch.error || !filing.data || !emp.data) return rows
    rec.letter_live = !!filing.data.filing_id && !RESIGNATION_TERMINAL_STATUSES.includes(emp.data.status) && filing.data.filing_epoch === (epoch.data?.epoch ?? 0)
  } catch (error) {
    console.error('[doc201] letter liveness', { error })
  }
  return rows
}

const DELETED_BY_OTHER = 'This document was deleted by someone else — close and reload.'
const CHANGED_BY_OTHER = 'This document was just changed by someone else — reload and try again.'
const DUPLICATE_TYPE = 'This employee already has a record for that document type — edit it instead.'
const PENDING_RENEWAL_LOCK = 'A renewal for this document is awaiting review — approve or reject it before changing the type.'
// The delete branch of doc201_manual_record_write refuses (P0001, DETAIL doc201_pending_renewal) a record whose marker belongs to a pending or approved renewal.
const PENDING_RENEWAL_ON_DELETE = RENEWAL_DELETE_BLOCKED
const PENDING_RENEWAL_ON_TARGET = 'A renewal for that document type is awaiting review — decide it first.'
const LESC_NO_TYPE_CHANGE = "Security License records can't change type here."
const EXPIRY_CHANGED_SINCE_OPEN = "This document's expiry changed since you opened it — reload and try again."
const ISSUE_CHANGED_SINCE_OPEN = 'The issue date was changed by someone else since you opened this form. Refresh and try again.'
const LICENSE_CHANGED_SINCE_OPEN = 'The licence expiry on file changed since you opened this (an import or a renewal) — reload and try again.'
const LETTER_CHANGED_SINCE_OPEN = 'This resignation letter changed since you opened it (an exit or a rehire) — reload and try again.'
const LETTER_GUARD_LEFT_NO_SCAN = "This guard has already left, so a scan can't be attached to the letter — save it without the scan."
const LETTER_NO_TYPE_CHANGE = "A resignation letter can't be changed into another type, and no other document can be changed into one — delete the letter and file it again."
const LETTER_NO_TYPE_CHANGE_IN = 'Leave this document as it is and file a separate resignation letter.'
const LETTER_BAD_FOLDER = 'Invalid file location.'
const HR_ONLY_TYPE_CHANGE = "This scan can't move between an HR-only type and another type — attach the scan again while changing the type, or delete the record and file it again."
const RECORD_CHANGED_SINCE_OPEN = 'This record changed since you opened it. Refresh and try again.'
const LAST_DAY_REQUIRED = 'Enter the last working day.'
const RESIGNATION_NOT_ON = "Resignation letters aren't switched on yet."
const TRY_AGAIN_MINUTE = 'Try again in a minute.'
const HR_ONLY_SCAN_FOLDER = "This document's type changed while you were saving — reload and try again."

/**
 * The refusals the database raises for a resignation letter (matched on code AND exact message, never logged by message). null = not one.
 * resignation_last_day_required: a letter without a last working day. resignation_type_inactive: the type is not switched on.
 * resignation_type_change_forbidden: a record changed type to or from the letter (a change the app already refuses up front; this is the race).
 * resignation_letter_not_live: a scan written onto a letter whose filing ended (an exit) before the write.
 * hr_only_scan_folder (not a letter): an HR-only record would keep a scan outside its type's own folder (a type change and an attach raced).
 */
function resignationRefusal(error: any, status: number | undefined, creating = false): string | null {
  if (error?.code !== '22023' || !isDefiniteRefusal(error, status)) return null
  if (error.message === 'resignation_last_day_required') return LAST_DAY_REQUIRED
  if (error.message === 'resignation_type_inactive') return RESIGNATION_NOT_ON
  if (error.message === 'resignation_type_change_forbidden') return LETTER_NO_TYPE_CHANGE
  if (error.message === 'resignation_letter_not_live') return creating ? LETTER_GUARD_LEFT_NO_SCAN : LETTER_CHANGED_SINCE_OPEN   // a create has no dialog to reload: the scan is the cause
  if (error.message === 'hr_only_scan_folder') return HR_ONLY_SCAN_FOLDER
  return null
}

/**
 * The database's own refusal of a file write: a scan onto a letter an exit just ended (same lock as the exit), or outside an HR-only record's
 * folder. Definite, nothing written; the row the caller holds is out of date.
 */
function attachLetterRefusal(error: any, status: number | undefined): { ok: false; error: string; stale: true } | null {
  const text = resignationRefusal(error, status)
  return text === LETTER_CHANGED_SINCE_OPEN || text === HR_ONLY_SCAN_FOLDER ? { ok: false, error: text, stale: true } : null
}

/**
 * Every hand write of a register record goes through `doc201_manual_record_write_as` (it locks the employee row, takes the resignation lock for a
 * letter and tells the database who is acting, so the automatic Pending Resignation tag is attributed to the right person). If PostgREST says the
 * wrapper does not exist (PGRST202 / 42883: the deploy landed before the migration), the ordinary writer is called ONCE instead, so saving any
 * other document never breaks in that gap. No letter can exist then (the type is inactive), and the fallback has no actor and no lock order, so it
 * REFUSES a payload or a stored record that is a resignation letter ("Try again in a minute"): `retryLater`.
 */
async function manualWrite(
  admin: any, actor: string, args: { p: Record<string, any> },
): Promise<{ data: any; error: any; status: number | undefined; retryLater?: true }> {
  const res = await admin.rpc('doc201_manual_record_write_as', { p: args.p, p_actor: actor })
  if (!res.error || !(res.error.code === 'PGRST202' || res.error.code === '42883')) return res
  const { data: letter, error: letterError } = await admin.from('document_types').select('id').eq('key', RESIGNATION_LETTER_DOC_KEY).maybeSingle()
  if (letterError) return { data: null, error: null, status: undefined, retryLater: true }
  const letterId = (letter?.id as string | undefined) ?? null
  if (letterId) {
    let stored: string | null = null
    if (args.p.op !== 'insert' && args.p.id) {
      const { data: rec, error: recError } = await admin.from('employee_document_records').select('document_type_id').eq('id', args.p.id).maybeSingle()
      if (recError) return { data: null, error: null, status: undefined, retryLater: true }
      stored = (rec?.document_type_id as string | undefined) ?? null
    }
    if (args.p.row?.document_type_id === letterId || stored === letterId) return { data: null, error: null, status: undefined, retryLater: true }
  }
  return admin.rpc('doc201_manual_record_write', args)
}

// What the doc201_manual_record_write function returns. `row` is null when its compare-and-swap (update) or its id
// match (delete) found nothing to change.
// `license_synced` is true when the same call also wrote employees.license_expiry_date (a Security License write); a
// result without it (an older function) reads as false.
type ManualWriteResult = { row: { id: string; file_path?: string | null } | null; events: number; license_synced?: boolean }

// The two business-rule errors the function raises on a REAL response (a transport failure is never one of them):
// doc201_license_changed (isLicenseChanged, lib/doc201/license-changed.ts) and doc201_lesc_type_change (here).
// Matched on code AND exact message, never logged by message (house rule h14).
function isLescTypeChange(error: any, status: number | undefined): boolean {
  return error?.code === '22023' && error?.message === 'doc201_lesc_type_change' && isDefiniteRefusal(error, status)
}

// The delete branch's refusal of a record whose marker is a pending or approved renewal's: P0001 on a real response, matched on the constant DETAIL
// (never the message text). Nothing was deleted.
function isPendingRenewalRefusal(error: any, status: number | undefined): boolean {
  return error?.code === 'P0001' && error?.details === 'doc201_pending_renewal' && isDefiniteRefusal(error, status)
}

// A blank date and null are the same "no date" (the dialog submits `expiry || null`).
const dateOrNull = (v: string | null | undefined): string | null => v || null

/**
 * The record write and its `manual_edit` history row(s) are ONE database call (doc201_manual_record_write): they commit
 * or fail together, and the event is stamped by the database after the write, so a hand edit sorts correctly against
 * a concurrent edit, delete or recreate of the same record (no app clock involved). The function plans the events
 * itself; the app only says which document types are 201 types (the TS key list stays the single source of truth),
 * read BEFORE the write — an unreadable type map fails the save with nothing written.
 */
async function doc201TypeIds(admin: any): Promise<{ ids: string[]; lescId: string | null } | null> {
  try {
    // ONE read: the seven record-backed types plus Security License. The Security License id is split out — the
    // function's `doc201_type_ids` stays the seven (it plans the record events for those only).
    const ids: string[] = []
    let lescId: string | null = null
    for (const [id, key] of await getDoc201EventTypeMap(admin)) {
      if (key === DOC201_LESC_KEY) lescId = id
      else ids.push(id)
    }
    return { ids, lescId }
  } catch (error) {
    console.error('[doc201] manual edit type map', { error })
    return null
  }
}

/**
 * The licence expiry on file, read ONCE per action and before any write (the compare-and-swap baseline for a
 * Security License write when the caller showed the user no licence). `undefined` = unreadable: nothing is written.
 */
async function licenseBaseline(admin: any, employeeId: string): Promise<string | null | undefined> {
  try {
    const { data, error } = await admin.from('employees').select('license_expiry_date').eq('id', employeeId).maybeSingle()
    if (error || !data) throw error ?? new Error('employee not found')
    return (data.license_expiry_date as string | null) ?? null
  } catch (error) {
    console.error('[doc201] manual edit licence baseline', { error })
    return undefined
  }
}

/** The licence expiry AND version token on file, or null when unreadable. */
async function licenseState(admin: any, employeeId: string): Promise<{ licenseExpiry: string | null; licenseGeneration: string | null } | null> {
  try {
    const { data, error } = await admin.from('employees').select('license_expiry_date, license_generation').eq('id', employeeId).maybeSingle()
    if (error || !data) throw error ?? new Error('employee not found')
    return { licenseExpiry: (data.license_expiry_date as string | null) ?? null, licenseGeneration: (data.license_generation as string | null) ?? null }
  } catch (error) {
    console.error('[doc201] licence state', { error })
    return null
  }
}

/**
 * Keys of the given document types, or null when unreadable. Used only on a type change (the Security License
 * refusal): `security_license` is not one of the record-backed 201 types in `getDoc201TypeMap`, so the two ids are
 * read directly — one query, no second round trip.
 */
async function typeKeysOf(admin: any, ids: string[]): Promise<Map<string, string> | null> {
  try {
    const { data, error } = await admin.from('document_types').select('id, key').in('id', ids)
    if (error) throw error
    return new Map((data ?? []).map((t: any) => [t.id as string, t.key as string]))
  } catch (error) {
    console.error('[doc201] manual edit type keys', { error })
    return null
  }
}

/**
 * Which of these types are HR-only (20270306102000), or null when unreadable. A database without the column (42703) has none.
 * The scan of an HR-only type is hidden from supervisors by its FOLDER (the type id), so it must live in that type's own folder.
 */
async function hrOnlyOf(admin: any, ids: string[]): Promise<Set<string> | null> {
  try {
    const { data, error } = await admin.from('document_types').select('id, hr_only').in('id', ids)
    if (error && error.code !== '42703') throw error
    return new Set((error ? [] : (data ?? [])).filter((t: any) => t.hr_only === true).map((t: any) => t.id as string))
  } catch (error) {
    console.error('[doc201] hr-only types', { error })
    return null
  }
}

/**
 * Create or edit a document record (the write goes through `doc201_manual_record_write`, one transaction with its
 * history rows).
 *
 * Changing an existing record's TYPE (the Edit dialog's type select) is allowed, with these rules:
 *  - A record awaiting a renewal review (`pending_renewal_id` set) cannot change type: the pending submission is keyed
 *    by (employee, type) and approval would recreate a record at the old type. The app refuses up front with a message;
 *    the database function repeats the guard in its UPDATE (a renewal submitted between our read and the write makes
 *    the compare-and-swap miss, and the re-read then returns the same message).
 *  - Security License records cannot change type, in either direction. Definite refusal, nothing written.
 *  - A type change is a different document: it resets the expiry reminders and (in the database function) the guard
 *    nudge cooldown, like a later expiry does.
 *  - Landing on a type the employee already has is a duplicate; if that existing record is itself awaiting a renewal
 *    review, the message says so.
 *
 * Stale dialogs: `originalExpiry` is the record's expiry when the dialog opened. When given, an edit that leaves the
 * expiry as it was keeps the CURRENT stored date (a renewal that landed meanwhile is never overwritten; reminders reset
 * from the date actually written), and an expiry edit on a record whose stored date is no longer `originalExpiry` is
 * refused with nothing written. Absent = the input expiry is written as is.
 *
 * Licence sync: `employees.license_expiry_date` is the authoritative LESC expiry. Entering or changing the expiry of a
 * Security License record (an insert with an expiry, or an update whose expiry was edited) also updates the licence in
 * the same call, with a history event; the function does it when this action sends `prev_license`. That is a
 * compare-and-swap on what the user saw: `expectedLicenseExpiry` when the caller showed one, else the licence read ONCE
 * before any attempt and never re-read on a retry (a licence an import or renewal moved meanwhile refuses the save,
 * rolled back, and is never retried). A number/remarks/file-only edit, a cleared date or a delete never touches it.
 *
 * Licence scan proof (#1869 / #1871): a Security License save that WRITES A FILE also sends `seen_license_generation` (the licence
 * version token the editor saw when the dialog opened) when the caller knows it (`seenLicenseGeneration` is a uuid string, or null = no
 * licence then). The writer refuses the whole save (doc201_license_changed -> LICENSE_CHANGED_SINCE_OPEN, nothing written) when the
 * licence moved since, and otherwise proves a lagging record's scan against the employee's licence. Any other save sends no key.
 */
export async function upsertDocumentRecord(input: {
  id?: string
  employeeId: string
  documentTypeId: string
  documentNumber: string | null
  issueDate: string | null
  expiryDate: string | null
  filePath?: string | null
  fileName?: string | null
  fileSize?: number | null
  mimeType?: string | null
  remarks: string | null
  /** The record's expiry when the dialog opened (null = none). Absent = the input expiry is written as is. */
  originalExpiry?: string | null
  /** The licence expiry the dialog showed (null = none on file). Absent = the action reads it once, up front. */
  expectedLicenseExpiry?: string | null
  /**
   * The issue date the form was opened with (null = an Add form / none). Sent to the writer as `issue_date_original`: the history
   * event records an issue date only when the user typed or changed it in this form. Absent = no key sent = no provenance (NULL).
   */
  originalIssueDate?: string | null
  /**
   * The record's generation (version token) when the dialog opened. Edit only. Sent to the writer as `prev.generation`: the update is
   * compare-and-swap on it, and the writer stamps the scan it writes with the FINAL generation. A moved generation = `stale`
   * (nothing written). Absent / null = no check.
   */
  expectedGeneration?: string | null
  /**
   * Resignation letter edit only: the liveness (`DocumentRecord.letter_live`) the editor saw when the dialog opened. Sent to the wrapper as
   * `seen_letter_live`; a stored liveness that differs (an exit + rehire since) misses the save under the resignation lock. Absent = no check.
   */
  expectedLetterLive?: boolean
  /**
   * The licence version token (employees.license_generation) the editor saw when the dialog opened; null = no licence then. Sent to the
   * writer as `seen_license_generation` ONLY for a Security License save that writes a file. Absent (the mount does not know it) = no key.
   */
  seenLicenseGeneration?: string | null
}): Promise<Result<{ id: string; licenseSynced?: true }>> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return gateRes
  const userId = gateRes.userId
  const limit = await gate('default_server_action', `user:${userId}`, { userId, resourceType: 'employee_document_records' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  if (!input.employeeId || !input.documentTypeId) return { ok: false, error: 'Employee and document type are required.' }
  // One spelling from here on: the id is compared as text (licence, letter, HR-only), and Postgres also reads a hyphenless or upper-case one.
  if (!UUID_RE.test(input.documentTypeId)) return { ok: false, error: 'The document type is not valid — reload and try again.' }
  input = { ...input, documentTypeId: input.documentTypeId.toLowerCase() }
  const expectedGen = typeof input.expectedGeneration === 'string' ? input.expectedGeneration : null
  if (expectedGen !== null && !UUID_RE.test(expectedGen)) return { ok: false, error: 'The document version is not valid — reload and try again.' }
  const seenLicenseGen = input.seenLicenseGeneration
  if (typeof seenLicenseGen === 'string' && !UUID_RE.test(seenLicenseGen)) return { ok: false, error: 'The licence version is not valid — reload and try again.' }
  if (input.filePath) {
    const fileCheck = validateFileFields(input.employeeId, {
      filePath: input.filePath, fileSize: input.fileSize, mimeType: input.mimeType,
    })
    if (!fileCheck.ok) return fileCheck
  }

  const admin = createAdminClient()

  const saveFailure = { verb: 'Save', done: 'saved', refused: 'Could not save the document — try again.' }
  // Read before any write. Bulk attach loops this action, so it now costs one type-map read per row (accepted).
  const typeInfo = await doc201TypeIds(admin)
  if (!typeInfo) return { ok: false, error: saveFailure.refused }
  const typeIds = typeInfo.ids
  const isLesc = typeInfo.lescId !== null && input.documentTypeId === typeInfo.lescId
  // A letter's scan goes in the letter type's own folder (admin-tier only in storage): any other folder of this employee is readable by
  // supervisors. Decided here for every letter write (create, edit, bulk), whatever the dialog sent.
  if (input.filePath) {
    const keys = await typeKeysOf(admin, [input.documentTypeId])
    // one id asked, one row back: the key and the folder come from the returned row, and a type that does not resolve is refused
    const resolved = keys ? [...keys.entries()][0] : undefined
    if (!resolved) return { ok: false, error: saveFailure.refused }
    const [canonicalTypeId, typeKey] = resolved
    const hrOnly = await hrOnlyOf(admin, [canonicalTypeId])
    if (!hrOnly) return { ok: false, error: saveFailure.refused }
    if ((typeKey === RESIGNATION_LETTER_DOC_KEY || hrOnly.has(canonicalTypeId)) && !isPathUnderScope(input.filePath, `${input.employeeId}/${canonicalTypeId}`)) {
      return { ok: false, error: LETTER_BAD_FOLDER }
    }
  }

  // The licence baseline (Security License only): what the user was shown, or one read BEFORE any attempt. Only read
  // when this save could carry edit intent (a date is being entered or changed) and no baseline was supplied; an
  // unreadable licence refuses the save with nothing written. Never re-read on a retry.
  const inputExpiry = dateOrNull(input.expiryDate)
  const hasOriginal = input.originalExpiry !== undefined
  // The dialog's frozen issue-date baseline. Present => the issue date is compare-and-swap too (same shape as the expiry rule below);
  // absent (bulk attach, other mounts) => the write is exactly what it was.
  const hasOriginalIssue = input.originalIssueDate !== undefined
  let licenseBase: string | null | undefined = input.expectedLicenseExpiry
  if (isLesc && licenseBase === undefined && inputExpiry !== null && (!hasOriginal || inputExpiry !== dateOrNull(input.originalExpiry))) {
    licenseBase = await licenseBaseline(admin, input.employeeId)
    if (licenseBase === undefined) return { ok: false, error: saveFailure.refused }
  }

  // The proof key rides along only on a Security License save that writes a file AND whose caller knows the token (string or null).
  // JSON drops an undefined key, so "unknown" is simply absent; null is a real value (no licence when the editor opened).
  const licenseProofKey: Record<string, string | null> = isLesc && typeof input.filePath === 'string' && input.filePath !== '' && seenLicenseGen !== undefined
    ? { seen_license_generation: seenLicenseGen }
    : {}

  const buildRow = (expiryDate: string | null, issueDate: string | null = input.issueDate): Record<string, unknown> => {
    const row: Record<string, unknown> = {
      document_type_id: input.documentTypeId,
      document_number: input.documentNumber,
      issue_date: issueDate,
      expiry_date: expiryDate,
      remarks: input.remarks,
      updated_by: userId,
    }
    // The file columns ride along only when the caller said something about the file (the function mirrors this).
    if (input.filePath !== undefined) {
      row.file_path = input.filePath
      row.file_name = input.fileName ?? null
      row.file_size = input.fileSize ?? null
      row.mime_type = input.mimeType ?? null
    }
    return row
  }

  let id = input.id
  let licenseSynced = false
  if (id) {
    // Compare-and-swap on the stored expiry / employee / type (checked inside the function, in the same statement as
    // the write): the transition the history records, and the reminder reset, are the ones the write really made,
    // never ones inferred from a read that someone else has since outdated.
    let saved: ManualWriteResult['row'] = null
    for (let attempt = 0; attempt < 2 && !saved; attempt++) {
      const prevColumns = (hasOriginalIssue ? 'expiry_date, issue_date, employee_id, document_type_id, pending_renewal_id, file_path' : 'expiry_date, employee_id, document_type_id, pending_renewal_id, file_path')
        + (expectedGen ? ', generation' : '')
      const { data: prev, error: readError, status: readStatus } = await (admin as any)
        .from('employee_document_records').select(prevColumns)
        .eq('id', id).maybeSingle()
      if (readError) return { ok: false, ...writeFailure(readError, readStatus, saveFailure) }
      if (!prev) return { ok: false, error: DELETED_BY_OTHER }
      if (prev.employee_id !== input.employeeId) return { ok: false, error: 'That record belongs to a different employee.' }
      // The version the dialog showed is no longer the stored one (a renewal, an import or another edit moved it): definite refusal,
      // nothing written. Checked on every read, so a CAS miss below that re-reads lands here with the right message.
      if (expectedGen && prev.generation !== expectedGen) return { ok: false, error: STALE_DOCUMENT_ERROR, stale: true }

      const typeChanged = input.documentTypeId !== prev.document_type_id
      if (typeChanged) {
        // Checked on every read, so a renewal that lands between the CAS miss and the re-read gets the right message.
        if (prev.pending_renewal_id) return { ok: false, error: PENDING_RENEWAL_LOCK }
        const keys = await typeKeysOf(admin, [prev.document_type_id, input.documentTypeId])
        if (!keys) return { ok: false, error: saveFailure.refused }
        if (keys.get(prev.document_type_id) === SECURITY_LICENSE_DOC_KEY || keys.get(input.documentTypeId) === SECURITY_LICENSE_DOC_KEY) {
          return { ok: false, error: LESC_NO_TYPE_CHANGE }
        }
        // A letter's scan lives in the letter-only folder (admin-tier reads it): a record never changes type to or from the letter.
        if (keys.get(prev.document_type_id) === RESIGNATION_LETTER_DOC_KEY) return { ok: false, error: LETTER_NO_TYPE_CHANGE }
        if (keys.get(input.documentTypeId) === RESIGNATION_LETTER_DOC_KEY) return { ok: false, error: LETTER_NO_TYPE_CHANGE_IN }
        // A kept scan stays in the old type's folder, which is what storage reads: it never crosses the HR-only boundary, and an HR-only
        // record takes a scan from its own folder only (the database refuses anything else), so it is not kept between two HR-only types.
        if (prev.file_path && (input.filePath === undefined || input.filePath === prev.file_path)) {
          const hrOnly = await hrOnlyOf(admin, [prev.document_type_id, input.documentTypeId])
          if (!hrOnly) return { ok: false, error: saveFailure.refused }
          if (hrOnly.has(prev.document_type_id) || hrOnly.has(input.documentTypeId)) return { ok: false, error: HR_ONLY_TYPE_CHANGE }
        }
      }

      // The expiry actually written, decided per attempt from the FRESH read. With `originalExpiry`: an unedited expiry
      // keeps the stored one (a metadata-only edit never moves the date), an edit on a record whose date has moved
      // since the dialog opened is refused. Without it, the input is written as before.
      const storedExpiry: string | null = prev.expiry_date ?? null
      const expiryEdited = !hasOriginal || inputExpiry !== dateOrNull(input.originalExpiry)
      if (hasOriginal && expiryEdited && storedExpiry !== dateOrNull(input.originalExpiry)) {
        return { ok: false, error: EXPIRY_CHANGED_SINCE_OPEN }
      }
      const effectiveExpiry = expiryEdited ? input.expiryDate : storedExpiry

      // The issue date actually written, decided per attempt from the FRESH read against the FROZEN form baseline (never a baseline
      // adopted from the fresh read, which would let a stale form overwrite a newer date after a retry). An edited issue date on a
      // record whose date has moved is a definite refusal; an untouched one keeps the stored date, and tells the writer that date is
      // the form's own original so the history event records no issue date it did not type.
      const storedIssue: string | null = hasOriginalIssue ? (prev.issue_date ?? null) : null
      const issueEdited = hasOriginalIssue && dateOrNull(input.issueDate) !== dateOrNull(input.originalIssueDate)
      if (issueEdited && storedIssue !== dateOrNull(input.originalIssueDate)) {
        return { ok: false, error: ISSUE_CHANGED_SINCE_OPEN }
      }
      const effectiveIssue = hasOriginalIssue && !issueEdited ? storedIssue : input.issueDate

      // When the expiry moves later than the previously stored value, reset the reminder dedup so the new window
      // re-arms its tiers (documents-pure handles firing). Compared on what is written, not on a stale submission.
      const resetReminders = typeChanged || !!(effectiveExpiry && (!prev.expiry_date || effectiveExpiry > prev.expiry_date))
      // Edit intent for the licence sync: a date that was entered or changed on a Security License record.
      const syncLicense = isLesc && !typeChanged && licenseBase !== undefined && inputExpiry !== null && expiryEdited && inputExpiry !== storedExpiry
      const { data, error, status, retryLater } = await manualWrite(admin, userId, {
        p: {
          op: 'update', id, doc201_type_ids: typeIds,
          prev: {
            employee_id: prev.employee_id, document_type_id: prev.document_type_id, expiry_date: prev.expiry_date ?? null,
            // `?? null`, never undefined: JSON drops an undefined key, which would silently turn the writer's issue-date CAS off.
            ...(hasOriginalIssue ? { issue_date: storedIssue } : {}),
            // The generation CAS (the writer compares it in the same statement as the write and stamps the scan it writes).
            ...(expectedGen ? { generation: expectedGen } : {}),
          },
          row: buildRow(effectiveExpiry, effectiveIssue), reset_reminders: resetReminders,
          ...(hasOriginalIssue ? { issue_date_original: issueEdited ? dateOrNull(input.originalIssueDate) : storedIssue } : {}),
          ...(syncLicense ? { prev_license: { expiry_date: licenseBase } } : {}),
          ...licenseProofKey,
          ...(typeof input.expectedLetterLive === 'boolean' ? { seen_letter_live: input.expectedLetterLive } : {}),
        },
      })
      if (retryLater) return { ok: false, error: TRY_AGAIN_MINUTE }
      if (error) {
        const resignation = resignationRefusal(error, status)
        if (resignation) return { ok: false, error: resignation }
        // A raised business rule on a real response: definite, never retried (the baseline is what the user saw).
        if (isLicenseChanged(error, status)) return { ok: false, error: LICENSE_CHANGED_SINCE_OPEN }
        if (isLescTypeChange(error, status)) return { ok: false, error: LESC_NO_TYPE_CHANGE }
        // Editing the type onto one this employee already has: a definite refusal, and a retry can never succeed.
        if (error.code === '23505' && isDefiniteRefusal(error, status)) {
          // The record in the way may be a renewal's placeholder: say so when it is. A failed read keeps the plain text.
          const { data: target, error: targetError } = await (admin as any)
            .from('employee_document_records').select('pending_renewal_id')
            .eq('employee_id', input.employeeId).eq('document_type_id', input.documentTypeId).maybeSingle()
          return { ok: false, error: !targetError && target?.pending_renewal_id ? PENDING_RENEWAL_ON_TARGET : DUPLICATE_TYPE }
        }
        return { ok: false, ...writeFailure(error, status, saveFailure) }
      }
      saved = (data as ManualWriteResult | null)?.row ?? null
      licenseSynced = !!saved && (data as ManualWriteResult | null)?.license_synced === true
    }
    if (!saved) return { ok: false, error: CHANGED_BY_OTHER }
  } else {
    const syncLicense = isLesc && inputExpiry !== null && licenseBase !== undefined
    const { data, error, status, retryLater } = await manualWrite(admin, userId, {
      p: {
        op: 'insert', doc201_type_ids: typeIds, employee_id: input.employeeId, row: { ...buildRow(input.expiryDate), created_by: userId },
        ...(input.originalIssueDate !== undefined ? { issue_date_original: dateOrNull(input.originalIssueDate) } : {}),
        ...(syncLicense ? { prev_license: { expiry_date: licenseBase } } : {}),
        ...licenseProofKey,
      },
    })
    if (retryLater) return { ok: false, error: TRY_AGAIN_MINUTE }
    if (error) {
      const resignation = resignationRefusal(error, status, true)
      if (resignation) return { ok: false, error: resignation }
      if (isLicenseChanged(error, status)) return { ok: false, error: LICENSE_CHANGED_SINCE_OPEN }
      // Only a DEFINITE refusal may take the duplicate branch: an uncertain failure never did, and a 23505 on a real
      // response is never reported as uncertain.
      if (error.code === '23505' && isDefiniteRefusal(error, status)) {
        return { ok: false, error: DUPLICATE_TYPE }
      }
      return { ok: false, ...writeFailure(error, status, saveFailure) }
    }
    id = (data as ManualWriteResult | null)?.row?.id
    if (!id) return { ok: false, error: saveFailure.refused }
    licenseSynced = (data as ManualWriteResult | null)?.license_synced === true
  }
  void logAuditEvent({ action: 'employee.document.upsert', resourceType: 'employee_document_records', resourceId: id, metadata: { employee_id: input.employeeId } }).catch(() => {})
  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true, data: licenseSynced ? { id, licenseSynced: true } : { id } }
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/**
 * The licence state the record dialogs and the bulk "Attach scans" dialog freeze when they open (read BEFORE the dialog mounts):
 * the expiry on file AND the licence version token (employees.license_generation) a Security License scan is stamped for. A read:
 * gated on VIEW of the sections the records page lives under, exactly like listEmployeeDocuments; the values come from the admin
 * client after that gate. `licenseGeneration` null = no licence on file.
 */
export async function getEmployeeLicenseState(employeeId: string): Promise<Result<{ licenseExpiry: string | null; licenseGeneration: string | null }>> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewSection(access, 'human-resources') && !canViewSection(access, 'deployment')) {
    return { ok: false, error: 'You do not have access to employee documents.' }
  }
  if (!employeeId) return { ok: false, error: 'No employee.' }
  const state = await licenseState(createAdminClient(), employeeId)
  if (!state) return { ok: false, error: 'Could not read the licence expiry.' }
  return { ok: true, data: state }
}

/**
 * "Sync licence from this record" (HR Documents tab): sets employees.license_expiry_date to a Security License
 * record's expiry through doc201_manual_license_write, which re-checks BOTH the record (id, employee, type, expiry) and
 * the licence the user was shown inside one transaction, and writes the 'Edited by hand' history event. Same gates as
 * upsertDocumentRecord. No revalidatePath: the caller router.refresh()es on success (one render per click).
 */
export async function syncLicenseFromRecord(input: {
  employeeId: string
  recordId: string
  /** The record's expiry as the user saw it. */
  recordExpiry: string
  /** The licence expiry the user saw (null = none on file). Required: the write is compare-and-swap only. */
  expectedLicenseExpiry: string | null
}): Promise<Result<{ synced: boolean }>> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return gateRes
  const userId = gateRes.userId
  const limit = await gate('default_server_action', `user:${userId}`, { userId, resourceType: 'employee_document_records' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  if (!input.employeeId || !input.recordId) return { ok: false, error: 'Employee and record are required.' }
  if (typeof input.recordExpiry !== 'string' || !ISO_DATE.test(input.recordExpiry)) return { ok: false, error: 'The record has no expiry date to sync.' }
  const expected = input.expectedLicenseExpiry
  if (expected !== null && (typeof expected !== 'string' || !ISO_DATE.test(expected))) return { ok: false, error: 'The licence expiry on file is not a valid date.' }

  const failure = { verb: 'Sync', done: 'synced', refused: 'Could not sync the licence expiry — try again.' }
  const admin = createAdminClient()
  const { data, error, status } = await (admin as any).rpc('doc201_manual_license_write', {
    p: {
      employee_id: input.employeeId,
      expiry_date: input.recordExpiry,
      prev_license: { expiry_date: expected },
      source_record: { id: input.recordId, expiry_date: input.recordExpiry },
    },
  })
  if (error) {
    if (isLicenseChanged(error, status)) return { ok: false, error: LICENSE_CHANGED_SINCE_OPEN }
    if (error.code === 'P0001' && error.message === 'doc201_record_changed' && isDefiniteRefusal(error, status)) {
      return { ok: false, error: RECORD_CHANGED_SINCE_OPEN }
    }
    // Any other raise from the function gets the fixed text (writeFailure would pass a P0001 message through); an
    // uncertain failure says it may already be done.
    if (error.code === 'P0001' && isDefiniteRefusal(error, status)) return { ok: false, error: failure.refused }
    return { ok: false, ...writeFailure(error, status, failure) }
  }
  const synced = (data as { synced?: boolean } | null)?.synced === true
  void logAuditEvent({
    action: 'doc201.license_sync_from_record', resourceType: 'employee_document_records', resourceId: input.recordId,
    metadata: { employee_id: input.employeeId, synced },
  }).catch(() => {})
  return { ok: true, data: { synced } }
}

/**
 * Attach (or replace) the scanned file on an EXISTING record, touching only the
 * four file columns.
 *
 * Deliberately not `upsertDocumentRecord` with a partial payload: that action
 * writes `document_number` / `issue_date` / `expiry_date` / `remarks`
 * unconditionally from its input, so a bulk-attach caller that only knows the
 * file would blank out dates an admin had already keyed in. Bulk attach touches
 * dozens of records in one go, which is exactly where that data loss would be
 * both silent and wide.
 *
 * Replacing a file does NOT remove the superseded object: the database archives the old file in doc201_scan_history when
 * file_path changes (edr_capture_scan_history), and that history row now owns the object (plan R7-1). Only a purge removes it. The one
 * exception is a resignation letter: a scan is refused unless it sits in the letter's own folder and the letter's filing is live (the database
 * repeats the liveness check in the same transaction under the exit lock). A replaced letter scan stays in the admin-only scan history like any other.
 *
 * Generation compare-and-swap: `expectedGeneration` is the record's version token as the caller loaded it. The update is
 * `... WHERE id = $1 AND generation = $expected` and stamps `file_generation = $expected` (the scan is FOR that version); no row
 * matched = the document changed meanwhile = `stale` (definite: the caller refreshes the row and removes the object it just
 * uploaded, because no record points at it). Absent = the old unchecked write (leaves the scan "unverified", never a false tick).
 */
export async function attachDocumentFile(input: {
  id: string
  employeeId: string
  filePath: string
  fileName: string
  fileSize: number
  mimeType: string
  expectedGeneration?: string | null
  /** A resignation letter only: the filing the caller saw. A letter attach without it (or after the letter was filed again) answers stale. */
  expectedFilingId?: string | null
}): Promise<Result<{ id: string }>> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return gateRes
  const userId = gateRes.userId
  const limit = await gate('default_server_action', `user:${userId}`, { userId, resourceType: 'employee_document_records' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  if (!input.id || !input.employeeId || !input.filePath) return { ok: false, error: 'Record and file are required.' }
  const expectedGen = typeof input.expectedGeneration === 'string' ? input.expectedGeneration : null
  if (expectedGen !== null && !UUID_RE.test(expectedGen)) return { ok: false, error: 'The document version is not valid — reload and try again.' }
  const fileCheck = validateFileFields(input.employeeId, input)
  if (!fileCheck.ok) return fileCheck

  const admin = createAdminClient()
  // The record must actually belong to the employee whose prefix the path was
  // validated against — otherwise the prefix check proves nothing.
  const { data: rec } = await (admin as any)
    .from('employee_document_records').select('id, employee_id, file_path, document_type_id').eq('id', input.id).maybeSingle()
  if (!rec) return { ok: false, error: 'Document record not found.' }
  if (rec.employee_id !== input.employeeId) return { ok: false, error: 'That record belongs to a different employee.' }
  // A file-only write skips the filing trigger and an exit + rehire moves the employment epoch, not the generation: a scan goes onto a resignation
  // letter only while its filing is live (a dead or unreadable one is refused), decided here on every attach, never by what the caller says.
  const { data: letterType, error: letterTypeError } = await (admin as any).from('document_types').select('id').eq('key', RESIGNATION_LETTER_DOC_KEY).maybeSingle()
  if (letterTypeError) return { ok: false, error: 'Could not attach the file — try again.' }
  const isLetter = !!letterType?.id && letterType.id === rec.document_type_id
  if (!isLetter) {
    const hrOnly = await hrOnlyOf(admin, [rec.document_type_id])
    if (!hrOnly) return { ok: false, error: 'Could not attach the file — try again.' }
    if (hrOnly.has(rec.document_type_id) && !isPathUnderScope(input.filePath, `${input.employeeId}/${rec.document_type_id}`)) return { ok: false, error: LETTER_BAD_FOLDER }
  }
  if (isLetter) {
    if (!isPathUnderScope(input.filePath, `${input.employeeId}/${rec.document_type_id}`)) return { ok: false, error: LETTER_BAD_FOLDER }
    const [seen] = await withLetterLiveness(admin, [{ id: rec.id, employee_id: rec.employee_id, document_type_id: rec.document_type_id } as DocumentRecord])
    if (seen.letter_live !== true) return { ok: false, error: LETTER_CHANGED_SINCE_OPEN, stale: true }
    // The write itself goes through the locked writer (employee row -> advisory lock -> record row, #2765): a plain update locks the record row
    // first and can deadlock with a wrapper letter edit. It judges liveness again inside the lock and answers stale when the generation moved.
    const { data: answer, error, status } = await (admin as any).rpc('doc201_letter_attach_file', {
      p_record_id: input.id, p_employee_id: input.employeeId, p_expected_generation: expectedGen,
      p_expected_filing_id: typeof input.expectedFilingId === 'string' && UUID_RE.test(input.expectedFilingId) ? input.expectedFilingId : null, p_actor: userId,
      p_file: { file_path: input.filePath, file_name: input.fileName, file_size: input.fileSize, mime_type: input.mimeType },
    })
    if (error) {
      if (error.code === 'PGRST202' || error.code === '42883') return { ok: false, error: 'Could not attach the file — try again in a minute.' }
      return attachLetterRefusal(error, status) ?? { ok: false, ...writeFailure(error, status, { verb: 'Attach', done: 'attached', refused: 'Could not attach the file — try again.' }) }
    }
    if (answer === 'stale') return { ok: false, error: STALE_DOCUMENT_ERROR, stale: true }
    if (answer === 'not_found') return { ok: false, error: 'Document record not found.' }
    // Only the writer's own named refusal proves nothing was written; an empty or unrecognised answer (data null, error null) may follow a
    // committed write, so the caller keeps the uploaded object.
    if (answer === 'not_letter') return { ok: false, error: 'Could not attach the file — try again.' }
    if (answer !== 'written') return { ok: false, error: 'Could not attach the file — try again.', uncertain: true }
    void logAuditEvent({
      action: 'employee.document.attach', resourceType: 'employee_document_records', resourceId: input.id,
      metadata: { employee_id: input.employeeId, replaced: !!rec.file_path },
    }).catch(() => {})
    return { ok: true, data: { id: input.id } }
  }

  const fileColumns = {
    file_path: input.filePath,
    file_name: input.fileName,
    file_size: input.fileSize,
    mime_type: input.mimeType,
    // The trigger keeps an unchanged licence stamp when file_path changes, so a replaced Security License scan would keep the old
    // scan's "verified for this licence" stamp. Only uploadLicenseScan (the licence-token writer) may stamp it.
    file_license_generation: null,
    updated_at: new Date().toISOString(),
    updated_by: userId,
  }
  const attachFailure = { verb: 'Attach', done: 'attached', refused: 'Could not attach the file — try again.' }
  if (expectedGen) {
    // File-only update, compare-and-swap on the version the caller saw; the stamp says which version the scan is for.
    const { data: written, error, status } = await (admin as any).from('employee_document_records')
      .update({ ...fileColumns, file_generation: expectedGen })
      .eq('id', input.id).eq('generation', expectedGen)
      .select('id')
    if (error) return attachLetterRefusal(error, status) ?? { ok: false, ...writeFailure(error, status, attachFailure) }
    if (!Array.isArray(written) || written.length === 0) return { ok: false, error: STALE_DOCUMENT_ERROR, stale: true }
  } else {
    // file_generation: null is explicit: the trigger keeps an unchanged stamp when file_path changes, so without it a replaced scan would keep
    // the previous scan's "verified" stamp. A null stamp is judged by the trigger as "unverified".
    const { error, status } = await (admin as any).from('employee_document_records').update({ ...fileColumns, file_generation: null }).eq('id', input.id)
    if (error) return attachLetterRefusal(error, status) ?? { ok: false, ...writeFailure(error, status, attachFailure) }
  }

  void logAuditEvent({
    action: 'employee.document.attach', resourceType: 'employee_document_records', resourceId: input.id,
    metadata: { employee_id: input.employeeId, replaced: !!rec.file_path },
  }).catch(() => {})
  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true, data: { id: input.id } }
}

/**
 * "Upload licence scan" (Security License). The scan is FOR a licence version: it is stamped with the licence token
 * (employees.license_generation) the caller saw (`expectedLicenseGeneration`), and a licence that moved meanwhile (an import, a
 * renewal, a hand sync) refuses the write `stale` (definite: nothing written, the caller removes the object it just uploaded).
 *
 *  - A Security License record exists: scan-only update of the four file columns + file_license_generation. Nothing else on the
 *    record is touched (a blank form would otherwise erase numbers and remarks).
 *  - No record: the dedicated creation path. The record is created through doc201_manual_record_write with its expiry and the
 *    licence baseline frozen together (`prev_license` = the licence expiry the caller saw), so the licence sync and the scan stamp
 *    are one transaction. The expiry is `expiryDate`, else the licence on file; with neither the call is refused before any
 *    write. A 23505 (someone created the record first) re-reads and falls back to the scan-only update.
 *  - An uncertain failure keeps the uploaded object (the row may point at it), like every other save here.
 */
export async function uploadLicenseScan(input: {
  employeeId: string
  filePath: string
  fileName: string
  fileSize: number
  mimeType: string
  /** employees.license_generation as the caller loaded it (null = no licence then). Required: the write is compare-and-swap only. */
  expectedLicenseGeneration: string | null
  /** employees.license_expiry_date as the caller loaded it (null = none): the baseline of the creation's licence sync. */
  expectedLicenseExpiry: string | null
  /** The expiry for a record that has to be CREATED. Absent = the licence expiry on file. */
  expiryDate?: string | null
}): Promise<Result<{ id: string; created?: true }>> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return gateRes
  const userId = gateRes.userId
  const limit = await gate('default_server_action', `user:${userId}`, { userId, resourceType: 'employee_document_records' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  if (!input.employeeId || !input.filePath) return { ok: false, error: 'Employee and file are required.' }
  const expectedGen = input.expectedLicenseGeneration
  if (expectedGen === undefined || (expectedGen !== null && !UUID_RE.test(expectedGen))) {
    return { ok: false, error: 'The licence version is not valid — reload and try again.' }
  }
  const expectedExpiry = input.expectedLicenseExpiry
  if (expectedExpiry === undefined || (expectedExpiry !== null && !ISO_DATE.test(expectedExpiry))) {
    return { ok: false, error: 'The licence expiry on file is not a valid date.' }
  }
  const newExpiry = dateOrNull(input.expiryDate)
  if (newExpiry !== null && !ISO_DATE.test(newExpiry)) return { ok: false, error: 'The expiry date is not a valid date.' }
  const fileCheck = validateFileFields(input.employeeId, input)
  if (!fileCheck.ok) return fileCheck

  const failure = { verb: 'Upload', done: 'uploaded', refused: 'Could not upload the licence scan — try again.' }
  const admin = createAdminClient()
  const typeInfo = await doc201TypeIds(admin)
  if (!typeInfo || !typeInfo.lescId) return { ok: false, error: failure.refused }
  const lescId = typeInfo.lescId

  // The licence the caller saw must still be the licence on file, else the scan would describe a document that is gone.
  const current = await licenseState(admin, input.employeeId)
  if (!current) return { ok: false, error: failure.refused }
  if (current.licenseGeneration !== expectedGen) return { ok: false, error: STALE_DOCUMENT_ERROR, stale: true }

  // Scan-only update of the existing record; the stamp is the licence token the caller saw (any later move reads "old scan"). The token
  // comparison happens INSIDE the writer, under the record and employee locks, so an approval that lands between the read above and this
  // write cannot have its newer scan replaced: a moved token (or a vanished record) writes nothing and comes back 'stale' (R1-B2).
  const scanOnly = async (recordId: string): Promise<Result<{ id: string; created?: true }>> => {
    const { data: written, error, status } = await (admin as any).rpc('doc201_license_scan_only_write', {
      p_record_id: recordId, p_employee_id: input.employeeId, p_license_type_id: lescId, p_expected_generation: expectedGen,
      p_file_path: input.filePath, p_file_name: input.fileName, p_file_size: input.fileSize, p_mime_type: input.mimeType, p_updated_by: userId,
    })
    if (error) return { ok: false, ...writeFailure(error, status, failure) }
    if ((written as { status?: string } | null)?.status !== 'ok') return { ok: false, error: STALE_DOCUMENT_ERROR, stale: true }
    return { ok: true, data: { id: recordId } }
  }
  const findRecord = async (): Promise<{ id: string | null } | { failed: true }> => {
    const { data, error } = await (admin as any).from('employee_document_records').select('id')
      .eq('employee_id', input.employeeId).eq('document_type_id', lescId).maybeSingle()
    if (error) return { failed: true }
    return { id: (data?.id as string | undefined) ?? null }
  }

  let outcome: Result<{ id: string; created?: true }>
  const found = await findRecord()
  if ('failed' in found) return { ok: false, error: failure.refused }
  if (found.id) {
    outcome = await scanOnly(found.id)
  } else {
    const expiry = newExpiry ?? current.licenseExpiry
    if (!expiry) return { ok: false, error: 'Enter the licence expiry date to create the Security License record.' }
    const { data, error, status } = await (admin as any).rpc('doc201_manual_record_write', {
      p: {
        op: 'insert', doc201_type_ids: typeInfo.ids, employee_id: input.employeeId,
        row: {
          document_type_id: lescId, document_number: null, issue_date: null, expiry_date: expiry, remarks: null,
          updated_by: userId, created_by: userId,
          file_path: input.filePath, file_name: input.fileName, file_size: input.fileSize, mime_type: input.mimeType,
        },
        // Frozen with the expiry: the licence sync (and the scan stamp) compare against what the caller saw.
        prev_license: { expiry_date: expectedExpiry },
        // The licence token the caller saw (the pre-read above already refused a moved one); the writer re-checks it under its lock.
        seen_license_generation: expectedGen,
      },
    })
    if (!error) {
      const id = (data as ManualWriteResult | null)?.row?.id
      if (!id) return { ok: false, error: failure.refused }
      outcome = { ok: true, data: { id, created: true } }
    } else if (isLicenseChanged(error, status)) {
      return { ok: false, error: STALE_DOCUMENT_ERROR, stale: true }
    } else if (error.code === '23505' && isDefiniteRefusal(error, status)) {
      // Someone created the record between our read and our insert: re-read and attach the scan to it.
      const again = await findRecord()
      if ('failed' in again || !again.id) return { ok: false, error: failure.refused }
      outcome = await scanOnly(again.id)
    } else {
      return { ok: false, ...writeFailure(error, status, failure) }
    }
  }
  if (!outcome.ok) return outcome
  void logAuditEvent({
    action: 'employee.document.license_scan', resourceType: 'employee_document_records', resourceId: outcome.data?.id,
    metadata: { employee_id: input.employeeId, created: outcome.data?.created === true },
  }).catch(() => {})
  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return outcome
}

export async function deleteDocumentRecord(id: string): Promise<Result> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return gateRes
  const admin = createAdminClient()
  const typeInfo = await doc201TypeIds(admin)
  if (!typeInfo) return { ok: false, error: 'Could not delete the document — try again.' }
  const typeIds = typeInfo.ids
  // The function deletes the row and writes its history event in one transaction and hands back the removed row, so
  // the event describes exactly what went (zero rows = already gone: no event). A failed delete leaves the record and its file alone.
  const { data, error, status, retryLater } = await manualWrite(admin, gateRes.userId, {
    p: { op: 'delete', id, doc201_type_ids: typeIds },
  })
  if (retryLater) return { ok: false, error: TRY_AGAIN_MINUTE }
  if (error && isPendingRenewalRefusal(error, status)) return { ok: false, error: PENDING_RENEWAL_ON_DELETE }
  if (error) {
    return { ok: false, ...writeFailure(error, status, { verb: 'Delete', done: 'deleted', refused: 'Could not delete the document — try again.' }) }
  }
  // The removed record's file stays in storage: the database archived it in doc201_scan_history (edr_capture_scan_history), which now
  // owns the object (plan R7-1). Only a purge removes it.
  void logAuditEvent({ action: 'employee.document.delete', resourceType: 'employee_document_records', resourceId: id }).catch(() => {})
  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true }
}

/**
 * Mint a 1-hour signed URL for a stored document file (service-role).
 * `opts.download` sets the storage API's own `download` option, which stamps
 * a Content-Disposition: attachment header on the signed URL — a plain
 * `<a href>`/`window.open` on that URL then downloads instead of navigating,
 * with no client-side blob-fetch dance needed. Pass a filename to control
 * what the browser saves it as, or `true` to keep the stored name.
 *
 * Takes `employeeId` as well as the path, and asserts the path is inside that
 * employee's folder. This is the read-side half of the check `validateFileFields`
 * has always done on write — without it the service-role client would sign ANY
 * caller-supplied key in the bucket (96 live 201 documents), which is exactly
 * the "point employee A's record at employee B's scan" hazard that function's
 * own comment describes. Every call site already has the employee id to hand.
 *
 * Gated on the VIEW axis, not `requireDocumentEdit`: this is a read, so a
 * read-only admin must not be refused. Either section, mirroring
 * `listEmployeeDocuments` — the HR profile Documents tab and the Deployment
 * Expiring Files queue / renewals queue both open these files.
 */
export async function getDocumentSignedUrl(
  employeeId: string,
  filePath: string,
  opts?: { download?: boolean | string },
): Promise<Result<{ url: string }>> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewSection(access, 'human-resources') && !canViewSection(access, 'deployment')) {
    return { ok: false, error: 'You do not have access to employee documents.' }
  }
  if (!filePath) return { ok: false, error: 'No file.' }
  // A UUID only: the failure log below carries employeeId, so free text must never reach it.
  if (!employeeId || !UUID_RE.test(employeeId)) return { ok: false, error: 'No employee.' }
  if (!isEmployeeDocumentPath(filePath, employeeId)) {
    return { ok: false, error: 'Invalid file location.' }
  }
  const admin = createAdminClient()
  const { data, error } = await admin.storage.from(BUCKET)
    .createSignedUrl(filePath, 3600, opts?.download ? { download: opts.download } : undefined)
  if (error || !data) {
    // The raw storage text stays server-side; the client gets a fixed sentence.
    console.error('[documents] createSignedUrl failed', { employeeId, error })
    return { ok: false, error: 'Could not open the file — try again.' }
  }
  return { ok: true, data: { url: data.signedUrl } }
}
