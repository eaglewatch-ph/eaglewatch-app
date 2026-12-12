// lib/notifications/resolve-audience.ts
import { createAdminClient } from '@/lib/supabase/admin'
import type { AudiencePlan, ContextualTarget } from './audience'
import { collectSupervisorUserIds } from './collect-supervisor-ids'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { ADMIN_TIER_ROLES } from '@/lib/roles'

/** Impure: the detachment's notifiable supervisor user-ids — primary
 *  assignments + anyone with active DAR coverage today. Service-role.
 *
 *  `today` is PHT (invariant #5), not UTC. `new Date().toISOString()` is still
 *  YESTERDAY between 00:00 and 08:00 PHT, so for the first eight hours of every
 *  PHT day a window starting today was skipped and yesterday's expired one still
 *  counted — the stand-in actually on duty is not notified, and the one who just
 *  came off is. `dar_supervisor_coverage.covering_from/_until` are `date`
 *  columns holding PHT calendar days, so the comparison operand must be one too.
 *  The two other places that resolve this audience — `supervisor-notify.ts`
 *  (legacy path) and `lib/deployment-soundoff/notifications.ts` (personal
 *  inbox) — call this helper, so the PHT fix and the error check live here once.
 *
 *  The caller passes the SERVICE-ROLE client: both tables are RLS-protected, so
 *  a cookie-session client reads as `anon` from a cron (no session) and fails
 *  42501 (#2266). supabase-js RESOLVES with `{ error }` instead of throwing, so
 *  a failed read is turned into a throw here (#2318): "the lookup failed" must
 *  not look like "this detachment has no supervisors". Constant log text only (h14). */
export async function detachmentSupervisorUserIds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  detachmentId: string,
  today: string,
): Promise<string[]> {
  const [{ data: sups, error: supsErr }, { data: covs, error: covsErr }] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (admin as any)
      .from('detachment_supervisors')
      .select('employees!employee_id(user_id, linked_user_ids, status)')
      .eq('detachment_id', detachmentId),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (admin as any)
      .from('dar_supervisor_coverage')
      .select('employees!covering_employee_id(user_id, linked_user_ids, status)')
      .eq('detachment_id', detachmentId)
      .is('revoked_at', null)
      .lte('covering_from', today)
      .gte('covering_until', today),
  ])
  if (supsErr || covsErr) {
    console.error('[detachmentSupervisorUserIds] supervisor or coverage read failed', supsErr ?? covsErr)
    throw new Error('detachment supervisor lookup failed')
  }
  return collectSupervisorUserIds(sups, covs)
}

export type AudienceContext = {
  detachmentId?: string | null
  filingSupervisorId?: string | null
  subjectGuardUserId?: string | null
  /** Multi-account subjects (own user_id + linked_user_ids). Union'd with the
   *  singular field so callers can pass either or both. */
  subjectGuardUserIds?: string[]
  coguardUserIds?: string[]
  filerUserId?: string | null
  /** e.g. website-lead assignee — the per-event single recipient. */
  assigneeUserId?: string | null
}

/** Pure: PostgREST `.or()` predicate (array-contains, `cs.{...}`) matching
 *  profiles for the role-based targets, or null when there are none.
 *
 *  A manager-classification clause also requires an admin-tier role
 *  (`roles.ov`, array-overlap): a non-admin who still carries a stale department
 *  Manager classification must not get manager notices. This matches the
 *  Settings switch, which only admin-tier logins see (KIND_NARROWING). */
export function profileFilterFor(plan: AudiencePlan): { or: string | null } {
  const clauses: string[] = []
  for (const r of plan.roles) clauses.push(`roles.cs.{${r}}`)
  for (const c of plan.adminClassifications) clauses.push(`admin_classifications.cs.{${c}}`)
  for (const c of plan.managerClassifications)
    clauses.push(`and(manager_classifications.cs.{${c}},roles.ov.{${ADMIN_TIER_ROLES.join(',')}})`)
  return { or: clauses.length ? clauses.join(',') : null }
}

/** Resolve contextual targets that are carried directly on the event context
 *  (these are already user-ids). `detachment_supervisor` is intentionally
 *  unsupported in PR3 — see note. */
export function contextualUserIds(targets: ContextualTarget[], ctx: AudienceContext): string[] {
  const ids: string[] = []
  for (const t of targets) {
    switch (t) {
      case 'subject_guard':
        if (ctx.subjectGuardUserId) ids.push(ctx.subjectGuardUserId)
        if (ctx.subjectGuardUserIds) ids.push(...ctx.subjectGuardUserIds)
        break
      case 'filing_supervisor':if (ctx.filingSupervisorId) ids.push(ctx.filingSupervisorId); break
      case 'filer':            if (ctx.filerUserId) ids.push(ctx.filerUserId); break
      case 'assignee':         if (ctx.assigneeUserId) ids.push(ctx.assigneeUserId); break
      case 'coguards':         if (ctx.coguardUserIds) ids.push(...ctx.coguardUserIds); break
      case 'detachment_supervisor':
        // resolved in resolveAudience via detachmentSupervisorUserIds (needs ctx.detachmentId + DB)
        break
    }
  }
  return ids
}

/** Impure: resolve an audience plan + event context to a deduped list of
 *  ACTIVE recipient user-ids. Used for email targeting. */
export async function resolveAudience(plan: AudiencePlan, ctx: AudienceContext = {}, strict = false): Promise<string[]> {
  if (plan.retain) return []   // caller keeps its existing recipient logic

  // TWO SETS, deliberately. The role-based branch verifies status itself in the
  // same query, so re-checking those ids below would cost a second round-trip on
  // every notification (most plans are role-only) and double the `.in()` list for
  // nothing. Everything else — configured specificUserIds and every contextual
  // target — is unverified until proven.
  const roleVerified = new Set<string>()
  const { or } = profileFilterFor(plan)
  if (or) {
    const admin = createAdminClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error: roleErr } = await (admin as any)
      .from('profiles').select('id').eq('status', 'active').or(or)
    // strict (a caller that must tell "the lookup failed" from "nobody matched"): throw instead of resolving to a quietly smaller audience.
    // Not strict: the role read still fails OPEN to a smaller audience (every other caller keeps today's behavior), but no longer SILENTLY (#2322).
    if (roleErr) {
      if (strict) throw new Error('recipient lookup failed')
      console.error('[resolveAudience] role-based profile lookup failed; resolving without the role-based recipients', roleErr)
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const r of (data ?? []) as any[]) if (r.id) roleVerified.add(r.id)
  }

  // 🚨 CONTEXTUAL TARGETS WERE NEVER STATUS-FILTERED (Codex review 2026-09-11).
  // The `status = 'active'` test above applies ONLY to the role-based branch, yet
  // this function's contract — and its own doc comment — is "a deduped list of
  // ACTIVE recipient user-ids", and callers rely on that for EMAIL targeting. A
  // contextual id (`assignee`, `filer`, `coguards`, `subject_guard`,
  // `filing_supervisor`) was added raw, so a deactivated user kept receiving
  // notifications — and email — about records RLS would refuse to show them.
  // Found on critical_incident.owner_digest, where an owner deactivated while
  // their cases stayed open still got the site, type, risk and blockers by mail.
  //
  // specificUserIds is verified too: it is configuration, not a live audience,
  // and a deactivated user named there is exactly as wrong.
  const unverified = new Set<string>(plan.specificUserIds)
  for (const id of contextualUserIds(plan.contextual, ctx)) unverified.add(id)
  if (plan.contextual.includes('detachment_supervisor') && ctx.detachmentId) {
    // Same convention as the role read above: strict throws, otherwise fail OPEN to a smaller audience but not silently (#2318).
    try {
      for (const id of await detachmentSupervisorUserIds(createAdminClient(), ctx.detachmentId, getRequestTodayPHT())) unverified.add(id)
    } catch (e) {
      if (strict) throw e
      console.error('[resolveAudience] detachment supervisor lookup failed; resolving without the supervisor recipients', e)
    }
  }
  if (unverified.size === 0) return [...roleVerified]

  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: active, error } = await (admin as any)
    .from('profiles').select('id').eq('status', 'active').in('id', [...unverified])
  // supabase-js RESOLVES on error rather than throwing. Failing OPEN here would
  // re-open the hole this closes, so a failed check drops EVERY unverified id —
  // including specificUserIds, which the paragraph above says must be verified.
  // Returning them anyway would make this error path contradict its own comment.
  if (error) {
    console.error('[resolveAudience] active-profile check failed; dropping every unverified recipient', error)
    if (strict) throw new Error('recipient lookup failed')
    return [...roleVerified]
  }
  const verified = new Set<string>(((active ?? []) as { id: string }[]).map((r) => r.id))
  for (const id of unverified) if (verified.has(id)) roleVerified.add(id)
  return [...roleVerified]
}

/** Strict variant of resolveAudience (Codex recheck 2 finding 5) for a
 *  caller that cannot accept resolveAudience's fail-OPEN-to-`[]` contract —
 *  today, only the AI-grammar budget alert (lib/ai-grammar/budget.ts),
 *  which resolves and publishes a recipient snapshot ONCE and would
 *  otherwise be unable to tell "the database failed" apart from "nobody
 *  matched" and wrongly close as delivered either way. Returns `{ error }`
 *  on ANY read failure — the role-based profiles query, the
 *  specific/contextual-id verification query, the detachment-supervisor
 *  helper (which checks `.error` on both of its reads and throws; the throw
 *  is caught and turned into `{ error }` here), or the final
 *  id→email lookup. Returns `{ emails }` — deduped, lower-cased,
 *  `plan.externalEmails` folded in — ONLY once every read involved has
 *  genuinely succeeded; an empty array is then a valid, non-error result. */
export async function resolveAudienceStrict(
  plan: AudiencePlan, ctx: AudienceContext = {},
): Promise<{ error: string } | { emails: string[] }> {
  if (plan.retain) return { emails: [] }
  const admin = createAdminClient()
  const userIds = new Set<string>()

  const { or } = profileFilterFor(plan)
  if (or) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (admin as any).from('profiles').select('id').eq('status', 'active').or(or)
    if (error) return { error: `role-based profile lookup failed: ${error.message}` }
    for (const r of (data ?? []) as { id: string }[]) userIds.add(r.id)
  }

  const unverified = new Set<string>(plan.specificUserIds)
  for (const id of contextualUserIds(plan.contextual, ctx)) unverified.add(id)
  if (plan.contextual.includes('detachment_supervisor') && ctx.detachmentId) {
    let supIds: string[]
    try {
      supIds = await detachmentSupervisorUserIds(admin, ctx.detachmentId, getRequestTodayPHT())
    } catch (e) {
      return { error: `detachment supervisor lookup failed: ${(e as Error).message}` }
    }
    for (const id of supIds) unverified.add(id)
  }
  if (unverified.size > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (admin as any).from('profiles').select('id').eq('status', 'active').in('id', [...unverified])
    if (error) return { error: `contextual profile lookup failed: ${error.message}` }
    for (const r of (data ?? []) as { id: string }[]) if (unverified.has(r.id)) userIds.add(r.id)
  }

  const emails = new Set<string>(plan.externalEmails)
  if (userIds.size > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (admin as any).from('profiles').select('id, email').in('id', [...userIds])
    if (error) return { error: `email lookup failed: ${error.message}` }
    for (const r of (data ?? []) as { id: string; email: string | null }[]) if (r.email) emails.add(r.email.toLowerCase())
  }

  return { emails: [...emails] }
}
