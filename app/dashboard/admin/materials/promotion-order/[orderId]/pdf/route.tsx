// GET: the PDF of one saved promotion order, as it was saved. A cancelled one prints as cancelled; a paper order has none.
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { requirePromotionOrderView } from '@/lib/promotion-order/access'
import { loadOrder } from '@/lib/promotion-order/records'
import { createClient } from '@/lib/supabase/server'
import { isUuid } from '@/lib/uuid'
import { packResponse, pdfNotFound } from './pack-response'

// @react-pdf/renderer reads fonts and the banner from disk.
export const runtime = 'nodejs'

async function handleGET(_req: Request, { params }: { params: Promise<{ orderId: string }> }): Promise<Response> {
  await requirePromotionOrderView()
  const { orderId } = await params
  if (!isUuid(orderId)) return pdfNotFound()
  const order = await loadOrder(await createClient(), orderId)
  if (!order?.header) return pdfNotFound()
  return packResponse([order], `${order.number}.pdf`)
}

// authz-ok: delegates to requirePromotionOrderView in lib/promotion-order/access.ts (admin with view of Clients or HR), first line of the handler
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/materials/promotion-order/[orderId]/pdf', err)
  }
}
