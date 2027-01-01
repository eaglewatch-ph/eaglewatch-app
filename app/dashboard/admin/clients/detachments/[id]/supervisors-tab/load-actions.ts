'use server'

import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import {
  loadSupervisorsTabData, loadNewDetachmentSupervisorOptions, loadSupervisorSinceOnFile, loadCopyAllowanceRows,
  type SupervisorsTabData, type NewDetachmentSupervisors, type CopyAllowanceRow,
} from './data'
import { loadPersonHistory, type PersonHistory } from '@/lib/employees/position-history'

/** The read gate both loads share. Not exported: an export of a 'use server' file is an endpoint. */
async function gateSupervisorsRead(detachmentId?: string): Promise<void> {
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
}

/** The picker list for "Add Detachment" (no saved detachment yet), gated like the tab's own load. */
export async function loadNewDetachmentSupervisors(): Promise<NewDetachmentSupervisors> {
  await gateSupervisorsRead()
  return loadNewDetachmentSupervisorOptions()
}

/**
 * Read-only fetch for the Supervisors tab, called by the tab panel the first
 * time the user opens it (and again after any change that revalidates the
 * page). Gated the way the rest of this page's read path is: admin tier, then
 * the classification's VIEW axis on `clients` — the section the calling page
 * lives under.
 */
export async function loadSupervisorsTab(detachmentId: string): Promise<SupervisorsTabData> {
  await gateSupervisorsRead(detachmentId)
  return loadSupervisorsTabData(detachmentId)
}

/** The position history panel. */
export async function loadPositionHistory(detachmentId: string, employeeId: string): Promise<PersonHistory> {
  await gateSupervisorsRead(detachmentId)
  return loadPersonHistory(employeeId)
}

/** Read when a person is picked to be added. */
export async function readSupervisorSince(detachmentId: string, employeeId: string): Promise<string | null> {
  await gateSupervisorsRead(detachmentId)
  return loadSupervisorSinceOnFile(employeeId)
}

/** The preview of "Copy from another detachment". */
export async function loadCopySource(targetId: string, sourceId: string): Promise<CopyAllowanceRow[]> {
  await gateSupervisorsRead(targetId)
  return loadCopyAllowanceRows(targetId, sourceId)
}
