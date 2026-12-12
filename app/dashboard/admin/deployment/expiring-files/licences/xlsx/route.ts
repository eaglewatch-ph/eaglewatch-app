// app/dashboard/admin/deployment/expiring-files/licences/xlsx/route.ts
//
// The Excel twin of licences/pdf behind the tab's "Download Excel" button: same gate (auth first, constant 401 / 403), same params, same `ids=`
// rule (ticked guards intersected with the filtered list, max MAX_TICKED_LICENCES), same rows. Every row of a long list is read in chunks
// (no 1,000-row ceiling) and a failed read answers fixed text instead of a short file.

import { NextResponse } from 'next/server'
import { requireAdminExportAccess } from '@/lib/export-auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { licenceExportFilename, loadLicenceExport } from '@/lib/doc201/licence-export'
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
  const today = todayPHT()
  const loaded = await loadLicenceExport(new URL(req.url).searchParams, createAdminClient(), today, { all: true })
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

/** The button downloads a blob: an unhandled throw would save Next's raw 500. Catch everything except Next control-flow errors. */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    // AUTH FIRST: admin tier + the Deployment section view (the 201 Files gate LicencesView applies), before any read or admin client.
    const denied = await requireAdminExportAccess('deployment')
    if (denied) return denied
    return await handleGET(...args)
  } catch (err) {
    return xlsxErrorResponse('/dashboard/admin/deployment/expiring-files/licences/xlsx', err)
  }
}
