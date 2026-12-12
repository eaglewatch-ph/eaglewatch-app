// lib/movements/import-parse.ts
//
// Pure parser for the daily "deployed / out guards" sheet pasted from Google
// Sheets. Handles the real-world mess: a leading cellphone column, the
// header/legend rows, multi-line quoted reason cells (AWOL information
// reports), and "Verify"/blank dates.
//
// CRITICAL — section awareness: the sheet is split into sections. Rows under
// "DEPLOYED (Given assignment order)" are guards who RETURNED from leave and
// were redeployed (→ assignment_order / on_duty); the Status column there is
// the leave they came back FROM, NOT a new leave. Rows under "OUT GUARDS" are
// the actual active leaves / AWOL / resignations. Mixing these up marks
// returned guards as on-leave (the 2026-05-29 backfill bug). The parser
// tracks the current section and resolves movement_type accordingly.
//
// No DB access — guard/detachment matching happens in the server action.

import { MOVEMENT_LABEL } from './labels'

// ── Status synonyms → canonical movement_type ──────────────────────────────
// Keys are normalized (lowercased, collapsed whitespace). 'skip' marks
// recognized-but-not-imported rows (onboarding) so they show in the preview
// as intentionally skipped rather than as junk.
export const STATUS_SYNONYMS: Record<string, string> = {
  'sl': 'on_sick_leave', 'sick leave': 'on_sick_leave', 'sick': 'on_sick_leave',
  'vl': 'on_vacation_leave', 'vacation leave': 'on_vacation_leave', 'vacation': 'on_vacation_leave',
  'el': 'on_emergency_leave', 'emergency leave': 'on_emergency_leave', 'emergency': 'on_emergency_leave',
  'ml': 'on_maternity_leave', 'maternity leave': 'on_maternity_leave', 'maternity': 'on_maternity_leave',
  'pl': 'on_paternity_leave', 'paternity leave': 'on_paternity_leave', 'paternity': 'on_paternity_leave',
  'tl': 'on_training_leave', 'training leave': 'on_training_leave',
  'educational leave': 'on_educational_leave',
  '201 completion leave': 'on_201_completion_leave',
  'suspension': 'suspended', 'suspended': 'suspended', 'susp': 'suspended',
  'awol': 'awol_confirmed',
  'awol unverified': 'awol_unverified',
  'awol notice sent': 'awol_notice_sent',
  'under investigation': 'under_investigation', 'investigation': 'under_investigation',
  'resigned': 'resigned', 'resignation': 'resigned', 'resign': 'resigned',
  'backout': 'backout', 'back out': 'backout', 'back-out': 'backout',
  'dismissal': 'dismissed', 'dismissed': 'dismissed', 'dismiss': 'dismissed',
  'deceased': 'deceased',
  'borrowed': 'on_duty_borrowed', 'on duty borrowed': 'on_duty_borrowed', 'on duty - borrowed': 'on_duty_borrowed',
  // Recognized but not imported (onboarding / already-posted states handled
  // elsewhere). "Duty" marks NG rows already posted somewhere (temp duty).
  'ng - int': 'skip', 'ng-int': 'skip', 'ng int': 'skip',
  'ng - ojt': 'skip', 'ng-ojt': 'skip', 'ng ojt': 'skip',
  'duty': 'skip',
}

// Movement types that REQUIRE an end date — mirrors REQUIRES_END in
// lib/movements/payload.ts (the canonical submitMovement validator). Kept in
// sync here so the preview can flag missing end dates before commit.
export const REQUIRES_END_DATE = new Set<string>([
  'under_investigation', 'suspended',
  'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave',
  'on_paternity_leave', 'on_maternity_leave', 'on_training_leave',
  'on_201_completion_leave', 'on_educational_leave', 'on_duty_borrowed',
])

export type ImportSection = 'deployed' | 'out' | null

export type ParsedImportRow = {
  /** 1-based index among the recognized rows (for display). */
  rowNum: number
  section: ImportSection
  guardCode: string
  name: string
  detachmentName: string
  /** Raw status token from the sheet (e.g. "SL"). */
  statusRaw: string
  /** Canonical type resolved with section context: assignment_order for the
   *  DEPLOYED section, the leave/out type for OUT, 'skip', or null. */
  movementType: string | null
  effectiveDate: string | null
  expectedReturn: string | null
  reason: string
  /** The sheet's "Update / Remarks" column (after End Date). Filed to the
   *  movement's reviewer_notes. */
  remarks: string
  /** Parser-level note, e.g. "Unrecognized status" / "No end date". */
  parseNote?: string
}

export type ParseResult = {
  rows: ParsedImportRow[]
  /** Lines skipped as section headers / legend / blank (no status found). */
  skippedLines: number
}

const normalize = (s: string): string =>
  s.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.:]+$/, '')

// ── Delimited (TSV/CSV) parser with RFC-4180 quote handling ────────────────
// Quotes may span newlines (multi-line cells). Auto-detects tab vs comma:
// a Google-Sheets paste is tab-delimited, a .csv export is comma-delimited.
export function detectDelimiter(text: string): '\t' | ',' {
  const sample = text.slice(0, 4000)
  return sample.includes('\t') ? '\t' : ','
}

export function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  let i = 0
  const pushCell = () => { row.push(cell); cell = '' }
  const pushRow = () => { pushCell(); rows.push(row); row = [] }

  while (i < text.length) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue }
        inQuotes = false; i++; continue
      }
      cell += ch; i++; continue
    }
    // A double-quote only OPENS a quoted field at the START of a cell
    // (RFC-4180). A bare `"` in the middle of unquoted text — an encoder
    // typing a stray quote in a reason cell ("…were recommended."), data
    // that never went through a spreadsheet's quoting — is a LITERAL
    // character, not a quote toggle. The old "any quote opens a field" rule
    // let a single unmatched quote swallow the entire rest of the paste:
    // every row after it disappeared from the preview.
    if (ch === '"' && cell === '') { inQuotes = true; i++; continue }
    if (ch === '"') { cell += '"'; i++; continue }
    if (ch === delimiter) { pushCell(); i++; continue }
    if (ch === '\r') { i++; continue }
    if (ch === '\n') { pushRow(); i++; continue }
    cell += ch; i++
  }
  if (cell.length > 0 || row.length > 0) pushRow()
  return rows
}

// ── Date parsing ───────────────────────────────────────────────────────────
const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9,
  september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
}

const pad = (n: number) => String(n).padStart(2, '0')

/** Parse a sheet date cell → 'YYYY-MM-DD' or null. Recognizes "May 26",
 *  "May 26, 2026", "5/26", "5/26/2026", "2026-05-26". Blank / "Verify" /
 *  "-" → null. Month-name dates without a year use `referenceYear`. */
export function parseSheetDate(raw: string, referenceYear: number): string | null {
  const s = (raw ?? '').trim()
  if (!s) return null
  const low = s.toLowerCase()
  if (low === 'verify' || low === '-' || low === 'n/a' || low === 'tbd' || low === 'na') return null

  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  if (iso) return `${iso[1]}-${pad(+iso[2])}-${pad(+iso[3])}`

  const num = s.match(/^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?$/)
  if (num) {
    const m = +num[1], d = +num[2]
    let y = num[3] ? +num[3] : referenceYear
    if (y < 100) y += 2000
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) return `${y}-${pad(m)}-${pad(d)}`
    return null
  }

  const mn = low.match(/^([a-z]+)\.?\s+(\d{1,2})(?:,?\s*(\d{4}))?$/)
    || low.match(/^(\d{1,2})\s+([a-z]+)\.?(?:,?\s*(\d{4}))?$/)
  if (mn) {
    let monthName: string, day: number, year: number | undefined
    if (/^[a-z]/.test(mn[1])) { monthName = mn[1]; day = +mn[2]; year = mn[3] ? +mn[3] : undefined }
    else { day = +mn[1]; monthName = mn[2]; year = mn[3] ? +mn[3] : undefined }
    const m = MONTHS[monthName]
    if (m && day >= 1 && day <= 31) return `${year ?? referenceYear}-${pad(m)}-${pad(day)}`
  }
  return null
}

const GUARD_CODE_RE = /^\d{3,6}$/

/** Detect a section-header row from its joined text. Returns the new section
 *  or null if the row isn't a recognizable section header. */
function detectSection(joined: string): ImportSection {
  const n = normalize(joined)
  if (n.includes('deployed')) return 'deployed'
  if (n.includes('out guard')) return 'out'
  return null
}

/** Parse the pasted sheet into recognized movement rows, section-aware. */
export function parseImportText(text: string, referenceYear: number): ParseResult {
  if (!text || !text.trim()) return { rows: [], skippedLines: 0 }
  const delimiter = detectDelimiter(text)
  const rawRows = parseDelimited(text, delimiter)

  const rows: ParsedImportRow[] = []
  let skipped = 0
  let rowNum = 0
  let section: ImportSection = null

  for (const cells of rawRows) {
    const trimmed = cells.map((c) => (c ?? '').trim())
    if (trimmed.every((c) => c === '')) continue // blank line, not counted

    // Section header? (no status synonym, text names a section). Update the
    // running section and skip the header line itself.
    const statusIdx = trimmed.findIndex((c) => c !== '' && normalize(c) in STATUS_SYNONYMS)
    if (statusIdx === -1) {
      const maybeSection = detectSection(trimmed.join(' '))
      if (maybeSection) section = maybeSection
      skipped++
      continue
    }

    const statusRaw = trimmed[statusIdx]
    // statusIdx is only found when the cell IS a known synonym, so leaveType
    // is always defined here (leave/out type or 'skip'). Rows with an
    // unrecognized status can't be located at all → skipped above as junk.
    const leaveType = STATUS_SYNONYMS[normalize(statusRaw)]

    // Guard code: first code-shaped cell BEFORE the status column.
    let guardCode = ''
    for (let k = 0; k < statusIdx; k++) {
      const candidate = trimmed[k].replace(/\s+/g, '')
      if (GUARD_CODE_RE.test(candidate)) { guardCode = candidate; break }
    }

    const name = trimmed[statusIdx + 1] ?? ''
    const detachmentName = trimmed[statusIdx + 2] ?? ''
    // Anchor on the Start-date column: scan the cells after the detachment for
    // the first one that parses as a date — that's Start. End is the very next
    // column, Remarks the one after that (sheet order: …Reason, Start, End,
    // Update/Remarks, …). Anchoring this way tolerates a blank/extra column
    // before the dates (the multi-line "Information Report" shift on AWOL rows)
    // while keeping End + Remarks correctly aligned to Start. The scan starts
    // at the Reason slot itself: encoders sometimes type the start date one
    // column early with no reason (the Suspension rows in the real sheet) —
    // a full-cell date there IS the start, not a reason.
    let startIdx = -1
    for (let k = statusIdx + 3; k < trimmed.length; k++) {
      if (parseSheetDate(trimmed[k], referenceYear)) { startIdx = k; break }
    }
    const reasonRaw = startIdx === statusIdx + 3 ? '' : (trimmed[statusIdx + 3] ?? '')
    const startDate = startIdx === -1 ? null : parseSheetDate(trimmed[startIdx], referenceYear)
    // End: normally the cell right after Start. If that cell is EMPTY and the
    // one after parses as a date, the row's dates are split around a blank
    // column (again the Suspension-row layout) — take the next cell as End.
    let endIdx = startIdx === -1 ? -1 : startIdx + 1
    if (startIdx !== -1 && (trimmed[endIdx] ?? '') === '' && parseSheetDate(trimmed[endIdx + 1] ?? '', referenceYear)) {
      endIdx = startIdx + 2
    }
    const endDate = startIdx === -1 ? null : parseSheetDate(trimmed[endIdx] ?? '', referenceYear)
    const remarks = startIdx === -1 ? '' : (trimmed[endIdx + 1] ?? '').trim()

    if (!name) { skipped++; continue } // need a name to be useful

    rowNum++

    // ── Resolve movement_type + dates WITH section context ──────────────────
    let movementType: string | null
    let effectiveDate: string | null
    let expectedReturn: string | null
    let reason = reasonRaw
    let parseNote: string | undefined

    if (leaveType === 'skip') {
      movementType = 'skip'
      effectiveDate = startDate
      expectedReturn = endDate
      parseNote = 'Onboarding — skipped'
    } else if (section === 'deployed') {
      // Returned from leave & redeployed → assignment order (→ on_duty).
      // The status token is the leave they came BACK from. The END date is
      // the deployment/return date; START is when they originally left.
      // No fallback to START when END is blank/"Verify" — that would file the
      // return on the day the guard LEFT. Leave it null so the preview flags
      // the row and the admin supplies the real deployment date.
      movementType = 'assignment_order'
      effectiveDate = endDate
      expectedReturn = null
      const fromLabel = MOVEMENT_LABEL[leaveType] ?? leaveType
      reason = `Returned from ${fromLabel}${reasonRaw ? ` — ${reasonRaw}` : ''}`
      if (!effectiveDate) parseNote = 'No deployment date'
    } else {
      // OUT section (or unspecified): the actual leave / out movement.
      movementType = leaveType
      effectiveDate = startDate
      expectedReturn = endDate
      if (!startDate) parseNote = 'No start date'
      else if (REQUIRES_END_DATE.has(movementType) && !expectedReturn) parseNote = 'No end date'
    }

    rows.push({
      rowNum, section, guardCode, name, detachmentName, statusRaw,
      movementType, effectiveDate, expectedReturn, reason, remarks, parseNote,
    })
  }

  return { rows, skippedLines: skipped }
}
