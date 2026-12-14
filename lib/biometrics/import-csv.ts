// lib/biometrics/import-csv.ts
//
// CrossChex export parser. Header-tolerant (case-insensitive, reorderable),
// PHT-timezone-aware. Returns scans + per-row errors. Supports CSV (papaparse)
// and .xlsx (the bounded workbook reader shared with Import Client IDs; SheetJS
// never parses an upload) — both flow through the same row-array core so header
// detection and validation stay identical across formats. Legacy .xls is refused.

import Papa from 'papaparse'
import { CELL_MAX_CHARS, ImportReadError, csvIsBinaryWorkbook, decodeCsv, readXlsxRows, type XlsxCell } from '@/lib/clients/client-id-import-read'
import { MAX_CSV_ROWS, type CrossChexParseResult, type RawScan, type ScanType } from './types'

const HEADER_ALIASES = {
  guardCode: ['user id', 'userid', 'guard code', 'guard_code'],
  deviceNo:  ['device no.', 'device no', 'device', 'device_no'],
  scanType:  ['status', 'scan type', 'scan_type', 'io', 'in/out'],
  scannedAt: ['date-time', 'datetime', 'date_time', 'date time', 'date/time', 'timestamp', 'time'],
}

function findColumn(headers: string[], aliases: string[]): number {
  const lc = headers.map(h => h.trim().toLowerCase())
  for (const alias of aliases) {
    const i = lc.indexOf(alias)
    if (i >= 0) return i
  }
  return -1
}

function parseScanType(raw: string): ScanType | null {
  const v = raw.trim().toUpperCase()
  if (v === 'IN' || v === 'I') return 'IN'
  if (v === 'OUT' || v === 'O') return 'OUT'
  return null
}

/** Parse "YYYY-MM-DD HH:MM:SS" as Asia/Manila local time → UTC Date. */
function parsePHTTimestamp(raw: string): Date | null {
  const m = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/)
  if (!m) return null
  const [, y, mo, d, h, mi, s] = m
  const iso = `${y}-${mo}-${d}T${h}:${mi}:${s ?? '00'}+08:00`
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? null : date
}

/**
 * Shared core: validate header row and project data rows into RawScan[].
 * Both CSV and XLSX callers funnel through this so format-specific changes
 * don't drift apart.
 */
export function parseCrossChexRows(rows: string[][]): CrossChexParseResult {
  const scans: RawScan[] = []
  const errors: CrossChexParseResult['errors'] = []

  if (rows.length === 0) {
    return { scans, errors: [{ row: 0, message: 'empty input' }] }
  }

  const headers = rows[0]
  const colGuard  = findColumn(headers, HEADER_ALIASES.guardCode)
  const colDevice = findColumn(headers, HEADER_ALIASES.deviceNo)
  const colStatus = findColumn(headers, HEADER_ALIASES.scanType)
  const colTime   = findColumn(headers, HEADER_ALIASES.scannedAt)

  if (colGuard < 0 || colStatus < 0 || colTime < 0) {
    return {
      scans: [],
      errors: [{
        row: 0,
        message: `missing required columns; need User ID, Status, Date-Time. headers: ${headers.join(', ')}`,
      }],
    }
  }

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]
    const rowIndex = i // 1-based, header-skipped

    const guardCode = (row[colGuard] ?? '').trim()
    if (!guardCode) {
      errors.push({ row: rowIndex, message: 'missing User ID' })
      continue
    }

    const scanType = parseScanType(row[colStatus] ?? '')
    if (!scanType) {
      errors.push({ row: rowIndex, message: `invalid Status "${row[colStatus]}"` })
      continue
    }

    const scannedAt = parsePHTTimestamp(row[colTime] ?? '')
    if (!scannedAt) {
      errors.push({ row: rowIndex, message: `invalid Date-Time "${row[colTime]}"` })
      continue
    }

    scans.push({
      csvRowIndex: rowIndex,
      guardCode,
      deviceNo: colDevice >= 0 ? (row[colDevice]?.trim() || null) : null,
      reportedType: scanType,
      scannedAt,
    })
  }

  return { scans, errors }
}

export function parseCrossChexCSV(text: string): CrossChexParseResult {
  const result = Papa.parse<string[]>(text.trim(), { skipEmptyLines: true })
  return parseCrossChexRows(result.data)
}

const CSV_IS_WORKBOOK = 'This file is a spreadsheet, not CSV. Upload it with its .xlsx name, or save it as CSV.'

/**
 * Parse an uploaded .csv from its bytes. A workbook or other binary file saved under a .csv name (an .xlsx, .xlsm, .xlsb or
 * .xls) is refused first, by the shared reader's sniff, with a fixed sentence: papaparse would otherwise read it as text and
 * the user would only see "No valid rows parsed". Otherwise the bytes are decoded by the shared BOM-aware decoder (UTF-8 BOM dropped, UTF-16LE/BE, windows-1252 fallback),
 * the same one the sniff uses.
 */
export function parseCrossChexCsvBytes(buffer: ArrayBuffer | Uint8Array): CrossChexParseResult {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  if (csvIsBinaryWorkbook(bytes)) throw new ImportReadError(CSV_IS_WORKBOOK, 'not_csv')
  return parseCrossChexCSV(decodeCsv(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)))
}

export type CrossChexFormat = 'csv' | 'xlsx'

// File-size caps, checked before a byte is read (5 MB for a zipped workbook, as Import Client IDs; a CSV may be larger:
// 50,000 rows of text, and the server-action body limit is 10 MB anyway).
export const CROSSCHEX_MAX_XLSX_BYTES = 5 * 1024 * 1024
export const CROSSCHEX_MAX_CSV_BYTES = 10 * 1024 * 1024
export const XLS_REFUSED =
  "Old Excel (.xls) files can't be read safely. In Excel choose File → Save As → Excel Workbook (.xlsx) or CSV, then upload that file."

/**
 * Decide whether an upload may be read at all, from its name and size alone. A legacy .xls (BIFF8/CFB) is refused here,
 * before any parsing: a CFB parser can be driven out of memory by a tiny crafted file. Anything not .xlsx is read as CSV.
 */
export function checkCrossChexUpload(
  fileName: string,
  size: number,
): { ok: true; format: CrossChexFormat } | { ok: false; error: string } {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.xls')) return { ok: false, error: XLS_REFUSED }
  const format: CrossChexFormat = lower.endsWith('.xlsx') ? 'xlsx' : 'csv'
  if (format === 'xlsx' && size > CROSSCHEX_MAX_XLSX_BYTES) {
    return { ok: false, error: 'The workbook is larger than 5 MB. Split the export by week and upload each part.' }
  }
  if (format === 'csv' && size > CROSSCHEX_MAX_CSV_BYTES) {
    return { ok: false, error: 'The file is larger than 10 MB. Split the export by week and upload each part.' }
  }
  return { ok: true, format }
}

// Header row, any blank/title rows the sheet leads with are already dropped by the reader. +1 for the header and a margin
// for stray non-scan rows (a repeated header, a footer): more than that is refused rather than read short.
const XLSX_MAX_ROWS = MAX_CSV_ROWS + 100
// CrossChex exports ~9 columns (some with spacer columns); 30 is generous.
const XLSX_MAX_COLUMNS = 30
// Cells actually stored: rows x 10 filled columns (the real export fills 6-9, spacer columns are empty and not stored), about
// 501,000. A third of the 1.5M that rows x columns would allow: the sheet, the reader's copy, the string[][] and the scans
// array would each hold it, so this keeps one admin upload's heap bounded whatever the XML budget lets through.
const XLSX_MAX_CELLS = XLSX_MAX_ROWS * 10

const READ_FALLBACK = "This workbook can't be read safely. Save it again as .xlsx or CSV and retry."

/**
 * The sentence to show for a failed read. The shared reader's refusals are worded for Import Client IDs ("client columns",
 * "Company and group names"), so each is mapped by its stable `code` to a CrossChex sentence; an unmapped code gets the
 * neutral fallback. A refusal this parser throws itself carries no code and keeps its own sentence. Never exception text.
 */
export function crossChexReadErrorText(e: unknown): string {
  if (!(e instanceof ImportReadError)) return 'Could not read this file. Save it again as .xlsx or .csv and retry.'
  switch (e.code) {
    case undefined:
    case 'limit_rows':      // worded for an export by readXlsxRows itself
    case 'limit_columns':
      return e.message
    case 'limit_cells':
      return 'This workbook holds far more cells than a CrossChex scan export does. Check that this is the export file, or re-export the scans for a shorter period, and retry.'
    case 'cell_too_long':
      return `Row ${e.row ?? '?'}${e.cell ? ` (cell ${e.cell})` : ''} has text longer than ${CELL_MAX_CHARS} characters, far more than a CrossChex scan export holds. Check that this is the export file, then shorten or clear that cell and retry.`
    case 'unpacked_too_large':
      return 'This workbook is too large once unpacked. Remove unused sheets or re-export the scans for a shorter period and retry.'
    case 'too_many_sheets':
      return 'This workbook has too many sheets. Upload the CrossChex export itself, or save it as .xlsx or CSV with only the scan sheet, and retry.'
    case 'old_workbook':
      return XLS_REFUSED
    case 'no_worksheet':
      return 'This file has no worksheet.'
    case 'not_csv':
      return CSV_IS_WORKBOOK
    case 'unreadable':
      return 'Could not read this file. Save it again as .xlsx or .csv and retry.'
    default:
      return READ_FALLBACK
  }
}

const USER_ID_FORMAT_UNKNOWN =
  "The User ID column holds numbers with a number format this file doesn't describe, so the IDs Excel showed can't be read (a leading zero could be lost). In Excel, format the User ID column as Text, retype the IDs, save, and upload again."

const pad2 = (n: number) => String(n).padStart(2, '0')

// A workbook in the 1904 date system (<workbookPr date1904>) counts its serials from 1904-01-01: 1,462 days after the 1900 one.
const DATE1904_OFFSET_DAYS = 1462

/**
 * An Excel date serial (days since 1899-12-30, or since 1904-01-01 when `date1904`; fraction = time of day) as the
 * "YYYY-MM-DD HH:MM:SS" wall-clock text.
 */
function serialToWallClock(serial: number, date1904: boolean): string | null {
  const s1900 = date1904 ? serial + DATE1904_OFFSET_DAYS : serial
  if (!Number.isFinite(s1900) || s1900 < 1 || s1900 >= 2_958_466) return null
  const d = new Date(Math.round((s1900 - 25569) * 86400) * 1000)
  return (
    `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ` +
    `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`
  )
}

// ISO-8601 date-time text, as an Excel date cell is stored when it is text (t="d", e.g. Strict Open XML exports):
// "2026-02-05T06:48:12", with optional fractional seconds. No zone: a trailing "Z" or an offset does not match (it stays a per-row error, never a
// silent shift). Seconds are optional, a date alone does not match.
const ISO_DATE_TEXT = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2})(?:[.,]\d+)?)?$/

/**
 * ISO date-time text in the "YYYY-MM-DD HH:MM:SS" shape the PHT parser reads; other text comes back unchanged. The cell holds
 * the wall-clock value Excel showed (Excel writes t="d" values as local time with no zone), so no timezone shift is applied.
 * Only zone-less text is normalised: an explicit UTC "Z" or offset is a real instant, not wall-clock, so it is left unchanged
 * and the PHT parser rejects it as a per-row error. Fractional seconds are truncated.
 */
function isoTextToWallClock(raw: string): string {
  const m = raw.trim().match(ISO_DATE_TEXT)
  return m ? `${m[1]} ${m[2]}:${m[3] ?? '00'}` : raw
}

/**
 * Parse a CrossChex .xlsx. The first sheet is used, read by the bounded reader (lib/clients/client-id-import-read.ts);
 * throws ImportReadError with a fixed sentence when the file cannot be read safely. Cells become strings. A date-typed
 * cell in the Date-Time column arrives as an Excel serial number (the reader never reads styles; the workbook's date system,
 * 1900 or 1904, is honoured) or, for a t="d" cell, as ISO text; either is re-emitted in the "YYYY-MM-DD HH:MM:SS" shape and
 * the PHT parser handles it like the CSV text.
 */
export function parseCrossChexXlsx(buffer: ArrayBuffer | Uint8Array): CrossChexParseResult {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  if (bytes.byteLength > CROSSCHEX_MAX_XLSX_BYTES) {
    throw new ImportReadError('The workbook is larger than 5 MB. Split the export by week and upload each part.')
  }
  const { rows: cells, date1904, shownText } = readXlsxRows(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
    maxRows: XLSX_MAX_ROWS,
    maxColumns: XLSX_MAX_COLUMNS,
    maxCells: XLSX_MAX_CELLS,
  })
  const text = (c: XlsxCell): string => (c === null ? '' : String(c))
  const colTime = cells.length > 0 ? findColumn(cells[0].map(text), HEADER_ALIASES.scannedAt) : -1
  const timeCell = (c: XlsxCell): string =>
    typeof c === 'number' ? (serialToWallClock(c, date1904) ?? text(c)) : isoTextToWallClock(text(c))
  // A number in the User ID column is read as Excel showed it: 123 under a "00000" format is the guard code "00123", and the employee
  // match is exact. A formatted number whose format cannot be read from the file is refused, never guessed.
  const colGuard = cells.length > 0 ? findColumn(cells[0].map(text), HEADER_ALIASES.guardCode) : -1
  const guardCell = (c: XlsxCell, i: number, j: number): string => {
    if (typeof c !== 'number') return text(c)
    const shown = shownText(i, j)
    if (shown === null) throw new ImportReadError(USER_ID_FORMAT_UNKNOWN)
    return shown === undefined ? text(c) : shown.trim()
  }
  const rows: string[][] = cells.map((r, i) => r.map((c, j) =>
    i === 0 ? text(c) : j === colTime ? timeCell(c) : j === colGuard ? guardCell(c, i, j) : text(c)))
  return parseCrossChexRows(rows)
}
