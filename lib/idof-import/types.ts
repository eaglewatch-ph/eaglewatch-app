// Column indexes in the "IDOF History" CSV export (70 cols, 4 header rows).
// Verified against the 2026-07-06 export — see the plan doc for the full map.
export const HISTORY_COLS = {
  detachment: 0,
  reportedBy: 1,
  reportedDate: 2,
  receivedBy: 3,
  receivedDate: 4,
  informed: 5,
  increase: 8,
  decrease: 9,
  permanent: 10,
  temporary: 11,
  postDescription: 12,
  dsHead: 13,
  dsHour: 14,
  nsHead: 15,
  nsHour: 16,
  startDate: 17,
  endDate: 19,
  idofNumber: 21,
  idofTypeOthers: 22,
  remarks: 23,
  changeGridStart: 28, // MON DS at 28, MON NS at 29, ... SUN NS at 41
} as const

export const HEADER_ROWS = 4
export const CAP_DATE = '2023-12-31'
export const DOW = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
export type Dow = (typeof DOW)[number]

export type SheetRow = {
  line: number // 1-based CSV line (data starts at 5); for display only, not identity
  site: string // after blank-DETACHMENT carry-forward
  siteCarriedForward: boolean
  reportedBy: string | null
  reportedDateRaw: string | null
  receivedBy: string | null
  receivedDateRaw: string | null
  informed: boolean // the Viber-step checkmark
  increase: boolean
  decrease: boolean
  permanent: boolean
  temporary: boolean
  postDescription: string | null
  dsHead: number | null
  dsHour: number | null
  nsHead: number | null
  nsHour: number | null
  startDateRaw: string | null
  endDateRaw: string | null
  idofNumber: string | null
  idofTypeRaw: string | null
  remarks: string | null
  grid: { ds: (number | null)[]; ns: (number | null)[] } | null // [mon..sun]; null when unused
}

export type ParseWarning = { line: number; reason: string }
export type ParseResult = { rows: SheetRow[]; warnings: ParseWarning[] }

export type IdofType = 'text' | 'viber' | 'email' | 'logbook' | 'form'

// One per-shift unit ready to insert/diff. A SheetRow expands to 1-2 of these.
export type LineItem = {
  rowRef: string // `${contentHash}:${occurrence}:${shift}` — the idempotency key
  line: number
  site: string
  shift: 'day' | 'night'
  requestType: 'increase' | 'decrease'
  postType: 'permanent' | 'temporary'
  postAssignment: string
  startDate: string | null // resolved start -> reported -> received; null = unparsable
  endDate: string | null // real sheet end date only (cap applied later, in diff)
  hoursPerDay: number
  counts: Record<Dow, number>
  idofNumber: string | null
  idofType: IdofType | null
  remarks: string | null
  reportedBy: string | null
  reportedDate: string | null
  receivedBy: string | null
  receivedDate: string | null
  informed: boolean
  flags: string[] // human-readable missing-data reasons (import-and-flag)
}

export type DetachmentLite = { id: string; name: string; status: string; area: string | null }

export type CandidateLite = {
  id: string
  name: string
  status: string
  score: number
  band: 'high' | 'medium' | 'low'
}

export type SiteResolution =
  | { kind: 'resolved'; detachmentId: string; detachmentName: string; via: 'alias' | 'exact' }
  | { kind: 'unresolved'; candidates: CandidateLite[] }

// Subset of idof_entries needed for diffing (see ENTRY_COLS in plan-server.ts).
export type ExistingIdofEntry = {
  id: string
  detachment_id: string
  request_type: 'increase' | 'decrease'
  shift: 'day' | 'night'
  post_type: 'permanent' | 'temporary'
  start_date: string
  end_date: string | null
  hours_per_day: number | string
  mon_ds_count: number; tue_ds_count: number; wed_ds_count: number; thu_ds_count: number
  fri_ds_count: number; sat_ds_count: number; sun_ds_count: number
  mon_ns_count: number; tue_ns_count: number; wed_ns_count: number; thu_ns_count: number
  fri_ns_count: number; sat_ns_count: number; sun_ns_count: number
  idof_number: string | null
  idof_type: string | null
  remarks: string | null
  reported_by: string | null
  reported_date: string | null
  received_by: string | null
  received_date: string | null
  accounting_informed_at: string | null
  import_row_ref: string | null
}

export const ENRICH_FIELDS = [
  'reported_by', 'reported_date', 'received_by', 'received_date',
  'accounting_informed_at', 'idof_number', 'idof_type', 'remarks',
] as const
export type EnrichField = (typeof ENRICH_FIELDS)[number]

// Bucket 1 (flagReason null) and bucket 4 (flagReason set) — both create rows.
export type BackfillItem = {
  item: LineItem
  detachmentId: string
  detachmentName: string
  startDate: string // resolved, or CAP_DATE when unparsable
  endDate: string // real sheet end date, or CAP_DATE
  syntheticEndDate: boolean // true only when WE supplied CAP_DATE
  flagReason: string | null
}

// Bucket 2: matched 2024+ entry in agreement; fill only empty fields.
export type EnrichItem = {
  item: LineItem
  entryId: string
  detachmentId: string
  detachmentName: string
  patch: Partial<Record<EnrichField, string>>
  fields: EnrichField[] // keys of patch — [] means "already complete", nothing to write
}

// Bucket 3: report-only, never auto-fixed.
export type DisagreementItem = {
  item: LineItem
  detachmentId: string
  detachmentName: string
  entryId: string | null // null for no_app_match
  kind: 'value_mismatch' | 'no_app_match' | 'ambiguous_match'
  diffs: { field: string; sheet: string; app: string }[]
}

// Bucket 5: grouped per unresolved site name.
export type UnmatchedItem = {
  site: string
  lines: number[]
  itemCount: number
  candidates: CandidateLite[]
  // Latest endDate ?? startDate over the site's sheet lines (null when none) — a hint for the stub's termination date.
  latestSheetDate: string | null
}

// Bucket 6: already imported/enriched in a previous run (by import_row_ref).
export type SkippedItem = { rowRef: string; line: number; site: string; entryId: string }

export type IdofImportPlan = {
  backfill: BackfillItem[]
  incomplete: BackfillItem[]
  enrich: EnrichItem[]
  disagree: DisagreementItem[]
  unmatched: UnmatchedItem[]
  skipped: SkippedItem[]
  totals: { csvRows: number; lineItems: number }
}
