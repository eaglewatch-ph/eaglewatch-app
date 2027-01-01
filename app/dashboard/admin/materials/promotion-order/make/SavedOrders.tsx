// The orders one save made, with their numbers and one PDF of all of them.
import Link from 'next/link'
import { OrderStateChip, orderName } from '@/components/promotion-order/OrderStatusChip'
import { buttonVariants } from '@/components/ui/button'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import type { SavedOrder } from '@/lib/promotion-order/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export default function SavedOrders({ requestKey, orders }: { requestKey: string; orders: SavedOrder[] }) {
  const back = <Link href={promotionOrderPaths.list} className={cn(buttonVariants({ variant: 'outline' }), TAP_MD, 'inline-flex items-center')}>Back to the list</Link>
  if (orders.length === 0) {
    return (
      <>
        <PageHeading title="Saved orders" secondary={back} />
        <p className="text-sm">No saved orders were found here. Look under All orders before you make them again.</p>
        <Link href={promotionOrderPaths.allOrders} className={cn(TAP_MD, 'inline-flex items-center text-sm text-link underline')}>All orders</Link>
      </>
    )
  }
  return (
    <>
      <PageHeading title={`${orders.length} ${orders.length === 1 ? 'order' : 'orders'} saved`} secondary={back}
        action={<a href={promotionOrderPaths.batchPdf(requestKey)} target="_blank" rel="noopener" className={cn(buttonVariants(), TAP_MD, 'inline-flex items-center')}>Open the PDF of all orders</a>} />
      <Panel>
        <ul className="divide-y">
          {orders.map((order) => (
            <li key={order.id} className="flex flex-col gap-1 py-2 text-sm md:flex-row md:items-center md:gap-3">
              <Link href={promotionOrderPaths.order(order.id)} className={cn(TAP_MD, 'inline-flex items-center font-medium text-link underline')}>
                {orderName(order)}
              </Link>
              <span className="min-w-0 break-words md:flex-1">{order.sites.map((s) => s.name).join(', ')}</span>
              <OrderStateChip state={order.state} />
            </li>
          ))}
        </ul>
      </Panel>
    </>
  )
}
