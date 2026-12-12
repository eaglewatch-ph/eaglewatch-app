import { notFound } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { promotionOrderNames } from '@/lib/promotion-order/format-pure'
import { loadEmployeePromotionOrderCached, parseDetsParam } from '@/lib/promotion-order/request'
import PromotionOrderPreview, { PromotionOrderLoadFailed } from '@/lib/promotion-order/PromotionOrderPreview'
import { employeeNameForTitle } from '@/lib/page-titles'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'

// Tab title = the PDF's filename without the extension, with the employee's name kept in it. The load is request-cached,
// so this does not repeat the page's queries.
export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams?: Promise<{ dets?: string }>
}) {
  await requireAdmin()
  const { id } = await params
  const sp = (await searchParams) ?? {}
  const [name, result] = await Promise.all([
    employeeNameForTitle(id),
    loadEmployeePromotionOrderCached(id, parseDetsParam(sp.dets).join(',')),
  ])
  if (result.kind !== 'ok') return { title: name ? `Promotion Order — ${name}` : 'Promotion Order' }
  return {
    title: promotionOrderNames({ siteNames: result.data.siteNames, asOfDate: result.data.asOfDate, subject: name }).title,
  }
}

export default async function PromotionOrderPreviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams?: Promise<{ dets?: string }>
}) {
  await requireAdmin()
  const { id } = await params
  const sp = (await searchParams) ?? {}

  const overrideIds = parseDetsParam(sp.dets)
  const result = await loadEmployeePromotionOrderCached(id, overrideIds.join(','))
  if (result.kind === 'not-found') notFound()
  // A failed load is not an empty order: no sheet, so nothing to print or download.
  if (result.kind === 'failed') return <PromotionOrderLoadFailed />
  const data = result.data

  const downloadHref = overrideIds.length > 0
    ? `/dashboard/admin/human-resources/employees/${id}/promotion-order/download?dets=${overrideIds.join(',')}`
    : `/dashboard/admin/human-resources/employees/${id}/promotion-order/download`

  const selfName = data.rows.find((r) => r.employee_id === id)?.name

  return (
    <>
      <BreadcrumbName value={id} label={selfName} />
      <PromotionOrderPreview
        data={data}
        downloadHref={downloadHref}
        // The order is dated by the employee's own Promotion Order date (Supervisor Profile tab); say so when it is unset.
        dateSourceHref={`/dashboard/admin/human-resources/employees/${id}?tab=supervisor-profile`}
      />
    </>
  )
}
