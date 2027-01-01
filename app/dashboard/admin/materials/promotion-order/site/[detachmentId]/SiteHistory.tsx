// What was saved before for one detachment: the order in force, what changed since the newest one, and the older ones.
import Link from 'next/link'
import { PhtDate } from '@/components/datetime/PhtDate'
import { OrderStateChip, orderName } from '@/components/promotion-order/OrderStatusChip'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import { changeText } from '@/lib/promotion-order/change-text'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import type { OrderRef, SavedOrder, SiteOrderStatus } from '@/lib/promotion-order/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const OrderLink = ({ order, children }: { order: OrderRef | SavedOrder; children?: string }) => (
  <Link href={promotionOrderPaths.order(order.id)} className={cn(TAP_MD, 'inline-flex items-center text-link underline')}>
    {children ?? orderName(order)}
  </Link>
)

export function InForce({ status, orders }: { status: SiteOrderStatus; orders: SavedOrder[] }) {
  const { countsToday, newest } = status
  const signed = countsToday && orders.find((o) => o.id === countsToday.id)
  const waiting = newest && newest.id !== countsToday?.id ? newest : null
  return (
    <>
      <Panel title="Counts today">
        <div className="space-y-1 break-words text-sm">
          {countsToday ? (
            <>
              <p><OrderLink order={countsToday} /> dated <PhtDate ymd={countsToday.orderDate} /></p>
              <p>
                Signed{signed?.signedAt && <> <PhtDate instant={signed.signedAt} /></>}
                {' · '}<OrderLink order={countsToday}>Open the signed copy</OrderLink>
              </p>
            </>
          ) : <p>No signed order is in force.</p>}
          {waiting && (
            <p>
              <OrderLink order={waiting} /> dated <PhtDate ymd={waiting.orderDate} />
              {waiting.state === 'signed' ? ' is signed and starts on that date.' : ' is not signed yet.'}
              {countsToday && ' The order above stays in force until then.'}
            </p>
          )}
        </div>
      </Panel>
      {newest && (
        <Panel title={`What changed since ${orderName(newest)}`} actions={status.waived && <StatusChip tone="neutral">Changes waved off</StatusChip>}>
          {status.notChecked ? <p className="text-sm">Not checked: this paper order has no typed-in people.</p>
            : status.changes.length === 0 ? <p className="text-sm">Nothing.</p>
              : <ul className="list-disc space-y-1 pl-5 text-sm">{status.changes.map((c, i) => <li key={i} className="break-words">{changeText(c)}</li>)}</ul>}
        </Panel>
      )}
    </>
  )
}

const newestFirst = (a: SavedOrder, b: SavedOrder) => b.orderDate.localeCompare(a.orderDate) || b.createdAt.localeCompare(a.createdAt)

export function OlderOrders({ status, orders }: { status: SiteOrderStatus; orders: SavedOrder[] }) {
  const inForce = orders.find((o) => o.id === status.countsToday?.id)
  const older = orders.filter((o) => o.id !== status.countsToday?.id && o.id !== status.newest?.id).sort(newestFirst)
  return (
    <Panel title="Older orders">
      {older.length === 0 ? <p className="text-sm text-muted-foreground">None.</p> : (
        <ul className="divide-y">
          {older.map((order) => (
            <li key={order.id} className="flex flex-wrap items-center gap-2 py-1 text-sm">
              <OrderLink order={order} />
              <PhtDate ymd={order.orderDate} />
              {order.state !== 'cancelled' && inForce && newestFirst(inForce, order) < 0
                ? <StatusChip tone="neutral">Replaced</StatusChip>
                : <OrderStateChip state={order.state} />}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  )
}
