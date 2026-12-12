import Papa from 'papaparse'
import { HEADER_ROWS, HISTORY_COLS as C } from './types'
import type { ParseResult, ParseWarning, SheetRow } from './types'

function cell(r: string[], i: number): string {
  return (r[i] ?? '').trim()
}
function textOrNull(r: string[], i: number): string | null {
  const v = cell(r, i)
  return v === '' || v === '-' ? null : v
}
function ticked(r: string[], i: number): boolean {
  return cell(r, i) !== ''
}
function intOrNull(r: string[], i: number): number | null {
  const v = cell(r, i)
  if (v === '') return null
  const n = Number(v.replace(/,/g, ''))
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null
}

// Total parser: never throws on a cell; structural problems become warnings.
export function parseHistoryCsv(text: string): ParseResult {
  const all = Papa.parse<string[]>(text, { skipEmptyLines: false }).data
  const rows: SheetRow[] = []
  const warnings: ParseWarning[] = []
  let lastSite = ''

  for (let idx = HEADER_ROWS; idx < all.length; idx++) {
    const r = all[idx]
    if (!r || r.every((c) => !c || !c.trim())) continue
    const line = idx + 1

    const rawSite = cell(r, C.detachment)
    const carried = rawSite === ''
    const site = carried ? lastSite : rawSite
    if (!carried) lastSite = rawSite
    if (site === '') {
      warnings.push({ line, reason: 'blank DETACHMENT with no previous row to carry from — row skipped' })
      continue
    }

    const ds: (number | null)[] = []
    const ns: (number | null)[] = []
    for (let d = 0; d < 7; d++) {
      ds.push(intOrNull(r, C.changeGridStart + d * 2))
      ns.push(intOrNull(r, C.changeGridStart + d * 2 + 1))
    }
    const gridUsed = ds.some((v) => v !== null) || ns.some((v) => v !== null)

    rows.push({
      line,
      site,
      siteCarriedForward: carried,
      reportedBy: textOrNull(r, C.reportedBy),
      reportedDateRaw: textOrNull(r, C.reportedDate),
      receivedBy: textOrNull(r, C.receivedBy),
      receivedDateRaw: textOrNull(r, C.receivedDate),
      informed: ticked(r, C.informed),
      increase: ticked(r, C.increase),
      decrease: ticked(r, C.decrease),
      permanent: ticked(r, C.permanent),
      temporary: ticked(r, C.temporary),
      postDescription: textOrNull(r, C.postDescription),
      dsHead: intOrNull(r, C.dsHead),
      dsHour: intOrNull(r, C.dsHour),
      nsHead: intOrNull(r, C.nsHead),
      nsHour: intOrNull(r, C.nsHour),
      startDateRaw: textOrNull(r, C.startDate),
      endDateRaw: textOrNull(r, C.endDate),
      idofNumber: textOrNull(r, C.idofNumber),
      idofTypeRaw: textOrNull(r, C.idofTypeOthers),
      remarks: textOrNull(r, C.remarks),
      grid: gridUsed ? { ds, ns } : null,
    })
  }
  return { rows, warnings }
}
