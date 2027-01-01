// The two views of Materials > Promotion Order. Client-safe.
import { promotionOrderPaths } from '@/lib/promotion-order/paths'

export const PROMOTION_TABS = [
  { id: 'detachments', label: 'Detachments', href: promotionOrderPaths.list },
  { id: 'orders', label: 'All orders', href: promotionOrderPaths.allOrders },
] as const
