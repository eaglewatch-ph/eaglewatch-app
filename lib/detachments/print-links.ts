// Printable documents offered from the detachment page header.
import { promotionOrderPaths } from '@/lib/promotion-order/paths'

export interface PrintLink {
  key: 'promotion-order' | 'chase-list' | 'cluster'
  label: string
  href: string
  title?: string
}

/** Where a viewer goes for a detachment's promotion order: its page under Materials, or, for a viewer without Materials (that
 *  page is closed to them), the detachment's Supervisors tab. */
export function detachmentOrderHref(detachmentId: string, materialsView: boolean): string {
  return materialsView
    ? promotionOrderPaths.site(detachmentId)
    : `/dashboard/admin/clients/detachments/${detachmentId}?tab=supervisors`
}

export function printDocumentLinks(detachmentId: string, siblingIds: string[], dcName: string | null, materialsView: boolean): PrintLink[] {
  const links: PrintLink[] = [
    {
      key: 'promotion-order',
      label: 'Promotion Order',
      href: detachmentOrderHref(detachmentId, materialsView),
    },
    {
      key: 'chase-list',
      label: '201 chase list (PDF)',
      href: `/dashboard/admin/deployment/expiring-files/detachment/${detachmentId}/pdf`,
      title: "Letterhead chase list of this site's expired and soon-expiring 201 documents",
    },
  ]
  // One order over several sites is made under Materials.
  if (materialsView && siblingIds.length > 0) {
    const n = siblingIds.length
    links.push({
      key: 'cluster',
      label: `Promotion Order for ${n + 1} sites`,
      href: promotionOrderPaths.make([detachmentId, ...siblingIds]),
      title: `One order for this site plus ${n} other site${n === 1 ? '' : 's'} under ${dcName ?? 'the same DC'}`,
    })
  }
  return links
}
