// app/dashboard/admin/deployment/accessibility/chase-pack/pdf/route.tsx
//
// The Accessibility chase pack as a PDF: guards with no working account, never confirmed or expired, grouped by detachment (cover index + a
// page-run per detachment, or `?layout=list` for one compiled table). Route handlers do NOT run the segment's layout, so the deployment-section
// gate is re-applied here (same as overdue-export). The guards come from loadChaseGuards, the loader the By detachment table counts from.

import { NextResponse } from 'next/server'
import { redirect } from 'next/navigation'
import { renderToBuffer } from '@react-pdf/renderer'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { loadChaseGuards, filterChaseByDetachments } from '@/lib/accessibility/chase-loader'
import { loadGuardSignIns } from '@/lib/accessibility/loader'
import { buildChasePackData, chasePackFilename, parseChasePackParams } from '@/lib/accessibility/chase-pack-data'
import AccessibilityChasePdf, { AccessibilityChaseListPdf } from '@/lib/accessibility/pdf/AccessibilityChasePdf'

// @react-pdf/renderer needs fs to read fonts/images — Edge runtime can't host it.
export const runtime = 'nodejs'
export const maxDuration = 300
// Query-param driven and personal data: never statically cached across filters or callers.
export const dynamic = 'force-dynamic'

async function handleGET(req: Request): Promise<Response> {
  const access = await requireAdminSection('deployment')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the loaders need the admin tier.
  if (!access.isAdmin) redirect('/dashboard')

  const params = parseChasePackParams(new URL(req.url).searchParams)
  if (!params.ok) {
    return new NextResponse(params.error, { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })
  }
  const chase = filterChaseByDetachments(await loadChaseGuards(), params.keys)
  // The pack's Reason for a Never submitted guard is WHY: read their last sign-ins (a full pass, the pack lists every one).
  const signIns = await loadGuardSignIns(chase.guards.filter((g) => g.bucket === 'never'))
  const data = buildChasePackData(chase, { generatedOn: formatPhtDateTime(new Date(), 'medium'), today: todayPHT(), paper: params.paper, signIns, order: params.keys })

  const buffer = await renderToBuffer(
    params.layout === 'list' ? <AccessibilityChaseListPdf data={data} /> : <AccessibilityChasePdf data={data} />,
  )
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${chasePackFilename(params, todayPHT(), 'pdf')}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** PDF routes open in a new tab via plain <a>: catch everything except Next control-flow errors (redirect re-throws inside pdfErrorResponse). */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/deployment/accessibility/chase-pack/pdf', err)
  }
}
