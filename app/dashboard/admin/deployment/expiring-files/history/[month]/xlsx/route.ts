// app/dashboard/admin/deployment/expiring-files/history/[month]/xlsx/route.ts
//
// The Excel twin of the month-end list page (#2048): same gate (auth first, constant 401 / 403), same params, same rows (every page, filters honoured).
// The read is the user's own server client, so the saved rows' RLS applies. A month with no list is a 404; a failed or inconsistent read answers fixed text
// instead of a short file (loadMonthEndListAll fails closed).

import { NextResponse } from 'next/server'
import { requireAdminExportAccess } from '@/lib/export-auth'
import { createClient } from '@/lib/supabase/server'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { loadMonthEndListAll, parseMonthEndParams } from '@/lib/doc201/month-end-list'
import { buildMonthEndListWorkbook, monthEndListFilename } from '@/lib/doc201/month-end-list-xlsx'
import { xlsxErrorResponse } from '@/lib/pdf/error-response'

const ROUTE = '/dashboard/admin/deployment/expiring-files/history/[month]/xlsx'

// ExcelJS is a Node library.
export const runtime = 'nodejs'
export const maxDuration = 300
// Query-param driven and personal data: never statically cached across filters or callers.
export const dynamic = 'force-dynamic'

const json = (body: unknown, status: number) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

async function handleGET(req: Request, month: string): Promise<Response> {
  const parsed = parseMonthEndParams(month, new URL(req.url).searchParams)
  if ('invalid' in parsed) return json({ error: 'No list for this month' }, 404)
  const today = todayPHT()
  const result = await loadMonthEndListAll(await createClient(), parsed.month, parsed.filters, today)
  if (result.state === 'no_list') return json({ error: 'No list for this month', reason: result.reason }, 404)
  if (result.state === 'error') return xlsxErrorResponse(ROUTE, new Error('month-end list read failed'))

  const wb = buildMonthEndListWorkbook({ month: parsed.month, marker: result.marker, rows: result.rows, generatedAt: formatPhtDateTime(new Date(), 'medium') })
  const buffer = await wb.xlsx.writeBuffer()
  return new NextResponse(new Uint8Array(buffer as ArrayBuffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${monthEndListFilename(parsed.month, parsed.filters.docs, today)}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** The button downloads a blob: an unhandled throw would save Next's raw 500. Catch everything except Next control-flow errors. */
export async function GET(req: Request, ctx: { params: Promise<{ month: string }> }) {
  try {
    // AUTH FIRST: admin tier + the Deployment section view, before any read.
    const denied = await requireAdminExportAccess('deployment')
    if (denied) return denied
    const { month } = await ctx.params
    return await handleGET(req, month)
  } catch (err) {
    return xlsxErrorResponse(ROUTE, err)
  }
}
