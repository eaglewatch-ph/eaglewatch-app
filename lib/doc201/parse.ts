import * as XLSX from 'xlsx'
import {
  DOC201_DOC_KEYS, DOC201_HEADER_MATCHERS, DOC201_IDENTITY_HEADERS,
  DOC201_LESC_HEADER_MATCHER,
  Doc201ParseError, Doc201ParsedRow, Doc201ParseResult, type Doc201DocKey, type Doc201OptionalColumnKey,
  excelSerialToISODate, normalizeName,
} from './types'

/** Plain-words names for the required doc columns, as HR knows them. */
const DOC201_REQUIRED_DOC_LABELS: Record<string, string> = {
  neuro_psych: 'Neuro-Psychiatric',
  drug_test: 'Drug Test',
  nbi_clearance: 'NBI Clearance',
  barangay_clearance: 'Barangay Clearance',
  police_clearance: 'Police Clearance',
}

function joinOr(items: string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`
}

/** Title-case a normalized identity header ("guard code" → "Guard Code"). */
function titleCaseHeader(h: string): string {
  return h.replace(/\b\w/g, (c) => c.toUpperCase())
}

/** Admin-facing message for an export that lacks required columns. Pure and
 *  free of file contents. Identity headers (missing → not the 201 export at
 *  all) take precedence over doc columns. Pass doc KEYS (Doc201DocKey) and
 *  normalized identity headers; empty arrays mean nothing missing. */
export function buildMissingColumnsMessage(missingIdentity: string[], missingDocKeys: string[]): string {
  if (missingIdentity.length > 0) {
    const names = joinOr(missingIdentity.map(titleCaseHeader))
    const col = missingIdentity.length === 1 ? 'column' : 'columns'
    return `This file has no ${names} ${col}, so it does not look like the 201 list export and nothing was imported. ` +
      'Ask HR for the guard masterlist 201-expiration export, then upload that file.'
  }
  const names = joinOr(missingDocKeys.map((k) => DOC201_REQUIRED_DOC_LABELS[k] ?? k.replace(/_/g, ' ')))
  const many = missingDocKeys.length > 1
  return `This file has no ${names} expiry ${many ? 'columns' : 'column'}, so nothing was imported. ` +
    `HR’s export left ${many ? 'them' : 'it'} out — ask HR to export the 201 list again with every document column ` +
    `(${Object.values(DOC201_REQUIRED_DOC_LABELS).join(', ')}), then upload the new file.`
}

/** Parse a 201-list .xls/.xlsx buffer into typed rows. Header-name based
 *  (never positional): identity headers matched by exact normalized name, the
 *  date columns by keyword. Optional columns (APE, Chest PA, Training, LESC) may be
 *  absent — they parse as null and are named in absentOptionalColumns. Throws
 *  Doc201ParseError on a bad shape. */
export function parseDoc201Workbook(buf: Buffer | ArrayBuffer): Doc201ParseResult {
  const wb = XLSX.read(buf, { type: 'buffer' })
  const sheetName = wb.SheetNames[0]
  const ws = sheetName ? wb.Sheets[sheetName] : undefined
  if (!ws) throw new Doc201ParseError('No worksheet found in the uploaded file.')

  // header:1 → array-of-arrays; raw:true so date cells arrive as serial numbers.
  const grid = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: null, raw: true })
  if (grid.length < 1) throw new Doc201ParseError('The file has no header row.')
  const header = (grid[0] as unknown[]).map((h) => normalizeName(h))

  // Locate identity columns (exact normalized match).
  const idColIndex: Record<string, number> = {}
  const missingIdentity: string[] = []
  for (const want of DOC201_IDENTITY_HEADERS) {
    const idx = header.indexOf(want)
    if (idx === -1) { missingIdentity.push(want); continue }
    idColIndex[want] = idx
  }
  if (missingIdentity.length > 0) throw new Doc201ParseError(buildMissingColumnsMessage(missingIdentity, []))

  // Locate the date columns by keyword (exactly one each). A required column
  // that is missing aborts the import; an OPTIONAL one records index -1, which
  // parses as null for every row below.
  const docColIndex = {} as Record<Doc201DocKey, number>
  const absentOptionalColumns: Doc201OptionalColumnKey[] = []
  const missingDocKeys: string[] = []
  for (const matcher of DOC201_HEADER_MATCHERS) {
    const hits = header.map((h, i) => (matcher.test(h) ? i : -1)).filter((i) => i !== -1)
    if (hits.length === 0) {
      if (!matcher.optional) { missingDocKeys.push(matcher.key); continue }
      docColIndex[matcher.key] = -1
      // Safe: the only optional matchers are APE, Chest PA and the training
      // certificate, all members of Doc201OptionalColumnKey.
      absentOptionalColumns.push(matcher.key as Doc201OptionalColumnKey)
      continue
    }
    docColIndex[matcher.key] = hits[0]
  }
  // Report every missing required column at once so HR fixes the export in one go.
  if (missingDocKeys.length > 0) throw new Doc201ParseError(buildMissingColumnsMessage([], missingDocKeys))

  // Security licence — OPTIONAL (added to the export 2026-07-23). -1 when the
  // file predates it, which parses every row's licenseExpiry as null and
  // leaves employees.license_expiry_date untouched downstream.
  const lescCol = header.findIndex((h) => DOC201_LESC_HEADER_MATCHER.test(h))
  if (lescCol === -1) absentOptionalColumns.push('lesc')

  // Expiry-date columns the import does not read (e.g. a column HR adds to the
  // export): any header mentioning "expir" that no doc matcher, the LESC
  // matcher or an identity header claimed. Named in the preview so a new HR
  // column is noticed instead of silently skipped.
  const claimed = new Set<number>([...Object.values(idColIndex), ...Object.values(docColIndex), lescCol])
  const ignoredDateColumns: string[] = []
  header.forEach((h, i) => {
    if (claimed.has(i) || !h.includes('expir')) return
    ignoredDateColumns.push(String((grid[0] as unknown[])[i]).trim())
  })

  const rows: Doc201ParsedRow[] = []
  for (let r = 1; r < grid.length; r++) {
    const raw = grid[r] as unknown[]
    // Skip fully-empty trailing rows.
    if (!raw || raw.every((c) => c === null || c === '')) continue
    const codeCell = raw[idColIndex['guard code']]
    const guardCode = codeCell === null || codeCell === undefined || String(codeCell).trim() === ''
      ? null : String(codeCell).trim()
    const expiries = {} as Record<Doc201DocKey, string | null>
    for (const key of DOC201_DOC_KEYS) {
      const col = docColIndex[key]
      const cell = col === -1 ? null : raw[col]
      expiries[key] = typeof cell === 'number' ? excelSerialToISODate(cell) : null
    }
    const lescCell = lescCol === -1 ? null : raw[lescCol]
    rows.push({
      rowIndex: r, // 1-based over data rows (header is grid[0])
      guardCode,
      licenseExpiry: typeof lescCell === 'number' ? excelSerialToISODate(lescCell) : null,
      name: String(raw[idColIndex['name']] ?? '').trim(),
      fileStatus: raw[idColIndex['status']] == null ? null : String(raw[idColIndex['status']]).trim(),
      detachmentName: raw[idColIndex['latest detachment']] == null ? null : String(raw[idColIndex['latest detachment']]).trim(),
      expiries,
    })
  }
  return { rows, totalRows: rows.length, absentOptionalColumns, ignoredDateColumns }
}
