// Shared types for the quarterly org-chart importer. Pure — no server imports,
// safe to use from client + tests.
import type { OlderFile } from './file-date'

// One parsed store row from either parser, normalized to mcdo_stores' columns.
export type NormalizedStoreRow = {
  store_code: string
  store_name: string
  region: string | null
  pc: string | null
  om_name: string | null
  om_phone: string | null
  om_email: string | null
  oc_name: string | null
  oc_phone: string | null
  oc_email: string | null
  rgm_name: string | null
  rgm_contact: string | null
  rgm_email: string | null
}

// A row/cell the parser could not confidently interpret. Surfaced in the
// preview's "Parse warnings" section — never silently dropped.
export type ParseWarning = {
  sheet: string | null
  rowRef: string        // e.g. "row 20" or a running label
  reason: string        // human-readable
  raw: string           // raw cell dump for the admin to eyeball
  rescuable?: boolean   // false for derived hints (e.g. email-domain) that aren't a skipped row
}

export type ParseResult = {
  rows: NormalizedStoreRow[]
  warnings: ParseWarning[]
  /** Fields the file provably did not carry. Only the header-named CSV path can
   *  prove this; the positional xlsx path always returns []. */
  absentFields: ImportField[]
  presenceBasis: 'header' | 'inferred'
  /** Tabs withheld for a shifted layout. Always [] on the CSV path. */
  layoutSuspectSheets: LayoutSuspectSheet[]
  /** Positional tabs whose name matched but which yielded no stores at all.
   *  Their stores can't be identified, so closures are paused file-wide. */
  zeroStoreSheets: string[]
  /** storeKey() of every withheld store, so the diff can exempt them from
   *  closure. Trustworthy because a shift leaves the identity columns
   *  (store_code, store_name) to the LEFT of the insertion, hence correct. */
  heldOutKeys: string[]
}

// The org-chart-OWNED fields — the only fields the importer compares & writes.
// (store_code is deliberately NOT here: it is identity. It is rewritten only by
// an explicit, paired `recode` — see ChangedRow — never as a field change, so
// column blanking and field diffs never see it. agency/detachment_id/
// manually_edited are OURS and never touched by import.)
export const IMPORT_FIELDS = [
  'store_name', 'region', 'pc',
  'om_name', 'om_phone', 'om_email',
  'oc_name', 'oc_phone', 'oc_email',
  'rgm_name', 'rgm_contact', 'rgm_email',
] as const
export type ImportField = (typeof IMPORT_FIELDS)[number]

export const IMPORT_FIELD_LABELS: Record<ImportField, string> = {
  store_name: 'Store name', region: 'Region', pc: 'PC',
  om_name: 'OM name', om_phone: 'OM phone', om_email: 'OM email',
  oc_name: 'OC name', oc_phone: 'OC phone', oc_email: 'OC email',
  rgm_name: 'RGM name', rgm_contact: 'RGM contact', rgm_email: 'RGM email',
}

// Leading zeros are not significant: the chart writes "38" where the DB holds
// "038". Only the key ignores them — stored codes are never rewritten for it.
export function normalizeCode(code: string): string {
  const t = (code ?? '').trim()
  return t.replace(/^0+(?=.)/, '')
}

// Name as compared for same-store pairing: trim, lowercase, collapse spaces.
export function normalizeName(name: string): string {
  return (name ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
}

// Composite key — store_code is NOT globally unique (3 known collisions), so we
// key on (store_code, lower(store_name)), matching the mcdo_stores unique index.
// The name goes through normalizeName (trim, lowercase, collapsed whitespace) so the
// key and the same-name pairing in diff.ts can never disagree about two spellings.
export function storeKey(code: string, name: string): string {
  return `${normalizeCode(code)}|${normalizeName(name)}`
}

// Existing DB row shape the diff needs (subset of mcdo_stores).
export type ExistingStore = {
  id: string
  store_code: string
  store_name: string
  region: string | null
  pc: string | null
  om_name: string | null; om_phone: string | null; om_email: string | null
  oc_name: string | null; oc_phone: string | null; oc_email: string | null
  rgm_name: string | null; rgm_contact: string | null; rgm_email: string | null
  manually_edited: boolean
  closed_at: string | null
  // PR C — captured for the undo pre-image; ignored by the diff.
  source_quarter?: string | null
  last_imported_at?: string | null
  updated_at?: string | null
  // PR D — the store's linked detachment (needed to route SA/offboarding notifs).
  detachment_id?: string | null
  // The newest hand edit among manually edited rows is read from the SAME array the commit function re-proves (REV 2).
  edited_at?: string | null
}

export type FieldChange = { field: ImportField; from: string | null; to: string | null }

// One import field's blanking verdict for this file. `absent` means the column
// is not in the file at all (a header is missing, or every holder blanked);
// `partial` means some holders blanked and some did not.
export type ColumnBlanking = {
  field: ImportField
  status: 'partial' | 'absent'
  /** Existing rows present in this file that currently hold a value. */
  hadValue: number
  /** Of those, how many the file blanks. */
  blanked: number
  /** 'header' = proved by a missing CSV header; 'inferred' = deduced from the data. */
  basis: 'header' | 'inferred'
  /** Affected stores, capped — the preview lists them and the plan crosses the RSC boundary. */
  stores: { code: string; name: string }[]
  alsoMissingLastImport: boolean
  previousQuarter: string | null
}

// A tab whose columns appear to have shifted (a column was inserted upstream).
// Its rows are WITHHELD — not imported, and not counted as closures.
export type LayoutSuspectSheet = {
  sheet: string
  /** Stores withheld from this tab. */
  storeCount: number
  checked: number
  malformed: number
}

/** An existing store whose code a NEW row reuses. */
export type ReusedCode = {
  id: string; store_code: string; store_name: string
  /** true = already closed in the DB; false = an open row this same import closes. */
  closedAlready: boolean
  detachmentId: string | null
  /** Resolved by the actions (one chunked read); absent in the pure diff or when the read failed. */
  detachmentName?: string | null
}
export type NewRow = {
  key: string; row: NormalizedStoreRow
  /** The operator forced this file row to import as a new store (forceNewKeys), skipping the
   *  recode / rename pairing it would otherwise have got. */
  forcedNew?: true
  /** For a forced row: the existing store it would pair with if un-forced. */
  pairableWith?: { id: string; store_code: string; store_name: string }
  /** The new row's code is the code of a closed store (or one this import closes). */
  reusesCodeOf?: ReusedCode
}
/** How a fallback pairing was made: same name / new code, or same code / new name. */
export type PairedBy = 'recode' | 'rename'
/** The store's code changed between charts (same name, new code). Tracked apart
 *  from `changes` because store_code is identity, not an editable import field. */
export type CodeChange = { from: string; to: string }
export type ChangedRow = {
  /** The EXISTING row's key — what conflict decisions and presentKeys use. */
  key: string; id: string; row: NormalizedStoreRow
  /** storeKey of the FILE row when it differs from `key` (a recode or rename
   *  pairing). Preview edit/remove act on the parsed file row, so they need it. */
  fileKey?: string
  /** Set with fileKey: which fallback pass paired this file row to the existing one. */
  pairedBy?: PairedBy
  changes: FieldChange[]
  recode?: CodeChange
  reopen: boolean          // existing row was closed_at != null and is back
}
export type ReopenedRow = {
  key: string; id: string; row: NormalizedStoreRow; changes: FieldChange[]
  fileKey?: string
  pairedBy?: PairedBy
  recode?: CodeChange
}
export type ClosedRow = { key: string; id: string; store_code: string; store_name: string }

export type CompletenessInfo = {
  parsedPresent: number
  currentActive: number
  closuresPaused: boolean        // tier 1: file looks partial → no closures
  closeConfirmRequired: boolean  // tier 2: notable closures → explicit confirm
}

export type ImportPlan = {
  quarter: string
  newRows: NewRow[]
  changedClean: ChangedRow[]
  changedConflict: ChangedRow[]   // existing.manually_edited && has changes
  reopened: ReopenedRow[]
  closed: ClosedRow[]
  unchangedCount: number
  warnings: ParseWarning[]
  completeness: CompletenessInfo
  columnBlanking: ColumnBlanking[]
  /** Fields whose blanks the operator opted into applying. Server-validated:
   *  only a `partial` field can ever appear here. */
  blanksApplied: ImportField[]
  layoutSuspectSheets: LayoutSuspectSheet[]
  /** The file was saved before the live store data: applying it would roll stores back. Set by the
   *  actions (it needs the live data's date), not by the pure diff. */
  olderFile?: OlderFile
  // internal: keys present in the file this run (used by presentUnchangedIds)
  _presentKeys?: Set<string>
}

// A conflict-resolution decision passed from preview → commit.
export type ConflictDecision = {
  key: string; take: 'mine' | 'file'
  /** For 'file': `conflictSeen` of the field changes the operator saw on that row. The server takes the file's values only while the row still shows exactly these. */
  seen?: string
}
/** What a File decision is bound to: the fields, current values and file values a conflict row showed. A blank clear (file value empty) is left out: it only
 *  exists in a plan built with that column's "Apply blanks" ticked, so the screen (planned without it) and the server (planned with it) would never agree; the tick binds it. */
export const conflictSeen = (changes: FieldChange[]): string => JSON.stringify(changes.filter((c) => c.to !== null).map((c) => [c.field, c.from, c.to]))
