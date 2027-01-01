import * as XLSX from 'xlsx'
import type { Doc201DocKey, Doc201PerTypeStats } from './expiry'

// Moved to ./expiry (client-safe module — no xlsx). Re-exported here so the
// importer side (parse/match/diff, admin import UI) keeps its imports.
export { DOC201_DOC_KEYS, type Doc201DocKey } from './expiry'

/** Case-insensitive header keyword → doc key. Order-independent, tolerant of
 *  the file's odd "Neuro- Psychiatric" spacing. Each matcher must hit exactly
 *  one Expiration column (validated in parse).
 *
 *  `optional: true` means the column may be absent from the file: parse leaves
 *  every row's value null instead of throwing, and names the column in
 *  Doc201ParseResult.absentOptionalColumns so the preview can say so out loud.
 *  The five originals are required — a file missing one of those is not a 201
 *  export and should fail loudly. */
export const DOC201_HEADER_MATCHERS: { key: Doc201DocKey; test: (norm: string) => boolean; optional?: true }[] = [
  { key: 'neuro_psych',       test: (h) => h.includes('neuro') && h.includes('expiration') },
  { key: 'drug_test',         test: (h) => h.includes('drug') && h.includes('expiration') },
  { key: 'nbi_clearance',     test: (h) => h.includes('nbi') && h.includes('expiration') },
  { key: 'barangay_clearance',test: (h) => h.includes('barangay') && h.includes('expiration') },
  { key: 'police_clearance',  test: (h) => h.includes('police') && h.includes('expiration') },
  // Real header: "Medical Result (APE) Expiration". The parentheses are load-
  // bearing — a bare 'ape' substring also matches "landscape" and "shape".
  { key: 'medical_cert',      test: (h) => h.includes('(ape)') && h.includes('expiration'), optional: true },
  // Real header: "Medical Result (Chest PA) Expiration".
  { key: 'chest_xray',        test: (h) => h.includes('chest pa') && h.includes('expiration'), optional: true },
  // Real header: "License Training Certificates Expiration". ANCHORED to it (not substrings): a variant ("Previous License Training Certificates
  // Expiration", "Driver License Training Expiration", first aid) is not this certificate and is left unread, named in the unread-column notice.
  // Optional: exports before the certificate was added lack the column.
  { key: 'training_sbr',      test: (h) => /^license training certificates? expiration( date)?$/.test(h), optional: true },
]

/** Security licence (LESC) rides its own channel, NOT DOC201_HEADER_MATCHERS.
 *  It is deliberately not a Doc201DocKey: the eight above live in
 *  employee_document_records, whereas LESC's expiry lives on
 *  employees.license_expiry_date (see expiry.ts DOC201_LESC_KEY and
 *  portal-rows.ts lescRecords). Keeping it separate is what stops a ninth key
 *  rippling through every grid, label map and RPC.
 *
 *  OPTIONAL by design — the column only appeared in the 2026-07-23 export
 *  onward. Older files must still import, so parse leaves licenseExpiry null
 *  when it is absent rather than throwing. */
export const DOC201_LESC_HEADER_MATCHER = {
  test: (h: string) => h.includes('security') && h.includes('license') && h.includes('expiration'),
}

/** Columns the parser tolerates being absent, and how to name them to a human.
 *  Used by the import preview to list what a given file did not carry — loud
 *  enough to catch a renamed header at source, forgiving enough that an
 *  archival re-import of an older export still works. */
export type Doc201OptionalColumnKey = 'medical_cert' | 'chest_xray' | 'training_sbr' | 'lesc'
export const DOC201_OPTIONAL_COLUMN_LABELS: Record<Doc201OptionalColumnKey, string> = {
  medical_cert: 'Annual Physical Exam (APE)',
  chest_xray: 'Chest X-Ray (PA)',
  training_sbr: 'License Training Certificate',
  lesc: 'Security License (LESC)',
}

/** Normalized identity headers required in the file (exact-match after normalize). */
export const DOC201_IDENTITY_HEADERS = [
  'status', 'guard code', 'name', 'position', 'latest detachment', 'city', 'region', 'payroll batch',
] as const

export interface Doc201ParsedRow {
  /** 1-based data-row number (excludes header) for audit/preview. */
  rowIndex: number
  /** Trimmed guard code, or null when blank. */
  guardCode: string | null
  /** Raw name from the file (display). */
  name: string
  /** The file's own Status column — informational only; DB status is canonical. */
  fileStatus: string | null
  /** "Latest Detachment" text from the file (display for unmatched audit). */
  detachmentName: string | null
  /** YYYY-MM-DD or null per doc key. */
  expiries: Record<Doc201DocKey, string | null>
  /** Security licence expiry (YYYY-MM-DD), or null when the cell is blank OR
   *  the file predates the column entirely. Destined for
   *  employees.license_expiry_date, not employee_document_records. */
  licenseExpiry: string | null
}

export interface Doc201ParseResult {
  rows: Doc201ParsedRow[]
  totalRows: number
  /** Optional columns this file did not carry (see
   *  DOC201_OPTIONAL_COLUMN_LABELS). Empty for a current 24-column export. */
  absentOptionalColumns: Doc201OptionalColumnKey[]
  /** Headers (file's own text, file order) that mention an expiry but that the
   *  import does not read. Empty for a current export without extra date columns. */
  ignoredDateColumns: string[]
}

/** Thrown by parse when the file shape is wrong (missing headers, no sheet). */
export class Doc201ParseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'Doc201ParseError'
  }
}

/** Excel serial (1900 date system) → 'YYYY-MM-DD', calendar-component based so
 *  there is zero timezone drift (parse_date_code returns y/m/d directly). */
export function excelSerialToISODate(serial: number): string | null {
  if (typeof serial !== 'number' || !Number.isFinite(serial) || serial <= 0) return null
  const d = XLSX.SSF.parse_date_code(serial)
  if (!d || !d.y) return null
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.y}-${pad(d.m)}-${pad(d.d)}`
}

/** Lowercase, trim, collapse internal whitespace. Used for header + name matching. */
export function normalizeName(value: unknown): string {
  if (value === null || value === undefined) return ''
  return String(value).toLowerCase().replace(/\s+/g, ' ').trim()
}

/** Extract a YYYYMMDD date token from a 201-list filename → 'YYYY-MM-DD'.
 *  Anchored to an EXACTLY-8-digit run (lookaround excludes longer numbers like
 *  unix timestamps) and validated (year 2000-2099, a real calendar day), so
 *  an unrelated digit run can't yield a bogus date that would corrupt the diff. */
export function parseDoc201FileDate(filename: string): string | null {
  return inspectDoc201FileDate(filename).date
}

/** Like parseDoc201FileDate, but also says when the filename carries a
 *  plausible-looking date that is not a real calendar day (20260931), so the
 *  preview can name it instead of claiming the name has no date at all.
 *  `invalidDigits` is set ONLY for year 2000-2099, month 1-12, day 1-31 that
 *  fails the calendar round-trip, formatted as text 'YYYY-MM-DD' (never turned
 *  into a Date). Anything else implausible (12345678, 20261350) stays null/null. */
export function inspectDoc201FileDate(filename: string): { date: string | null; invalidDigits: string | null } {
  const m = filename.match(/(?<![0-9])(\d{8})(?![0-9])/)
  if (!m) return { date: null, invalidDigits: null }
  const s = m[1]
  const y = Number(s.slice(0, 4)), mo = Number(s.slice(4, 6)), d = Number(s.slice(6, 8))
  if (y < 2000 || y > 2099 || mo < 1 || mo > 12 || d < 1 || d > 31) return { date: null, invalidDigits: null }
  const text = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`
  // A real calendar day only: 20260931 / 20260229 would otherwise reach the `date`
  // column (insert error) or roll over (Nov 31 → Dec 1). Round-trip at noon UTC.
  const t = new Date(Date.UTC(y, mo - 1, d, 12))
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return { date: null, invalidDigits: text }
  return { date: text, invalidDigits: null }
}

/** Batch stats snapshot (jsonb on doc201_import_batches.stats). */
export interface Doc201UnmatchedRow {
  rowIndex: number
  guardCode: string | null
  name: string
  detachmentName: string | null
  reason: 'no_match' | 'ambiguous_name'
}
/** One file row listed under a guard code that several different people share. */
export interface Doc201SharedCodeRow {
  rowIndex: number
  name: string
  fileStatus: string | null
}
/** What the import does with one row of a shared code the app does not know. */
export interface Doc201SharedCodeRowOutcome {
  rowIndex: number
  effect: 'applied' | 'skipped_terminal' | 'unmatched'
  /** The guard this row's name matched; null when unmatched. */
  guardName: string | null
  /** Applied rows only: true when this row survives the per-guard dedupe. When
   *  false, `supersededByRowIndex` is the row that is written for that guard. */
  used: boolean
  supersededByRowIndex?: number
  /** Unmatched rows only: why matchRow found no guard (absent on older batches). */
  reason?: Doc201UnmatchedRow['reason']
}
/** A guard code that appears on 2+ file rows carrying DIFFERENT names (HR reuses
 *  old codes). Matching is by code and the last row per guard wins, so the row
 *  the import applies may belong to a different person than the app's guard. */
export interface Doc201SharedCodeGroup {
  guardCode: string
  /** Every file row under this code, in file order. */
  rows: Doc201SharedCodeRow[]
  /** Row number the import applies for this group's guard. For an 'applied'
   *  group that is the row that survives the per-guard dedupe (normally the last
   *  row of the code); for a skipped/unmatched group nothing is applied and it is
   *  the last row, i.e. the one that WOULD be used. */
  usedRowIndex: number | null
  /** What the app holds for this code; null when no guard has it. */
  app: { fullName: string | null; status: string | null } | null
  /** What the import does with the used row. For a code the app does not know
   *  (`rowOutcomes` set) it summarises the rows: the common outcome, or 'mixed'. */
  effect: 'applied' | 'skipped_terminal' | 'unmatched' | 'mixed'
  /** Only when NO guard in the app has this code. Then each row falls back to a
   *  name match on its own, so rows resolve independently (different guards, or
   *  none) and there is no single used row (`usedRowIndex` is null). One entry
   *  per row, in file order. */
  rowOutcomes?: Doc201SharedCodeRowOutcome[]
  /** Set when the row the import actually applies lies OUTSIDE this group: a later
   *  row under another code resolved to the same guard (by name) and won the
   *  per-guard dedupe. Then no row of the group is the used one. */
  usedRowOutsideGroup?: { rowIndex: number; guardCode: string | null; name: string }
  /** The used row's name equals the name of the guard it resolved to. False on
   *  an 'applied' group means a different person's dates will be written. */
  usedRowMatchesApp: boolean
}
export interface Doc201SharedCodes {
  groups: Doc201SharedCodeGroup[]
  /** Extra rows under a code whose rows all carry the SAME name (harmless). */
  identicalRepeats: number
}
/** A row that matched a guard BY CODE but whose file name is clearly someone
 *  else's (no surname token in common with the app's name). The import applies
 *  its dates to the app's guard, so the admin is told before confirming. */
export interface Doc201CodeNameMismatch {
  /** The employee the code resolved to. Compared at confirm time (never shown):
   *  a code that moved to a same-named guard must not pass as "already seen". */
  employeeId: string
  guardCode: string
  rowIndex: number
  fileName: string
  app: { fullName: string | null; status: string | null }
}
/** HR's file marks a guard as permanently out (resigned, dismissed, backed out,
 *  AWOL permanent, deceased) while the app still has the guard active. Purely
 *  informational: the import never changes a status, the admin records the exit. */
export interface Doc201StatusDisagreement {
  employeeId: string
  guardCode: string | null
  rowIndex: number
  fileName: string
  /** HR's raw Status text for the row. */
  fileStatus: string
  appFullName: string | null
  appStatus: string | null
}
/** Where an uploaded file came from (doc201_import_batches.source). Only an old-system file is held back by the dates HR's
 *  tracker sheet corrected. */
export type Doc201ImportSource = 'old_system' | 'tracker_sheet'
export const DOC201_SOURCE_LABELS: Record<Doc201ImportSource, string> = {
  old_system: "HR's old system",
  tracker_sheet: "HR's tracker sheet",
}

/** One paper an old-system file disagreed with where the app kept the tracker sheet's date, resolved for display. */
export interface Doc201TrackerDateKeptRow {
  employeeId: string
  documentTypeId: string
  guardName: string
  guardCode: string | null
  docLabel: string
  /** The date on record — kept. */
  existing: string
  /** The file's date — not saved unless the person accepts it. */
  incoming: string
  /** old_date: the file still has the date the sheet replaced. new_date: a date neither of them had. */
  kind: 'old_date' | 'new_date'
}

export interface Doc201BatchStats {
  rowsRead: number
  matchedByCode: number
  matchedByName: number
  unmatched: number
  unmatchedRows: Doc201UnmatchedRow[]
  /** Guard codes shared by different people in the file. Optional: batches
   *  staged or committed before this existed lack it — readers default to
   *  empty. */
  sharedCodes?: Doc201SharedCodes
  /** Code matches whose file name is a different person (see
   *  Doc201CodeNameMismatch). Optional: older batches lack it. */
  codeNameMismatches?: Doc201CodeNameMismatch[]
  /** Guards HR's file marks as permanently out that the app still has active
   *  (see Doc201StatusDisagreement). Informational. Optional: older batches
   *  lack it — readers default to empty. */
  statusDisagreements?: Doc201StatusDisagreement[]
  skippedTerminal: number
  /** Rows INSERTed into employee_document_records (the eight 201 doc types).
   *  Excludes the security-licence channel — see licensesCreated. */
  recordsCreated: number
  /** Rows UPDATEd in employee_document_records. Excludes licences. */
  recordsUpdated: number
  /** First `employees.license_expiry_date` written for a guard (LESC).
   *  A SEPARATE storage channel: the licence lands on a column of `employees`,
   *  not a row in employee_document_records, so it is counted apart from
   *  recordsCreated. Folding the two made the 2026-07-27 import report "2,220
   *  created" for what was really 242 document rows + 1,978 licence writes. */
  licensesCreated: number
  /** Existing `employees.license_expiry_date` changed to a new date. */
  licensesUpdated: number
  /** Per-doc-type created / updated / already-expired-on-arrival breakdown.
   *  Optional at the type level because a commit_plan staged by an older
   *  deploy carries no per-type map — readers default via zeroPerTypeStats(). */
  perType?: Doc201PerTypeStats
  /** Optional columns the source file did not carry (APE / Chest PA / Training / LESC).
   *  Persisted here — NOT only in parsed_payload — because every freshness
   *  reader selects `stats` already, whereas parsed_payload is ~660 KB of
   *  parsed rows per batch and is documented as clearable.
   *
   *  Optional at the type level: batches committed before 2026-08-13 have no
   *  such key. `undefined` means "not recorded", which computeDoc201Freshness
   *  reads as "carried everything" — correct for every export that predates
   *  the 2026-08-12 file that first dropped a column. */
  absentOptionalColumns?: Doc201OptionalColumnKey[]
  /** Expiry-date columns in the file that the import does not read. Absent on
   *  batches committed before this existed — readers use `?? []`. */
  ignoredDateColumns?: string[]
  renewed: number
  newlyExpired: number
  wentBlank: number
  /** null = the count after the save could not be read. Show it as not available, never as 0. */
  totalExpiredActiveScope: number | null
  renewalConflicts: number
  /** Dates an old-system file disagreed with and the app kept because HR's tracker sheet corrected them. Absent on batches
   *  committed before this existed — readers use `?? 0`. */
  trackerDatesKept?: number
  /** Expiries the file moved EARLIER than the one on record (written anyway;
   *  warning only). Absent on batches committed before this existed — readers
   *  use `?? 0`. */
  datesMovedEarlier?: number
  /** Writes the commit left alone because the record or licence no longer held
   *  the value the plan was staged against (edited or renewed since). Written
   *  at commit; absent on batches committed before this existed. */
  skippedChangedSinceStaged?: number
}
