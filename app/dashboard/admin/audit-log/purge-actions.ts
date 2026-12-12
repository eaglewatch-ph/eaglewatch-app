'use server'

// No revalidatePath in purgeAuditLogOlderThan: PurgeDialog router.refresh()es on success and after a
// rejection that may follow a committed delete (one render per click).
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { hasSuperAdminRole } from '@/lib/roles'
import { activeRoles } from '@/lib/auth'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'

// Manually delete audit_log rows older than `beforeDate` (inclusive — i.e.
// rows with created_at < beforeDate at midnight PHT). Super admin only.
//
// Logs the purge itself so the act of purging stays auditable, even though
// the deleted rows obviously won't be queryable afterwards.
export async function purgeAuditLogOlderThan(beforeDate: string): Promise<{ ok: true; deleted: number } | { ok: false; error: string }> {
  if (!beforeDate) return { ok: false, error: 'Missing date' }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).maybeSingle<{ roles: string[]; status: string }>()
  if (!hasSuperAdminRole(activeRoles(profile))) return { ok: false, error: 'Forbidden — Super Admin only' }

  // Validate ISO-ish YYYY-MM-DD shape.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(beforeDate)) return { ok: false, error: 'Invalid date format' }

  // Log the intent first — if the delete itself fails, we still know it was attempted.
  await logAuditEvent({
    action: AUDIT_ACTIONS.audit.purge,
    metadata: { before: beforeDate, attempted: true },
  })

  const admin = createAdminClient()
  // Cutoff: midnight PHT of beforeDate. Rows with created_at < cutoff are removed.
  const cutoff = phtDayBoundsUtc(beforeDate).gteUtc
  const { count, error } = await admin
    .from('audit_log')
    .delete({ count: 'exact' })
    .lt('created_at', cutoff)
  if (error) return { ok: false, error: error.message }

  await logAuditEvent({
    action: AUDIT_ACTIONS.audit.purge,
    metadata: { before: beforeDate, deleted: count ?? 0 },
  })

  return { ok: true, deleted: count ?? 0 }
}
