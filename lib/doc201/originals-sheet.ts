// Runs in the ADMIN'S BROWSER: reads HR's 201 tracker sheet (downloaded from Google Sheets as .xlsx) for the "Originals
// received" upload and keeps only what the upload needs. The NOTES text and the "To Check" details never leave this module:
// only derived flags do. The file is larger than a request body may be, so it is never uploaded. SheetJS is loaded on demand
// so it stays out of the page bundle (which is also why this does not import lib/doc201/types.ts: it imports xlsx statically).
//
// Columns move in that sheet, so every one is found by its header (and group name), never by letter.

import type { WorkSheet } from 'xlsx'
import { isIsoDate } from '@/lib/store-shifts/date-range'

export const ORIGINALS_DOC_KEYS = ['drug_test', 'nbi_clearance', 'barangay_clearance', 'police_clearance'] as const
export type OriginalsDocKey = (typeof ORIGINALS_DOC_KEYS)[number]

export const ORIGINALS_FLAGS = ['unreadable_date', 'doubted'] as const
export type OriginalsFlag = (typeof ORIGINALS_FLAGS)[number]

export interface OriginalsDoc {
  key: OriginalsDocKey
  /** YYYY-MM-DD, or null when blank or unreadable. */
  expiry: string | null
  /** The "ORIGINAL Passed" date, or null when unreadable. */
  passed: string | null
  flags: OriginalsFlag[]
}

export interface OriginalsRow {
  /** Sheet row, 1-based. */
  rowNo: number
  guardCode: string
  name: string
  /** The sheet's "active" column says still employed. */
  active: boolean
  /** Only the documents whose ORIGINAL cell is filled; none for an employed guard with no original, or a row kept only for `verify`. */
  docs: OriginalsDoc[]
  /** The documents the row's note says to verify the expiry of, in ORIGINALS_DOC_KEYS order, passed date or not. */
  verify: OriginalsDocKey[]
}

export interface OriginalsSheet {
  rows: OriginalsRow[]
  toCheckTabFound: boolean
  /** Guard rows read, kept or not. */
  guardRows: number
}

/** The file is not the sheet we expect; `message` is fixed wording plus the missing tab / column names. */
export class OriginalsSheetError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OriginalsSheetError'
  }
}

/** Longest code / name kept (the server refuses longer). */
export const ORIGINALS_CODE_MAX = 40
export const ORIGINALS_NAME_MAX = 200

const MASTER_PREFIX = 'A. Masterlist'
const CHECK_PREFIX = 'K. To Check'

const DOC_GROUPS: ReadonlyArray<{ key: OriginalsDocKey; group: string }> = [
  { key: 'drug_test', group: 'DRUG TEST' },
  { key: 'nbi_clearance', group: 'NBI' },
  { key: 'barangay_clearance', group: 'BARANGAY' },
  { key: 'police_clearance', group: 'POLICE' },
]

const norm = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim().toUpperCase()

type Cell = (r: number, c: number) => unknown

/** Raw cell values. A formula error reads as text, so a date column calls it unreadable rather than a serial number. */
function cellReader(ws: WorkSheet, encode: (a: { r: number; c: number }) => string): Cell {
  return (r, c) => {
    const cell = ws[encode({ r, c })] as { t?: string; v?: unknown } | undefined
    if (!cell) return ''
    return cell.t === 'e' ? '#ERROR' : (cell.v ?? '')
  }
}

const isBlank = (v: unknown) => String(v).trim() === ''
const guardCodeText = (v: unknown) => String(v).trim().replace(/\.0$/, '').slice(0, ORIGINALS_CODE_MAX)

/** Serials of 2000-01-01 and 2100-12-31. */
const SERIAL_MIN = 36526
const SERIAL_MAX = 73415

/** Excel serial → YYYY-MM-DD with UTC arithmetic (day fraction ignored); null when the cell is not a sane serial. */
function serialToIso(v: unknown): string | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  const day = Math.floor(v)
  if (day < SERIAL_MIN || day > SERIAL_MAX) return null
  return new Date(Date.UTC(1899, 11, 30) + day * 86_400_000).toISOString().slice(0, 10)
}

// "VERIFY EXPIRY" followed by one or several documents ("NBI, Police", "NBI / Brgy"). Neuro is matched only so that a list
// starting with it still reaches the documents after it.
const NOTE_DOC = String.raw`(?:nbi|brgy|barangay|police|drug|neuro(?:-?\s*psych[a-z]*)?)(?![a-z])\.?(?:\s*(?:clearance|test)(?![a-z]))?`
const VERIFY_RE = new RegExp(
  String.raw`verify\s+expiry\s*(?:[:\-–(]\s*)?(?:(?:of|for|on)\s+)?(${NOTE_DOC}(?:\s*(?:,|/|&|\+|and(?![a-z]))\s*(?:and\s+)?${NOTE_DOC})*)`,
  'gi',
)

function docsInText(text: string): OriginalsDocKey[] {
  const t = text.toLowerCase()
  const out: OriginalsDocKey[] = []
  if (/\bdrug/.test(t)) out.push('drug_test')
  if (/\bnbi/.test(t)) out.push('nbi_clearance')
  if (/\b(brgy|barangay)/.test(t)) out.push('barangay_clearance')
  if (/\bpolice/.test(t)) out.push('police_clearance')
  return out
}

/** The documents a note says to verify. Any phrase with no readable document after it holds back all of them. */
function verifyExpiryDocs(notes: string): Set<OriginalsDocKey> {
  const named = [...notes.matchAll(VERIFY_RE)]
  if ((notes.match(/verify\s+expiry/gi)?.length ?? 0) > named.length) return new Set(ORIGINALS_DOC_KEYS)
  return new Set(named.flatMap((m) => docsInText(m[1])))
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** A To Check entry with a date that cannot be read: the paper is doubted whatever its date. */
const ANY_DATE = '*'

/** Every "passed Mon DD, YYYY" in a To Check details cell, as YYYY-MM-DD; plus ANY_DATE when a "passed" date there is unreadable. */
function passedDates(details: string): string[] {
  const read = [...details.matchAll(/passed\s+([a-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})(?!\d)/gi)].flatMap((m) => {
    const month = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1
    const iso = `${m[3]}-${String(month).padStart(2, '0')}-${m[2].padStart(2, '0')}`
    return isIsoDate(iso) ? [iso] : [] // an unknown month or a day like 30 Feb is not a date
  })
  const mentions = details.match(/passed/gi)?.length ?? 0
  return read.length > 0 && read.length >= mentions ? read : [...read, ANY_DATE]
}

/** `code|docKey` → the passed dates the re-audit did not find an original for. Null when the header row is not there. */
function readToCheck(cell: Cell, lastRow: number, lastCol: number): Map<string, Set<string>> | null {
  const wanted = ['CATEGORY', 'GUARD CODE', 'DOCUMENT', 'DETAILS']
  for (let r = 0; r <= lastRow; r++) {
    const headers = Array.from({ length: lastCol + 1 }, (_, c) => norm(cell(r, c)))
    const at = wanted.map((h) => headers.indexOf(h))
    if (at.some((c) => c < 0)) continue
    const [category, code, doc, details] = at
    const doubted = new Map<string, Set<string>>()
    for (let i = r + 1; i <= lastRow; i++) {
      if (!String(cell(i, category)).trim().startsWith('1.')) continue
      for (const key of docsInText(String(cell(i, doc)))) {
        const id = `${guardCodeText(cell(i, code))}|${key}`
        const dates = doubted.get(id) ?? new Set<string>()
        for (const d of passedDates(String(cell(i, details)))) dates.add(d)
        doubted.set(id, dates)
      }
    }
    return doubted
  }
  return null
}

export async function readOriginalsWorkbook(data: ArrayBuffer): Promise<OriginalsSheet> {
  const XLSX = await import('xlsx')
  const names = XLSX.read(data, { type: 'array', bookSheets: true }).SheetNames
  const master = names.find((n) => n.trim().startsWith(MASTER_PREFIX))
  if (!master) {
    throw new OriginalsSheetError(`This file has no tab whose name starts with "${MASTER_PREFIX}". Pick HR's 201 tracker sheet, downloaded as .xlsx.`)
  }
  const check = names.find((n) => n.trim().startsWith(CHECK_PREFIX))
  // Only the two tabs needed are parsed: the whole workbook is several MB.
  const wb = XLSX.read(data, { type: 'array', sheets: check ? [master, check] : [master], cellFormula: false, cellHTML: false, cellText: false })

  const open = (name: string) => {
    const ws = wb.Sheets[name]
    const end = XLSX.utils.decode_range(ws['!ref'] ?? 'A1').e
    return { cell: cellReader(ws, XLSX.utils.encode_cell), lastRow: end.r, lastCol: end.c }
  }
  const sheet = open(master)

  // Row 1 names the groups (only the first column of a group is filled), row 2 the headers.
  let group = ''
  const columns = Array.from({ length: sheet.lastCol + 1 }, (_, c) => {
    group = norm(sheet.cell(0, c)) || group
    return { group, header: norm(sheet.cell(1, c)) }
  })
  const missing: string[] = []
  const find = (label: string, header: string, groupStart = '') => {
    const at = columns.findIndex((col) => col.header === header && col.group.startsWith(groupStart))
    if (at < 0) missing.push(label)
    return at
  }
  const nameCol = find('"Guard Name" under GUARD INFORMATION', 'GUARD NAME', 'GUARD INFORMATION')
  const codeCol = find('"Guard Code" under GUARD INFORMATION', 'GUARD CODE', 'GUARD INFORMATION')
  const notesCol = find('"NOTES"', 'NOTES')
  const activeCol = find('"active"', 'ACTIVE')
  const docCols = DOC_GROUPS.map((d) => ({
    key: d.key,
    expiry: find(`"Expiry (AUTO)" under ${d.group}`, 'EXPIRY (AUTO)', d.group),
    passed: find(`"ORIGINAL Passed (date)" under ${d.group}`, 'ORIGINAL PASSED (DATE)', d.group),
  }))
  if (missing.length > 0) {
    throw new OriginalsSheetError(`The "${MASTER_PREFIX}" tab is missing these columns: ${missing.join(', ')}. Nothing was read.`)
  }

  const toCheck = check ? open(check) : null
  const doubted = toCheck ? readToCheck(toCheck.cell, toCheck.lastRow, toCheck.lastCol) : null

  const rows: OriginalsRow[] = []
  let guardRows = 0
  for (let r = 2; r <= sheet.lastRow; r++) {
    const guardCode = guardCodeText(sheet.cell(r, codeCol))
    const name = String(sheet.cell(r, nameCol)).trim().slice(0, ORIGINALS_NAME_MAX)
    if (!guardCode && !name) continue
    guardRows++
    const noted = verifyExpiryDocs(String(sheet.cell(r, notesCol)))
    const verify = ORIGINALS_DOC_KEYS.filter((key) => noted.has(key))
    const docs: OriginalsDoc[] = []
    for (const col of docCols) {
      const passedCell = sheet.cell(r, col.passed)
      if (isBlank(passedCell)) continue
      const expiryCell = sheet.cell(r, col.expiry)
      const passed = serialToIso(passedCell)
      const expiry = serialToIso(expiryCell)
      const flags: OriginalsFlag[] = []
      if (!passed || (!isBlank(expiryCell) && !expiry)) flags.push('unreadable_date')
      const inDoubt = doubted?.get(`${guardCode}|${col.key}`)
      if (inDoubt?.has(ANY_DATE) || (passed && inDoubt?.has(passed))) flags.push('doubted')
      docs.push({ key: col.key, expiry, passed, flags })
    }
    const active = guardCodeText(sheet.cell(r, activeCol)) === '1'
    // An employed guard is kept even with nothing filled: the sheet covers them, so their To check lines can close (#596).
    if (!active && docs.length === 0 && verify.length === 0) continue
    rows.push({ rowNo: r + 1, guardCode, name, active, docs, verify })
  }

  return { rows, toCheckTabFound: doubted !== null, guardRows }
}
