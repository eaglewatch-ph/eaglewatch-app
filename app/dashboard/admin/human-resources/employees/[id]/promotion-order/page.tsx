// The old address of an employee's Promotion Order: the list of orders on their profile.
import { notFound, redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { requirePromotionOrderView } from '@/lib/promotion-order/access'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import { isUuid } from '@/lib/uuid'

export default async function OldEmployeePromotionOrderPage({ params }: { params: Promise<{ id: string }> }) {
  await requireAdmin()
  await requirePromotionOrderView()
  const { id } = await params
  if (!isUuid(id)) notFound()
  redirect(promotionOrderPaths.employeeOrders(id))
}
