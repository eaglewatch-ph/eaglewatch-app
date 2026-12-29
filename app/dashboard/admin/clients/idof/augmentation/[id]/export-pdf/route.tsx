// app/dashboard/admin/clients/idof/augmentation/[id]/export-pdf/route.tsx
// PR5c Task 5c-6: client-facing PDF evidence pack for a completed/approved
// augmentation report. Mirrors the discipline-cases export-pdf route pattern:
// nodejs runtime, admin section gate, renderToBuffer.
// Nested under augmentation/[id] (alongside the report detail page), which
// lives outside the (hub) route group so the detail page keeps its own page
// shell with no tab strip (IDOF Hub A). There is only ever one report kind —
// the [type] slug this route used to carry was always the literal string
// 'augmentation' and was removed (IDOF Hub A Task 3); the export reads
// augmentation_reports directly.

import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { getCloseoutComparison } from '@/lib/augmentation/closeout-data'
import { ddoImageDataUrl } from '@/lib/ddo/pdf/images'
import { AugmentationEvidencePdf, type AugmentationEvidencePdfFacts } from '@/lib/augmentation/pdf/AugmentationEvidencePdf'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export const runtime = 'nodejs'

async function handleGET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const access = await requireAdminSection('reports-admin')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the closeout reader uses the service-role client.
  if (!access.isAdmin) redirect('/dashboard')

  const { id } = await params

  // getCloseoutComparison reads the report + expands the planned-days window +
  // compares against DTR — it's the single source of truth for the closeout
  // math (Task 5b-13). It throws if the report doesn't exist.
  let closeout
  try {
    closeout = await getCloseoutComparison(id)
  } catch {
    return NextResponse.json({ error: 'Report not found' }, { status: 404 })
  }

  // Fields the closeout reader doesn't select (shift/hours/reason/photos/
  // review_status/covered guard) — one more targeted read.
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: extra } = await (supabase as any)
    .from('augmentation_reports')
    .select(
      'shift, hours, reason, review_status, photo_urls, submitted_by, ' +
      'covered_guard:employees!covered_guard_id(full_name)',
    )
    .eq('id', id)
    .maybeSingle()

  if (!extra) {
    return NextResponse.json({ error: 'Report not found' }, { status: 404 })
  }

  // Photos: raw Supabase storage URLs don't render in @react-pdf — flatten each
  // to a white-backgrounded JPEG data URL via the DDO helper (memoized, alpha-
  // safe). Any photo that fails to resolve is silently dropped.
  const photoUrls: string[] = Array.isArray(extra.photo_urls) ? extra.photo_urls : []
  const resolvedPhotos = await Promise.all(photoUrls.map((url) => ddoImageDataUrl(url, extra.submitted_by ?? null)))
  const photos = resolvedPhotos.filter((url): url is string => !!url)

  const facts: AugmentationEvidencePdfFacts = {
    reportId: closeout.report.id,
    reportKind: closeout.report.reportKind,
    detachmentName: closeout.report.detachmentName,
    guardName: closeout.guardName,
    coveredGuardName: extra.covered_guard?.full_name ?? null,
    guardsCount: closeout.report.guardsCount,
    reportDate: closeout.report.reportDate,
    endDate: closeout.report.endDate,
    shift: extra.shift,
    hours: extra.hours != null ? Number(extra.hours) : null,
    reason: extra.reason,
    reviewStatus: extra.review_status,
    tenantName: closeout.report.tenantName,
    jrfSignedOn: closeout.report.jrfSignedOn,
  }

  const buffer = await renderToBuffer(
    <AugmentationEvidencePdf
      facts={facts}
      isReduction={closeout.isReduction}
      comparison={closeout.isReduction ? null : closeout.comparison}
      generatedAt={formatPhtDateTime(new Date().toISOString(), 'medium')}
      photos={photos}
    />
  )

  const detachmentPart = (closeout.report.detachmentName ?? id).replace(/[\\/]/g, '-')
  const filename = `Augmentation Evidence - ${detachmentPart} - ${closeout.report.reportDate}.pdf`

  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type':        'application/pdf',
      'Content-Disposition': `inline; filename="${filename.replace(/"/g, '')}"`,
      'Cache-Control':       'private, no-store',
    },
  })
}

/** PDF routes open in a new tab via plain <a> — an unhandled throw shows
 *  Next's raw 500. Catch everything except Next control-flow errors
 *  (redirect/notFound re-throw inside pdfErrorResponse). */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/clients/idof/augmentation/[id]/export-pdf', err)
  }
}
