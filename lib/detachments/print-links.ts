// Printable documents offered from the detachment page header.
export interface PrintLink {
  key: 'promotion-order' | 'chase-list' | 'cluster'
  label: string
  href: string
  title?: string
}

export function printDocumentLinks(detachmentId: string, siblingIds: string[], dcName: string | null): PrintLink[] {
  const links: PrintLink[] = [
    {
      key: 'promotion-order',
      label: 'Print Promotion Order',
      href: `/dashboard/admin/clients/detachments/${detachmentId}/promotion-order?print=1`,
    },
    {
      key: 'chase-list',
      label: '201 chase list (PDF)',
      href: `/dashboard/admin/deployment/expiring-files/detachment/${detachmentId}/pdf`,
      title: "Letterhead chase list of this site's expired and soon-expiring 201 documents",
    },
  ]
  if (siblingIds.length > 0) {
    const n = siblingIds.length
    links.push({
      key: 'cluster',
      label: `Print cluster (${n + 1})`,
      href: `/dashboard/admin/clients/detachments/${detachmentId}/promotion-order?dets=${[detachmentId, ...siblingIds].join(',')}&print=1`,
      title: `Print this site plus ${n} sibling site${n === 1 ? '' : 's'} under ${dcName ?? 'the same DC'} on one sheet`,
    })
  }
  return links
}
