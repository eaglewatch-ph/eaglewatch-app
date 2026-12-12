// app/dashboard/supervisors-portal/expiring-files/licences/xlsx/route.ts
//
// The supervisor portal's Licences Excel: the twin of admin/deployment/expiring-files/licences/xlsx for the roster scope. AUTH FIRST
// (requireSupervisorOrAdmin: route handlers run no layout gate), then the scope (resolveRosterScope, via loadPortalLicenceExport: never
// all-guards, an out-of-scope det is a constant 403, out-of-scope `ids` match nothing), then the shared list read (every row, chunked).

import { NextResponse } from 'next/server'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { licenceExportFilename } from '@/lib/doc201/licence-export'
import { LICENCE_PORTAL_FORBIDDEN, SUPERVISOR_GATE_FORBIDDEN_MESSAGE, loadPortalLicenceExport } from '@/lib/doc201/licence-portal-export'
import { buildLicenceWorkbook } from '@/lib/doc201/licence-xlsx'
import { xlsxErrorResponse } from '@/lib/pdf/error-response'

// ExcelJS is a Node library.
export const runtime = 'nodejs'
export const maxDuration = 300
// Query-param driven and personal data: never statically cached across filters or callers.
export const dynamic = 'force-dynamic'

const text = (body: string, status: number) =>
  new NextResponse(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })

async function handleGET(req: Request): Promise<Response> {
  const access = await requireSupervisorOrAdmin()
  const today = todayPHT()
  const loaded = await loadPortalLicenceExport(new URL(req.url).searchParams, access, today)
  if (!loaded.ok) return text(loaded.error, loaded.status)
  const { data } = loaded
  const buffer = await buildLicenceWorkbook(data.rows, {
    title: data.title, scopeLine: data.scopeLine, today, generatedAt: formatPhtDateTime(new Date(), 'medium'),
  })
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${licenceExportFilename(data, 'xlsx')}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** The button downloads a blob: an unhandled throw would save Next's raw 500. Catch everything except Next control-flow errors
 *  (the sign-in redirect re-throws inside xlsxErrorResponse); a signed-in account with neither role is a constant 403. */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    if (err instanceof Error && err.message === SUPERVISOR_GATE_FORBIDDEN_MESSAGE) return text(LICENCE_PORTAL_FORBIDDEN, 403)
    return xlsxErrorResponse('/dashboard/supervisors-portal/expiring-files/licences/xlsx', err)
  }
}
