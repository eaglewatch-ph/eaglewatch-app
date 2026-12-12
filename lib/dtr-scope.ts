// Shared role / scope / period-lock helpers used by both DTR cell-level
// actions (lib/dtr-actions.ts) and guard-soundoff edit actions
// (app/dashboard/reports/guard/soundoff/actions.ts). Kept out of any
// `'use server'` file so it can be imported as a regular module.
//
// Pattern: every write action calls
//   1) requireSAScope() — role gate; returns isAdmin
//   2) getAccessibleDetachmentIds() — null for admin, allowed list otherwise
//   3) periodLockState() / periodLockMessage() — non-admins blocked when payroll_periods.status='closed',
//      and (fail-closed) when the lock can't be read

import { createClient } from '@/lib/supabase/server'
import { chunkIds } from '@/lib/supabase/chunked-in'
import { getHeadClientIds, loadHeadDetachmentIds } from '@/lib/sa-scope/head'
import { isAdminRole } from '@/lib/roles'
import { activeRoles } from '@/lib/auth'
import { employeeReadFailed } from '@/lib/auth/employee-link'

export type SaScope = {
  error: 'Not authenticated' | 'Not authorised' | null
  supabase: Awaited<ReturnType<typeof createClient>>
  user: { id: string } | null
  isAdmin: boolean
  /** The ACTIVE roles the caller may act on (activeRoles); [] on a refusal. */
  roles: string[]
}

// WRITE gate: `isAdmin` is the admin tier (isAdminRole). Every caller uses it to unscope a
// write (all detachments, closed-period bypass), and the DTR / sound-off pages mirror it so
// no edit button shows that the action will refuse. Keep it equal to the tier those pages
// compute (lib/dtr/dmc-scope.ts) — a read-only viewer decides its read scope on the page.
export async function requireSAScope(): Promise<SaScope> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated', supabase, user: null, isAdmin: false, roles: [] }
  const { data: profile } = await supabase
    .from('profiles')
    .select('roles, status')
    .eq('id', user.id)
    .single<{ roles: string[]; status: string }>()
  // activeRoles: a deactivated / pending account has no roles here, so no admin unscoping and no SA / supervisor pass.
  const roles = activeRoles(profile)
  // Tier, not the literal role: the backing RLS policy is still literal until the RLS admin-tier batch; profiles_elevated_implies_admin keeps them equal meanwhile.
  if (!(isAdminRole(roles) || roles.some((r) => ['sa', 'supervisor'].includes(r)))) {
    return { error: 'Not authorised', supabase, user: null, isAdmin: false, roles: [] }
  }
  return { error: null, supabase, user: { id: user.id }, isAdmin: isAdminRole(roles), roles }
}

// OWN assignments only (never the head-SA union). `opts.position` narrows to one
// detachment_supervisors.position — the head SA "My stores" view passes
// 'Security Assistant' so it lists exactly the stores the sound-off loader gives an ordinary SA.
export async function getAccessibleDetachmentIds(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  isAdmin: boolean,
  opts?: { position?: string },
): Promise<string[] | null> {
  return (await getAccessibleDetachmentScope(supabase, userId, isAdmin, opts)).ids
}

// The same read, with its outcome. `readFailed` is true when the employees or detachment_supervisors read ERRORED:
// `ids` is then [] because nothing was read, not because the caller supervises nothing (#2672). A write path that an offline
// replay re-sends answers retryable on it instead of "not assigned"; every other caller keeps getAccessibleDetachmentIds,
// which still reads a failed read as [].
export async function getAccessibleDetachmentScope(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  isAdmin: boolean,
  opts?: { position?: string },
): Promise<{ ids: string[] | null; readFailed: boolean }> {
  if (isAdmin) return { ids: null, readFailed: false }
  // Match by either employees.user_id OR any uuid in employees.linked_user_ids
  // (multi-account support per migration `employees_linked_user_ids`). The
  // bare `.eq('user_id', userId)` lookup misses users whose primary auth
  // moved to a linked alt account.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const empRes = await (supabase as any)
    .from('employees')
    .select('id')
    .or(`user_id.eq.${userId},linked_user_ids.cs.{${userId}}`)
    .maybeSingle()
  // employeeReadFailed: an error or a dead connection (status 0) is a failed read; PGRST116 (maybeSingle() saw several rows, an
  // ambiguous alias) is a genuine "no single employee", which a retry never fixes.
  if (employeeReadFailed(empRes)) return { ids: [], readFailed: true }
  const emp = empRes.data
  if (!emp?.id) return { ids: [], readFailed: false }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let q = (supabase as any)
    .from('detachment_supervisors')
    .select('detachment_id')
    .eq('employee_id', emp.id)
  if (opts?.position) q = q.eq('position', opts.position)
  const { data: rows, error: rowsErr, status: rowsStatus } = await q
  if (rowsErr || rowsStatus === 0) return { ids: [], readFailed: true }
  return { ids: ((rows ?? []) as Array<{ detachment_id: string }>).map((r) => r.detachment_id), readFailed: false }
}

// getHeadClientIds is zero-arg and answers for the signed-in session user. Every caller of the helpers
// below passes that same user's session client. A failure (no request scope, RPC error) reads as "no head
// scope" — own scope only, never wider.
async function headClientIdsOrNone(): Promise<string[]> {
  try {
    return await getHeadClientIds()
  } catch (e) {
    console.warn('[head-sa] head client lookup threw; using own scope only', { error: e })
    return []
  }
}

// "Full SA rights" scope (spec §5.2): own detachments ∪ every detachment of a
// client the caller heads. Use ONLY at the call sites the head-SA spec lists
// (DMC/DTR writes, guard sound-off edits, sound-off cell actions, DMC roster,
// exam summary). getAccessibleDetachmentIds keeps its own-only meaning for
// supervisor-portal, service-role, detachment-health and offline callers.
export async function getSaActionableDetachmentIds(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  isAdmin: boolean,
): Promise<string[] | null> {
  if (isAdmin) return null
  const [own, headClients] = await Promise.all([
    getAccessibleDetachmentIds(supabase, userId, false),
    headClientIdsOrNone(),   // request-cached; answers for the signed-in user (callers pass the session client)
  ])
  if (headClients.length === 0) return own ?? []
  const head = await loadHeadDetachmentIds(supabase, headClients)
  return [...new Set([...(own ?? []), ...head])]
}

// Manpower-edit scope: an SA who supervises ANY detachment under a client
// can edit every detachment under the same client (slot assignments, duty
// shift times, etc.). This is broader than `getAccessibleDetachmentIds`
// — which scopes per-detachment for DMC / soundoff / UIR reads — because
// SAs cover for each other on manpower management. A head SA's clients (sa_head_client_ids)
// are unioned in, so a head with no ordinary assignment there can still edit.
export async function getManpowerEditableDetachmentIds(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  isAdmin: boolean,
): Promise<string[] | null> {
  if (isAdmin) return null
  // Match by user_id OR linked_user_ids (multi-account support).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: emp } = await (supabase as any)
    .from('employees')
    .select('id')
    .or(`user_id.eq.${userId},linked_user_ids.cs.{${userId}}`)
    .maybeSingle()
  if (!emp?.id) return []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: asgn } = await (supabase as any)
    .from('detachment_supervisors')
    .select('detachments!inner(client_id)')
    .eq('employee_id', emp.id)
    .eq('position', 'Security Assistant')
  const clientIds = Array.from(new Set(
    ((asgn ?? []) as Array<{ detachments: { client_id: string | null } | null }>)
      .map((r) => r.detachments?.client_id)
      .filter((x): x is string => !!x),
  ))
  const headClients = await headClientIdsOrNone()
  const allClients = [...new Set([...clientIds, ...headClients])]
  if (!allClients.length) return []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: dets } = await (supabase as any)
    .from('detachments')
    .select('id')
    // wide-scope-ok: the SA's own clients (1-2), not a client-wide detachment list
    .in('client_id', allClients)
  return ((dets ?? []) as Array<{ id: string }>).map((r) => r.id)
}

export function intersectAllowed(requested: string[], allowed: string[] | null): string[] {
  if (allowed === null) return requested
  const set = new Set(allowed)
  return requested.filter((id) => set.has(id))
}

// Fail-CLOSED single-day lock: 'unknown' on ANY read error, a missing detachment row or a throw, so an
// unreadable lock (or a row RLS hides) is never read as "open". Works with a user or a service-role client.
export type PeriodLockState = 'open' | 'closed' | 'unknown'
export async function periodLockState(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: { from: (table: string) => any },
  detachmentId: string,
  workDate: string,
): Promise<PeriodLockState> {
  try {
    const { data: det, error: detErr } = await client
      .from('detachments').select('batch_id').eq('id', detachmentId).maybeSingle()
    if (detErr || !det) return 'unknown'
    const batchId = (det as { batch_id: string | null }).batch_id
    if (!batchId) return 'open'
    const { data: period, error: periodErr } = await client
      .from('payroll_periods').select('status')
      .eq('batch_id', batchId).lte('start_date', workDate).gte('end_date', workDate).maybeSingle()
    if (periodErr) return 'unknown'
    return (period as { status: string } | null)?.status === 'closed' ? 'closed' : 'open'
  } catch {
    return 'unknown'
  }
}

// Fail CLOSED: with a head SA's client-wide scope this can see 200+ detachments.
// A failed or partial lookup must read as "unknown" (refuse the write), never as
// "no closed periods". Chunked to stay under the URL-length limit. The tri-state lets a
// caller tell "closed" (ask an admin to reopen) from "couldn't check" (try again).
export async function periodLockStateInRange(
  supabase: Awaited<ReturnType<typeof createClient>>,
  detachmentIds: string[],
  dateStart: string,
  dateEnd: string,
): Promise<PeriodLockState> {
  if (!detachmentIds.length) return 'open'
  try {
    const requested = new Set(detachmentIds)
    const seen = new Set<string>()
    const batchIds = new Set<string>()
    for (const chunk of chunkIds([...requested])) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, error } = await (supabase as any).from('detachments').select('id, batch_id').in('id', chunk)
      if (error) return 'unknown'
      for (const d of (data ?? []) as Array<{ id: string; batch_id: string | null }>) {
        seen.add(d.id)
        if (d.batch_id) batchIds.add(d.batch_id)
      }
    }
    // Completeness: every requested detachment must have come back. A short or empty
    // successful response (RLS, truncation) is "unknown" → refuse. A row whose batch_id
    // is NULL is a store with no payroll batch → open, exactly as periodLockState treats it.
    for (const idv of requested) if (!seen.has(idv)) return 'unknown'
    if (!batchIds.size) return 'open'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: closed, error } = await (supabase as any)
      .from('payroll_periods')
      .select('id')
      .in('batch_id', [...batchIds])
      .eq('status', 'closed')
      .lte('start_date', dateEnd)
      .gte('end_date', dateStart)
      .limit(1)
    if (error) return 'unknown'
    return ((closed ?? []) as Array<unknown>).length > 0 ? 'closed' : 'open'
  } catch {
    return 'unknown'
  }
}

// Boolean view of periodLockStateInRange for callers that only need "refuse or not": anything
// but a confirmed 'open' refuses.
export async function hasClosedPeriodsInRange(
  supabase: Awaited<ReturnType<typeof createClient>>,
  detachmentIds: string[],
  dateStart: string,
  dateEnd: string,
): Promise<boolean> {
  return (await periodLockStateInRange(supabase, detachmentIds, dateStart, dateEnd)) !== 'open'
}

// The user-facing refusal for a non-open lock state (null when open).
export function periodLockMessage(state: PeriodLockState): string | null {
  if (state === 'closed') return 'Payroll period is closed. Ask an admin to reopen it.'
  if (state === 'unknown') return "Couldn't check the payroll period — try again."
  return null
}

// Reason constants live in lib/dtr-reason.ts so client components can import
// them without pulling in next/headers. Re-export for server-side ergonomics.
export { REASON_CODES, REASON_LABELS, type ReasonCode } from '@/lib/dtr-reason'
