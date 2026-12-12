// app/dashboard/admin/deployment/statistics/monthly-pdf/route.tsx
// GET ?month=YYYY-MM[&dept=hr] → the Deployment statistics monthly report PDF (no month = the last complete month; dept =
// one department's KPIs, otherwise the whole report). The build itself is lib/deployment-stats/monthly-pdf-build.ts.
// Admin tier only (P10): since mig A the statistics tables read as admin tier, so a deployment-classified non-admin would
// otherwise download an empty report that looks real. Route handlers skip the segment layout, so the gate lives here.

import { NextResponse } from 'next/server'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { buildMonthlyPdf } from '@/lib/deployment-stats/monthly-pdf-build'
import { pdfErrorResponse } from '@/lib/pdf/error-response'

export const runtime = 'nodejs'

const text = (body: string, status: number) =>
  new NextResponse(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })

async function handleGET(req: Request) {
  const access = await requireAdminSection('deployment')
  // Before any read: requireAdminSection also admits a classified non-admin.
  if (!access.isAdmin) return text('Only admins can download the monthly report.', 403)

  const params = new URL(req.url).searchParams
  const result = await buildMonthlyPdf({
    month: params.get('month'),
    dept: params.get('dept'),
    today: getRequestTodayPHT(),
    nowIso: new Date(getRequestNow()).toISOString(),
  })
  if ('error' in result) {
    return text(result.error === 'invalid_month' ? 'Choose a month from January 2026 to this month.' : 'Choose a department from the list.', 400)
  }

  return new NextResponse(new Uint8Array(result.buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${result.filename}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** A download link opens in a new tab: an unhandled throw would show Next's raw 500. pdfErrorResponse re-throws the
 *  framework's redirect/notFound signals and answers everything else with the friendly page. */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/deployment/statistics/monthly-pdf', err)
  }
}
