// lib/doc201/month-list-href.ts
// The link from a Monthly history cell to that month's saved list (#2048). One builder for the table cells, the Total cell and the list page's own
// "back to the same filter" links, so the clicked cell and the page's count line are made from the same keys.

import type { Doc201GridKey } from './expiry'

export const MONTH_LIST_BASE_PATH = '/dashboard/admin/deployment/expiring-files/history'

/**
 * `keys` is the set of document types the cell counts: one key for a row cell, the whole view's keys for the Total cell and for a grouped view
 * (Clinic docs = several), or null for "every type" (the unnarrowed Total). `detachmentId` is the table's scope (null = company-wide).
 */
export function monthListHref(
  month: string,
  keys: readonly Doc201GridKey[] | null,
  detachmentId: string | null,
): string {
  const params: string[] = []
  if (keys) params.push(`doc=${keys.join(',')}`)
  if (detachmentId) params.push(`det=${encodeURIComponent(detachmentId)}`)
  return `${MONTH_LIST_BASE_PATH}/${month}${params.length ? `?${params.join('&')}` : ''}`
}
