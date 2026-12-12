import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { requireAdminExportAccess } from '@/lib/export-auth'
import { promotionOrderNames } from '@/lib/promotion-order/format-pure'
import { loadEmployeePromotionOrderCached, parseDetsParam } from '@/lib/promotion-order/request'
import { emptyOrderResponse, loadFailedResponse } from '@/lib/promotion-order/pdf-refusals'
import PromotionOrderPdf from '@/lib/promotion-order/PromotionOrderPdf'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { employeeNameForTitle } from '@/lib/page-titles'

// Forces Node runtime; @react-pdf/renderer pulls in `fs` to read fonts/
// images, so the Edge runtime can't host it.
export const runtime = 'nodejs'

async function handleGET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params

  const url = new URL(req.url)
  const overrideIds = parseDetsParam(url.searchParams.get('dets'))

  const result = await loadEmployeePromotionOrderCached(id, overrideIds.join(','))
  if (result.kind === 'failed') return loadFailedResponse()
  if (result.kind === 'not-found') {
    return NextResponse.json(
      { error: result.reason === 'unassigned' ? 'Supervisor not assigned to a detachment' : 'Detachment not found' },
      { status: 404 },
    )
  }
  const data = result.data
  // Never hand out a blank order as if it were a real one.
  if (data.rows.length === 0) return emptyOrderResponse(data)

  const buffer = await renderToBuffer(<PromotionOrderPdf data={data} />)
  // Same words as the preview page's tab title (employee name included).
  const { filename } = promotionOrderNames({
    siteNames: data.siteNames,
    asOfDate: data.asOfDate,
    subject: await employeeNameForTitle(id),
  })

  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${filename}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** PDF routes open in a new tab via plain <a> — an unhandled throw shows
 *  Next's raw 500. Catch everything except Next control-flow errors
 *  (redirect/notFound re-throw inside pdfErrorResponse). */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    // A route handler skips the section layout gate, so check the HR section here, before any data load.
    const denied = await requireAdminExportAccess('human-resources')
    if (denied) return denied
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/human-resources/employees/[id]/promotion-order/download', err)
  }
}
