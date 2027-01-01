// The old address of a detachment's Promotion Order. It leads to the new pages, by what the viewer may open.
import { notFound, redirect } from 'next/navigation'
import { passesSectionView } from '@/lib/admin-rbac/require'
import { requireAdmin } from '@/lib/auth'
import { detachmentOrderHref } from '@/lib/detachments/print-links'
import { requirePromotionOrderView } from '@/lib/promotion-order/access'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import { isUuid } from '@/lib/uuid'

export default async function OldDetachmentPromotionOrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams?: Promise<{ dets?: string }>
}) {
  await requireAdmin()
  const access = await requirePromotionOrderView()
  const { id } = await params
  if (!isUuid(id)) notFound()
  const materialsView = passesSectionView(access, 'materials')
  // `?dets=` named the sites to put on one sheet.
  const dets = ((await searchParams)?.dets ?? '').split(',').map((s) => s.trim())
  const others = [...new Set(dets)].filter((s) => isUuid(s) && s !== id)
  redirect(materialsView && others.length > 0 ? promotionOrderPaths.make([id, ...others]) : detachmentOrderHref(id, materialsView))
}
