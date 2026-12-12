// lib/doc201/expired-history-csv.ts
// Pure CSV shaper for the Overview "Expired documents — monthly history"
// table. Kept separate from the (client) export button so the row/column
// building logic is unit-testable without React or the ListExportMenu.
//
// Mirrors RankedSection's csvRows/csvColumns idiom: plain objects keyed by
// month, ColumnDef.field as a string key per month — the field/function stays
// inside this client-importable module rather than crossing the RSC boundary
// as a prop (functions can't cross server -> client).

import { DOC201_GRID_SHORT_LABELS } from './expiry'
import type { ExpiredHistoryData } from './expired-history'
import type { Doc201BacklogTarget } from './backlog-target'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

/** One CSV row: `document` plus one entry per month, keyed by the raw
 *  'YYYY-MM' month key (not the display label, so two months never collide
 *  and the on-screen label can carry the " *" estimate suffix / "to date"
 *  hint without touching the key columns are looked up by). */
export interface ExpiredHistoryCsvRow {
  document: string
  [month: string]: string | number
}

/** Doc-type rows + Total row + Change row — the exact three row groups the
 *  on-screen table renders, in the same order, with the same values.
 *
 *  The Change row carries RAW NUMBERS, not the screen's `+329` display string.
 *  A cell starting with `+` or `-` is a formula-injection vector, so the shared
 *  escaper prefixes it with a text-marker quote — a signed string would export
 *  as `'+329`, which Excel shows literally (the quote is only invisible when
 *  typed into a cell, not when read from a file). Numbers export clean and can
 *  be summed and charted, which is the point of a CSV. Negative deltas still
 *  pick up the quote, exactly as every other negative number in every export
 *  in this app does — that rule lives in lib/formula-injection.ts and is not
 *  ours to bend. First month has no predecessor, so it is left empty.
 *
 *  `opts.companyTotals` appends the Company-wide comparison row that a SCOPED
 *  table renders (the per-detachment history). `opts.target` appends the
 *  owner's goal, which is company-wide-only and so never travels with a scoped
 *  export. Both are omitted when absent, so the unscoped, target-less export is
 *  byte-identical to what it was before PR 2. The target's month is written as
 *  the raw 'YYYY-MM' key in its own `document` label rather than a formatted
 *  date — a CSV consumer sorts and filters on that; the screen owns the
 *  prettified form. */
export function buildExpiredHistoryCsvRows(
  data: ExpiredHistoryData,
  opts?: {
    companyTotals?: readonly number[] | null
    target?: Doc201BacklogTarget | null
    /** The expiring-soon goal (§3e item 1). Written as its own row, NOT
     *  folded into the backlog target's, because it measures a different
     *  population: documents due within 30 days rather than already lapsed. */
    expiringTarget?: Doc201BacklogTarget | null
    /** Measured ≤30d count as of today, so the expiring target's row is
     *  scoreable in the export the way it is on screen. One figure, written
     *  only in the current month's column — repeating a today-snapshot across
     *  every historical month would invent a series that was never measured. */
    expiringNow?: number | null
    /** Total of the month before the first column (a year slice starting in
     *  Jan): the first Change cell is a delta against it instead of empty. */
    priorTotal?: number | null
  },
): ExpiredHistoryCsvRow[] {
  const rows: ExpiredHistoryCsvRow[] = data.rows.map((row) => {
    const out: ExpiredHistoryCsvRow = { document: DOC201_GRID_SHORT_LABELS[row.docKey] }
    data.months.forEach((m, i) => { out[m] = row.counts[i] })
    return out
  })

  const totalRow: ExpiredHistoryCsvRow = { document: 'Total' }
  data.months.forEach((m, i) => { totalRow[m] = data.totals[i] })
  rows.push(totalRow)

  const changeRow: ExpiredHistoryCsvRow = { document: 'Change' }
  data.months.forEach((m, i) => {
    if (i > 0) changeRow[m] = data.totals[i] - data.totals[i - 1]
    else changeRow[m] = opts?.priorTotal != null ? data.totals[0] - opts.priorTotal : ''
  })
  rows.push(changeRow)

  // Length-guarded for the same reason the screen guards it: a mismatched
  // series would silently offset every cell by a column rather than fail.
  const company = opts?.companyTotals
  if (company && company.length === data.months.length) {
    const companyRow: ExpiredHistoryCsvRow = { document: 'Company-wide total' }
    data.months.forEach((m, i) => { companyRow[m] = company[i] })
    rows.push(companyRow)
  }

  // One flat figure repeated across the months, NOT a fabricated glide path:
  // the owner set one number and one deadline, and a CSV that interpolated
  // between them would export a plan nobody made. The month it is due by rides
  // in the row label so the deadline survives the export.
  const target = opts?.target
  if (target) {
    const targetRow: ExpiredHistoryCsvRow = { document: `Backlog target (by ${target.month})` }
    data.months.forEach((m) => { targetRow[m] = target.value })
    rows.push(targetRow)
  }

  // The expiring-soon pair. Both rows are written only in the LAST month's
  // column and left empty elsewhere: the ≤30-day wave is a snapshot taken
  // today, and repeating it across January-through-July would export a
  // history that was never measured.
  const expiringTarget = opts?.expiringTarget
  const expiringNow = opts?.expiringNow
  const lastMonth = data.months[data.months.length - 1]
  if (expiringTarget && lastMonth) {
    const row: ExpiredHistoryCsvRow = { document: `Expiring ≤30d target (by ${expiringTarget.month})` }
    data.months.forEach((m) => { row[m] = m === lastMonth ? expiringTarget.value : '' })
    rows.push(row)
  }
  if (expiringNow != null && lastMonth) {
    const row: ExpiredHistoryCsvRow = { document: 'Expiring ≤30d (as of today)' }
    data.months.forEach((m) => { row[m] = m === lastMonth ? expiringNow : '' })
    rows.push(row)
  }

  return rows
}

/** `monthLabels` must be the same length as `months` and pre-formatted
 *  server-side (the lint:tz hydration rule — date-derived labels stay
 *  server-formatted, never `toLocaleDateString` inside a client component). */
export function buildExpiredHistoryCsvColumns(
  months: readonly string[],
  monthLabels: readonly string[],
): ColumnDef<ExpiredHistoryCsvRow>[] {
  return [
    { label: 'Document', field: 'document' },
    ...months.map((m, i) => ({ label: monthLabels[i] ?? m, field: m })),
  ]
}
