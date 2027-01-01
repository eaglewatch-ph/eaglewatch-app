// GET: one save as a pack: the cover sheet, then its orders in order. `batchId` is the save's request key. Cancelled orders
// are left out.
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { requirePromotionOrderView } from '@/lib/promotion-order/access'
import { coverData } from '@/lib/promotion-order/pdf/CoverSheet'
import { loadBatch } from '@/lib/promotion-order/records'
import { createClient } from '@/lib/supabase/server'
import { isUuid } from '@/lib/uuid'
import { packResponse, pdfNotFound } from '../../../[orderId]/pdf/pack-response'

// @react-pdf/renderer reads fonts and the banner from disk.
export const runtime = 'nodejs'

async function handleGET(_req: Request, { params }: { params: Promise<{ batchId: string }> }): Promise<Response> {
  await requirePromotionOrderView()
  const { batchId } = await params
  if (!isUuid(batchId)) return pdfNotFound()
  const batch = await loadBatch(await createClient(), batchId)
  const orders = batch.filter((o) => o.state !== 'cancelled' && o.header)
  if (orders.length === 0) return pdfNotFound()
  const name = orders.length === 1 ? `${orders[0].number}` : `${orders[0].number}-to-${orders[orders.length - 1].number}`
  return packResponse(orders, `${name}.pdf`, coverData(orders))
}

// authz-ok: delegates to requirePromotionOrderView in lib/promotion-order/access.ts (admin with view of Clients or HR), first line of the handler
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/materials/promotion-order/batch/[batchId]/pdf', err)
  }
}
