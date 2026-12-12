// app/dashboard/reports/securityassistant/critical-incident/assign-actions.ts
// Case ownership + "UIRs before this incident". Kept out of ./actions.ts (1,800
// lines). Gates: requireSaOrAdmin() (role) PAIRED with requireSectionEdit('reports-sa')
// (classification) on every write — the same pairing ./actions.ts uses, same
// section key because this is the page the calls come from (CLAUDE.md #890).
'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { requireSaOrAdmin, getAuthUser, getMyActiveRoles } from '@/lib/auth'
import { requireSectionEdit, requireSectionView } from '@/lib/admin-rbac/require'
import { isAdminRole } from '@/lib/roles'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { gate as rateGate } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { sendEmail } from '@/lib/notifications/email'
import { uirsBeforeWindow } from '@/lib/critical-incidents/owner'

const LIST_PATH = '/dashboard/reports/securityassistant/critical-incident'
const BULK_CAP = 200
const KIND = 'critical_incident.assigned'

export type AssignableUser = { id: string; name: string; roleTag: 'admin' | 'sa' }
/** `assignedTo` echoes the owner the write actually landed, so a caller can paint the
 *  new owner from the response instead of waiting for `router.refresh()` to bring the
 *  server's copy back — on the incident page that refresh re-runs a force-dynamic
 *  render (five queries) and the label sat on the old value until it finished. */
type Result = { ok: true; updated: number; assignedTo: string | null } | { error: string }

// Explicit return type — without it, TS's contextual typing of the return
// literal in applyAssignment() (which declares `Promise<Result>`) loses the
// `'error' in w` narrowing below and types `w.error` as `string | undefined`.
async function requireWriter(): Promise<{ error: string } | { access: Awaited<ReturnType<typeof requireSaOrAdmin>> }> {
  const access = await requireSaOrAdmin()
  const edit = await requireSectionEdit('reports-sa')
  if (!edit.ok) return { error: edit.error } as const
  return { access } as const
}

/**
 * Requires a signed-in session (redirects to /login, same as `requireSaOrAdmin`)
 * but — unlike it — does not throw for a viewer who is neither SA nor admin.
 * `getAssignableUsers` / `getUirsBeforeIncident` are read-only helpers reached
 * from pages a supervisor can legitimately open (D15: a case can be shared at
 * the `admins_sa_supervisors` tier), so their gate has to DEGRADE for that
 * viewer instead of denying the whole page render (D15b).
 */
async function viewerIsSaOrAdmin(): Promise<boolean> {
  const user = await getAuthUser()
  if (!user) redirect('/login')
  const roles = await getMyActiveRoles()
  if (!(isAdminRole(roles) || roles.includes('sa'))) return false
  // An admin whose classification cannot VIEW reports-sa gets the degraded answer
  // too ([] / hidden) — same section the CI pages and read actions answer to.
  return (await requireSectionView('reports-sa')).ok
}

/** Admins and SAs with an active profile — the Assign picker's options.
 *  A viewer who is neither ([]) cannot assign ownership, so the picker has
 *  nothing to offer them; this is the correct behaviour for a supervisor
 *  reading a case shared at the `admins_sa_supervisors` tier, not a fudge. */
// authz-ok: read-only; requires a signed-in user (viewerIsSaOrAdmin redirects
// unauthenticated visitors to /login) and degrades to [] for a viewer who is
// neither SA nor admin, and for an admin whose classification lacks reports-sa
// view — RLS additionally scopes the RPC's rows for the
// SA/admin viewers who remain
export async function getAssignableUsers(): Promise<AssignableUser[]> {
  if (!(await viewerIsSaOrAdmin())) return []
  const supabase = await createClient()
  const { data, error } = await (supabase as any).rpc('ci_assignable_users')
  if (error) {
    console.error('[ci-assign] ci_assignable_users failed', { error })
    return []
  }
  return ((data ?? []) as { id: string; name: string; role_tag: 'admin' | 'sa' }[]).map((r) => ({ id: r.id, name: r.name, roleTag: r.role_tag }))
}

/** Notify the new owner (in-app always; email when the kind's channels include it).
 *  Skipped when someone takes their own case. Failures are logged, never surfaced. */
async function notifyNewOwner(userId: string, actorId: string, rows: { id: string; incident_ref: string | null; incident_type: string | null; risk_category: string; site: string | null }[]) {
  if (userId === actorId || rows.length === 0) return
  try {
    const dispatch = await resolveDispatch('personal', KIND, { assigneeUserId: userId }, 'critical-incident')
    if (dispatch.mode === 'skip') return
    const recipientIds = dispatch.mode === 'registry' ? dispatch.recipientIds : [userId]
    const admin = createAdminClient()
    const { error } = await (admin as any).from('notifications').insert(
      recipientIds.flatMap((rid) => rows.map((r) => ({
        recipient_id: rid, kind: KIND,
        payload: { ciId: r.id, ref: r.incident_ref, type: r.incident_type, risk: r.risk_category, site: r.site },
      }))),
    )
    if (error) console.error('[ci-assign] notify insert failed', { error })
    const meta = await getNotificationMeta('personal', KIND)
    if (!meta.channels.includes('email')) return
    const { data: people } = await (admin as any).from('profiles').select('id, email').in('id', recipientIds)
    const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'
    const first = rows[0]
    const subject = rows.length === 1
      ? `${first.incident_ref ?? 'A critical incident'} was assigned to you`
      : `${rows.length} critical incidents were assigned to you`
    const items = rows.map((r) => `<li><a href="${appUrl}${LIST_PATH}/${r.id}">${r.incident_ref ?? r.id}</a> — ${[r.incident_type, r.site].filter(Boolean).join(' · ')}</li>`).join('')
    const html = `<p>You are now the owner of ${rows.length === 1 ? 'this critical incident case' : 'these critical incident cases'}.</p><ul>${items}</ul><p>Open each case to review the report, chase the CCTV hand-over and resolve it.</p>`
    for (const p of ((people ?? []) as { id: string; email: string | null }[])) {
      if (!p.email) continue
      void sendEmail({ to: p.email, subject, html, log: { source: 'personal', kind: KIND, resourceType: 'sa_critical_incident', resourceId: first.id } }).catch(() => {})
    }
  } catch (e) {
    console.error('[ci-assign] notify failed', e)
  }
}

async function applyAssignment(ids: string[], userId: string | null, opts: { revalidate: boolean }): Promise<Result> {
  const w = await requireWriter()
  if ('error' in w) return { error: w.error }
  const { access } = w
  const rl = await rateGate('default_server_action', `user:${access.userId}`, { userId: access.userId, resourceType: 'sa_critical_incidents' })
  if (!rl.allowed) return { error: 'Too many requests — please wait a moment and try again.' }
  if (ids.length === 0) return { ok: true, updated: 0, assignedTo: null }
  if (ids.length > BULK_CAP) return { error: `Assign at most ${BULK_CAP} incidents at a time.` }
  // An SA may only take a case for THEMSELVES, one at a time; admins assign
  // anyone or clear. Two separate checks so the message names what actually
  // happened — a batched self-assignment is not "assigning it to someone else".
  if (!access.isAdmin) {
    if (userId !== access.userId) {
      return { error: 'Only an admin can assign a case to someone else.' }
    }
    if (ids.length !== 1) {
      return { error: 'Only an admin can assign more than one case at a time.' }
    }
  }
  const supabase = await createClient()
  const now = new Date().toISOString()
  // The session client, so RLS decides: an SA can only reach rows they filed or own.
  const { data: updated, error } = await (supabase as any)
    .from('sa_critical_incidents')
    .update({ assigned_to: userId, assigned_at: userId ? now : null, assigned_by: access.userId })
    .in('id', ids)
    .is('deleted_at', null)
    .select('id, incident_ref, incident_type, risk_category, detachments(name)')
  if (error) return { error: error.message }
  // A denied UPDATE matches 0 rows with NO error — check the row count, never `.error` alone.
  const rows = ((updated ?? []) as { id: string; incident_ref: string | null; incident_type: string | null; risk_category: string; detachments: { name: string } | null }[])
  if (rows.length === 0) return { error: 'Nothing was assigned — the case may not be visible to you. Refresh and try again.' }
  // `assign` = case OWNER (a profiles row). The sibling `reassign` action is a
  // different thing entirely: it moves an incident's detachment / SA.
  await logAuditEvent({
    action: AUDIT_ACTIONS.critical_incident.assign,
    resourceType: 'sa_critical_incident',
    resourceId: rows.length === 1 ? rows[0].id : undefined,
    metadata: { count: rows.length, assigned_to: userId, ids: rows.map((r) => r.id).slice(0, BULK_CAP) },
  })
  if (userId) await notifyNewOwner(userId, access.userId, rows.map((r) => ({ id: r.id, incident_ref: r.incident_ref, incident_type: r.incident_type, risk_category: r.risk_category, site: r.detachments?.name ?? null })))
  if (opts.revalidate) revalidatePath(LIST_PATH)
  return { ok: true, updated: rows.length, assignedTo: userId }
}

/** Single case. `userId = null` clears the owner (admins only). The caller
 *  refreshes its own view; no revalidatePath (the list page is heavy). */
export async function assignIncident(id: string, userId: string | null): Promise<Result> {
  return applyAssignment([id], userId, { revalidate: false })
}

/** Bulk bar on the Incidents page. Effectively admin-only: the gate inside lets
 *  a non-admin through only for a single case they are taking for themselves. */
export async function bulkAssignIncidents(ids: string[], userId: string): Promise<Result> {
  return applyAssignment(ids, userId, { revalidate: true })
}

export type UirBefore = { id: string; ref: string | null; incidentAt: string; type: string | null; risk: string | null; status: string }
export type UirsBeforeResult = { ok: true; rows: UirBefore[]; total: number } | { hidden: true } | { error: string }

/** Up to 20 guard UIRs at the same detachment with incident_date in
 *  [incident − 7 d, incident]. RLS on guard_uirs applies through the session
 *  client: an SA whose store assignment does not cover the site gets `hidden`
 *  — the same shape a non-SA/non-admin viewer (a supervisor reading a case
 *  shared at the `admins_sa_supervisors` tier) gets from the role check below. */
// authz-ok: read-only; requires a signed-in user (viewerIsSaOrAdmin redirects
// unauthenticated visitors to /login) and degrades to { hidden: true } for a
// viewer who is neither SA nor admin, and for an admin whose classification
// lacks reports-sa view — RLS additionally scopes the rows for the SA/admin
// viewers who remain
export async function getUirsBeforeIncident(ciId: string): Promise<UirsBeforeResult> {
  if (!(await viewerIsSaOrAdmin())) return { hidden: true }
  const supabase = await createClient()
  const { data: ci, error: ciErr } = await (supabase as any)
    .from('sa_critical_incidents').select('id, detachment_id, incident_date').eq('id', ciId).is('deleted_at', null).maybeSingle()
  if (ciErr) return { error: ciErr.message }
  if (!ci) return { hidden: true }
  if (!ci.detachment_id) return { ok: true, rows: [], total: 0 }
  const w = uirsBeforeWindow(ci.incident_date)
  const { data, error, count } = await (supabase as any)
    .from('guard_uirs')
    .select('id, uir_ref, incident_date, incident_type, risk_category, review_status', { count: 'exact' })
    .eq('detachment_id', ci.detachment_id)
    .is('deleted_at', null)
    .gte('incident_date', w.from)
    .lte('incident_date', w.to)
    .order('incident_date', { ascending: false })
    .limit(20)
  if (error) {
    if (error.code === '42501') return { hidden: true }
    return { error: error.message }
  }
  const rows = ((data ?? []) as { id: string; uir_ref: string | null; incident_date: string; incident_type: string | null; risk_category: string | null; review_status: string }[])
    .map((r) => ({ id: r.id, ref: r.uir_ref, incidentAt: r.incident_date, type: r.incident_type, risk: r.risk_category, status: r.review_status }))
  return { ok: true, rows, total: count ?? rows.length }
}

export type SharedAudience = 'admins_sa' | 'admins_sa_supervisors' | null
const SHARED_AUDIENCE_VALUES: readonly (Exclude<SharedAudience, null>)[] = ['admins_sa', 'admins_sa_supervisors']

/** Publish/un-publish ONE incident as an example case, visible to a chosen
 *  staff tier — NOT the external `ci_share_tokens` client link (see the
 *  header comment on `types.SaCriticalIncident.shared_audience`).
 *  Admin-only: `requireSaOrAdmin()` alone passes any SA, so `requireWriter()`
 *  is followed by an explicit admin check. `shared_at`/`shared_by` are never
 *  sent — `trg_ci_guard_sharing` derives them server-side and rejects a
 *  non-admin attempt outright; this is the app-layer half of that guard, not
 *  a substitute for it. `audience` is validated against the same four states
 *  the DB CHECK constraint allows — never trust the client value verbatim. */
export async function setIncidentSharedAudience(incidentId: string, audience: SharedAudience): Promise<{ ok: true } | { error: string }> {
  if (audience !== null && !SHARED_AUDIENCE_VALUES.includes(audience)) {
    return { error: 'Invalid sharing audience.' }
  }
  const w = await requireWriter()
  if ('error' in w) return { error: w.error }
  const { access } = w
  if (!access.isAdmin) return { error: 'Only an admin can share a case with staff.' }
  const rl = await rateGate('default_server_action', `user:${access.userId}`, { userId: access.userId, resourceType: 'sa_critical_incidents' })
  if (!rl.allowed) return { error: 'Too many requests — please wait a moment and try again.' }
  const supabase = await createClient()
  // The session client, so RLS decides: the admin's own policy arm permits
  // this update. A service-role client here would bypass the very guard the
  // narrowed SELECT policy + trigger were built to enforce.
  // Read the current tier before the write: the audit needs what it changed
  // FROM, and an UPDATE's own RETURNING can only give the new value. Same
  // session client, so RLS still decides what is visible.
  const { data: before } = await (supabase as any)
    .from('sa_critical_incidents')
    .select('shared_audience')
    .eq('id', incidentId)
    .is('deleted_at', null)
    .maybeSingle()
  const previousAudience = (before?.shared_audience ?? null) as SharedAudience
  const { data: updated, error } = await (supabase as any)
    .from('sa_critical_incidents')
    .update({ shared_audience: audience })
    .eq('id', incidentId)
    .is('deleted_at', null)
    .select('id')
  if (error) return { error: error.message }
  // A denied/missing UPDATE matches 0 rows with NO error — check the row
  // count, never `.error` alone.
  const rows = (updated ?? []) as { id: string }[]
  if (rows.length === 0) return { error: 'Nothing was shared — the case may not be visible to you.' }
  await logAuditEvent({
    action: audience !== null ? AUDIT_ACTIONS.critical_incident.shared : AUDIT_ACTIONS.critical_incident.unshared,
    resourceType: 'sa_critical_incident',
    resourceId: incidentId,
    // Record what it changed FROM as well: "who widened this case to 109
    // people, and from what" is the question an audit of a publish has to
    // answer, and the new value alone cannot distinguish a first publish
    // from a widening.
    metadata: { audience, previous: previousAudience },
  })
  // no revalidatePath — CriticalIncidentDetail.handleSetAudience router.refresh()es (one render per click).
  return { ok: true }
}
