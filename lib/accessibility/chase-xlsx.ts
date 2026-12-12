// lib/accessibility/chase-xlsx.ts
//
// The Accessibility chase pack as a workbook: sheet "All guards" (every chosen guard, Detachment first, frozen and filterable) then one sheet per
// detachment (Guard | Code | Status | Last confirmed | Expired | Reason | Spoken to). Same guards, same wording and same order as the on-screen list and the PDF (the route hands in the PDF's own detachment groups).
// Pure apart from ExcelJS: no Supabase, no clock. hardenWorksheet runs before a sheet is written, so a guard named "=HYPERLINK(…)" opens as text.

import ExcelJS from 'exceljs'
import { hardenWorksheet } from '@/lib/spreadsheet-injection'
import { uniqueSheetName } from '@/lib/doc201/chase-xlsx'
import type { AccessibilityChasePdfData } from './pdf/AccessibilityChasePdf'

export const ACCESSIBILITY_CHASE_ALL_SHEET = 'All guards'

type Detachments = AccessibilityChasePdfData['detachments']

function writeSheet(
  sheet: ExcelJS.Worksheet,
  opts: { title: string; generatedOn: string; groups: Detachments; withDetachmentColumn: boolean },
): void {
  const lead = opts.withDetachmentColumn ? 1 : 0
  const headers = [...(opts.withDetachmentColumn ? ['Detachment'] : []), 'Guard', 'Code', 'Status', 'Last confirmed', 'Expired', 'Reason', 'Spoken to']
  const widths = [...(opts.withDetachmentColumn ? [28] : []), 30, 12, 16, 16, 28, 36, 12]

  const title = sheet.addRow([opts.title])
  title.font = { bold: true, size: 14 }
  sheet.addRow([`Generated ${opts.generatedOn}`])
  const guards = opts.groups.reduce((n, g) => n + g.guards.length, 0)
  sheet.addRow([`${guards} roster staff to chase`])
  sheet.addRow([])

  const headerRowNumber = sheet.rowCount + 1
  const header = sheet.addRow(headers)
  header.font = { bold: true }
  header.alignment = { vertical: 'middle', wrapText: true }
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } }
    cell.border = { bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } } }
  })
  widths.forEach((w, i) => { sheet.getColumn(i + 1).width = w })

  for (const g of opts.groups) {
    for (const guard of g.guards) {
      // Expired reads "Oct 27, 2026 · 28 days ago" (as in the PDF, one cell); "—" when there is no expired date.
      const expired = guard.expiredAgo ? `${guard.expiredOn} · ${guard.expiredAgo}` : guard.expiredOn
      sheet.addRow([
        ...(opts.withDetachmentColumn ? [g.name] : []), guard.name, guard.code, guard.status, guard.lastConfirmed, expired, guard.reason, '',
      ])
    }
  }

  sheet.views = [{ state: 'frozen', xSplit: 1 + lead, ySplit: headerRowNumber }]
  sheet.autoFilter = { from: { row: headerRowNumber, column: 1 }, to: { row: headerRowNumber, column: headers.length } }
  hardenWorksheet(sheet)
}

export function buildAccessibilityChaseWorkbook(input: {
  generatedOn: string
  detachments: Detachments
}): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook()
  const detachments = input.detachments.filter((d) => d.guards.length > 0)
  const taken = new Set<string>([ACCESSIBILITY_CHASE_ALL_SHEET.toLowerCase()])

  writeSheet(workbook.addWorksheet(ACCESSIBILITY_CHASE_ALL_SHEET), {
    title: `Accessibility chase list — all guards (${detachments.length} detachment${detachments.length === 1 ? '' : 's'})`,
    generatedOn: input.generatedOn,
    groups: detachments,
    withDetachmentColumn: true,
  })
  for (const d of detachments) {
    writeSheet(workbook.addWorksheet(uniqueSheetName(d.name, taken)), {
      title: `Accessibility chase list — ${d.name}`,
      generatedOn: input.generatedOn,
      groups: [d],
      withDetachmentColumn: false,
    })
  }
  return workbook
}
