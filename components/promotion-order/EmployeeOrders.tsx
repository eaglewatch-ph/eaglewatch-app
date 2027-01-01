// The promotion orders that name one employee, on the Supervisor tab of the profile. It stays after the employee leaves. The
// caller renders it only for a viewer who may see orders (view of Clients or of Human Resources).
import Link from 'next/link'
import { PhtDate } from '@/components/datetime/PhtDate'
import { ListCard } from '@/components/ui/list-card'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Panel } from '@/components/ui/panel'
import { amountText } from '@/lib/promotion-order/amount'
import { printedLinesOf } from '@/lib/promotion-order/lines'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import { loadEmployeeOrders } from '@/lib/promotion-order/records'
import type { SavedOrder } from '@/lib/promotion-order/types'
import { createClient } from '@/lib/supabase/server'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { OrderStateChip, orderName } from './OrderStatusChip'

/** What one order says about this employee. */
function row(order: SavedOrder, employeeId: string, materialsView: boolean) {
  const lines = printedLinesOf(order.sites).filter((l) => l.employeeId === employeeId)
  // A paper order has no sheet to print.
  const href = materialsView
    ? promotionOrderPaths.order(order.id)
    : order.kind === 'app' ? promotionOrderPaths.orderPdf(order.id) : null
  const linkClass = cn(TAP_MD, 'inline-flex items-center font-medium text-link hover:underline')
  return {
    id: order.id,
    name: !href ? (
      orderName(order)
    ) : materialsView ? (
      <Link href={href} className={linkClass}>{orderName(order)}</Link>
    ) : (
      <a href={href} target="_blank" rel="noreferrer" className={linkClass}>{orderName(order)}</a>
    ),
    date: <PhtDate ymd={order.orderDate} />,
    sites: order.sites.filter((s) => s.lines.some((l) => l.employeeId === employeeId)).map((s) => s.name).join(', '),
    position: lines.map((l) => (l.siteName ? `${l.label} (${l.siteName})` : l.label)).join(', '),
    // The same amount on two sites prints once: the line without one is left out here.
    allowance: lines.filter((l) => l.amount !== null).map((l) => amountText(l.amount)).join(' + ') || amountText(null),
    state: <OrderStateChip state={order.state} />,
  }
}

export default async function EmployeeOrders({ employeeId, materialsView }: { employeeId: string; materialsView: boolean }) {
  const orders = await createClient()
    .then((db) => loadEmployeeOrders(db, employeeId))
    .catch((e: unknown) => {
      console.error('[employee-profile] could not read the promotion orders', { employeeId, error: e })
      return null
    })
  const rows = orders?.map((o) => row(o, employeeId, materialsView))
  return (
    <div id="promotion-orders">
      <Panel title="Promotion orders naming this employee" titleAs="h3">
        {!rows ? (
          <LoadFailedAlert what="the promotion orders" />
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">No saved promotion order names this employee yet.</p>
        ) : (
          <>
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-muted-foreground">
                    {['Order', 'Date', 'Sites', 'Position', 'Allowance', 'State'].map((h) => (
                      <th key={h} scope="col" className="py-1 pr-3 font-medium">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {rows.map((r) => (
                    <tr key={r.id}>
                      <td className="whitespace-nowrap py-1 pr-3">{r.name}</td>
                      <td className="whitespace-nowrap py-1 pr-3">{r.date}</td>
                      <td className="py-1 pr-3">{r.sites}</td>
                      <td className="py-1 pr-3">{r.position}</td>
                      <td className="whitespace-nowrap py-1 pr-3 tabular-nums">{r.allowance}</td>
                      <td className="py-1">{r.state}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ul className="space-y-2 md:hidden">
              {rows.map((r) => (
                <li key={r.id}>
                  <ListCard
                    name={r.name}
                    chips={[r.state]}
                    fact={<>{r.date} · {r.sites}</>}
                    details={[
                      { id: 'position', label: 'Position', value: r.position },
                      { id: 'allowance', label: 'Allowance', value: r.allowance },
                    ]}
                    detailsDefaultOpen
                  />
                </li>
              ))}
            </ul>
          </>
        )}
      </Panel>
    </div>
  )
}
