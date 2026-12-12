// app/dashboard/admin/deployment/expiring-files/licences/pdf/route.tsx
//
// The Licences list as a letterhead PDF behind the tab's "Download PDF" button: every row of the filtered list (month / from / window /
// pending / detachment / q / sort) or just the ticked guards (`ids=`, max MAX_TICKED_LICENCES, intersected with that list). AUTH FIRST: the
// 201 Files gate (requireAdminExportAccess('deployment'): admin tier + Deployment section, the same two checks LicencesView makes) answers a
// constant 401 / 403 before anything is read; only then does the
// service-role client exist, with the all-guards scope that gate earned. The title comes from the parsed filters, never from the URL; a
// failure answers fixed text and logs no personal data.

import { NextResponse } from 'next/server'
import { requireAdminExportAccess } from '@/lib/export-auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { licenceExportFilename, loadLicenceExport } from '@/lib/doc201/licence-export'
import { renderLicenceListPdf } from '@/lib/doc201/pdf/LicenceListPdf'
import { pdfErrorResponse } from '@/lib/pdf/error-response'

// @react-pdf/renderer needs fs to read fonts/images — Edge runtime can't host it.
export const runtime = 'nodejs'
// A full list is a whole-population read (thousands of rows).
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
  const buffer = await renderLicenceListPdf(data.rows, {
    title: data.title, scopeLine: data.scopeLine, today, generatedAt: formatPhtDateTime(new Date(), 'medium'),
  })
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${licenceExportFilename(data, 'pdf')}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** PDF routes open in a new tab via plain <a>: catch everything except Next control-flow errors (pdfErrorResponse re-throws those). */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    // AUTH FIRST: admin tier + the Deployment section view (the 201 Files gate LicencesView applies), before any read or admin client.
    const denied = await requireAdminExportAccess('deployment')
    if (denied) return denied
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/deployment/expiring-files/licences/pdf', err)
  }
}
