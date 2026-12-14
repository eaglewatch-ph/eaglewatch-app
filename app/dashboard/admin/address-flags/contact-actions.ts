'use server'

// "Use old site's number" on the Contact differs list (the Accessibility Flags tab and /dashboard/admin/address-flags share it). It writes an employee's contact
// number, so it is an employee edit: an active admin (requireAdmin) AND the Human Resources edit right (requireSectionEdit), both before any database call;
// the database function checks the same two things again under the actor's profile lock. The write, its staleness checks and the edit-history row are
// ONE SQL function; this file authenticates, audits and maps the answer to a plain sentence. Every export here is a remotely callable action.
import { revalidatePath } from 'next/cache'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createAdminClientAs } from '@/lib/supabase/admin'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { isUuid } from '@/lib/uuid'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { CONTACT_STALE, CONTACT_SAVE_FAILED, contactSentenceForCode } from './contact-messages'

const TAB_PATH = '/dashboard/admin/deployment/accessibility'
const PAGE_PATH = '/dashboard/admin/address-flags'

/** Writes the old site's contact number for one listed guard. `seenAppNumber` / `seenOldNumber` = the two numbers on the row the admin confirmed. */
export async function applyOldSiteContactNumber(input: {
  employeeId: string; seenAppNumber: string; seenOldNumber: string
}): Promise<{ ok: true } | { error: string }> {
  await requireAdmin()
  const sec = await requireSectionEdit('human-resources')
  if (!sec.ok) return { error: sec.error }
  if (!isUuid(input?.employeeId) || typeof input?.seenAppNumber !== 'string' || typeof input?.seenOldNumber !== 'string') {
    return { error: CONTACT_STALE }
  }
  const actorId = sec.access.userId
  // the same limiter the sibling admin write actions use, so a looped POST cannot hammer the write
  const limit = await gate('default_server_action', `user:${actorId}`, { userId: actorId })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClientAs(actorId) as any).rpc('accessibility_contact_use_old_site', {
    p_actor: actorId, p_employee_id: input.employeeId, p_seen_app_number: input.seenAppNumber, p_seen_old_number: input.seenOldNumber,
  })
  if (error) {
    console.error('[accessibility/contact-differs] use old site failed', { code: error.code })
    return { error: CONTACT_SAVE_FAILED }
  }
  const r = (data ?? {}) as { ok?: boolean; code?: string }
  if (r.ok !== true) return { error: contactSentenceForCode(r.code) }
  await logAuditEvent({
    action: AUDIT_ACTIONS.accessibility.contact_use_old_site,
    resourceType: 'employees',
    resourceId: input.employeeId,
    metadata: { source: 'contact_differs_list' },
  })
  revalidatePath(TAB_PATH)
  revalidatePath(PAGE_PATH)
  return { ok: true }
}
