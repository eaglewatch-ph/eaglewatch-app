'use server'

import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { loadSupervisorsTabData, type SupervisorsTabData } from './data'

/**
 * Read-only fetch for the Supervisors tab, called by the tab panel the first
 * time the user opens it (and again after any change that revalidates the
 * page). Gated the way the rest of this page's read path is: admin tier, then
 * the classification's VIEW axis on `clients` — the section the calling page
 * lives under.
 */
export async function loadSupervisorsTab(detachmentId: string): Promise<SupervisorsTabData> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!access || !canViewSection(access, 'clients')) {
    throw new Error('You do not have access to this detachment.')
  }
  // Read-only, but it is the heaviest load on this page (the picker options, the
  // assignment rows, the allowance computation and the audit log) and it is now
  // client-triggered, so it gets the standard ceiling rather than an allowlist
  // entry. Tab switches are cheap — the panel refetches only when the page has
  // re-rendered — so 450/60s is far above any real use.
  const limit = await gate('default_server_action', `user:${access.userId}`, {
    userId: access.userId,
    resourceType: 'detachment',
    resourceId: detachmentId,
  })
  if (!limit.allowed) {
    throw new Error(rateLimitError(limit, 'default_server_action').message)
  }
  return loadSupervisorsTabData(detachmentId)
}
