// app/dashboard/admin/deployment/expiring-files/overview/hard-copy-actions.ts
'use server'

// Client fetch path of the "Hard copies outstanding" card's list views: switching to Overdue promises / With supervisors reads only that list
// (the default By detachment view needs none), so the card fills in place and the rest of the Overview never re-renders. The view is still kept
// in the URL (history.replaceState) so shared links work; the page server-renders the chosen view on first load.

import { todayPHT } from '@/lib/datetime/pht'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { loadHardCopyList, loadOutstandingHardCopies, canSeePromiseDelivery } from './hard-copy-queries'
import { parseOutstandingDetachment, parseOutstandingFilter, type OutstandingRow, type PromiseRow } from './hard-copy-card'

export async function loadHardCopyListAction(
  view: string,
): Promise<{ ok: true; rows: PromiseRow[]; showDelivery: boolean } | { error: string }> {
  if (view !== 'overdue' && view !== 'supervisors') return { error: 'Unknown view.' }
  const access = await getAdminAccess()
  if (!access || !canViewSection(access, 'deployment')) {
    return { error: 'You do not have access to Deployment records.' }
  }
  const limit = await gate('default_server_action', `user:${access.userId}`, {
    userId: access.userId, resourceType: 'doc201_hard_copy_list',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const showDelivery = canSeePromiseDelivery(access)
  const rows = await loadHardCopyList(view, todayPHT(), showDelivery)
  if (!rows) return { error: 'Could not load this list. Please try again.' }
  return { ok: true, rows, showDelivery }
}

/** The Outstanding hard copies view: the rows behind one card number. Unknown filter / mangled detachment fall back like the URL parsers do. */
export async function loadOutstandingHardCopiesAction(
  filter: string, detachmentId: string | null,
): Promise<{ ok: true; rows: OutstandingRow[] } | { error: string }> {
  const access = await getAdminAccess()
  if (!access || !canViewSection(access, 'deployment')) {
    return { error: 'You do not have access to Deployment records.' }
  }
  const limit = await gate('default_server_action', `user:${access.userId}`, {
    userId: access.userId, resourceType: 'doc201_hard_copy_list',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const rows = await loadOutstandingHardCopies(parseOutstandingFilter(filter), parseOutstandingDetachment(detachmentId), todayPHT())
  if (!rows) return { error: 'Could not load this list. Please try again.' }
  return { ok: true, rows }
}
