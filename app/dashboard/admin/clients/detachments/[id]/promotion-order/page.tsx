import { notFound } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { isValidPromotionOrderDate, promotionOrderNames } from '@/lib/promotion-order/format-pure'
import { loadPromotionOrderCached, parseDetsParam } from '@/lib/promotion-order/request'
import { getDcSiblingDetachments } from '@/lib/promotion-order/siblings'
import PromotionOrderPreview, { PromotionOrderLoadFailed } from '@/lib/promotion-order/PromotionOrderPreview'
import { setDetachmentPromotionOrderDate } from './actions'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

type SearchParams = { date?: string; dets?: string }

/** The request's order selection, parsed once for generateMetadata and the page. `?date=` must be a real date in 2000–2100. */
function parseSelection(id: string, sp: SearchParams) {
  const rawDate = (sp.date ?? '').trim()
  const dateOverride = isValidPromotionOrderDate(rawDate) ? rawDate : null
  // Which detachments this sheet covers. `?dets=` (cluster) wins; else just self.
  const parsedDets = parseDetsParam(sp.dets)
  const activeIds = parsedDets.length > 0 ? parsedDets : [id]
  return { dateOverride, activeIds, isCluster: activeIds.length > 1 }
}

// The tab title is the PDF's filename without the extension ("Promotion Order – <site(s)> – <date>"). The load is
// request-cached, so this does not run the queries a second time.
export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams?: Promise<SearchParams>
}) {
  await requireAdmin()
  const { id } = await params
  const { dateOverride, activeIds, isCluster } = parseSelection(id, (await searchParams) ?? {})
  const result = await loadPromotionOrderCached(activeIds.join(','), dateOverride, !isCluster)
  if (result.kind !== 'ok') return { title: 'Promotion Order' }
  return { title: promotionOrderNames({ siteNames: result.data.siteNames, asOfDate: result.data.asOfDate }).title }
}


// Detachment-scoped Promotion Order preview. The document is inherently a
// per-detachment sheet (every supervisor/SA assigned to the detachment), so
// this route keys straight off the detachment id.
//   • `?date=YYYY-MM-DD` — ephemeral order-date override (used in cluster mode).
//     For a single detachment the picker instead auto-saves the date as the
//     detachment's stored default (`detachments.promotion_order_date`).
//   • `?dets=id,id,…` — cluster mode: merge sibling detachments (sharing the
//     same Detachment Commander) onto one sheet.
export default async function DetachmentPromotionOrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams?: Promise<SearchParams>
}) {
  await requireAdmin()
  const { id } = await params
  const sp = (await searchParams) ?? {}
  // setDetachmentPromotionOrderDate gates on requireSectionEdit('clients'); a view-only
  // admin sees the date but cannot change it. requireAdmin() above guarantees an admin.
  const canEdit = canEditSection(await getAdminAccess(), 'clients')

  const { dateOverride, activeIds, isCluster } = parseSelection(id, sp)

  const [result, { dcName, siblings }] = await Promise.all([
    // Single detachment falls back to the stored default date; a cluster uses today.
    loadPromotionOrderCached(activeIds.join(','), dateOverride, !isCluster),
    getDcSiblingDetachments(id),
  ])
  if (result.kind === 'not-found') notFound()
  // A failed load is not an empty order: no sheet, so nothing to print or download.
  if (result.kind === 'failed') return <PromotionOrderLoadFailed />
  const data = result.data

  const basePath = `/dashboard/admin/clients/detachments/${id}/promotion-order`
  const today = getRequestTodayPHT()

  // Build the download href, preserving whichever params apply.
  const detsQS = isCluster ? `dets=${activeIds.join(',')}` : ''
  const downloadParams = [detsQS, dateOverride ? `date=${dateOverride}` : ''].filter(Boolean).join('&')
  const downloadHref = downloadParams ? `${basePath}/download?${downloadParams}` : `${basePath}/download`

  // Which siblings are currently on the sheet (subset selection support).
  const selectedSiblingIds = activeIds.filter((a) => a !== id && siblings.some((s) => s.id === a))

  const clusterControl =
    siblings.length > 0
      ? {
          dcName: dcName ?? 'the same DC',
          selfId: id,
          siblings,
          selectedIds: selectedSiblingIds,
          basePath,
          dateParam: dateOverride,
        }
      : undefined

  return (
    <>
      <BreadcrumbName value={id} label={isCluster ? undefined : data.detachmentName} />
      <PromotionOrderPreview
        data={data}
        downloadHref={downloadHref}
        dateControl={{
          value: data.dateRaw ?? today,
          // Single detachment: auto-save the picked date as the stored default.
          // Cluster: date is ephemeral — navigate with ?date, preserving ?dets.
          persist: isCluster || !canEdit ? undefined : setDetachmentPromotionOrderDate.bind(null, id),
          readOnly: !isCluster && !canEdit,
          navBaseHref: isCluster ? `${basePath}?dets=${activeIds.join(',')}` : undefined,
        }}
        clusterControl={clusterControl}
      />
    </>
  )
}
