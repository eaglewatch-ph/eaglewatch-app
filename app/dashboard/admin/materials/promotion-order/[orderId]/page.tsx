// One saved promotion order: where it stands, the officers' signatures, the signed copies and the sheet as it was saved.
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { OrderSheet } from '@/components/promotion-order/OrderSheet'
import { ORDER_STATE, OrderStateChip, orderName, signedText, waitingText } from '@/components/promotion-order/OrderStatusChip'
import { buttonVariants } from '@/components/ui/button'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
import { canEditSection } from '@/lib/admin-rbac/access'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { diffDaysPHT } from '@/lib/datetime/pht'
import { requirePromotionOrderView } from '@/lib/promotion-order/access'
import { amountText } from '@/lib/promotion-order/amount'
import { printedLinesOf } from '@/lib/promotion-order/lines'
import { ordersNaming } from '@/lib/promotion-order/list-build'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import { loadBatch, loadOrder, loadOrderFiles, loadSiteOrders, statusOrderOf } from '@/lib/promotion-order/records'
import { siteOrderStatus } from '@/lib/promotion-order/status'
import type { OrderRef, SavedOrder } from '@/lib/promotion-order/types'
import { createClient } from '@/lib/supabase/server'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { isUuid } from '@/lib/uuid'
import { CancelOrder } from './CancelOrder'
import { OfficerTicks } from './OfficerTicks'
import { SignedCopies, type OrderChoice } from './SignedCopies'

export const metadata = { title: 'Promotion order' }

/** One box of the page: a read that breaks answers null and only its box says so. */
async function attempt<T>(action: string, id: string, load: () => Promise<T>): Promise<{ data: T } | null> {
  try {
    return { data: await load() }
  } catch (error) {
    console.error('[promotion-order] order page read did not answer', { action, id, error })
    return null
  }
}

/** The other orders in force on the detachments of this one, each with the detachments it counts for. */
function othersInForce(order: SavedOrder, orders: readonly SavedOrder[], today: string): { inForce: OrderRef; sites: string[] }[] {
  const names = new Map(order.sites.flatMap((s) => (s.detachmentId ? [[s.detachmentId, s.name] as const] : [])))
  const others = new Map<string, { inForce: OrderRef; sites: string[] }>()
  for (const [id, name] of names) {
    const own = ordersNaming(orders, id).map(statusOrderOf)
    const inForce = siteOrderStatus({ today, orders: own, difference: null, waivers: [] }).countsToday
    if (!inForce || inForce.id === order.id) continue
    const found = others.get(inForce.id)
    if (found) found.sites.push(name)
    else others.set(inForce.id, { inForce, sites: [name] })
  }
  return [...others.values()]
}

const sitesOf = (o: SavedOrder) => (o.header?.siteNames ?? o.sites.map((s) => s.name)).join(', ')
const choiceOf = (o: SavedOrder): OrderChoice => ({ id: o.id, number: o.number, sites: sitesOf(o) })

export default async function PromotionOrderPage({ params }: { params: Promise<{ orderId: string }> }) {
  const access = await requirePromotionOrderView()
  const { orderId } = await params
  if (!isUuid(orderId)) notFound()
  const supabase = await createClient()

  const read = await attempt('order', orderId, () => loadOrder(supabase, orderId))
  if (!read) return <div className={cn(DOCUMENT_PAGE, 'py-4 md:py-6')}><LoadFailedAlert what="this order" /></div>
  const order = read.data
  if (!order) notFound()

  const cancelled = order.state === 'cancelled'
  const canEdit = canEditSection(access, 'materials') && !cancelled
  const today = getRequestTodayPHT()
  const siteIds = [...new Set(order.sites.flatMap((s) => (s.detachmentId ? [s.detachmentId] : [])))]
  const [files, batch, siteOrders] = await Promise.all([
    attempt('files', orderId, () => loadOrderFiles(supabase, orderId)),
    canEdit ? attempt('batch', orderId, () => loadBatch(supabase, order.requestKey)) : { data: [] },
    attempt('in-force', orderId, () => loadSiteOrders(supabase, siteIds)),
  ])

  const others = siteOrders ? othersInForce(order, siteOrders.data.orders, today) : []
  const people = new Set(order.sites.flatMap((s) => s.lines.map((l) => l.employeeId ?? l.name))).size
  const signed = order.signatures.filter((s) => s.signedOn).length

  return (
    <div className={cn(DOCUMENT_PAGE, 'space-y-6 py-4 md:py-6')}>
      <BreadcrumbName value={order.id} label={orderName(order)} />
      <PageHeading
        title={orderName(order)}
        caption={(
          <span className="flex flex-wrap items-center gap-2">
            <OrderStateChip state={order.state} />
            <span className="min-w-0 break-words">
              {sitesOf(order)} · <PhtDate ymd={order.orderDate} /> ·{' '}
              {order.peopleListed ? `${people} ${people === 1 ? 'person' : 'people'}` : 'People not listed'}
            </span>
          </span>
        )}
        secondary={order.header ? (
          <a href={promotionOrderPaths.orderPdf(order.id)} target="_blank" rel="noopener"
            className={cn(buttonVariants({ variant: 'outline' }), TAP_MD, 'inline-flex items-center')}>
            Open the PDF
          </a>
        ) : undefined}
      />

      {cancelled && (
        <Panel title="This order is cancelled">
          <p className="break-words text-sm">
            Cancelled by {order.cancelledByName ?? 'an account'} on <PhtDateTime value={order.cancelledAt} preset="medium" />.
          </p>
          <p className="break-words text-sm">Reason: {order.cancelReason}</p>
        </Panel>
      )}

      {siteOrders === null && <LoadFailedAlert what="the order in force" />}
      {others.map(({ inForce, sites }) => (
        <Panel key={inForce.id} title={`Counts today: ${orderName(inForce)}`}>
          {siteIds.length > 1 && <p className="break-words text-sm">{`For ${sites.join(', ')}.`}</p>}
          <p className="text-sm">
            {ORDER_STATE[inForce.state].text}, <PhtDate ymd={inForce.orderDate} />.
            {order.state === 'waiting' && ' It stays in force until the new order is signed.'}
          </p>
          <Link href={promotionOrderPaths.order(inForce.id)} className={cn('inline-flex items-center text-sm text-link underline', TAP_MD)}>
            Open that order
          </Link>
        </Panel>
      ))}

      {order.signatures.length > 0 && (
        <Panel title="Signatures">
          <p className="mb-3 text-sm text-muted-foreground">
            {signedText(signed, order.signatures.length, order.state)}
            {order.state === 'waiting' && ` · ${waitingText(diffDaysPHT(order.madeOn, today))}`}
          </p>
          <OfficerTicks orderId={order.id} version={order.version} today={today} slots={order.signatures} canEdit={canEdit} />
        </Panel>
      )}

      <div id="signed-copies">
        <Panel title="Signed copies">
          {files
            ? <SignedCopies order={choiceOf(order)} mates={batch ? batch.data.filter((o) => o.id !== order.id && o.state !== 'cancelled').map(choiceOf) : null} files={files.data} canEdit={canEdit} />
            : <LoadFailedAlert what="the signed copies" />}
        </Panel>
      </div>

      {order.header ? <OrderSheet order={order} /> : <PaperOrder order={order} />}

      {canEdit && <CancelOrder orderId={order.id} name={orderName(order)} version={order.version} />}
    </div>
  )
}

/** An order typed in from a paper has no sheet: its sites, date and the people who were typed in. */
function PaperOrder({ order }: { order: SavedOrder }) {
  const lines = order.peopleListed ? printedLinesOf(order.sites) : []
  return (
    <Panel title="Paper order">
      <p className="text-sm">Dated <PhtDate ymd={order.orderDate} /></p>
      <ul className="mt-2 text-sm">
        {order.sites.map((s, i) => (
          <li key={s.detachmentId ?? i} className="break-words">{s.location ? `${s.name}, ${s.location}` : s.name}</li>
        ))}
      </ul>
      {lines.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground">No people were typed in for this paper order.</p>
      ) : (
        <ul className="mt-3 divide-y text-sm">
          {lines.map((l) => (
            <li key={l.printNo} className="break-words py-2">
              <span className="font-medium">{l.name}</span>
              {` · ${l.label}`}{l.siteName && ` · ${l.siteName}`}{` · ${amountText(l.amount)}`}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  )
}
