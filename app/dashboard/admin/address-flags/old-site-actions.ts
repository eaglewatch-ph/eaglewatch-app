'use server'

// "Use old site's value" on the Old site differences list (the Accessibility Flags tab and /dashboard/admin/address-flags share it) for a contact number or a civil status.
// It writes an employee's field, so it is an employee edit: an active admin (requireAdmin) AND the Human Resources edit right (requireSectionEdit), both before any
// database call; the database function checks the same two things again under the actor's profile lock. The write, its staleness checks and the edit-history row are
// ONE SQL function per field; this file authenticates, audits and maps the answer to a plain sentence. An address is refused here too: it has no write.
// Every export here is a remotely callable action.
import { revalidatePath } from 'next/cache'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createAdminClientAs } from '@/lib/supabase/admin'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { isUuid } from '@/lib/uuid'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { OLD_SITE_ADDRESS_NOT_WRITABLE, OLD_SITE_SAVE_FAILED, OLD_SITE_STALE, oldSiteSentenceForCode } from './old-site-messages'

const TAB_PATH = '/dashboard/admin/deployment/accessibility'
const PAGE_PATH = '/dashboard/admin/address-flags'

const WRITES = {
  contact: { rpc: 'accessibility_contact_use_old_site', appArg: 'p_seen_app_number', oldArg: 'p_seen_old_number', audit: AUDIT_ACTIONS.accessibility.contact_use_old_site },
  civil_status: { rpc: 'accessibility_civil_use_old_site', appArg: 'p_seen_app_value', oldArg: 'p_seen_old_value', audit: AUDIT_ACTIONS.accessibility.civil_use_old_site },
} as const

/** Writes the old site's value of one field for one listed guard. `seenAppValue` / `seenOldValue` = the two values on the row the admin confirmed. */
export async function applyOldSiteValue(input: {
  employeeId: string; field: string; seenAppValue: string; seenOldValue: string
}): Promise<{ ok: true } | { error: string }> {
  await requireAdmin()
  const sec = await requireSectionEdit('human-resources')
  if (!sec.ok) return { error: sec.error }
  if (input?.field === 'address') return { error: OLD_SITE_ADDRESS_NOT_WRITABLE }
  if (!isUuid(input?.employeeId) || (input?.field !== 'contact' && input?.field !== 'civil_status')
      || typeof input?.seenAppValue !== 'string' || typeof input?.seenOldValue !== 'string') {
    return { error: OLD_SITE_STALE }
  }
  const write = WRITES[input.field]
  const actorId = sec.access.userId
  // the same limiter the sibling admin write actions use, so a looped POST cannot hammer the write
  const limit = await gate('default_server_action', `user:${actorId}`, { userId: actorId })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClientAs(actorId) as any).rpc(write.rpc, {
    p_actor: actorId, p_employee_id: input.employeeId, [write.appArg]: input.seenAppValue, [write.oldArg]: input.seenOldValue,
  })
  if (error) {
    console.error('[accessibility/old-site-differences] use old site not written', { code: error.code })
    return { error: OLD_SITE_SAVE_FAILED }
  }
  const r = (data ?? {}) as { ok?: boolean; code?: string }
  if (r.ok !== true) return { error: oldSiteSentenceForCode(r.code) }
  await logAuditEvent({
    action: write.audit,
    resourceType: 'employees',
    resourceId: input.employeeId,
    metadata: { source: 'old_site_differences_list' },
  })
  revalidatePath(TAB_PATH)
  revalidatePath(PAGE_PATH)
  return { ok: true }
}
