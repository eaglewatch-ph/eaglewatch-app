// lib/dashboard/csv-export.ts
// RFC 4180 CSV serialization + download helper for the Card Menu's Export CSV
// action. `toCsvString` and `escapeCsv` are pure (no DOM); `downloadCSV`
// touches Blob/URL/document.createElement. Marked 'use client' because the
// download path runs in the browser; the pure functions remain importable
// from any client component.
'use client'

import { download } from '@/lib/share-or-download'
import { escapeCsvCell } from '@/lib/csv'

export type ColumnDef<T> = {
  label: string
  field: keyof T | ((row: T) => string | number | boolean | null | undefined)
}

// Canonical RFC-4180 + formula-injection escaping lives in lib/csv.ts; this is
// a thin client-importable alias kept for existing call sites.
export function escapeCsv(value: unknown): string {
  return escapeCsvCell(value)
}

export function toCsvString<T>(rows: T[], columns: ColumnDef<T>[]): string {
  const header = columns.map((c) => escapeCsv(c.label)).join(',')
  if (rows.length === 0) return header
  const body = rows.map((r) =>
    columns.map((c) => {
      const v = typeof c.field === 'function' ? c.field(r) : (r[c.field] as unknown)
      return escapeCsv(v)
    }).join(','),
  )
  return header + '\n' + body.join('\n')
}

export function downloadCSV<T>(
  filename: string,
  rows: T[],
  columns: ColumnDef<T>[],
): void {
  const csv = toCsvString(rows, columns)
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
  // Defense in depth: strip path-traversal / OS-reserved characters from the
  // filename. Current callers pass safe `{cardKey}-{YYYY-MM-DD}.csv` literals,
  // but future cards composing filenames from user-provided strings (e.g. a
  // detachment name) would be unsafe without this.
  download(blob, filename.replace(/[/\\?%*:|"<>]/g, '-'))
}
