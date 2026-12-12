// lib/doc201/renewal-scan.ts
//
// Which scan belongs to a RENEWAL (an employee_document_events row), for the "Scan" column of the Renewed guards table and the action
// that opens it. Server-only helper (no 'use server': it is not an action; the caller is gated). The question is "the file filed FOR the
// expiry this renewal set", NOT "whatever the record holds today": a later replacement of the current scan must not change an older row.
//
// Resolution order for an event (employee, document, new_expiry, submission_id), first hit wins:
//   1. the CURRENT record, when it carries this expiry (record expiry_date = new_expiry; LESC: employees.license_expiry_date), has a file,
//      and that file was filed for this version (file_generation = generation; LESC: file_license_generation = employees.license_generation).
//      An import that bumped the expiry without an upload, or a record whose file is an older generation, does NOT qualify.
//   2. a scan PROVEN to be filed for this expiry: first the CURRENT record's own file (the newest scan of that record, even when the record's
//      expiry or token has since moved on without an upload), then the newest non-purged doc201_scan_history row of that employee + document
//      whose file was PROVEN to be filed for this expiry (Security License: highest history id; every other document: archive time, then id). Neither for_expiry nor a generation stamp is the proof: the
//      capture trigger archives a scan under the record's expiry at ARCHIVE time, so a scan filed for E1 whose expiry was bumped to E2 without
//      an upload is archived as for_expiry = E2; and rows backfilled from the audit carry no stamp at all. Candidates are therefore read by
//      employee + document type (not by for_expiry) and judged by their proof. Unproven = not offered ("No scan for this renewal"); never a guess.
//      How a file is proven depends on the document:
//        - Security License (LESC): ONE source of truth, the table doc201_license_scan_proofs (record, file, licence expiry). A proof row is
//          written only by the validated writers (doc201_apply_renewal, doc201_manual_record_write, doc201_license_scan_only_write), at the end
//          of their transaction, when the record's stamp and expiry equal the employee's licence. There is NO backfill (owner decision
//          2026-11-12): scans filed before the table went live are unproven and never offered. A scan file F of record R is proven for the
//          renewal expiry X iff a proof row (R, F, X) exists. Step 2 (which past or lagging file is proven for an expiry) reads proof rows ONLY:
//          nothing there is inferred from the audit diff, the ledger or the live stamp. Step 1 (the CURRENT licence) still trusts the live stamp
//          (employees.license_expiry_date = X and the record's file_license_generation = employees.license_generation), without proofs: that is
//          deliberately how a scan of the current licence filed before deploy stays visible. The earlier design
//          inferred the proof from the document audit diff, the licence ledger's recorded_at and "kept stamps" (an update whose old_row and
//          new_row share token + expiry). Both inputs failed: the ledger's recorded_at and the audit's changed_at are both the transaction's
//          start, so a scan stamped with a not-yet-assigned token and the token assigned later in the SAME transaction looked proven (R2-B1; a
//          strict '<' would unprove every approval, which writes the record and then the employee in one transaction); and a kept stamp is also
//          what the plain attach path produces (a file_path UPDATE keeps the old stamp), so a scan attached after the licence moved on was
//          "proven" by its predecessor (R2-B2). The ledger table itself (doc201_license_versions) stays for the licence history; this reader
//          does not use it.
//          ORDER (Security License only): a record's archived scans are ordered by doc201_scan_history.id, never by superseded_at. The archive
//          trigger runs inside the record's row lock and inserts the row there, so the id follows the order the files were replaced in, whereas
//          superseded_at is the transaction START and can run backwards between two overlapping transactions. The newest proven scan of an
//          expiry is the proven row with the highest id. Every other document keeps archive time, then id.
//          ERA RULE (owner decision, #1868; Security License only). Once the licence has moved on, X's older proven scan F is not offered
//          unless the record's FIRST later file says X's era ended with F. A record's "later files" are its history rows with a higher id
//          than F (purged rows and any for_expiry, NULL included, count), in id order, then its current file (when it is another file than F).
//          F is offered ONLY IF ALL hold (the rule is additive: anything else is "none", and "none" also skips step 3):
//            (a) the first later file is absent, or has proof rows only for other expiries (it is another renewal's scan). One with no proof
//                row at all, or one proven for X (it is X's newer scan, here purged or outside the folder), means none;
//            (b) NO later file of the record, purged included, has a proof row for X;
//            (c) the two older checks below still pass: the record's current file is not stored against X without a proof row for X, and no
//                later archived row filed against X (or with an unknown for_expiry or archive time) lacks one. A proof row naming another
//                expiry exempts a file from both (R3-F1).
//          Step 1 is unchanged and deliberate: while X is still the employee's CURRENT licence and the record's file carries the current
//          token (a plain attach keeps the old stamp), step 1 answers with the current file. The rule governs steps 2+, after the licence moved.
//          Nothing is inferred (no guess from for_expiry, the ledger or the stamps): only proof rows decide. KNOWN LIMIT: the owner-only
//          scan-history backfill (migration 20261109150000) inserts without the record lock; it ran once, before any proof existed, so its
//          rows all have LOWER ids than any proven scan. A re-run after deploy would add unproven rows with HIGHER ids, which this rule reads
//          as later files (fail closed: "No scan for this renewal"). Do not re-run it.
//          A scan is NEVER offered in place of a newer one: when the record's CURRENT file is stored against this expiry (record expiry_date =
//          the renewal's) but has no proof row for it (a replacement attached by the plain path), an older proven scan of the same renewal is
//          superseded and the renewal shows "No scan for this renewal" (fail closed: not even the submission's upload is offered). The
//          same holds for a LATER archived file of the same record (archive time, then id) whose for_expiry is this expiry (or unknown) and
//          which has no proof row for it: a proven scan F is not offered while a newer unproven file filed against the same expiry exists,
//          archived (purged rows included) or current. A later one that is itself proven for X does not suppress F (it is the newest proven
//          scan and wins instead).
//          R3-F1: the licence can move on employees alone, leaving the record's expiry_date behind (still X while the employee is at Y). A
//          scan-only upload then is proven for Y (the employee's expiry) and the record keeps expiry X. Such a file is ANOTHER renewal's scan, so
//          it never supersedes X's older proven scan: not as the current file, and not as a later archived row (archived under the lagging
//          expiry X), because a proof row names a different expiry for it (its licence period ended). Only that explicit proof exempts a file.
//          A lagging file WITHOUT a proof (a manual or attach write that left the record's expiry behind) is not exempted: it is stored against X,
//          unproven, so X answers "none" (fail closed). The live stamp is never used to guess that it belongs to another renewal (step 1 uses it only
//          for the current licence).
//        - every other document: the record's audit trail (employee_document_records_audit): the row that WROTE the file (the record's INSERT
//          with that file_path, or an UPDATE whose changed_fields include file_path) holds, in new_row, the expiry the record had when the scan
//          was stored, and its document_type_id (which must be the file's own type). No record id, no such audit row, or two writes of the file
//          at different expiries = unproven.
//   3. submission-backed events only, last resort: the submission's original upload (the approve step copies it into <employee>/<doctype>/,
//      so 1 or 2 normally win).
// A lookup that ERRORS gives 'error', never "none": the caller prints "Scan unavailable", not "No scan for this renewal" (h19).
//
// Every read is chunked (<= 25 employees / submissions per .in(), h12) and each chunk is paged to the end with fetchAllRows (h17/h18: a
// chunk may answer more than the API's 1,000-row cap); a page that fails fails that chunk, which is a failed read, never "none".
import { isEmployeeDocumentPath } from '@/lib/storage/path-scope'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { DOC201_LESC_KEY } from '@/lib/doc201/expiry'
import type { Doc201RenewalSource } from '@/lib/doc201/renewal-events'

export type RenewalScanEvent = {
  id: string
  employeeId: string
  documentTypeId: string
  /** Grid key of the document ('lesc' = Security License: dates live on employees). */
  docKey: string
  newExpiry: string | null
  submissionId: string | null
}

export type RenewalScanFile = {
  filePath: string
  fileName: string | null
  mimeType: string | null
  from: 'record' | 'history' | 'submission'
}

export type RenewalScanLookup =
  | { state: 'found'; file: RenewalScanFile }
  | { state: 'none' }
  | { state: 'error' }

/** What a table row carries (plain data, no storage path): `unavailable` = the lookup failed, shown as "Scan unavailable". */
export type RenewalScanAvailability = 'available' | 'none' | 'unavailable'

/** The fixed texts of the scan cell / action (h34: never an exception text). */
export const RENEWAL_SCAN_NONE = 'No scan for this renewal'
export const RENEWAL_SCAN_UNAVAILABLE = 'Scan unavailable'
export const RENEWAL_SCAN_GONE = 'Scan no longer available'
/**
 * The "why" behind "No scan for this renewal" (the InfoPopover on the Renewed table's Scan cell). Security License text: scans uploaded on or
 * before 12 Nov 2026 (the day the proof table went live; ledger stamp 20261112061922 = 12 Nov 14:19 PHT) cannot be matched to a renewal.
 */
export const RENEWAL_SCAN_NONE_WHY_LESC =
  'No scan is proven to belong to this renewal. Security License scans uploaded on or before 12 Nov 2026 cannot be matched to a renewal, and a scan attached outside the renewal, 201 record or scan-upload screens (or replaced by such a file) carries no proof. The guard\'s current scan is on their 201 profile.'
export const RENEWAL_SCAN_NONE_WHY_DEFAULT = 'No scan was filed with this renewal, or a newer file without a matching record replaced it.'
/** An Excel-import renewal: the import updates dates only, so no scan can have come with it (the cause, whatever the document). */
export const RENEWAL_SCAN_NONE_WHY_IMPORT =
  "This renewal came from the Excel import, which updates dates only — no scan comes with it. Upload the scan on the guard's 201 profile."
/**
 * The text for a row: the renewal's source names the cause first (an import carries no scan, for any document); otherwise only the
 * Security License carries the proof-table explanation (by-hand and renewal-approval rows).
 */
export const renewalScanNoneWhy = (docKey: string, source: Doc201RenewalSource): string =>
  source === 'import' ? RENEWAL_SCAN_NONE_WHY_IMPORT : docKey === DOC201_LESC_KEY ? RENEWAL_SCAN_NONE_WHY_LESC : RENEWAL_SCAN_NONE_WHY_DEFAULT

const CHUNK = 25

const chunks = <T,>(items: readonly T[]): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK))
  return out
}

type Rec = {
  id: string; employee_id: string; document_type_id: string; expiry_date: string | null; file_path: string | null; file_name: string | null
  mime_type: string | null; generation: string | null; file_generation: string | null; file_license_generation: string | null
}
type Emp = { id: string; license_expiry_date: string | null; license_generation: string | null }
type Hist = {
  id: number; employee_id: string; record_id: string | null; document_type_id: string | null; doc_key: string | null
  file_path: string; file_name: string | null; mime_type: string | null; superseded_at: string | null; for_expiry: string | null
  purge_state: string | null
}
/** One employee_document_records_audit row that may have WRITTEN a file: the op, the changed fields and the record's row after the change. */
type Audit = {
  document_record_id: string; op: string; changed_fields: string[] | null; new_row: Record<string, unknown> | null
}
/** One doc201_license_scan_proofs row: the validated writer vouched that record `record_id` held `file_path` filed for the licence expiry `license_expiry`. */
type Proof = { id: number; record_id: string; employee_id: string; file_path: string; license_expiry: string }
type Sub = { id: string; employee_id: string; file_path: string | null; file_name: string | null; mime_type: string | null }

/**
 * One chunked read: rows and the keys of the chunks that failed (an error or throw on ANY page). `read` builds a FRESH query per call
 * (fetchAllRows pages it, ordered by the table's unique `id`); every table read here has one.
 */
async function readChunks<R>(keys: readonly string[], read: (chunk: string[]) => any): Promise<{ rows: R[]; failed: Set<string> }> {
  const rows: R[] = []
  const failed = new Set<string>()
  for (const chunk of chunks(keys)) {
    try {
      rows.push(...await fetchAllRows<R>(() => read(chunk)))
    } catch (error) {
      console.error('[doc201] renewal scan read', { error })
      chunk.forEach((k) => failed.add(k))
    }
  }
  return { rows, failed }
}

/** A file whose audit proof is wanted: a history row's, or a record's current one. */
type ProofTarget = { record_id: string; file_path: string }

/**
 * The audit rows that may have written the targets' files: per chunk of <= 25 targets ONE query (their records, op insert / update,
 * new_row.file_path one of the chunk's paths); whether a row really wrote the file (changed_fields) is judged in provenExpiry. `failed`
 * holds the record ids of a chunk that could not be read.
 */
async function readAudit(db: any, candidates: readonly ProofTarget[]): Promise<{ rows: Audit[]; failed: Set<string> }> {
  const rows: Audit[] = []
  const failed = new Set<string>()
  for (const chunk of chunks(candidates)) {
    const recordIds = [...new Set(chunk.map((h) => h.record_id))]
    const paths = [...new Set(chunk.map((h) => h.file_path))]
    try {
      rows.push(...await fetchAllRows<Audit>(() => db.from('employee_document_records_audit')
        .select('id, document_record_id, op, changed_fields, new_row')
        .in('document_record_id', recordIds).in('op', ['insert', 'update']).in('new_row->>file_path', paths)))
    } catch (error) {
      console.error('[doc201] renewal scan audit read', { error })
      recordIds.forEach((id) => failed.add(id))
    }
  }
  return { rows, failed }
}

/**
 * Is the history row of the event's document? The type id decides; doc_key is only the fallback for a row that lost its type id (the
 * archive keeps document_types.key, the event carries the grid key: 'security_license' <-> 'lesc'). A row that carries a type id is never
 * matched on its key (another type's scan would pass).
 */
function historyIsOfType(h: Hist, e: RenewalScanEvent): boolean {
  if (h.document_type_id) return h.document_type_id === e.documentTypeId
  return h.doc_key === (e.docKey === DOC201_LESC_KEY ? 'security_license' : e.docKey)
}

/**
 * The expiry the record had when the file at `filePath` was stored, from the audit row(s) that WROTE it (an INSERT with it, or an UPDATE
 * whose changed_fields include file_path): their new_row.expiry_date. The writing row must also carry `typeId` in new_row.document_type_id
 * (a record can be re-typed without a new file; a scan filed as another type is not this type's version, as in the SQL that reads the same
 * evidence). null = unproven (no such row, a write at another type, or writes that disagree on the expiry). Not used for the Security License
 * (its proof is doc201_license_scan_proofs).
 */
function provenExpiry(audit: readonly Audit[], recordId: string, filePath: string, typeId: string): string | null {
  const writes = audit.filter((a) => a.document_record_id === recordId && a.new_row?.file_path === filePath
    && (a.op === 'insert' || (a.op === 'update' && !!a.changed_fields?.includes('file_path'))))
  if (writes.some((a) => a.new_row?.document_type_id !== typeId)) return null
  const expiries = new Set(writes.map((a) => a.new_row?.expiry_date ?? null))
  if (expiries.size !== 1) return null
  const [only] = [...expiries]
  return typeof only === 'string' ? only : null
}

/** Was archive row `h` written after `f` (archive time, then id)? An archive time that cannot be read says yes: fail closed. */
function archivedLater(h: Hist, f: Hist): boolean {
  const a = h.superseded_at ? Date.parse(h.superseded_at) : NaN
  const b = f.superseded_at ? Date.parse(f.superseded_at) : NaN
  if (!Number.isFinite(a) || !Number.isFinite(b)) return true
  return a !== b ? a > b : h.id > f.id
}

/**
 * Resolve the scan of every event. `db` is a Supabase client that may read employee_document_records, employee_document_records_audit, employees, doc201_scan_history,
 * doc201_license_scan_proofs and doc201_renewal_submissions: the loader passes the caller's own (RLS-bound) client, the opening action passes the service-role client
 * AFTER its gate (it needs storage signing anyway), both behind the Renewed section gate.
 */
export async function resolveRenewalScans(db: any, events: readonly RenewalScanEvent[]): Promise<Map<string, RenewalScanLookup>> {
  const out = new Map<string, RenewalScanLookup>()
  if (events.length === 0) return out

  const employeeIds = [...new Set(events.map((e) => e.employeeId).filter(Boolean))]
  const typeIds = [...new Set(events.map((e) => e.documentTypeId).filter(Boolean))]
  const submissionIds = [...new Set(events.map((e) => e.submissionId).filter((s): s is string => !!s))]
  const lescEmployeeIds = [...new Set(events.filter((e) => e.docKey === DOC201_LESC_KEY).map((e) => e.employeeId))]
  // The renewals that can be answered from the past (the current record's own file, the scan history): they carry an expiry.
  const histEvents = events.filter((e) => !!e.newExpiry)
  const histEmployeeIds = [...new Set(histEvents.map((e) => e.employeeId))]
  const histTypeIds = [...new Set(histEvents.map((e) => e.documentTypeId).filter(Boolean))]

  const [recs, emps, hist, subs] = await Promise.all([
    readChunks<Rec>(employeeIds, (c) => db.from('employee_document_records')
      .select('id, employee_id, document_type_id, expiry_date, file_path, file_name, mime_type, generation, file_generation, file_license_generation')
      .in('employee_id', c).in('document_type_id', typeIds)),
    readChunks<Emp>(lescEmployeeIds, (c) => db.from('employees').select('id, license_expiry_date, license_generation').in('id', c)),
    histEmployeeIds.length === 0
      ? Promise.resolve({ rows: [] as Hist[], failed: new Set<string>() })
      : readChunks<Hist>(histEmployeeIds, (c) => db.from('doc201_scan_history')
        .select('id, employee_id, record_id, document_type_id, doc_key, file_path, file_name, mime_type, superseded_at, for_expiry, purge_state')
        .in('employee_id', c).or(`document_type_id.in.(${histTypeIds.join(',')}),document_type_id.is.null`)),
    readChunks<Sub>(submissionIds, (c) => db.from('doc201_renewal_submissions')
      .select('id, employee_id, file_path, file_name, mime_type').in('id', c)),
  ])

  // The files that could answer from the past: the history candidates AND the current files of the records of the same employee + type
  // (R3-F2: a current file whose expiry has since moved on is still the newest scan filed for the expiry it was filed for).
  // Purged / purge-pending rows are read too (they still show that a NEWER file existed on the record) but are never offered.
  const histCandidates = hist.rows.filter((h) => !h.purge_state && h.record_id && isEmployeeDocumentPath(h.file_path, h.employee_id)
    && histEvents.some((e) => e.employeeId === h.employee_id && historyIsOfType(h, e)))
  const curCandidates = recs.rows.filter((r) => r.id && r.file_path && isEmployeeDocumentPath(r.file_path, r.employee_id)
    && histEvents.some((e) => e.employeeId === r.employee_id && e.documentTypeId === r.document_type_id))
  const lescHistEvents = histEvents.filter((e) => e.docKey === DOC201_LESC_KEY)
  const otherHistEvents = histEvents.filter((e) => e.docKey !== DOC201_LESC_KEY)
  // Security License candidates are judged by the proof table (the employees that have such a candidate); every other document by its audit trail.
  const proofEmployeeIds = [...new Set([
    ...histCandidates.filter((h) => lescHistEvents.some((e) => e.employeeId === h.employee_id && historyIsOfType(h, e))).map((h) => h.employee_id),
    ...curCandidates.filter((r) => lescHistEvents.some((e) => e.employeeId === r.employee_id && e.documentTypeId === r.document_type_id)).map((r) => r.employee_id),
  ])]
  const [audit, proofs] = await Promise.all([
    readAudit(db, [
      ...histCandidates.filter((h) => otherHistEvents.some((e) => e.employeeId === h.employee_id && historyIsOfType(h, e)))
        .map((h) => ({ record_id: h.record_id!, file_path: h.file_path })),
      ...curCandidates.filter((r) => otherHistEvents.some((e) => e.employeeId === r.employee_id && e.documentTypeId === r.document_type_id))
        .map((r) => ({ record_id: r.id, file_path: r.file_path! })),
    ]),
    readChunks<Proof>(proofEmployeeIds, (c) => db.from('doc201_license_scan_proofs')
      .select('id, record_id, employee_id, file_path, license_expiry').in('employee_id', c)),
  ])

  // Was the file at `filePath` (of record `recordId`) filed for the event's expiry? 'unjudged' = the answer needs a read that failed (the audit
  // for the record, or for Security License the proofs of the employee): an error for the event, never "none" and never an older scan.
  type Verdict = 'proven' | 'unproven' | 'unjudged'
  const judge = (e: RenewalScanEvent, recordId: string, filePath: string, typeId: string): Verdict => {
    if (e.docKey === DOC201_LESC_KEY) {
      if (proofs.failed.has(e.employeeId)) return 'unjudged'
      return proofs.rows.some((p) => p.employee_id === e.employeeId && p.record_id === recordId && p.file_path === filePath && p.license_expiry === e.newExpiry)
        ? 'proven' : 'unproven'
    }
    if (audit.failed.has(recordId)) return 'unjudged'
    return provenExpiry(audit.rows, recordId, filePath, typeId) === e.newExpiry ? 'proven' : 'unproven'
  }

  const empById = new Map(emps.rows.map((e) => [e.id, e]))
  // R3-F1: a Security License file that belongs to ANOTHER renewal than the event's never supersedes this event's older proven scan (its era
  // ended; it is not a replacement for X). It belongs elsewhere only when a validated writer proved it for a different expiry (explicit
  // evidence; step 2 infers nothing from the live stamp, while step 1 below does trust it for the current licence). The licence can move on employees alone (import, manual licence write), leaving the
  // record's expiry lagging.
  const provenElsewhere = (e: RenewalScanEvent, recordId: string, filePath: string) =>
    proofs.rows.some((p) => p.employee_id === e.employeeId && p.record_id === recordId && p.file_path === filePath && p.license_expiry !== e.newExpiry)
  const proofRowsOf = (e: RenewalScanEvent, recordId: string, filePath: string) =>
    proofs.rows.filter((p) => p.employee_id === e.employeeId && p.record_id === recordId && p.file_path === filePath)
  // R-14, the era rule (see the header): may the proven archived scan `f` still be offered for the event's expiry X?
  const eraAllowsOffer = (e: RenewalScanEvent, f: Hist): boolean => {
    const later = [
      ...hist.rows.filter((h) => h.employee_id === e.employeeId && h.record_id === f.record_id && historyIsOfType(h, e) && h.id > f.id)
        .sort((a, b) => a.id - b.id).map((h) => ({ recordId: h.record_id!, filePath: h.file_path })),
      ...recs.rows.filter((r) => r.employee_id === e.employeeId && r.id === f.record_id && !!r.file_path && r.file_path !== f.file_path)
        .map((r) => ({ recordId: r.id, filePath: r.file_path! })),
    ]
    if (later.length === 0) return true
    const [first, ...rest] = later
    const firstProofs = proofRowsOf(e, first.recordId, first.filePath)
    if (firstProofs.length === 0 || firstProofs.some((p) => p.license_expiry === e.newExpiry)) return false
    return !rest.some((l) => proofRowsOf(e, l.recordId, l.filePath).some((p) => p.license_expiry === e.newExpiry))
  }
  const recsFor = (empId: string, typeId: string) => recs.rows.filter((r) => r.employee_id === empId && r.document_type_id === typeId)
  const subById = new Map(subs.rows.map((s) => [s.id, s]))

  for (const e of events) {
    const lesc = e.docKey === DOC201_LESC_KEY
    if (recs.failed.has(e.employeeId) || (lesc && emps.failed.has(e.employeeId))) { out.set(e.id, { state: 'error' }); continue }

    // 1. the current record, when its file was filed for THIS expiry.
    if (e.newExpiry) {
      const emp = lesc ? empById.get(e.employeeId) : undefined
      const current = recsFor(e.employeeId, e.documentTypeId).find((r) => {
        if (!r.file_path || !isEmployeeDocumentPath(r.file_path, e.employeeId)) return false
        if (lesc) {
          return !!emp && emp.license_expiry_date === e.newExpiry && emp.license_generation != null && r.file_license_generation === emp.license_generation
        }
        return r.expiry_date === e.newExpiry && r.generation != null && r.file_generation === r.generation
      })
      if (current) {
        out.set(e.id, { state: 'found', file: { filePath: current.file_path!, fileName: current.file_name, mimeType: current.mime_type, from: 'record' } })
        continue
      }

      // 2. a scan whose file was proven (audit; Security License: the proof table) to be filed for this expiry.
      // 2a. the current record's file (its expiry has moved on, or its token is stale, but the file itself was filed for this expiry): it is
      // newer than any archived scan of that record, so it wins. One that could not be judged (a proof / audit read failed) is an error, never the older scan.
      const mineNow = recsFor(e.employeeId, e.documentTypeId).filter((r) => !!r.id && !!r.file_path && isEmployeeDocumentPath(r.file_path, e.employeeId))
      const verdicts = mineNow.map((r) => ({ r, v: judge(e, r.id, r.file_path!, r.document_type_id) }))
      const proven = verdicts.find((x) => x.v === 'proven')?.r
      if (proven) {
        out.set(e.id, { state: 'found', file: { filePath: proven.file_path!, fileName: proven.file_name, mimeType: proven.mime_type, from: 'record' } })
        continue
      }
      if (verdicts.some((x) => x.v === 'unjudged')) { out.set(e.id, { state: 'error' }); continue }

      // 2b. the newest kept scan history row proven for this expiry: archive time (superseded_at) first, the row id breaking a tie.
      if (hist.failed.has(e.employeeId)) { out.set(e.id, { state: 'error' }); continue }
      const mine = hist.rows.filter((h) => !h.purge_state && h.employee_id === e.employeeId && historyIsOfType(h, e)
        && !!h.record_id && isEmployeeDocumentPath(h.file_path, e.employeeId))
      const judged = mine.map((h) => ({ h, v: judge(e, h.record_id!, h.file_path, h.document_type_id ?? e.documentTypeId) }))
      // Security License: highest id (R-2: superseded_at is the transaction start and can run backwards); every other document: archive time, then id.
      const older = judged.filter((x) => x.v === 'proven').map((x) => x.h)
        .sort(lesc ? (a, b) => b.id - a.id : (a, b) => (b.superseded_at ?? '').localeCompare(a.superseded_at ?? '') || b.id - a.id)[0]
      if (older) {
        // Security License: the era rule (R-14, additive to the two checks below). A none here also skips step 3.
        if (lesc && !eraAllowsOffer(e, older)) { out.set(e.id, { state: 'none' }); continue }
        // Security License: a proven archived scan is superseded by the record's CURRENT file when that file is stored against this very expiry
        // but carries no proof for it (a replacement attached by the plain path after the licence moved on): that newer file is the record's
        // real scan, so the older one is not offered in its place, and nothing else is either (not even the submission's upload). Not when
        // that file is another renewal's (R3-F1: it has a proof row for a different expiry).
        if (lesc && verdicts.some((x) => x.r.expiry_date === e.newExpiry && !provenElsewhere(e, x.r.id, x.r.file_path!))) {
          out.set(e.id, { state: 'none' }); continue
        }
        // ... and by any LATER archived file of the same record filed against this expiry that has no proof for it (an attach that a later
        // replacement or renewal archived), unless a proof row names a different expiry for it (archived under the record's lagging expiry, it is
        // that other renewal's scan: R3-F1). A NULL for_expiry, or an archive time that cannot be read, counts as "could be": fail closed.
        if (lesc && hist.rows.some((h) => h !== older && h.employee_id === e.employeeId && h.record_id === older.record_id && historyIsOfType(h, e)
          && (h.for_expiry == null || h.for_expiry === e.newExpiry) && archivedLater(h, older)
          && judge(e, h.record_id!, h.file_path, h.document_type_id ?? e.documentTypeId) !== 'proven'
          && !provenElsewhere(e, h.record_id!, h.file_path))) {
          out.set(e.id, { state: 'none' }); continue
        }
        out.set(e.id, { state: 'found', file: { filePath: older.file_path, fileName: older.file_name, mimeType: older.mime_type, from: 'history' } })
        continue
      }
      // a history row we could not judge (audit or proof read failed) is an error, not "none"
      if (judged.some((x) => x.v === 'unjudged')) { out.set(e.id, { state: 'error' }); continue }
    }

    // 3. a submission-backed renewal: the submission's own upload.
    if (e.submissionId) {
      if (subs.failed.has(e.submissionId)) { out.set(e.id, { state: 'error' }); continue }
      const s = subById.get(e.submissionId)
      if (s && s.employee_id === e.employeeId && s.file_path && isEmployeeDocumentPath(s.file_path, e.employeeId)) {
        out.set(e.id, { state: 'found', file: { filePath: s.file_path, fileName: s.file_name, mimeType: s.mime_type, from: 'submission' } })
        continue
      }
    }
    out.set(e.id, { state: 'none' })
  }
  return out
}

/** The per-row availability flag the Renewed loader attaches (one probe per page; no storage path leaves the server). */
export async function probeRenewalScans(db: any, events: readonly RenewalScanEvent[]): Promise<Map<string, RenewalScanAvailability>> {
  const out = new Map<string, RenewalScanAvailability>()
  let resolved: Map<string, RenewalScanLookup>
  try {
    resolved = await resolveRenewalScans(db, events)
  } catch (error) {
    console.error('[doc201] probeRenewalScans', { error })
    for (const e of events) out.set(e.id, 'unavailable')
    return out
  }
  for (const e of events) {
    const r = resolved.get(e.id)
    out.set(e.id, !r || r.state === 'error' ? 'unavailable' : r.state === 'found' ? 'available' : 'none')
  }
  return out
}
