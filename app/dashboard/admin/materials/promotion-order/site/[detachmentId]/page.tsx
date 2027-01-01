import Link from 'next/link'
import { notFound } from 'next/navigation'
import { OrderSheet } from '@/components/promotion-order/OrderSheet'
import { SiteStatusChip } from '@/components/promotion-order/OrderStatusChip'
import { buttonVariants } from '@/components/ui/button'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
import { canEditSection } from '@/lib/admin-rbac/access'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { requirePromotionOrderView } from '@/lib/promotion-order/access'
import { buildDrafts } from '@/lib/promotion-order/create'
import { loadSiteDetail } from '@/lib/promotion-order/list'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { createClient } from '@/lib/supabase/server'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { isUuid } from '@/lib/uuid'
import { loadPickSites } from '../../_save/load-sites'
import ReadinessList from '../../_save/ReadinessList'
import { InForce, OlderOrders } from './SiteHistory'
import SiteOrder from './SiteOrder'

export const metadata = { title: 'Promotion order of a detachment' }

const PAGE = cn(DOCUMENT_PAGE, 'space-y-4 py-4 sm:py-6')

/** null when there is no such detachment. */
async function load(detachmentId: string, today: string, canMake: boolean) {
  const supabase = await createClient()
  const found = await supabase.from('detachments').select('id').eq('id', detachmentId).maybeSingle()
  if (found.error) throw found.error
  if (!found.data) return null
  const detail = await loadSiteDetail(supabase, detachmentId, today)
  const open = (DETACHMENT_ACTIVE_STATUSES as readonly string[]).includes(detail.site.status)
  if (!open || detail.site.lines.length === 0) return { detail, open, next: null }

  const picked = await loadPickSites(supabase, [detachmentId], today)
  // This detachment first: it names the sheet.
  const covered = [detachmentId, ...picked.ticked.filter((id) => id !== detachmentId)]
  if (!canMake) {
    const { orders: [draft] } = await buildDrafts(supabase, [{ siteIds: covered }], today, today)
    return { detail, open, next: { picked, covered, draft, siteCounts: {} } }
  }
  const people = [...new Set(picked.facts.flatMap((s) => s.lines.map((l) => l.employeeId)))]
  const rows = await selectAllInChunks<{ employee_id: string }>(people, (chunk) =>
    supabase.from('detachment_supervisors').select('id, employee_id').in('employee_id', chunk))
  const siteCounts: Record<string, number> = {}
  for (const row of rows) siteCounts[row.employee_id] = (siteCounts[row.employee_id] ?? 0) + 1
  return { detail, open, next: { picked, covered, draft: null, siteCounts } }
}

export default async function Page({ params }: { params: Promise<{ detachmentId: string }> }) {
  const access = await requirePromotionOrderView()
  const { detachmentId } = await params
  if (!isUuid(detachmentId)) notFound()
  const canMake = canEditSection(access, 'materials')
  const today = getRequestTodayPHT()

  let data: Awaited<ReturnType<typeof load>>
  try {
    data = await load(detachmentId, today, canMake)
  } catch (error) {
    if ((error as { digest?: string }).digest?.startsWith('NEXT_')) throw error
    console.error('[promotion-order] site page not loaded', { detachmentId, error })
    return <div className={PAGE}><LoadFailedAlert what="this detachment" /></div>
  }
  if (!data) notFound()

  const { detail: { site, status, orders }, open, next } = data
  const back = <Link href={promotionOrderPaths.list} className={cn(buttonVariants({ variant: 'outline' }), TAP_MD, 'inline-flex items-center')}>Back to the list</Link>
  const above = <InForce status={status} orders={orders} />
  const below = <OlderOrders status={status} orders={orders} />

  if (!next) {
    return (
      <div className={PAGE}>
        <PageHeading title={site.name} secondary={back} />
        <p className="text-sm">
          {open ? 'Nobody on this detachment goes on an order.' : 'This detachment is closed, so no new order can be made for it.'}
        </p>
        {open && (
          <Link href={`/dashboard/admin/clients/detachments/${detachmentId}?tab=supervisors`}
            className={cn(TAP_MD, 'inline-flex items-center text-sm text-link underline')}>
            Open its supervisors
          </Link>
        )}
        {above}
        {below}
      </div>
    )
  }

  const { picked, covered, draft, siteCounts } = next
  const caption = <SiteStatusChip status={status.status} />

  if (canMake) {
    return (
      <div className={PAGE}>
        <SiteOrder key={detachmentId} detachmentId={detachmentId} sites={picked.sites} covered={covered} today={today} stamp={picked.stamp}
          canEditSince={canEditSection(access, 'clients')} siteCounts={siteCounts} title={site.name} caption={caption} back={back}
          above={above} below={below} />
      </div>
    )
  }

  return (
    <div className={PAGE}>
      <PageHeading title={site.name} caption={caption} secondary={back} />
      <p className="text-sm">You can see this order, but you cannot make it.</p>
      {draft && draft.sites.length > 1 && (
        <p className="break-words text-sm">Also covers: {draft.sites.slice(1).map((s) => s.name).join(', ')}</p>
      )}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start">
        <div className="min-w-0">{draft && <OrderSheet order={draft} />}</div>
        <div className="min-w-0 space-y-4">
          {above}
          {draft && <Panel title="Checks"><ReadinessList items={draft.readiness} /></Panel>}
          {below}
        </div>
      </div>
    </div>
  )
}
