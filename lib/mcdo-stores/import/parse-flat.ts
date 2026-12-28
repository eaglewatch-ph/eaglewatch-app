import Papa from 'papaparse'
import { IMPORT_FIELDS, type ImportField, type NormalizedStoreRow, type ParseResult, type ParseWarning } from './types'
import { coalesce, dedupeByKey } from './normalize'

// Header aliases → normalized field. Only org-chart-owned columns are mapped.
const FIELD_BY_HEADER: Record<string, keyof NormalizedStoreRow> = {
  store_code: 'store_code', store_name: 'store_name', region: 'region', pc: 'pc',
  om_name: 'om_name', om_phone: 'om_phone', om_email: 'om_email',
  oc_name: 'oc_name', oc_phone: 'oc_phone', oc_email: 'oc_email',
  rgm_name: 'rgm_name', rgm_contact: 'rgm_contact', rgm_email: 'rgm_email',
}

const EMPTY: Omit<NormalizedStoreRow, 'store_code' | 'store_name'> = {
  region: null, pc: null, om_name: null, om_phone: null, om_email: null,
  oc_name: null, oc_phone: null, oc_email: null,
  rgm_name: null, rgm_contact: null, rgm_email: null,
}

export function parseFlatStores(text: string): ParseResult {
  // papaparse takes the file's first line as the header, so blank rows above the real one (only commas, spaces, tabs or empty quotes) are dropped first.
  const parsed = Papa.parse<Record<string, string>>(text.replace(/^\uFEFF?(?:(?:[ \t,]|"")*\r?\n)+/, ''), {
    // 'greedy' also drops rows of only commas / spaces (a spreadsheet's blank trailing rows), which would be one spurious warning each.
    header: true, skipEmptyLines: 'greedy',
    // Case, spacing and hyphens do not matter: "Store Code", "STORE-CODE" and "store_code" are the same column.
    transformHeader: (h) => h.replace(/^\uFEFF/, '').trim().toLowerCase().replace(/[\s-]+/g, '_'),
  })
  const warnings: ParseWarning[] = []
  for (const e of parsed.errors.slice(0, 20)) {
    warnings.push({
      sheet: null,
      rowRef: typeof e.row === 'number' ? `row ${e.row + 2}` : 'file',
      reason: `Could not fully read this part of the file: ${e.message}`,
      raw: e.code ?? '',
    })
  }
  const rows: NormalizedStoreRow[] = []
  // Neither identity column found: say so once, instead of one "missing code or name" warning per row.
  const headers = parsed.meta.fields ?? []
  const headersKnown = headers.includes('store_code') && headers.includes('store_name')
  if (!headersKnown && parsed.data.length > 0) {
    warnings.push({
      sheet: null, rowRef: 'file',
      reason: 'Headers not recognised — the file needs "store_code" and "store_name" columns (any capitalisation). No stores were read.',
      raw: headers.join(' | '),
    })
  }
  if (headersKnown) parsed.data.forEach((rec, i) => {
    const code = coalesce(rec['store_code'])
    const name = coalesce(rec['store_name'])
    if (!code || !name) {
      warnings.push({ sheet: null, rowRef: `row ${i + 2}`, reason: 'Missing store code or name — skipped.', raw: JSON.stringify(rec) })
      return
    }
    const row: NormalizedStoreRow = { ...EMPTY, store_code: code, store_name: name }
    for (const [header, field] of Object.entries(FIELD_BY_HEADER)) {
      if (field === 'store_code' || field === 'store_name') continue
      ;(row[field] as string | null) = coalesce(rec[header])
    }
    rows.push(row)
  })
  const deduped = dedupeByKey(rows, 'flat')

  // Signal A — exact, and available only here. Papaparse's meta.fields holds
  // the headers AFTER transformHeader, so they are already trimmed+lowercased.
  // store_code is excluded: it is the identity key, not an import field.
  const seen = new Set(parsed.meta.fields ?? [])
  const importField = new Set<string>(IMPORT_FIELDS)
  const absentFields = Object.entries(FIELD_BY_HEADER)
    .filter(([header, field]) => importField.has(field) && !seen.has(header))
    .map(([, field]) => field as ImportField)

  return {
    rows: deduped.rows,
    warnings: [...warnings, ...deduped.warnings],
    absentFields,
    presenceBasis: 'header',
    // A header-named parser reads by NAME, so an inserted column cannot shift
    // anything. Never suspect, never withholds.
    layoutSuspectSheets: [],
    heldOutKeys: [],
    zeroStoreSheets: [],
  }
}
