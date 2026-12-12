'use server'

// Notify now + the ticked-guard drift check for the supervisor portal Licences view. Every export is its own endpoint (h13): each one runs the
// portal gate and resolves the roster scope itself. Notify now acts only on guards whose CURRENT detachment is in that scope (checked here,
// before SQL; the SQL scope check is defence in depth). An admin's portal scope is whatever the URL names, so an admin also needs the
// Deployment EDIT right: a view-only admin must not reach Notify now through the portal (denials throw).

import { canEditSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { todayPHT } from '@/lib/datetime/pht'
import { loadAllLicenceRows, parseLicenceListParams } from '@/lib/doc201/licence-list'
import { intersectListed, parseNotifyIds, sendLicenceNotifyNow, type NotifyNowActionResult } from '@/lib/doc201/licence-notify-action'
import { createAdminClient } from '@/lib/supabase/admin'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { resolveRosterScope, type RosterScopeParams } from '@/lib/supervisors-portal/scope'

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length <= 400 ? v : undefined)
const scopeParams = (sp: Record<string, unknown> | null | undefined): RosterScopeParams => ({
  det: str(sp?.det), dets: str(sp?.dets), sup: str(sp?.sup), view: str(sp?.view), client: str(sp?.client),
})

async function gate(sp: Record<string, unknown> | null | undefined, needEdit: boolean) {
  const access = await requireSupervisorOrAdmin()
  if (needEdit && access.isAdmin) {
    const adminAccess = await getAdminAccess()
    if (!adminAccess?.isAdmin || !canEditSection(adminAccess, 'deployment')) throw new Error('Forbidden: deployment edit access required')
  }
  const scope = resolveRosterScope(scopeParams(sp), access)
  return { access, scopeIds: scope.ok ? scope.scopeIds : [] }
}

async function _notifyLicencesNow(_user: { id: string }, sp: RosterScopeParams, employeeIds: string[]): Promise<NotifyNowActionResult> {
  const { access, scopeIds } = await gate(sp, true)
  const parsed = parseNotifyIds(employeeIds)
  if (!parsed.ok) return { error: parsed.error }
  const inScope = new Set<string>()
  if (scopeIds.length > 0) {
    const { data, error } = await createAdminClient().from('employees').select('id, detachment_id').in('id', parsed.ids)
    if (error) return { error: 'Could not check the guards. Try again in a minute.' }
    for (const e of (data ?? []) as { id: string; detachment_id: string | null }[]) {
      if (e.detachment_id && scopeIds.includes(e.detachment_id)) inScope.add(e.id)
    }
  }
  return sendLicenceNotifyNow({
    actorUserId: access.userId,
    ids: parsed.ids.filter((id) => inScope.has(id)),
    outOfScope: parsed.ids.filter((id) => !inScope.has(id)),
  })
}

/** Which of `ids` are still in the filtered list of the caller's scope (every row, not just the page). `sp` = the list URL params + the scope params. */
async function _listedLicenceIds(
  _user: { id: string }, sp: Record<string, string | undefined>, ids: string[],
): Promise<{ ok: true; data: string[] } | { error: string }> {
  const { scopeIds } = await gate(sp, false)
  if (!Array.isArray(ids) || ids.length > 200) return { error: 'Ask about at most 200 guards at a time.' }
  if (scopeIds.length === 0) return { ok: true, data: [] }
  const today = todayPHT()
  const rows = await loadAllLicenceRows(createAdminClient(), today, parseLicenceListParams(sp ?? {}, today), { all: false, detachmentIds: scopeIds })
  return intersectListed(rows, ids)
}

export const notifyLicencesNow = withRateLimit(null, _notifyLicencesNow)
export const listedLicenceIds = withRateLimit(null, _listedLicenceIds)
