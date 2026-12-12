import { contentHash } from './row-ref'
import { parseSheetDate } from './dates'
import { DOW } from './types'
import type { Dow, IdofType, LineItem, SheetRow } from './types'

const IDOF_TYPES: readonly IdofType[] = ['text', 'viber', 'email', 'logbook', 'form']

function countsFrom(head: number | null, gridSide: (number | null)[] | null): Record<Dow, number> {
  const out = {} as Record<Dow, number>
  DOW.forEach((d, i) => {
    out[d] = gridSide ? (gridSide[i] ?? 0) : (head ?? 0)
  })
  return out
}

function expandRow(row: SheetRow, refBase: string): LineItem[] {
  const flags: string[] = []

  let requestType: LineItem['requestType'] = 'increase'
  if (row.increase && row.decrease) flags.push('both Increase and Decrease ticked in sheet — defaulted to increase')
  else if (row.decrease) requestType = 'decrease'
  else if (!row.increase) flags.push('no Increase/Decrease tick in sheet — defaulted to increase')

  let postType: LineItem['postType'] = 'permanent'
  if (row.temporary) postType = 'temporary'
  else if (!row.permanent) flags.push('no Permanent/Temporary tick in sheet — defaulted to permanent')

  let startDate = parseSheetDate(row.startDateRaw)
  const reportedDate = parseSheetDate(row.reportedDateRaw)
  const receivedDate = parseSheetDate(row.receivedDateRaw)
  if (!startDate) {
    if (reportedDate) {
      startDate = reportedDate
      flags.push('start date missing/unparsable in sheet — used reported date')
    } else if (receivedDate) {
      startDate = receivedDate
      flags.push('start date missing/unparsable in sheet — used encoded date')
    } else {
      flags.push('no parseable start/reported/encoded date in sheet')
    }
  }
  const endDate = parseSheetDate(row.endDateRaw)

  let idofType: IdofType | null = null
  if (row.idofTypeRaw) {
    const t = row.idofTypeRaw.trim().toLowerCase()
    if ((IDOF_TYPES as readonly string[]).includes(t)) idofType = t as IdofType
    else flags.push(`unrecognized IDOF type "${row.idofTypeRaw}" in sheet — left blank`)
  }

  // Which shifts does this row cover? Grid wins over flat heads; a row with
  // neither imports as a single zero-count day item (import-and-flag).
  const shifts: { shift: 'day' | 'night'; counts: Record<Dow, number>; hours: number }[] = []
  if (row.grid) {
    if (row.grid.ds.some((v) => v !== null))
      shifts.push({ shift: 'day', counts: countsFrom(null, row.grid.ds), hours: row.dsHour ?? 12 })
    if (row.grid.ns.some((v) => v !== null))
      shifts.push({ shift: 'night', counts: countsFrom(null, row.grid.ns), hours: row.nsHour ?? 12 })
  } else {
    if (row.dsHead !== null)
      shifts.push({ shift: 'day', counts: countsFrom(row.dsHead, null), hours: row.dsHour ?? 12 })
    if (row.nsHead !== null)
      shifts.push({ shift: 'night', counts: countsFrom(row.nsHead, null), hours: row.nsHour ?? 12 })
  }
  if (shifts.length === 0) {
    flags.push('no headcount in sheet — imported with zero counts')
    shifts.push({ shift: 'day', counts: countsFrom(0, null), hours: row.dsHour ?? 12 })
  }

  return shifts.map(({ shift, counts, hours }) => ({
    rowRef: `${refBase}:${shift}`,
    line: row.line,
    site: row.site,
    shift,
    requestType,
    postType,
    postAssignment: row.postDescription?.trim() || 'General',
    startDate,
    endDate,
    hoursPerDay: hours >= 1 && hours <= 24 ? hours : 12,
    counts,
    idofNumber: row.idofNumber,
    idofType,
    remarks: row.remarks,
    reportedBy: row.reportedBy,
    reportedDate,
    receivedBy: row.receivedBy,
    receivedDate,
    informed: row.informed,
    flags,
  }))
}

export function expandRows(rows: SheetRow[]): LineItem[] {
  const occurrences = new Map<string, number>()
  return rows.flatMap((row) => {
    const base = contentHash(row)
    const n = (occurrences.get(base) ?? 0) + 1
    occurrences.set(base, n)
    return expandRow(row, `${base}:${n}`)
  })
}
