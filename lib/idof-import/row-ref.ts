import { createHash } from 'node:crypto'
import type { SheetRow } from './types'

// Identity of a sheet row = its content (NOT its line number), so re-exports
// that re-sort the sheet don't duplicate on re-import. `line` and
// `siteCarriedForward` are display-only and excluded.
export function contentHash(row: SheetRow): string {
  const src = [
    row.site, row.reportedBy, row.reportedDateRaw, row.receivedBy, row.receivedDateRaw,
    row.informed, row.increase, row.decrease, row.permanent, row.temporary,
    row.postDescription, row.dsHead, row.dsHour, row.nsHead, row.nsHour,
    row.startDateRaw, row.endDateRaw, row.idofNumber, row.idofTypeRaw, row.remarks,
    row.grid ? JSON.stringify(row.grid) : '',
  ]
    .map((v) => (v === null || v === undefined ? '' : String(v)))
    .join('|')
  return createHash('sha256').update(src).digest('hex').slice(0, 16)
}
