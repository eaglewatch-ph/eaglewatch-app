// lib/doc201/hard-copies-xlsx.ts
//
// The Hard copies pack as a workbook: the spreadsheet twin of lib/doc201/pdf/HardCopies201Pdf.tsx, modelled on lib/doc201/chase-xlsx.ts.
//   "Summary"   the card's By-detachment table (Detachment · Hard copy missing · Due date set · Past due date · With supervisor, + Guards),
//               one row per site and an "All detachments" row, in the pack's order.
//   one sheet per site, the same guard x document grid as the PDF:
//               Guard · Role · Guard code · [<Doc> status · <Doc> due date] for each SELECTED grid document · [Other documents] · Owed · Done
//   Status is a short filterable word in the card's own vocabulary (Hard copy missing / Due date set / Past due date / With supervisor, plus
//   "With supervisor, past due" when the hand-over date has gone by); the due date (a guard's promise, or a supervisor's hand-over date) is a real Excel date cell. Documents that have no column of their own ride in "Other documents" when the selection includes them.
//   "Done" is left empty for the supervisor to tick.
// Pure apart from ExcelJS: no Supabase, no clock (the caller passes the generated-on text). hardenWorksheet runs on every sheet.

import ExcelJS from 'exceljs'
import { hardenWorksheet } from '@/lib/spreadsheet-injection'
import { DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from '@/lib/doc201/expiry'
import { CHASE_XLSX_DATE_FORMAT, excelDate, uniqueSheetName } from '@/lib/doc201/chase-xlsx'
import {
  hardCopyEmptyText, hardCopyOtherText, hardCopyStatus, hardCopySummaryRow, hardCopyTotals, type HardCopyStatus, type HardCopySite,
} from '@/lib/doc201/hard-copies-rows'

export const HARD_COPIES_SUMMARY_SHEET_NAME = 'Summary'
export const HARD_COPIES_XLSX_DATE_FORMAT = CHASE_XLSX_DATE_FORMAT
/** Summary header row (title block above it is rows 1-5, then a blank row) and the per-site header row use the same position. */
export const HARD_COPIES_HEADER_ROW = 7

export interface HardCopiesXlsxInput {
  /** docSelectionScopeLabel(selection); null = every document. */
  scopeLabel: string | null
  /** Already formatted in PHT by the caller (formatPhtDateTime). */
  generatedOn: string
  /** The selected grid documents, grid order. */
  docKeys: readonly Doc201GridKey[]
  /** Whether documents outside the grid are in the selection: adds the "Other documents" column. */
  includeOther: boolean
  /** The pack's order (most owed first). */
  sites: readonly HardCopySite[]
}

// ARGB. Past due red, owed / due set amber, a supervisor-held original blue.
const TONES: Record<HardCopyStatus, { fill: string; font: string }> = {
  'Past due date': { fill: 'FFFEE2E2', font: 'FFB91C1C' },
  'Hard copy missing': { fill: 'FFFEF3C7', font: 'FFB45309' },
  'Due date set': { fill: 'FFFEF3C7', font: 'FFB45309' },
  'With supervisor': { fill: 'FFDBEAFE', font: 'FF1D4ED8' },
  'With supervisor, past due': { fill: 'FFFEE2E2', font: 'FFB91C1C' },
}

function writeTitleBlock(sheet: ExcelJS.Worksheet, input: HardCopiesXlsxInput, title: string, countsLine: string): void {
  sheet.addRow([title]).font = { bold: true, size: 14 }
  sheet.addRow([input.scopeLabel ?? 'All documents'])
  sheet.addRow([`Generated ${input.generatedOn}`])
  sheet.addRow(['Originals HR still lacks for documents on file (not expired)'])
  sheet.addRow([countsLine])
  sheet.addRow([])
}

function writeHeader(sheet: ExcelJS.Worksheet, labels: readonly string[], widths: readonly number[]): void {
  const header = sheet.addRow([...labels])
  header.font = { bold: true }
  header.alignment = { vertical: 'middle', wrapText: true }
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } }
    cell.border = { bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } } }
  })
  widths.forEach((w, i) => { sheet.getColumn(i + 1).width = w })
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const countsLine = (c: { guards: number; owed: number; pastDue: number; withSupervisor: number }) =>
  `${plural(c.guards, 'guard')} · ${plural(c.owed, 'original')} owed · ${c.pastDue} past due date · ${c.withSupervisor} with a supervisor`

function writeSummarySheet(sheet: ExcelJS.Worksheet, input: HardCopiesXlsxInput): void {
  const totals = hardCopyTotals(input.sites)
  writeTitleBlock(sheet, input, `201 Hard copies outstanding — ${plural(input.sites.length, 'detachment')}`, countsLine(totals))
  writeHeader(sheet, ['Detachment', 'Hard copy missing', 'Due date set', 'Past due date', 'With supervisor', 'Guards'], [34, 18, 14, 14, 16, 9])
  for (const site of input.sites) {
    const r = hardCopySummaryRow(site)
    sheet.addRow([r.detachmentName, r.hardMissing, r.promised, r.overdue, r.withSupervisor, r.guards])
  }
  const all = sheet.addRow(['All detachments', totals.owed, totals.dueDateSet, totals.pastDue, totals.withSupervisor, totals.guards])
  all.font = { bold: true }
  all.eachCell((cell) => { cell.border = { top: { style: 'thin', color: { argb: 'FF0F172A' } } } })
  sheet.views = [{ state: 'frozen', xSplit: 1, ySplit: HARD_COPIES_HEADER_ROW }]
  sheet.autoFilter = { from: { row: HARD_COPIES_HEADER_ROW, column: 1 }, to: { row: HARD_COPIES_HEADER_ROW, column: 6 } }
  hardenWorksheet(sheet)
}

function writeSiteSheet(sheet: ExcelJS.Worksheet, input: HardCopiesXlsxInput, site: HardCopySite): void {
  writeTitleBlock(sheet, input, `201 Hard copies outstanding — ${site.detachmentName}`, countsLine(site.counts))
  const labels = ['Guard', 'Role', 'Guard code']
  const widths = [30, 12, 12]
  for (const k of input.docKeys) {
    labels.push(`${DOC201_GRID_SHORT_LABELS[k]} status`, `${DOC201_GRID_SHORT_LABELS[k]} due date`)
    widths.push(18, 14)
  }
  if (input.includeOther) { labels.push('Other documents'); widths.push(40) }
  labels.push('Owed', 'Done')
  widths.push(8, 8)
  writeHeader(sheet, labels, widths)

  for (const r of site.rows) {
    const values: Array<string | number | Date | null> = [r.name, r.roleTag ?? 'Guard', r.guardCode ?? '']
    const toned: Array<{ col: number; status: HardCopyStatus }> = []
    let col = 4
    for (const k of input.docKeys) {
      const line = r.cells[k]
      const status = line ? hardCopyStatus(line) : null
      values.push(status ?? '', line?.dueDate ? excelDate(line.dueDate) : null)
      if (status) toned.push({ col, status }, { col: col + 1, status })
      col += 2
    }
    if (input.includeOther) values.push(r.others.map(hardCopyOtherText).join('; '))
    values.push(r.owed, null)
    const added = sheet.addRow(values)
    for (const { col: c, status } of toned) {
      const cell = added.getCell(c)
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: TONES[status].fill } }
      cell.font = { color: { argb: TONES[status].font }, bold: status === 'Past due date' || status === 'With supervisor, past due' }
    }
    for (let c = 5; c <= 3 + input.docKeys.length * 2; c += 2) added.getCell(c).numFmt = HARD_COPIES_XLSX_DATE_FORMAT
    added.alignment = { vertical: 'top' }
  }
  if (site.rows.length === 0) sheet.addRow([hardCopyEmptyText(input.scopeLabel != null)])

  sheet.views = [{ state: 'frozen', xSplit: 3, ySplit: HARD_COPIES_HEADER_ROW, topLeftCell: `D${HARD_COPIES_HEADER_ROW + 1}` }]
  sheet.autoFilter = { from: { row: HARD_COPIES_HEADER_ROW, column: 1 }, to: { row: HARD_COPIES_HEADER_ROW, column: labels.length } }
  hardenWorksheet(sheet)
}

export function buildHardCopiesWorkbook(input: HardCopiesXlsxInput): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook()
  writeSummarySheet(workbook.addWorksheet(HARD_COPIES_SUMMARY_SHEET_NAME), input)
  const taken = new Set<string>([HARD_COPIES_SUMMARY_SHEET_NAME.toLowerCase()])
  for (const site of input.sites) writeSiteSheet(workbook.addWorksheet(uniqueSheetName(site.detachmentName, taken)), input, site)
  return workbook
}
