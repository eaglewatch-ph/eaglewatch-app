// CSV cell rules: numbers (and numeric-looking strings) stay numeric so sums
// work in a spreadsheet; everything else routes through the app's canonical
// escaper (lib/csv.ts), which neutralizes formula injection via the shared
// OWASP predicate and applies RFC-4180 quoting. See memory: a negative number
// exported as text breaks every SUM — fix at the producer, which is why the
// numeric passthrough runs FIRST, before escapeCsvCell ever sees the value.
import { escapeCsvCell } from '@/lib/csv'

const NUMERIC_RE = /^-?\d+(\.\d+)?$/

export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : ''
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  const s = String(v)
  // Numeric-looking text stays numeric so spreadsheet SUMs work. escapeCsvCell
  // would see the leading '-' as a formula vector and prefix an apostrophe,
  // turning every negative number into text and breaking every SUM downstream.
  if (NUMERIC_RE.test(s)) return s
  return escapeCsvCell(s)
}

export function csvLine(cells: unknown[]): string {
  return cells.map(csvCell).join(',') + '\r\n'
}
