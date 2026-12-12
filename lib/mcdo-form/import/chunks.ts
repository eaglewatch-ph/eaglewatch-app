// Shared by the import card (browser) and the import actions (server): how a reduced workbook is cut into chunks, what one chunk
// may carry, and the summary the admin checks before confirming. Plain code only (client-safe). A chunk row holds the six matching
// fields and nothing else: McDo's narratives and other agencies' texts never leave the browser (plan Task 7 / 14).

import { FORMAT_VERSION, MAX_NUMS, SIG_K } from './desc-sig'
import type { McdoResponseRow } from './reduce-workbook'

/** Rows per `importMcdoChunk` call: 16 300 rows go in 9 calls. */
export const IMPORT_CHUNK_SIZE = 2000
/** The server refuses a chunk with more rows than this, and a workbook with more than `MAX_IMPORT_ROWS` rows in total. */
export const MAX_CHUNK_ROWS = 2000
export const MAX_IMPORT_ROWS = 60_000

/**
 * Exactly the fields a chunk row may have. The last five are the loose matcher's fingerprint (#2387): hashes and numbers, never text, and only
 * on EAGLEWATCH rows (another agency's row carrying any of them refuses the chunk).
 */
export const CHUNK_ROW_KEYS = [
  'responseId', 'storeNumber', 'dateReported', 'whenDate', 'mcdoType', 'agency', 'whenTime', 'descSig', 'descNums', 'numsOverflow', 'descFormat',
] as const
export type ImportChunkRow = Pick<McdoResponseRow, (typeof CHUNK_ROW_KEYS)[number]>

export function chunkRows<T>(rows: readonly T[], size: number = IMPORT_CHUNK_SIZE): T[][] {
  const out: T[][] = []
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size))
  return out
}

/** Copy of a reduced row with only the allowed fields (a defence in depth: the reducer already returns just these). */
export function toChunkRow(r: McdoResponseRow): ImportChunkRow {
  return {
    responseId: r.responseId,
    storeNumber: r.storeNumber,
    dateReported: r.dateReported,
    whenDate: r.whenDate,
    mcdoType: r.mcdoType,
    agency: r.agency,
    whenTime: r.whenTime,
    descSig: r.descSig,
    descNums: r.descNums,
    numsOverflow: r.numsOverflow,
    descFormat: r.descFormat,
  }
}

const isDayOrNull = (v: unknown): v is string | null => v === null || (typeof v === 'string' && isRealDay(v))
const RESPONSE_ID = /^[A-Za-z0-9_-]{1,40}$/
const OUR_AGENCY = 'eaglewatch'
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/
/** A normalised numeric token: HH:MM, or digits with an optional short decimal part (desc-sig.ts extractNumbers). */
const NUM_TOKEN = /^(?:\d{1,2}:\d{2}|\d{1,12}(?:\.\d{1,6})?)$/

/** A signature: at most SIG_K signed 32-bit integers, strictly ascending (so unique). */
function isSig(v: unknown): v is number[] {
  if (!Array.isArray(v) || v.length > SIG_K) return false
  let prev = -Infinity
  for (const h of v) {
    if (typeof h !== 'number' || !Number.isInteger(h) || h < -2147483648 || h > 2147483647 || h <= prev) return false
    prev = h
  }
  return true
}
const isNums = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= MAX_NUMS && v.every((t) => typeof t === 'string' && NUM_TOKEN.test(t)) && v.every((t, i) => i === 0 || v[i - 1]! < t)
const DAY = /^\d{4}-\d{2}-\d{2}$/

function isRealDay(s: string): boolean {
  if (!DAY.test(s)) return false
  const t = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === s
}

/**
 * Checks one chunk payload. A row with any key outside `CHUNK_ROW_KEYS` (a narrative column, say) refuses the whole chunk: it is
 * never trimmed silently. Returns the clean rows, or the first problem as a sentence.
 */
export function validateChunk(input: unknown): { ok: true; rows: ImportChunkRow[] } | { error: string } {
  if (!Array.isArray(input) || input.length === 0) return { error: 'The chunk has no rows.' }
  if (input.length > MAX_CHUNK_ROWS) return { error: `A chunk can carry at most ${MAX_CHUNK_ROWS} rows.` }
  const rows: ImportChunkRow[] = []
  const allowed = new Set<string>(CHUNK_ROW_KEYS)
  for (const raw of input) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'A row in the chunk is not valid.' }
    const r = raw as Record<string, unknown>
    if (Object.keys(r).some((k) => !allowed.has(k))) return { error: 'A row carries a field the import does not accept.' }
    const { responseId, storeNumber, dateReported, whenDate, mcdoType, agency } = r
    const whenTime = r.whenTime ?? null
    const descSig = r.descSig ?? null
    const descNums = r.descNums ?? null
    const numsOverflow = r.numsOverflow ?? false
    const descFormat = r.descFormat ?? null
    if (typeof responseId !== 'string' || !RESPONSE_ID.test(responseId)) return { error: 'A row has an unreadable response ID.' }
    if (typeof storeNumber !== 'string' || storeNumber.length > 20) return { error: 'A row has an unreadable store number.' }
    if (!isDayOrNull(dateReported) || !isDayOrNull(whenDate)) return { error: 'A row has an unreadable date.' }
    if (mcdoType !== null && (typeof mcdoType !== 'string' || mcdoType.length > 200)) return { error: 'A row has an unreadable report type.' }
    if (typeof agency !== 'string' || agency.length > 200) return { error: 'A row has an unreadable agency.' }
    const ours = agency.replace(/\s+/g, ' ').trim().toLowerCase() === OUR_AGENCY
    const hasPrint = whenTime !== null || descSig !== null || descNums !== null || numsOverflow !== false || descFormat !== null
    if (hasPrint && !ours) return { error: 'A row carries a description fingerprint for an agency the import does not accept it for.' }
    if (whenTime !== null && !(typeof whenTime === 'string' && HHMM.test(whenTime))) return { error: 'A row has an unreadable time.' }
    if (descSig !== null && !isSig(descSig)) return { error: 'A row has an unreadable description signature.' }
    if (descNums !== null && !isNums(descNums)) return { error: 'A row has unreadable description numbers.' }
    if (typeof numsOverflow !== 'boolean') return { error: 'A row has an unreadable description flag.' }
    if (descFormat !== null && descFormat !== FORMAT_VERSION) return { error: 'A row has a description fingerprint in a format the import does not accept.' }
    if ((descSig !== null || descNums !== null) !== (descFormat !== null)) return { error: 'A row has a description fingerprint without its format.' }
    rows.push({ responseId, storeNumber, dateReported, whenDate, mcdoType, agency, whenTime, descSig, descNums, numsOverflow, descFormat })
  }
  return { ok: true, rows }
}

/** What the admin sees after a workbook was matched (stored in `mcdo_form_imports.summary`). */
export interface ImportSummary {
  /** Rows of the workbook that name our agency (the match rate's denominator). */
  eaglewatchRows: number
  /** EAGLEWATCH rows tied to a UIR: new clear matches + responses we already sent or linked before. */
  matchedRows: number
  /** Newly matched this time, by what happened to the UIR. */
  skippedAsDuplicate: number
  resolvedUncertain: number
  /** Responses already in `mcdo_receipts` (we sent them, or an admin confirmed them). */
  ours: number
  /** Responses linked by an earlier import. */
  alreadyLinked: number
  ambiguous: number
  unmatched: number
  /** Clear matches that did not apply: the UIR changed or was sent between loading and writing. */
  stale: number
  /** Matches whose database write failed (retry the import step). */
  failed: number
  totalRows: number
  /** `matchedRows / eaglewatchRows` as a percentage with one decimal; 0 when there are no EAGLEWATCH rows. */
  matchRatePct: number
}

export const matchRatePct = (matched: number, eagle: number): number => (eagle > 0 ? Math.round((matched / eagle) * 1000) / 10 : 0)

const SUMMARY_KEYS = [
  'eaglewatchRows', 'matchedRows', 'skippedAsDuplicate', 'resolvedUncertain', 'ours', 'alreadyLinked',
  'ambiguous', 'unmatched', 'stale', 'failed', 'totalRows', 'matchRatePct',
] as const

/** A stored summary projected onto its known numeric fields; null when it is not a summary. */
export function readImportSummary(raw: unknown): ImportSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const out: Record<string, number> = {}
  for (const k of SUMMARY_KEYS) {
    const v = r[k]
    if (typeof v !== 'number' || !Number.isFinite(v)) return null
    out[k] = v
  }
  return out as unknown as ImportSummary
}
