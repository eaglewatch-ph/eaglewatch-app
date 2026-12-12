// Runs in the ADMIN'S BROWSER. McDo's responses export carries every agency's narratives; only the
// six fields the duplicate matcher needs are kept here, so no other agency's text ever reaches our
// server (plan Global Constraints, Task 7). EAGLEWATCH rows (our own agency) additionally carry a description
// FINGERPRINT (hashes and numbers, never text; desc-sig.ts) and the clock time of "When did it happen", for the
// looser duplicate matcher (#2387). Other agencies' rows get no fingerprint of any kind. Reads McDo's SharePoint workbook as .xlsx or as the
// "Download as CSV UTF-8" export. SheetJS is loaded on demand so it stays out of the page bundle.
//
// Dates are calendar dates as typed in the workbook (the form is filled in Philippine time), parsed
// from their text or Excel serial number with UTC arithmetic: no host-timezone conversion happens.

import { normalizeStoreNumber } from '../store-number'
import { FORMAT_VERSION, composeDescription, fingerprint } from './desc-sig'

/** One McDo response, reduced to what matching needs. */
export interface McdoResponseRow {
  responseId: string
  /** Normalised: digits only, leading zeros stripped. */
  storeNumber: string
  /** DATE REPORTED, `YYYY-MM-DD`, or null when blank/unreadable. */
  dateReported: string | null
  /** The date part of "When did it happened…", `YYYY-MM-DD`, or null. */
  whenDate: string | null
  /** The filled TYPE OF CODE answer, or null when none/several. */
  mcdoType: string | null
  agency: string
  /** "When did it happen" clock time as `HH:MM` (24 h), EAGLEWATCH rows only; null when the cell has no time. */
  whenTime: string | null
  /** Bottom-k shingle hashes of what + how (desc-sig.ts), EAGLEWATCH rows only; null = the description columns are not in the file; [] = unusable text. */
  descSig: number[] | null
  /** Normalised numbers / times / amounts of what + how, EAGLEWATCH rows only. */
  descNums: string[] | null
  numsOverflow: boolean
  /** `FORMAT_VERSION` of descSig/descNums, or null with them. */
  descFormat: number | null
}

export interface ReducedWorkbook {
  rows: McdoResponseRow[]
  warnings: string[]
  /** Both description columns ("What happened…", "How did it happen…") were found, so loose matching can measure; false = unavailable (not zero). */
  descAvailable: boolean
  /** Data rows read from the sheet (before skipping any without a response id). */
  totalRows: number
}

const OUR_AGENCY = 'eaglewatch'

const MISSING_COLUMNS =
  "This doesn't look like McDo's responses export: its ID, STORE NUMBER, DATE REPORTED or agency column is missing. In the SharePoint workbook choose File > Export > Download as CSV UTF-8 and upload that file."

/** Header text with whitespace collapsed and case folded (McDo's headers contain double spaces). */
const normHeader = (s: unknown): string => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase()

type Raw = string | number | boolean | null | undefined
const cellText = (v: Raw): string => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim())

interface Columns {
  id: number
  store: number
  reported: number
  when: number
  types: number[]
  agency: number
  what: number
  how: number
}

function locateColumns(header: Raw[]): Columns | null {
  const h = header.map(normHeader)
  const find = (pred: (s: string) => boolean): number => h.findIndex(pred)
  const id = find((s) => s === 'id' || s === 'response id')
  const store = find((s) => s === 'store number')
  const reported = find((s) => s === 'date reported')
  const agency = find((s) => s.includes('security agency'))
  if (id < 0 || store < 0 || reported < 0 || agency < 0) return null
  const when = find((s) => s.startsWith('when did it happen'))
  const types = h.flatMap((s, i) => (s.startsWith('type of code') ? [i] : []))
  const what = find((s) => s.startsWith('what happened'))
  const how = find((s) => s.startsWith('how did it happen'))
  return { id, store, reported, when, types, agency, what, how }
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** `YYYY-MM-DD` when y/m/d is a real calendar day, else null (rolls over are rejected). */
function ymd(y: number, m: number, d: number): string | null {
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return null
  const t = new Date(Date.UTC(y, m - 1, d))
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null
  return t.toISOString().slice(0, 10)
}

/** Excel serial (1900 system) to a calendar day; the time fraction is dropped. */
function fromSerial(n: number): string | null {
  if (!Number.isFinite(n) || n < 1 || n > 100000) return null
  return new Date((Math.floor(n) - 25569) * 86_400_000).toISOString().slice(0, 10)
}

/**
 * The calendar day of a workbook cell: an Excel serial (number, or digits as text in a CSV), an ISO date,
 * `m/d/yyyy` (`d/m/yyyy` when the first part exceeds 12), or a month name ("November 3, 2026 8:15 PM — …",
 * "4 Nov 2026"). Only the leading date is read; anything else in the text is ignored.
 */
export function parseCellDay(v: Raw): string | null {
  if (v == null || v === '') return null
  if (typeof v === 'number') return fromSerial(v)
  const s = String(v).replace(/\s+/g, ' ').trim()
  if (/^\d{5}(\.\d+)?$/.test(s)) return fromSerial(Number(s))
  let m = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s)
  if (m) return ymd(+m[1], +m[2], +m[3])
  m = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s)
  if (m) {
    const a = +m[1], b = +m[2]
    return a > 12 ? ymd(+m[3], b, a) : ymd(+m[3], a, b)
  }
  m = /\b([A-Za-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})/.exec(s)
  if (m) {
    const mo = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase())
    return mo < 0 ? null : ymd(+m[3], mo + 1, +m[2])
  }
  m = /\b(\d{1,2})(?:st|nd|rd|th)? ([A-Za-z]{3,9})\.?,? (\d{4})/.exec(s)
  if (m) {
    const mo = MONTHS.indexOf(m[2].slice(0, 3).toLowerCase())
    return mo < 0 ? null : ymd(+m[3], mo + 1, +m[1])
  }
  return null
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

/**
 * The clock time of a workbook cell as `HH:MM`: the fraction of an Excel serial, or a `h:mm` / `h:mm AM` / `HH:mm` in the text. null when the
 * cell has no time. Pure arithmetic on the cell, never a host-timezone conversion (the form is filled in Philippine time).
 */
export function parseCellTime(v: Raw): string | null {
  if (v == null || v === '') return null
  const fromFraction = (n: number): string | null => {
    const frac = n - Math.floor(n)
    if (!Number.isFinite(n) || frac === 0) return null
    const mins = Math.round(frac * 1440) % 1440
    return `${pad2(Math.floor(mins / 60))}:${pad2(mins % 60)}`
  }
  if (typeof v === 'number') return fromFraction(v)
  const s = String(v).replace(/\s+/g, ' ').trim()
  if (/^\d{5}\.\d+$/.test(s)) return fromFraction(Number(s))
  const m = /(?<!\d)(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp])\.?[Mm]?\.?/.exec(s) ?? /(?<!\d)(\d{1,2}):(\d{2})(?::\d{2})?()/.exec(s)
  if (!m) return null
  let h = Number(m[1])
  const mi = Number(m[2])
  if (m[3]) {
    if (h < 1 || h > 12) return null
    h = (h % 12) + (m[3].toLowerCase() === 'p' ? 12 : 0)
  }
  return h <= 23 && mi <= 59 ? `${pad2(h)}:${pad2(mi)}` : null
}

function decodeCsv(buf: ArrayBuffer): string {
  const u8 = new Uint8Array(buf)
  if (u8[0] === 0xff && u8[1] === 0xfe) return new TextDecoder('utf-16le').decode(u8.subarray(2))
  if (u8[0] === 0xfe && u8[1] === 0xff) return new TextDecoder('utf-16be').decode(u8.subarray(2))
  const text = new TextDecoder('utf-8').decode(u8)
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

export async function reduceWorkbook(buf: ArrayBuffer, filename: string): Promise<ReducedWorkbook> {
  const XLSX = await import('xlsx')
  const isCsv = /\.(csv|txt)$/i.test(filename)
  // raw: keep cells as typed (serial numbers stay numbers, CSV text stays text) so dates are parsed by us.
  const wb = isCsv
    ? XLSX.read(decodeCsv(buf), { type: 'string', raw: true })
    : XLSX.read(new Uint8Array(buf), { type: 'array', cellDates: false })

  let grid: Raw[][] | null = null
  let cols: Columns | null = null
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name]
    if (!ws) continue
    const g = XLSX.utils.sheet_to_json<Raw[]>(ws, { header: 1, blankrows: false, defval: '', raw: true })
    const c = g.length > 0 ? locateColumns(g[0]) : null
    if (c) {
      grid = g
      cols = c
      break
    }
  }
  if (!grid || !cols) throw new Error(MISSING_COLUMNS)

  const descAvailable = cols.what >= 0 && cols.how >= 0
  const rows: McdoResponseRow[] = []
  let noId = 0
  let multiType = 0
  const dataRows = grid.slice(1)
  for (const r of dataRows) {
    const responseId = cellText(r[cols.id])
    if (!responseId) {
      noId++
      continue
    }
    const filled = cols.types.map((i) => cellText(r[i])).filter(Boolean)
    if (filled.length > 1) multiType++
    const agency = cellText(r[cols.agency])
    // Only our own agency's rows are fingerprinted: no other agency's text is read for anything but being dropped.
    const ours = agency.toLowerCase() === OUR_AGENCY
    const fp = ours && descAvailable ? fingerprint(composeDescription(cellText(r[cols.what]), cellText(r[cols.how]))) : null
    rows.push({
      responseId,
      storeNumber: normalizeStoreNumber(cellText(r[cols.store])),
      dateReported: parseCellDay(r[cols.reported]),
      whenDate: cols.when >= 0 ? parseCellDay(r[cols.when]) : null,
      mcdoType: filled.length === 1 ? filled[0] : null,
      agency,
      whenTime: ours && cols.when >= 0 ? parseCellTime(r[cols.when]) : null,
      descSig: fp ? fp.sig : null,
      descNums: fp ? fp.nums : null,
      numsOverflow: fp ? fp.numsOverflow : false,
      descFormat: fp ? FORMAT_VERSION : null,
    })
  }

  const warnings: string[] = []
  if (noId > 0) warnings.push(`${noId} row${noId === 1 ? ' has' : 's have'} no response ID and ${noId === 1 ? 'was' : 'were'} skipped.`)
  if (multiType > 0) warnings.push(`${multiType} row${multiType === 1 ? ' has' : 's have'} more than one TYPE OF CODE answer and cannot be matched.`)
  if (cols.when < 0) warnings.push('No "When did it happen" column was found; only DATE REPORTED is used for matching.')
  if (!descAvailable) warnings.push('The "What happened" and "How did it happen" columns were not both found; the looser duplicate check is unavailable for this file.')
  return { rows, warnings, totalRows: dataRows.length, descAvailable }
}
