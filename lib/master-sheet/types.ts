import type { ImportField } from './fields'

// Shapes shared by the master-sheet reader, parser, snapshot and import code. The parsed row is saved as JSON in
// master_sheet_rows.data, and the SQL helper master_sheet_import_projection() reads these exact key names.

export type SheetStatus = 'operational' | 'sub' | 'single_post' | 'terminated'
export type RelieverRatio = '4:1' | '5:1' | '6:1'

/** Monday..Sunday (length 7). A cell the sheet leaves empty or non-numeric is null: never compared, never invented as 0. */
export type Grid = { ds: (number | null)[]; ns: (number | null)[] }

export type EducationLevel = 'HS' | '1st Yr' | '2nd Yr' | '3rd Yr' | '4th Yr'
export type Uniform = 'Type A' | 'Barong' | 'Type A, Barong'

export type Specs = {
  experienceYears: number | null
  heightSg: string | null
  heightLg: string | null
  /** false = the sheet says N/A; true = an LG height is written; null = blank (no change). */
  ladyGuardRequired: boolean | null
  education: EducationLevel[] | null
  uniform: Uniform | null
  ppeExposed: boolean | null
  ojtAllowance: boolean | null
  additionalInterview: string | null
  finalInterviewBy: string | null
  ojtDays: number | null
  /** The fields whose cell says N/A ("none here"), apart from the lady guard. Absent on reads saved before this key existed. */
  none?: ImportField[]
}

export type SheetRow = {
  rowNumber: number
  rowId: string | null
  status: SheetStatus
  isLive: boolean
  name: string
  batch: number | null
  relieverRatio: RelieverRatio | null
  dsCount: number | null
  nsCount: number | null
  /** 'HH:MM' */
  dsIn: string | null
  nsOut: string | null
  /** The cell as written; an explicit none (N/A, ".", "-") reads 'none'; blank is null. */
  supervisorDayOff: string | null
  weekly: Grid | null
  reductions: Grid | null
  specs: Specs
  errors: string[]
}

export class MasterSheetConfigError extends Error {
  constructor(message = 'Master sheet not configured') {
    super(message)
    this.name = 'MasterSheetConfigError'
  }
}

/** The service account cannot read the sheet (not shared, key rejected, API refusal). The message is shown to staff. */
export class MasterSheetAccessError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MasterSheetAccessError'
  }
}

/** The tab no longer looks like the layout the parser knows: the run fails and no partial snapshot is saved. */
export class MasterSheetLayoutError extends Error {
  readonly missing: string[]
  constructor(missing: string[]) {
    super(`Sheet layout changed: missing ${missing.map((m) => `"${m}"`).join(', ')}`)
    this.name = 'MasterSheetLayoutError'
    this.missing = missing
  }
}

/**
 * WHY a read failed, from a small fixed set: saved on the run (master_sheet_runs.error_kind, a CHECK holds the same list) and shown on the
 * Tools page, so a failure that is not ours to explain to staff still says which step broke. Keep the SQL constraint in step with this list.
 */
export const READ_ERROR_KINDS = [
  'not-configured', 'access-denied', 'layout-changed', 'token-http', 'token-no-token', 'sheets-http', 'range-mismatch', 'save-failed', 'abandoned', 'unknown',
] as const
export type ReadErrorKind = (typeof READ_ERROR_KINDS)[number]

/** A read failure that is not staff-actionable (Google 5xx, a short range, a token reply with no token, our own save failing): the kind says which. */
export class MasterSheetReadError extends Error {
  readonly kind: ReadErrorKind
  constructor(kind: ReadErrorKind, message: string) {
    super(message)
    this.name = 'MasterSheetReadError'
    this.kind = kind
  }
}
