// lib/doc201/month-end-list-xlsx.ts
//
// The month-end list as ONE workbook (#2048): the saved columns first, then a labelled "Today (as of <date time>)" group (the live status, worked out when the
// file was made). One sheet; hardenWorksheet runs before writing so a guard named "=HYPERLINK(...)" opens as text, never a formula. Pure apart from ExcelJS.

import ExcelJS from 'exceljs'
import { hardenWorksheet } from '@/lib/spreadsheet-injection'
import { excelDate, CHASE_XLSX_DATE_FORMAT } from '@/lib/doc201/chase-xlsx'
import { docTypesFileSuffix, DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from '@/lib/doc201/expiry'
import { monthYearLabel } from '@/lib/doc201/expired-history'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import type { MonthEndMarker, MonthEndRow, TodayStatus } from '@/lib/doc201/month-end-list'

export const MONTH_END_XLSX_SHEET_NAME = 'Outstanding 201 documents'
const NO_NAME = '(no name)'
const NO_DETACHMENT = 'No detachment'

export const TODAY_STATUS_TEXT: Record<TodayStatus['kind'], string> = {
  renewed: 'Renewed',
  pending: 'Renewal awaiting check',
  outstanding: 'Still outstanding',
  left: 'Guard left',
  moved: 'Moved',
  deleted: 'Record deleted',
}

/** `201-outstanding-2026-11[-medical|-filtered]-2026-12-05.xlsx` */
export function monthEndListFilename(month: string, docs: readonly Doc201GridKey[] | null, today: string): string {
  const suffix = docs ? docTypesFileSuffix(docs, false) : ''
  return `201-outstanding-${month}${suffix}-${today}.xlsx`
}

/** The caveat the screen shows for a rebuilt or catch-up month, so it travels with the file; null for a true month-end save. */
function provenanceNote(m: MonthEndMarker): string | null {
  if (m.rebuiltAt) {
    return ` List rebuilt on ${formatPhtDateTime(new Date(m.rebuiltAt), 'medium')}${m.rebuiltByName ? ` by ${m.rebuiltByName}` : ''}: names, detachments and "Renewal awaiting check" are as they were on that date, not at month-end.`
  }
  if (m.method === 'catch-up') {
    return ` Rebuilt on ${formatPhtDateTime(new Date(m.frozenAt), 'medium')} (the month-end run was missed): detachments are as they were on that date.`
  }
  return null
}

export function buildMonthEndListWorkbook(data: { month: string; marker: MonthEndMarker; rows: readonly MonthEndRow[]; generatedAt: string }): ExcelJS.Workbook {
  const wb = new ExcelJS.Workbook()
  const sheet = wb.addWorksheet(MONTH_END_XLSX_SHEET_NAME)
  const saved = ['Guard', 'Employee no.', 'Detachment (end of month)', 'Document', 'Expired on', 'Renewal awaiting check (then)']
  const live = ['Status', 'Valid to', 'Now at']

  sheet.addRow([`Outstanding 201 documents — as of end of ${monthYearLabel(data.month)}`]).font = { bold: true, size: 14 }
  sheet.addRow([`Generated ${data.generatedAt} · ${data.rows.length} document${data.rows.length === 1 ? '' : 's'}. The Today columns are worked out when this file is made; they are not part of the saved list.${provenanceNote(data.marker) ?? ''}`])
  sheet.addRow([])
  const group = sheet.addRow([...saved.map(() => ''), `Today (as of ${data.generatedAt})`, '', ''])
  sheet.mergeCells(group.number, saved.length + 1, group.number, saved.length + live.length)
  group.font = { bold: true }
  group.getCell(saved.length + 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE5E7EB' } }
  const headerRowNumber = sheet.rowCount + 1
  const header = sheet.addRow([...saved, ...live])
  header.font = { bold: true }
  header.alignment = { vertical: 'middle', wrapText: true }
  header.eachCell((cell, col) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: col > saved.length ? 'FFE5E7EB' : 'FFF1F5F9' } }
    cell.border = { bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } } }
  })
  const widths = [30, 14, 28, 16, 14, 18, 24, 14, 28]
  widths.forEach((w, i) => { sheet.getColumn(i + 1).width = w })

  for (const r of data.rows) {
    const row = sheet.addRow([
      r.guardName || NO_NAME,
      r.employeeNo ?? '',
      r.detachmentName ?? NO_DETACHMENT,
      DOC201_GRID_SHORT_LABELS[r.docKey],
      r.outstandingExpiry ? excelDate(r.outstandingExpiry) : null,
      r.pendingRenewal ? 'Yes' : 'No',
      r.today.kind === 'moved' && r.nowAt ? `Moved to ${r.nowAt}` : TODAY_STATUS_TEXT[r.today.kind],
      r.today.kind === 'renewed' ? excelDate(r.today.validTo) : null,
      r.nowAt ?? '',
    ])
    row.getCell(5).numFmt = CHASE_XLSX_DATE_FORMAT
    row.getCell(8).numFmt = CHASE_XLSX_DATE_FORMAT
  }

  sheet.views = [{ state: 'frozen', xSplit: 1, ySplit: headerRowNumber }]
  sheet.autoFilter = { from: { row: headerRowNumber, column: 1 }, to: { row: headerRowNumber, column: saved.length + live.length } }
  hardenWorksheet(sheet)
  return wb
}
