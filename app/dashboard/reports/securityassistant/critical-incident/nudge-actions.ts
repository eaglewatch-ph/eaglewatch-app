// app/dashboard/reports/securityassistant/critical-incident/nudge-actions.ts
// Server actions behind the Critical Incidents "Nudge owner" button on UNRESOLVED incidents. The in-app + email machinery lives in
// lib/critical-incidents/nudge-core.ts (the Discipline Cases nudge shape); these actions own only the gates (admin + section edit +
// rate limit + registry kill-switch), the session actor and the audit row. Admin only: the same people who review and send CI emails.
'use server'

import { getAuthUser, getMyActiveRoles } from '@/lib/auth'
import { requireSectionEdit, requireSectionView } from '@/lib/admin-rbac/require'
import { isAdminRole } from '@/lib/roles'
import { createAdminClient } from '@/lib/supabase/admin'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { buildCiNudgeEmail } from '@/lib/notifications/templates'
import { nudgeCiOwnerCore, emailCiNudgeRecipients, CI_NUDGE_KIND, APP_URL } from '@/lib/critical-incidents/nudge-core'

const NOT_ADMIN = 'Only an admin can nudge the owner of an incident.'

export type CiNudgeResult = { ok: true; nudgedAt: string } | { ok: false; error: string }
export type CiNudgeStatus = { nudgedAt: string; nudgedByName: string | null } | null

/** Remind the owner of ONE unresolved incident (the filer when nobody owns it): in-app + email, 12 h cooldown per incident. */
export async function nudgeCiOwner(incidentId: string): Promise<CiNudgeResult> {
  const user = await getAuthUser()
  if (!user) return { ok: false, error: 'Not signed in.' }
  if (!isAdminRole(await getMyActiveRoles())) return { ok: false, error: NOT_ADMIN }
  // Role gate PAIRED with the calling page's section gate, like every other write on these pages.
  const edit = await requireSectionEdit('reports-sa')
  if (!edit.ok) return { ok: false, error: edit.error }
  const limit = await rateGate('default_server_action', `user:${user.id}`, { userId: user.id, resourceType: 'sa_critical_incidents' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  const meta = await getNotificationMeta('personal', CI_NUDGE_KIND)
  if (!meta.enabled) return { ok: false, error: 'Owner nudges are currently turned off in Notification Settings.' }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = createAdminClient() as any
  const { data: actor } = await sb.from('profiles').select('full_name').eq('id', user.id).maybeSingle()
  const actorName = actor?.full_name ?? 'An admin'
  const nowISO = new Date().toISOString()

  const res = await nudgeCiOwnerCore(sb, { incidentId, actorUserId: user.id, actorName, nowISO })
  if (!res.ok) return { ok: false, error: res.error }

  if (meta.channels.includes('email')) {
    await emailCiNudgeRecipients(
      sb,
      res.recipientIds,
      (rid) => buildCiNudgeEmail({ ref: res.facts.ref, type: res.facts.type, site: res.facts.site, actorName, incidentId: res.facts.incidentId }, { appUrl: APP_URL, recipientId: rid }),
      { resourceId: res.facts.incidentId },
    )
  }
  await logAuditEvent({
    action: AUDIT_ACTIONS.critical_incident.nudge,
    resourceType: 'sa_critical_incident',
    resourceId: res.facts.incidentId,
    metadata: { recipients: res.recipientIds.length },
  })
  return { ok: true, nudgedAt: nowISO }
}

/** The latest nudge on an incident, for the "Nudged 3h ago" chip. Admin-only read (the log has no session access): null for anyone else,
 *  and when there is nothing to show. A failed read logs and shows nothing: the cooldown is enforced by the write, never by this chip. */
export async function getCiNudgeStatus(incidentId: string): Promise<CiNudgeStatus> {
  const user = await getAuthUser()
  if (!user) return null
  if (!isAdminRole(await getMyActiveRoles())) return null
  const view = await requireSectionView('reports-sa')
  if (!view.ok) return null

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = createAdminClient() as any
  const { data, error } = await sb
    .from('ci_owner_nudges')
    .select('nudged_at, nudged_by')
    .eq('critical_incident_id', incidentId)
    .order('nudged_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) {
    console.error('[ci-nudge] status read failed', { id: incidentId, error })
    return null
  }
  if (!data) return null
  const { data: by } = await sb.from('profiles').select('full_name').eq('id', data.nudged_by).maybeSingle()
  return { nudgedAt: data.nudged_at, nudgedByName: by?.full_name ?? null }
}
