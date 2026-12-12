// lib/doc201/chase-xlsx.ts
//
// The detachment chase list as a workbook (and the multi-detachment pack workbook, built by the same sheet writer): the SAME guards, in the same worst-first order, over the same selected documents as the screen and
// the PDF (the route hands in rows built by buildChaseListRows). Pure apart from ExcelJS: no Supabase, no clock (the caller passes the
// generated-on text), so it is testable by round-tripping the buffer.
//
// Layout: a title block (detachment, scope, generated, last import, a count line), a blank row, then a header row
// with frozen panes (header + the guard name/code columns) and an autofilter, then one row per guard:
//   Guard · Role · Guard code · [<Doc> status · <Doc> expiry] for each SELECTED grid document · Expired · Never filed · Expiring ≤30d
// Status is a short filterable word that mirrors the grid cell (Expired / Expiring / OK / Renewal pending / Never filed / —); the expiry is a
// real Excel date cell (not text), so it sorts and filters as a date. Cells take the grid's red / amber / green tones; a pending renewal is
// blue and an unrequired empty cell stays plain. Paper originals are not part of this workbook (owner 2026-11-12): they have their own
// exporter, lib/doc201/hard-copies-xlsx.ts.
//
// hardenWorksheet runs on the sheet before it is written: a guard named "=HYPERLINK(…)" opens as text, never as a formula.

import ExcelJS from 'exceljs'
import { hardenWorksheet } from '@/lib/spreadsheet-injection'
import { DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from '@/lib/doc201/expiry'
import { chaseCountsLine, chaseListTotals, type Doc201ChaseListRow } from '@/lib/doc201/chase-list'
import type { DocCell, GuardDocRow } from '@/lib/doc201/portal-rows'
import { staffRoleColumnValue } from '@/lib/doc201/staff-tag'

export const CHASE_XLSX_SHEET_NAME = 'Chase list'
/** en-PH long-ish date as the app prints it ("Nov 9, 2026"). */
export const CHASE_XLSX_DATE_FORMAT = 'mmm d, yyyy'

export type ChaseXlsxStatus = 'Expired' | 'Expiring' | 'OK' | 'Renewal pending' | 'Never filed' | '—'

/** The grid cell's state, in the grid's own precedence (DocCellView): no cell -> Never filed (if required) / —; pending wins over the date state. */
export function chaseCellStatus(row: GuardDocRow, key: Doc201GridKey): { status: ChaseXlsxStatus; cell: DocCell | undefined } {
  const cell = row.cells[key]
  if (!cell) return { status: row.missingKeys.includes(key) ? 'Never filed' : '—', cell }
  if (cell.pending || row.pendingKeys.includes(key)) return { status: 'Renewal pending', cell }
  if (cell.state === 'expired') return { status: 'Expired', cell }
  if (cell.state === 'expiring') return { status: 'Expiring', cell }
  return { status: 'OK', cell }
}

// ARGB. Tones follow the grid: expired / never filed red, expiring amber, in date green, pending blue.
const TONES: Partial<Record<ChaseXlsxStatus, { fill: string; font: string }>> = {
  'Expired': { fill: 'FFFEE2E2', font: 'FFB91C1C' },
  'Never filed': { fill: 'FFFEE2E2', font: 'FFB91C1C' },
  'Expiring': { fill: 'FFFEF3C7', font: 'FFB45309' },
  'OK': { fill: 'FFDCFCE7', font: 'FF166534' },
  'Renewal pending': { fill: 'FFDBEAFE', font: 'FF1D4ED8' },
}

/** A YYYY-MM-DD key as an Excel date. UTC midnight: ExcelJS serialises a Date by its UTC instant and a workbook date has no zone, so this
 *  is the one representation that lands on the same calendar day (and a whole-number serial) wherever the file is opened. */
export function excelDate(ymd: string): Date {
  return new Date(`${ymd}T00:00:00Z`)
}

export interface ChaseXlsxInput {
  detachmentName: string
  /** docSelectionScopeLabel(selection); null = every document. */
  scopeLabel: string | null
  /** Already formatted in PHT by the caller (formatPhtDateTime). */
  generatedOn: string
  dataAsOfLabel: string | null
  /** The selected grid documents, grid order. */
  docKeys: readonly Doc201GridKey[]
  /** buildChaseListRows(rows, keys): the guards to list — date needs worst-first. */
  list: readonly Doc201ChaseListRow[]
  /** The unfiltered GuardDocRow for each listed guard (cells). A guard without one renders "—" in its document cells. */
  rowsById: ReadonlyMap<string, GuardDocRow>
}

/** What one sheet is made of. A single-detachment sheet has one group and no Detachment column; the pack's "All guards" sheet has every
 *  group and leads each row with its detachment. */
interface ChaseSheetInput {
  title: string
  scopeLabel: string | null
  generatedOn: string
  dataAsOfLabel: string | null
  docKeys: readonly Doc201GridKey[]
  groups: ReadonlyArray<{ detachmentName: string; list: readonly Doc201ChaseListRow[] }>
  rowsById: ReadonlyMap<string, GuardDocRow>
  withDetachmentColumn: boolean
}

function writeChaseSheet(sheet: ExcelJS.Worksheet, input: ChaseSheetInput): void {
  const lead = input.withDetachmentColumn ? 1 : 0
  const columns: Array<Partial<ExcelJS.Column>> = [
    ...(input.withDetachmentColumn ? [{ header: 'Detachment', key: 'detachment', width: 28 }] : []),
    { header: 'Guard', key: 'name', width: 30 },
    // The chase lists include supervisors / SAs / office staff on purpose: "Guard" for guards so the column filters cleanly.
    { header: 'Role', key: 'role', width: 12 },
    { header: 'Guard code', key: 'code', width: 12 },
  ]
  for (const k of input.docKeys) {
    columns.push({ header: `${DOC201_GRID_SHORT_LABELS[k]} status`, key: `${k}:status`, width: 16 })
    columns.push({ header: `${DOC201_GRID_SHORT_LABELS[k]} expiry`, key: `${k}:expiry`, width: 14 })
  }
  columns.push(
    { header: 'Expired', key: 'expired', width: 9 },
    { header: 'Never filed', key: 'missing', width: 11 },
    { header: 'Expiring ≤30d', key: 'expiring', width: 13 },
  )

  // Title block first (rows 1-5), then the header row. Setting `sheet.columns` AFTER would overwrite row 1, so widths are applied by hand.
  const title = sheet.addRow([input.title])
  title.font = { bold: true, size: 14 }
  sheet.addRow([input.scopeLabel ?? 'All documents'])
  sheet.addRow([`Generated ${input.generatedOn}`])
  sheet.addRow([input.dataAsOfLabel ?? 'No import on record'])
  // `guards` is the row count, like the PDF's `counts.guards`.
  sheet.addRow([chaseCountsLine(chaseListTotals(input.groups.flatMap((g) => [...g.list])))])
  sheet.addRow([])

  const headerRowNumber = sheet.rowCount + 1
  const header = sheet.addRow(columns.map((c) => c.header as string))
  header.font = { bold: true }
  header.alignment = { vertical: 'middle', wrapText: true }
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } }
    cell.border = { bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } } }
  })
  columns.forEach((c, i) => { sheet.getColumn(i + 1).width = c.width })

  for (const group of input.groups) {
    for (const l of group.list) {
      const row = input.rowsById.get(l.guard.id)
      const values: Array<string | number | Date | null> = [
        ...(input.withDetachmentColumn ? [group.detachmentName] : []),
        l.guard.fullName, staffRoleColumnValue(l.guard.employeeType), l.guard.guardCode ?? '',
      ]
      const toned: Array<{ col: number; status: ChaseXlsxStatus }> = []
      let col = 4 + lead
      for (const k of input.docKeys) {
        const { status, cell } = row ? chaseCellStatus(row, k) : { status: '—' as ChaseXlsxStatus, cell: undefined }
        values.push(status, cell ? excelDate(cell.expiry) : null)
        toned.push({ col, status }, { col: col + 1, status })
        col += 2
      }
      values.push(l.expiredCount, l.missingCount, l.expiringCount)
      const added = sheet.addRow(values)
      for (const { col: c, status } of toned) {
        const tone = TONES[status]
        if (!tone) continue
        const cell = added.getCell(c)
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: tone.fill } }
        cell.font = { color: { argb: tone.font }, bold: status === 'Expired' || status === 'Never filed' }
      }
      for (let c = 5 + lead; c <= 3 + lead + input.docKeys.length * 2; c += 2) added.getCell(c).numFmt = CHASE_XLSX_DATE_FORMAT
      added.alignment = { vertical: 'top' }
    }
  }

  // Frozen header + the leading identity columns (detachment, guard name, role, code); filter across the header row (and the rows under it).
  sheet.views = [{ state: 'frozen', xSplit: 3 + lead, ySplit: headerRowNumber, topLeftCell: `${columnLetter(4 + lead)}${headerRowNumber + 1}` }]
  sheet.autoFilter = { from: { row: headerRowNumber, column: 1 }, to: { row: headerRowNumber, column: columns.length } }

  hardenWorksheet(sheet)
}

/** 1-based column number -> letter (only the first few columns are ever frozen against, so A..Z is plenty). */
function columnLetter(n: number): string {
  return String.fromCharCode(64 + n)
}

export function buildChaseWorkbook(input: ChaseXlsxInput): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet(CHASE_XLSX_SHEET_NAME)
  writeChaseSheet(sheet, {
    title: `201 Files — ${input.detachmentName}`,
    scopeLabel: input.scopeLabel,
    generatedOn: input.generatedOn,
    dataAsOfLabel: input.dataAsOfLabel,
    docKeys: input.docKeys,
    groups: [{ detachmentName: input.detachmentName, list: input.list }],
    rowsById: input.rowsById,
    withDetachmentColumn: false,
  })
  return workbook
}

export const CHASE_PACK_ALL_SHEET_NAME = 'All guards'
const SHEET_NAME_MAX = 31
/** Excel refuses these in a sheet name; also not allowed as the first/last character: an apostrophe. */
const SHEET_NAME_FORBIDDEN = /[\\/?*[\]:]/g

/** A legal, unique worksheet name for a detachment: forbidden characters stripped, whitespace collapsed, apostrophes trimmed from both ends,
 *  cut to 31 characters, and made distinct (case-insensitively, as Excel compares them) from `taken` by a numeric suffix that still fits in 31.
 *  `taken` is mutated: the returned name is added to it. An empty result falls back to "Detachment". */
export function uniqueSheetName(raw: string, taken: Set<string>): string {
  const cleaned = raw.replace(SHEET_NAME_FORBIDDEN, '').replace(/\s+/g, ' ').trim().replace(/^'+|'+$/g, '').trim()
  const base = (cleaned.slice(0, SHEET_NAME_MAX).replace(/^'+|'+$/g, '').trim()) || 'Detachment'
  const lower = (s: string) => s.toLowerCase()
  // "History" is reserved by Excel's own sheet list.
  const isTaken = (name: string) => taken.has(lower(name)) || lower(name) === 'history'
  let name = base
  for (let n = 2; isTaken(name); n++) {
    const suffix = ` (${n})`
    name = `${base.slice(0, SHEET_NAME_MAX - suffix.length).trimEnd()}${suffix}`
  }
  taken.add(lower(name))
  return name
}

export interface ChasePackXlsxInput {
  scopeLabel: string | null
  generatedOn: string
  dataAsOfLabel: string | null
  docKeys: readonly Doc201GridKey[]
  /** Every chosen detachment, in pack order, with its chase list (buildChaseListRows) and the guards' unfiltered rows. */
  detachments: ReadonlyArray<{
    detachmentName: string
    list: readonly Doc201ChaseListRow[]
    rowsById: ReadonlyMap<string, GuardDocRow>
  }>
  /** Detachments with fewer chase guards than this get no sheet of their own (they stay on "All guards"), like the PDF pack's
   *  `?minGuards=` which still lists every site on the cover. Default 1 = every site gets a sheet. */
  sheetMinGuards?: number
}

/** The pack as one workbook: "All guards" (every chosen guard, Detachment column first) then one sheet per detachment in the same layout as
 *  the single-detachment workbook. Every sheet is hardened against formula injection. */
export function buildChasePackWorkbook(input: ChasePackXlsxInput): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook()
  // A detachment with no guard left to chase under the selection has nothing to show: no rows on "All guards", no sheet.
  const detachments = input.detachments.filter((d) => d.list.length > 0)
  const rowsById = new Map<string, GuardDocRow>()
  for (const d of detachments) for (const [id, r] of d.rowsById) rowsById.set(id, r)
  const common = {
    scopeLabel: input.scopeLabel,
    generatedOn: input.generatedOn,
    dataAsOfLabel: input.dataAsOfLabel,
    docKeys: input.docKeys,
    rowsById,
  }
  const taken = new Set<string>([CHASE_PACK_ALL_SHEET_NAME.toLowerCase()])

  writeChaseSheet(workbook.addWorksheet(CHASE_PACK_ALL_SHEET_NAME), {
    ...common,
    title: `201 Files — all guards (${detachments.length} detachment${detachments.length === 1 ? '' : 's'})`,
    groups: detachments.map((d) => ({ detachmentName: d.detachmentName, list: d.list })),
    withDetachmentColumn: true,
  })

  const min = input.sheetMinGuards ?? 1
  for (const d of detachments) {
    if (d.list.length < min) continue
    writeChaseSheet(workbook.addWorksheet(uniqueSheetName(d.detachmentName, taken)), {
      ...common,
      title: `201 Files — ${d.detachmentName}`,
      groups: [{ detachmentName: d.detachmentName, list: d.list }],
      withDetachmentColumn: false,
    })
  }
  return workbook
}
