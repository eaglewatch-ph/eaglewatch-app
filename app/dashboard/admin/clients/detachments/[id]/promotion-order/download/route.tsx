import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { isValidPromotionOrderDate, promotionOrderNames } from '@/lib/promotion-order/format-pure'
import { loadPromotionOrderCached, parseDetsParam } from '@/lib/promotion-order/request'
import { emptyOrderResponse, loadFailedResponse } from '@/lib/promotion-order/pdf-refusals'
import PromotionOrderPdf from '@/lib/promotion-order/PromotionOrderPdf'
import { pdfErrorResponse } from '@/lib/pdf/error-response'

// Forces Node runtime; @react-pdf/renderer pulls in `fs` to read fonts/
// images, so the Edge runtime can't host it.
export const runtime = 'nodejs'

// Detachment-scoped Promotion Order PDF. Mirrors the preview route: keys off
// the detachment id, honours `?dets=` (cluster) and `?date=` (order date), and
// falls back to the detachment's stored default date for a single detachment.
async function handleGET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!access || !canViewSection(access, 'clients')) return new Response('Forbidden', { status: 403 })
  const { id } = await params

  const url = new URL(req.url)
  const rawDate = (url.searchParams.get('date') ?? '').trim()
  const dateOverride = isValidPromotionOrderDate(rawDate) ? rawDate : null

  const parsedDets = parseDetsParam(url.searchParams.get('dets'))
  const activeIds = parsedDets.length > 0 ? parsedDets : [id]
  const isCluster = activeIds.length > 1

  const result = await loadPromotionOrderCached(activeIds.join(','), dateOverride, !isCluster)
  if (result.kind === 'failed') return loadFailedResponse()
  if (result.kind === 'not-found') {
    return NextResponse.json({ error: 'Detachment not found' }, { status: 404 })
  }
  const data = result.data
  // Never hand out a blank order as if it were a real one.
  if (data.rows.length === 0) return emptyOrderResponse(data)

  const buffer = await renderToBuffer(<PromotionOrderPdf data={data} />)
  const { filename } = promotionOrderNames({ siteNames: data.siteNames, asOfDate: data.asOfDate })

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
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/clients/detachments/[id]/promotion-order/download', err)
  }
}
