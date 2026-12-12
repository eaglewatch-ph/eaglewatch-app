// Minimal CSV serializer. Handles commas, newlines, and embedded quotes via
// standard RFC-4180 quoting (wrap in quotes, double any embedded quote), AND
// neutralizes CSV/spreadsheet formula injection (OWASP) via the shared
// `neutralizeFormulaInjection` predicate (lib/formula-injection.ts).

import { neutralizeFormulaInjection } from '@/lib/formula-injection'

/**
 * The canonical CSV cell escaper — every CSV producer in the app routes through
 * this. Neutralizes formula injection FIRST, then applies RFC-4180 quoting.
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  const s = neutralizeFormulaInjection(String(value))
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return '"' + s.replace(/"/g, '""') + '"'
  }
  return s
}

export interface CsvColumn<T> {
  header: string
  accessor: (row: T) => unknown
}

export function toCsv<T>(columns: CsvColumn<T>[], rows: T[]): string {
  const headerLine = columns.map((c) => escapeCsvCell(c.header)).join(',')
  const dataLines = rows.map((row) =>
    columns.map((c) => escapeCsvCell(c.accessor(row))).join(',')
  )
  return [headerLine, ...dataLines].join('\r\n')
}

export function csvResponse(filename: string, csv: string): Response {
  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  })
}
