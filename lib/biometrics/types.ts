// lib/biometrics/types.ts
//
// Shared types for biometric ingestion + reconciliation. Safe for both
// client and server imports — no DB or framework dependencies.

export type ScanType = 'IN' | 'OUT'
export type Shift = 'DS' | 'NS'
export type EventType = 'paired' | 'orphan_in' | 'orphan_out' | 'ambiguous'

export type RawScan = {
  /** Stable index into the source CSV (line number, 1-based, post-header). */
  csvRowIndex: number
  /** CrossChex "User ID" column. Matches employees.guard_code. */
  guardCode: string
  /** Optional device identifier from the CSV. */
  deviceNo: string | null
  /** Reported IN/OUT — UNRELIABLE (CrossChex flips them frequently). Inference uses ordering, not this. */
  reportedType: ScanType
  /** Asia/Manila local timestamp, parsed to UTC instant. */
  scannedAt: Date
}

export type ScanCluster = {
  guardCode: string
  /** First scan's instant. */
  startAt: Date
  /** Last scan's instant. May equal startAt if cluster is size 1. */
  endAt: Date
  /** All raw scans, ordered by scannedAt ascending. */
  scans: RawScan[]
}

export type ShiftAssignment = {
  workDate: string                  // YYYY-MM-DD in PHT
  shift: Shift
  /** 'in' = before/around shift start; 'out' = after/around shift end. Derived from the cluster's position in the shift window. */
  side: 'in' | 'out'
  /** True if the cluster matched multiple shifts (gets event_type='ambiguous'). */
  ambiguous: boolean
}

export type DerivedEvent = {
  guardCode: string
  workDate: string
  shift: Shift
  eventType: EventType
  inAt: Date | null
  outAt: Date | null
  clusterSizeIn: number
  clusterSizeOut: number
  sourceScanCsvRows: number[]       // CSV row indices, for forensic trail
}

export type CrossChexParseResult = {
  scans: RawScan[]
  errors: { row: number; message: string }[]
}

export const BIOMETRIC_DEDUP_WINDOW_SECONDS = 60
export const SHIFT_WINDOW_BUFFER_HOURS = 2
export const MAX_CSV_ROWS = 50_000
