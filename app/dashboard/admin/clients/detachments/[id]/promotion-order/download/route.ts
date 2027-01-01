// The old download address of a detachment's Promotion Order: the PDF of its newest saved order.
import { redirect } from 'next/navigation'
import { canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { requireAdmin } from '@/lib/auth'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import { newestPrintableOrder } from '@/lib/promotion-order/records'
import { createClient } from '@/lib/supabase/server'
import { isUuid } from '@/lib/uuid'

const NO_SAVED_ORDER = 'No saved order yet. Make one under Materials, Promotion Order.'

async function handleGET({ params }: { params: Promise<{ id: string }> }): Promise<Response> {
  await requireAdmin()
  // A route handler is outside the section layouts: Clients, which the detachment's page needs, is checked here.
  const access = await getAdminAccess()
  if (!access || !canViewSection(access, 'clients')) return new Response('Forbidden', { status: 403 })
  const { id } = await params
  const order = isUuid(id) ? await newestPrintableOrder(await createClient(), id) : null
  if (!order) {
    return new Response(NO_SAVED_ORDER, {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' },
    })
  }
  redirect(promotionOrderPaths.orderPdf(order.id))
}

export async function GET(_req: Request, context: { params: Promise<{ id: string }> }) {
  try {
    return await handleGET(context)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/clients/detachments/[id]/promotion-order/download', err)
  }
}
