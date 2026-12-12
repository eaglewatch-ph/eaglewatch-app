// lib/doc201/licence-xlsx.ts
//
// The Licences list as ONE workbook (spreadsheet twin of LicenceListPdf): a title block, then a filterable table with the detachment first,
// in the list's own order. The licence expiry is a real Excel date cell (empty, with "No date" in Days, for a guard with no licence date). Marker / notes use the screen's copy (licence-export.ts).
// hardenWorksheet runs before writing so a guard named "=HYPERLINK(...)" opens as text, never a formula. Pure apart from ExcelJS.

import ExcelJS from 'exceljs'
import { NO_COMMANDER_LABEL } from '@/lib/doc201/detachment-commanders'
import { phtDateOf } from '@/lib/datetime/pht'
import { hardenWorksheet } from '@/lib/spreadsheet-injection'
import { excelDate, CHASE_XLSX_DATE_FORMAT } from '@/lib/doc201/chase-xlsx'
import { employeeStatusText } from '@/lib/employees'
import type { LicenceRow } from '@/lib/doc201/licence-list'
import { licenceDaysText, licenceHardCopyLabel, licenceNotes, NO_DETACHMENT_LABEL } from '@/lib/doc201/licence-export'

export const LICENCE_XLSX_SHEET_NAME = 'LESP License'

export interface LicenceXlsxMeta {
  title: string
  today: string
  scopeLine?: string
  /** Already formatted in PHT by the caller. */
  generatedAt?: string
}

export async function buildLicenceWorkbook(rows: readonly LicenceRow[], meta: LicenceXlsxMeta): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const sheet = wb.addWorksheet(LICENCE_XLSX_SHEET_NAME)
  const showLastNotice = rows.some((r) => r.lastNoticeAt != null)

  const columns: Array<{ header: string; width: number }> = [
    { header: 'Detachment', width: 28 },
    { header: 'Guard', width: 30 },
    { header: 'Guard code', width: 12 },
    { header: 'Status', width: 14 },
    { header: 'Detachment Commander', width: 28 },
    { header: 'Licence expiry', width: 15 },
    { header: 'Days', width: 14 },
    { header: 'Renewal in review', width: 17 },
    { header: 'Hard copy', width: 18 },
    ...(showLastNotice ? [{ header: 'Last notice', width: 15 }] : []),
    { header: 'Notes', width: 56 },
  ]

  sheet.addRow([meta.title]).font = { bold: true, size: 14 }
  sheet.addRow([meta.scopeLine ?? ''])
  sheet.addRow([`${meta.generatedAt ? `Generated ${meta.generatedAt} · ` : ''}${rows.length} guard${rows.length === 1 ? '' : 's'}`])
  sheet.addRow([])
  const headerRowNumber = sheet.rowCount + 1
  const header = sheet.addRow(columns.map((c) => c.header))
  header.font = { bold: true }
  header.alignment = { vertical: 'middle', wrapText: true }
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } }
    cell.border = { bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } } }
  })
  columns.forEach((c, i) => { sheet.getColumn(i + 1).width = c.width })

  for (const r of rows) {
    const values: Array<string | Date | null> = [
      r.detachmentName ?? NO_DETACHMENT_LABEL,
      r.fullName,
      r.guardCode ?? '',
      employeeStatusText(r.status),
      r.commanderName ?? NO_COMMANDER_LABEL,
      r.licenceExpiryDate ? excelDate(r.licenceExpiryDate) : null,
      r.licenceExpiryDate ? licenceDaysText(r.licenceExpiryDate, meta.today) : 'No date',
      r.renewalInReview ? 'Yes' : 'No',
      licenceHardCopyLabel(r.hardCopyState),
      ...(showLastNotice ? [r.lastNoticeAt ? excelDate(phtDateOf(r.lastNoticeAt)) : null] : []),
      licenceNotes(r, meta.today).join('; '),
    ]
    const row = sheet.addRow(values)
    row.getCell(6).numFmt = CHASE_XLSX_DATE_FORMAT
    if (showLastNotice && r.lastNoticeAt) row.getCell(10).numFmt = CHASE_XLSX_DATE_FORMAT
  }

  sheet.views = [{ state: 'frozen', xSplit: 2, ySplit: headerRowNumber }]
  sheet.autoFilter = { from: { row: headerRowNumber, column: 1 }, to: { row: headerRowNumber, column: columns.length } }
  hardenWorksheet(sheet)
  return Buffer.from(await wb.xlsx.writeBuffer())
}
