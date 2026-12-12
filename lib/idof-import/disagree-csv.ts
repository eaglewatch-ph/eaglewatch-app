import { escapeCsvCell } from '@/lib/csv'
import type { DisagreementItem } from './types'

// Bucket 3 is report-only (never auto-fixed) — this export turns it into a
// durable worklist the owner can sort and tick off over days. Every cell routes
// through the canonical escapeCsvCell (RFC-4180 quoting + formula-injection
// neutralization) — the app-wide CSV contract enforced by check-csv-injection.
export function buildDisagreeCsv(items: DisagreementItem[]): string {
  const rows = [
    ['Sheet line', 'Site', 'Kind', 'Field', 'Sheet value', 'App value', 'Fix link'].map(escapeCsvCell).join(','),
  ]
  for (const d of items) {
    const link = d.entryId
      ? `/dashboard/admin/clients/detachments/${d.detachmentId}/idofs/${d.entryId}`
      : `/dashboard/admin/clients/detachments/${d.detachmentId}/idofs/new`
    for (const x of d.diffs) {
      rows.push(
        [String(d.item.line), d.detachmentName, d.kind.replace(/_/g, ' '), x.field, x.sheet, x.app, link]
          .map(escapeCsvCell)
          .join(','),
      )
    }
  }
  return rows.join('\n')
}
