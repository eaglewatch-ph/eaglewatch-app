'use server'

// The read behind the promotion order strip on a detachment's Supervisors tab.
import { canEditSection, canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { requireAdmin } from '@/lib/auth'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { canViewPromotionOrders } from '@/lib/promotion-order/access'
import { loadSiteDetail } from '@/lib/promotion-order/list'
import { statusOrderOf } from '@/lib/promotion-order/records'
import { newestOrder } from '@/lib/promotion-order/status'
import type { SiteOrderStatus } from '@/lib/promotion-order/types'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createClient } from '@/lib/supabase/server'
import { isUuid } from '@/lib/uuid'

export interface OrderStripData {
  status: SiteOrderStatus
  /** The newest order made in the app: the one with a sheet to print. */
  printId: string | null
  /** May open the pages under Materials. */
  canOpen: boolean
  canEdit: boolean
}

/** null = this viewer does not see promotion orders. A read that does not answer throws. */
export async function loadOrderStrip(detachmentId: string): Promise<OrderStripData | null> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!access || !canViewPromotionOrders(access)) return null
  if (!isUuid(detachmentId)) throw new Error('The detachment was not found.')
  const limit = await gate('default_server_action', `user:${access.userId}`, {
    userId: access.userId, resourceType: 'detachment', resourceId: detachmentId,
  })
  if (!limit.allowed) throw new Error(rateLimitError(limit, 'default_server_action').message)
  const { status, orders } = await loadSiteDetail(await createClient(), detachmentId, getRequestTodayPHT())
  const printable = newestOrder(orders.filter((o) => o.kind === 'app').map(statusOrderOf))
  const canOpen = canViewSection(access, 'materials')
  return { status, printId: printable?.id ?? null, canOpen, canEdit: canOpen && canEditSection(access, 'materials') }
}
