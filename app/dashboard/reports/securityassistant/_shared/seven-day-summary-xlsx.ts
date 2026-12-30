// The Excel download of the 7th-Day Duty monthly summary, shared by the McDonald's and Planet Sports routes: the page's gate, the page's loader (so
// the viewer's own session client, and RLS decides what is counted). Server-only. It never answers with another month than the one asked for.
import 'server-only'
import { NextResponse } from 'next/server'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { xlsxErrorResponse } from '@/lib/pdf/error-response'
import { loadSevenDaySummaryMonth } from '@/lib/seven-day/summary-month'
import { buildSevenDaySummaryWorkbook } from '@/lib/seven-day/summary-xlsx'
import type { SevenDayClientKind } from '@/lib/seven-day/types'
import { requireSevenDaySummaryViewer } from './seven-day-summary-gate'

const refuse = (message: string, status: number) =>
  new NextResponse(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })

export async function sevenDaySummaryXlsx(clientKind: SevenDayClientKind, req: Request): Promise<Response> {
  try {
    await requireSevenDaySummaryViewer()
    const asked = new URL(req.url).searchParams.get('month') ?? undefined
    const read = await loadSevenDaySummaryMonth(clientKind, asked, getRequestTodayPHT())
    if (read.monthsKnown && read.month !== asked) return refuse('That month is not available. Pick a month on the monthly summary page and download again.', 400)
    // A failed read is never an empty sheet.
    if ('error' in read.summary) return refuse(read.summary.error, 500)

    const workbook = buildSevenDaySummaryWorkbook({
      clientKind, month: read.month, currentMonth: read.currentMonth, floor: read.floor, cases: read.summary.data, previous: read.previous,
    })
    const buffer = await workbook.xlsx.writeBuffer()
    return new NextResponse(new Uint8Array(buffer as ArrayBuffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="7th-day-duty-summary-${clientKind}-${read.month}.xlsx"`,
        'Cache-Control': 'private, no-store',
      },
    })
  } catch (err) {
    // The gate's redirects pass through: xlsxErrorResponse rethrows Next's control-flow errors.
    return xlsxErrorResponse(`/dashboard/reports/securityassistant/${clientKind}/seven-day-duty/summary/xlsx`, err)
  }
}
