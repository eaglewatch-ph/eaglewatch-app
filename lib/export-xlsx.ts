// Client-side Excel export helper. exceljs is dynamically imported so it only
// lands in the bundle the first time the user actually clicks an "Export
// Excel" button (not on initial page render).

import { download } from '@/lib/share-or-download'
import { hardenWorksheet } from '@/lib/spreadsheet-injection'

export async function exportRowsToXlsx(
  filename: string,
  sheetName: string,
  headers: string[],
  rows: (string | number | null | undefined)[][],
): Promise<void> {
  const { default: ExcelJS } = await import('exceljs')
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet(sheetName.slice(0, 31)) // Excel sheet name 31-char limit
  // Header row — bold, frozen
  ws.addRow(headers)
  ws.getRow(1).font = { bold: true }
  ws.views = [{ state: 'frozen', ySplit: 1 }]
  // Data rows
  for (const r of rows) {
    ws.addRow(r.map((v) => (v == null ? '' : v)))
  }
  // Auto-fit width: cap at 60 chars to keep cells reasonable
  ws.columns.forEach((col, i) => {
    let maxLen = headers[i]?.length ?? 10
    for (const r of rows) {
      const v = r[i]
      if (v != null) maxLen = Math.max(maxLen, String(v).length)
    }
    col.width = Math.min(60, Math.max(10, maxLen + 2))
  })
  hardenWorksheet(ws)
  const buf = await wb.xlsx.writeBuffer()
  const blob = new Blob([buf], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  })
  download(blob, filename.endsWith('.xlsx') ? filename : `${filename}.xlsx`)
}
