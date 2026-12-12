// lib/dashboard/inbox-href.ts
// Derives the destination URL for an inbox item from its resource_type +
// resource_id. The server action embeds this in InboxItem so server +
// client agree on the URL (no client-side string concatenation drift).
//
// Note: the live DB stores 'detachments' (plural) — both singular and plural
// are handled to guard against future normalization.

type InboxItemForHref = {
  resource_type: string | null
  resource_id: string | null
}

const FALLBACK = '/dashboard/admin/notifications'

export function inboxItemHref(item: InboxItemForHref): string {
  if (!item.resource_type) return FALLBACK

  // Cron alerts go to the cron health page even without a resource_id.
  if (item.resource_type === 'cron') return '/dashboard/admin/cron-health'

  if (!item.resource_id) return FALLBACK

  switch (item.resource_type) {
    case 'guard_request':
      return `/dashboard/admin/deployment/guard-request/${item.resource_id}`
    case 'guard_movement':
      return `/dashboard/admin/deployment/guard-movement/${item.resource_id}`
    case 'detachment':
    case 'detachments':
      // 'detachments' is the value observed in the live DB (plural form).
      return `/dashboard/admin/clients/detachments/${item.resource_id}`
    case 'employee':
      return `/dashboard/admin/human-resources/employees/${item.resource_id}`
    case 'dmc_cell':
      // dmc cells link to the DMC pivot — id is composite; fall back.
      return FALLBACK
    case 'period_lock':
      // No dedicated period-locks page exists; breaches are audit_log rows
      // (action LIKE '%blocked%') — the general Audit Log page is where
      // admins already review them (critical-alerts.ts's 'blocked-actions'
      // signal links to the same page, pre-filtered).
      return '/dashboard/admin/audit-log'
    default:
      return FALLBACK
  }
}
