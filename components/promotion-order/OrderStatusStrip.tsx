'use client'

// Where a detachment stands with its promotion orders, on its Supervisors tab. It loads by itself: while it loads, or when
// it does not, the rest of the tab is there.
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { loadOrderStrip, type OrderStripData } from '@/app/dashboard/admin/materials/promotion-order/_list/load-strip'
import { PhtDate } from '@/components/datetime/PhtDate'
import { orderName, signedText, SiteStatusChip } from '@/components/promotion-order/OrderStatusChip'
import { Button } from '@/components/ui/button'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Panel } from '@/components/ui/panel'
import { Skeleton } from '@/components/ui/skeleton'
import { changeText } from '@/lib/promotion-order/change-text'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import type { OrderRef } from '@/lib/promotion-order/types'
import { actionFailureText, loadFailedText } from '@/lib/ui/failure-text'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { TAP_MD } from '@/lib/ui/tap-target'

const dated = (order: OrderRef) => <>{orderName(order)}, <PhtDate ymd={order.orderDate} /></>

/** `renderKey` changes on every server render of the page: the strip then reads again. */
export default function OrderStatusStrip({ detachmentId, renderKey }: { detachmentId: string; renderKey: string }) {
  const [data, setData] = useState<OrderStripData | null | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let current = true
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (current ? loadOrderStrip(detachmentId) : undefined))
      .then((d) => {
        if (!current || d === undefined) return
        setData(d)
        setError(null)
      })
      .catch((e: unknown) => {
        if (current) setError(actionFailureText(e, loadFailedText('the promotion order')))
      })
    return () => { current = false }
  }, [detachmentId, renderKey, attempt])

  if (error) return <LoadFailedAlert what="the promotion order" error={error} onRetry={() => { setError(null); setAttempt((a) => a + 1) }} />
  if (data === undefined) return <Skeleton className="h-24 rounded-lg" />
  if (data === null) return null
  return <StripBody detachmentId={detachmentId} data={data} />
}

function StripBody({ detachmentId, data }: { detachmentId: string; data: OrderStripData }) {
  const { status, printId, canOpen, canEdit } = data
  const { newest, countsToday, changes } = status
  return (
    <Panel title="Promotion order">
      <div className="space-y-2 text-sm">
        <SiteStatusChip status={status.status} />
        {newest && newest.id !== countsToday?.id && (
          <p>
            Newest: {dated(newest)}
            {newest.state === 'waiting' && status.signatureCount > 0 && ` · ${signedText(status.signedCount, status.signatureCount, newest.state)}`}
          </p>
        )}
        <p>{countsToday ? <>Counts today: {dated(countsToday)}</> : 'No signed order yet.'}</p>
        {changes.length > 0 && (
          <div>
            <p className="font-medium">{status.waived ? 'Changes waved off' : 'What changed'}</p>
            <ul>{changes.slice(0, 3).map((c, i) => <li key={i} className="break-words">{changeText(c)}</li>)}</ul>
            {changes.length > 3 && <p className="text-muted-foreground">and {changes.length - 3} more</p>}
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          {printId && (
            <Button asChild variant="outline" className={TAP_MD}>
              <a href={promotionOrderPaths.orderPdf(printId)} target="_blank" rel="noreferrer">Print order</a>
            </Button>
          )}
          {canEdit && (status.status === 'none' || status.status === 'outdated') && (
            <Button asChild variant="outline" className={TAP_MD}>
              <Link href={promotionOrderPaths.site(detachmentId)}>{status.status === 'none' ? 'Make order' : 'Make new order'}</Link>
            </Button>
          )}
          {canEdit && newest?.state === 'waiting' && (
            <Button asChild variant="outline" className={TAP_MD}>
              <Link href={promotionOrderPaths.order(newest.id)}>Upload signed copy</Link>
            </Button>
          )}
          {canOpen && newest && (
            <Button asChild variant="ghost" className={TAP_MD}>
              <Link href={promotionOrderPaths.site(detachmentId)}>Open the history</Link>
            </Button>
          )}
        </div>
      </div>
    </Panel>
  )
}
