// The old download address of an employee's Promotion Order: the list of orders on their profile.
import { redirect } from 'next/navigation'
import { requireAdminExportAccess } from '@/lib/export-auth'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import { isUuid } from '@/lib/uuid'

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  // A route handler is outside the section layout: the profile it leads to needs Human Resources.
  const denied = await requireAdminExportAccess('human-resources')
  if (denied) return denied
  const { id } = await params
  if (!isUuid(id)) return new Response('Not found', { status: 404 })
  redirect(promotionOrderPaths.employeeOrders(id))
}
