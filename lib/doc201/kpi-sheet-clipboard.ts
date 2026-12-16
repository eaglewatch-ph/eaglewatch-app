// lib/doc201/kpi-sheet-clipboard.ts
// Pure builder for the "Copy for KPI sheet" button on the Overview "Expired
// documents — monthly history" table. The owner pastes the result into the JAN
// cell of the Departmental KPIs sheet's Expired 201 block, so the shape is the
// SHEET's, not the table's: five rows in sheet order, a TOTAL, twelve columns.
// No Supabase, no React — vitest-covered (expired-history-csv.ts sibling).

import type { Doc201GridKey } from './expiry'
import type { ExpiredHistoryData } from './expired-history'

/** The sheet's row order. NOT the table's (which runs Neuro, Drug, NBI,
 *  Barangay, Police, …) and NOT all nine grid documents: the sheet's Expired 201
 *  block tracks these five only, so TOTAL is the sum of these five — APE,
 *  Chest PA and LESC never enter it. */
export const KPI_SHEET_ROW_KEYS: readonly Doc201GridKey[] = [
  'nbi_clearance',
  'barangay_clearance',
  'police_clearance',
  'neuro_psych',
  'drug_test',
]

/** The sheet year the button copies BY DEFAULT: the year of the most recently
 *  CLOSED month (the month before today's PHT month). Feb–Dec that is today's
 *  year; in January it is the previous year, so December can be pasted once it
 *  has closed. A year the user explicitly chose (a year chip, or `?hy=`) wins
 *  over it — the table decides that, this helper only knows the default. `today` is the server-supplied PHT date (YYYY-MM-DD); string math
 *  only, so no clock read. */
export function kpiSheetYear(today: string): number {
  const year = Number(today.slice(0, 4))
  return today.slice(5, 7) === '01' ? year - 1 : year
}

/** Tab-separated rows (newline-joined, no trailing newline): NBI, Barangay,
 *  Police, Neuro, Drugtest, TOTAL × JAN..DEC of `year`. A month the data does
 *  not cover (before the first tracked month, or after the current one — e.g.
 *  the not-yet-closed months of a copied year) is a
 *  blank cell — never a 0, which would read as "no backlog". No header row and
 *  no label column, so a paste lands cell-for-cell. The current month is
 *  copied as the table shows it (to date); nothing is marked.
 *
 *  Always built from the FULL series: the sheet block has its own five rows,
 *  so the table's All docs / Clinic docs toggle must not change what is copied. */
export function buildKpiSheetClipboardText(data: ExpiredHistoryData, year: number | string): string {
  const y = String(year)
  const columns = Array.from({ length: 12 }, (_, i) => data.months.indexOf(`${y}-${String(i + 1).padStart(2, '0')}`))
  const countsByKey = new Map(data.rows.map((r) => [r.docKey, r.counts]))

  const lines = KPI_SHEET_ROW_KEYS.map((key) => {
    const counts = countsByKey.get(key)
    return columns.map((col) => (col < 0 || !counts ? '' : String(counts[col]))).join('\t')
  })
  const total = columns.map((col) => {
    if (col < 0) return ''
    return String(KPI_SHEET_ROW_KEYS.reduce((n, key) => n + (countsByKey.get(key)?.[col] ?? 0), 0))
  })
  lines.push(total.join('\t'))
  return lines.join('\n')
}
