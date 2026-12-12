// lib/roster/work-experience-import.ts
//
// Pure CSV parser + employee-matcher for the Work Experience bulk importer.
// No IO, no server deps — safe to import from tests and client components.

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface WorkExpCsvRow {
  guardCode: string | null
  fullName: string | null
  employerName: string
  positionTitle: string | null
  startDate: string | null  // YYYY-MM-DD or null
  endDate: string | null    // YYYY-MM-DD or null (null = ongoing)
  isSecurityRelated: boolean
}

export interface ParsedWorkExp {
  rows: WorkExpCsvRow[]
  errors: string[]
}

export interface MatchMaps {
  byGuardCode: Map<string, string>  // guard_code → employee id
  byName: Map<string, string>       // normalized full_name → employee id
}

export interface MatchedRow extends WorkExpCsvRow {
  employeeId: string
}

export interface MatchResult {
  matched: MatchedRow[]
  unmatched: WorkExpCsvRow[]
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Normalize a name for matching: trim, lowercase, collapse internal whitespace.
 * Must be applied identically when BUILDING and QUERYING the byName map.
 */
export function normalizeName(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ')
}

/**
 * Tiny CSV line splitter that handles:
 * - double-quoted fields containing commas
 * - escaped double-quotes inside a field (RFC 4180: two consecutive `""`)
 * Returns an array of raw field strings (unquoted, unescaped).
 */
function splitCsvLine(line: string): string[] {
  const fields: string[] = []
  let current = ''
  let inQuotes = false
  let i = 0
  while (i < line.length) {
    const ch = line[i]
    if (inQuotes) {
      if (ch === '"') {
        // peek ahead for an escaped quote `""`
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"'
          i += 2
        } else {
          inQuotes = false
          i++
        }
      } else {
        current += ch
        i++
      }
    } else {
      if (ch === '"') {
        inQuotes = true
        i++
      } else if (ch === ',') {
        fields.push(current)
        current = ''
        i++
      } else {
        current += ch
        i++
      }
    }
  }
  fields.push(current)
  return fields
}

/** Coerce is_security_related column to boolean. */
function coerceBool(raw: string): boolean {
  const v = raw.trim().toLowerCase()
  return v === 'yes' || v === 'true' || v === '1' || v === 'y'
}

/** Validate a YYYY-MM-DD date string. Returns true if valid or empty. */
function isValidDate(s: string): boolean {
  if (!s) return true
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return false
  const d = new Date(`${s}T12:00:00Z`)
  if (isNaN(d.getTime())) return false
  // Reject rolled-over dates (JS silently turns 2026-02-30 into Mar 2).
  return d.toISOString().slice(0, 10) === s
}

/** Expected CSV column names (case-insensitive, in any order). */
const EXPECTED_HEADERS = [
  'guard_code',
  'full_name',
  'employer_name',
  'position_title',
  'start_date',
  'end_date',
  'is_security_related',
] as const

type ColKey = (typeof EXPECTED_HEADERS)[number]

// ---------------------------------------------------------------------------
// parseWorkExperienceCsv
// ---------------------------------------------------------------------------

export function parseWorkExperienceCsv(raw: string): ParsedWorkExp {
  const rows: WorkExpCsvRow[] = []
  const errors: string[] = []

  // Split into lines, preserving original 1-based line numbers for error messages.
  const lines = raw.split(/\r?\n/)

  // Find the header row — the first non-blank line.
  let headerLineNum = -1
  let colIndex: Record<ColKey, number> | null = null

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed) continue
    // Attempt to parse as header row by checking for the required columns.
    const rawHeaders = splitCsvLine(trimmed).map((h) => h.trim().toLowerCase())
    const mapping: Partial<Record<ColKey, number>> = {}
    let allFound = true
    for (const col of EXPECTED_HEADERS) {
      const idx = rawHeaders.indexOf(col)
      if (idx === -1) {
        allFound = false
        break
      }
      mapping[col] = idx
    }
    if (allFound) {
      colIndex = mapping as Record<ColKey, number>
      headerLineNum = i + 1  // 1-based
      break
    }
  }

  if (!colIndex) {
    errors.push(
      `No valid header row found. Expected columns: ${EXPECTED_HEADERS.join(', ')}`,
    )
    return { rows, errors }
  }

  // Parse data rows (everything after the header).
  const dataLines = lines.slice(headerLineNum)  // headerLineNum is 0-based slice offset

  for (let relIdx = 0; relIdx < dataLines.length; relIdx++) {
    const lineNum = headerLineNum + relIdx + 1  // 1-based line number in original file
    const line = dataLines[relIdx]
    if (!line.trim()) continue  // skip blank lines

    const fields = splitCsvLine(line)

    const get = (col: ColKey): string => (fields[colIndex![col]] ?? '').trim()

    const guardCode = get('guard_code') || null
    const fullName = get('full_name') || null
    const employerName = get('employer_name')
    const positionTitle = get('position_title') || null
    const startDateRaw = get('start_date')
    const endDateRaw = get('end_date')
    const isSecurityRelated = coerceBool(get('is_security_related'))

    // Validation
    let rowHasError = false

    if (!employerName) {
      errors.push(`line ${lineNum}: employer_name is required`)
      rowHasError = true
    }

    if (!guardCode && !fullName) {
      errors.push(`line ${lineNum}: at least one of guard_code or full_name is required to match the employee`)
      rowHasError = true
    }

    if (startDateRaw && !isValidDate(startDateRaw)) {
      errors.push(`line ${lineNum}: start_date "${startDateRaw}" is not a valid YYYY-MM-DD date`)
      rowHasError = true
    }

    if (endDateRaw && !isValidDate(endDateRaw)) {
      errors.push(`line ${lineNum}: end_date "${endDateRaw}" is not a valid YYYY-MM-DD date`)
      rowHasError = true
    }

    if (rowHasError) continue

    rows.push({
      guardCode,
      fullName,
      employerName,
      positionTitle,
      startDate: startDateRaw || null,
      endDate: endDateRaw || null,
      isSecurityRelated,
    })
  }

  return { rows, errors }
}

// ---------------------------------------------------------------------------
// matchRowsToEmployees
// ---------------------------------------------------------------------------

export function matchRowsToEmployees(
  rows: WorkExpCsvRow[],
  maps: MatchMaps,
): MatchResult {
  const matched: MatchedRow[] = []
  const unmatched: WorkExpCsvRow[] = []

  for (const row of rows) {
    // 1. Try guard_code first (exact match, canonical invariant #16)
    if (row.guardCode) {
      const id = maps.byGuardCode.get(row.guardCode.trim())
      if (id) {
        matched.push({ ...row, employeeId: id })
        continue
      }
    }

    // 2. Fall back to normalized full_name
    if (row.fullName) {
      const id = maps.byName.get(normalizeName(row.fullName))
      if (id) {
        matched.push({ ...row, employeeId: id })
        continue
      }
    }

    unmatched.push(row)
  }

  return { matched, unmatched }
}
