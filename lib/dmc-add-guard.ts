'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { periodLockState, periodLockMessage } from '@/lib/dtr-scope'
import { rosterScope } from '@/lib/dmc/roster-scope'
import { accountState, noteAccountCheckUnavailable } from '@/lib/ai-grammar/active'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { GUARD_HISTORY_PAIRS } from '@/lib/dmc/placeholder-history'
import { darWholePeriodRefusal } from '@/lib/dmc/dar-site-guard'
import { writeFailure, thrownFailure } from '@/lib/supabase/action-failure'
import { isServedInPeriod, loadClosedPeriods } from '@/lib/detachments/served-on'

// `partial: true` = the outcome is UNCERTAIN (the claim RPC errored or the response was lost, and a
// committed write may be behind it), so the caller must repaint even though the result is an error.
// The roster link lives inside the RPC's transaction, so a half-done free-text add no longer exists.
type Result = { error?: string; success?: boolean; partial?: boolean; uncertain?: true; alreadyOnDmc?: boolean }
const TRY_AGAIN = 'Could not add the guard right now — try again.'
// removeAddedGuard's wording (house rule S). `uncertain` = the delete may have landed (same meaning as `partial`).
const REMOVE = { verb: 'Remove', done: 'removed', refused: 'Could not remove the guard right now — try again.' }

// None of these actions revalidatePath: every caller (DtrPivotTable, directly or via
// AddGuardToDmcModal's onChanged) router.refresh()es itself, and a revalidate on top
// would make the action response carry a second full render of the pivot.
// __tests__/lib/dmc-add-guard-no-revalidate.test.ts pins it.

// A closed store keeps its historical DMC open to corrections for the periods it served, but a period that does not
// intersect its service (it closed before the period began, or was closed for all of it) has nothing to correct.
// The ONLY status-aware check on the roster actions: scope, locks and the DAR guard are unchanged. Fails closed.
const CLOSED_BEFORE_PERIOD = 'This store closed before this period.'
async function servedInPeriodError(
  supabase: Awaited<ReturnType<typeof createClient>>, detachmentId: string, periodStart: string, periodEnd: string,
): Promise<string | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: det, error } = await (supabase as any)
    .from('detachments').select('id, status, end_date').eq('id', detachmentId).maybeSingle()
  if (error) return TRY_AGAIN
  if (!det) return 'Detachment not found.'
  try {
    const closures = det.status === 'terminated' ? await loadClosedPeriods(supabase, [detachmentId]) : []
    return isServedInPeriod(det, closures, periodStart, periodEnd) ? null : CLOSED_BEFORE_PERIOD
  } catch {
    return TRY_AGAIN
  }
}

async function getUserRoles(supabase: Awaited<ReturnType<typeof createClient>>, userId: string): Promise<string[]> {
  const { data } = await supabase
    .from('profiles').select('roles, status').eq('id', userId).single<{ roles: string[]; status: string }>()
  return activeRolesOf(data)
}

// Invariant #8 scope, from the ONE rule in lib/dmc/roster-scope.ts (admin tier → all; supervisor →
// getAccessibleDetachmentIds; SA → a store in the detachment). This only picks the refusal wording.
// The roster RLS (dmc_added_guards, admitting sa, supervisor and the admin tier — the same set as the gates below) is role-only, so this is the only detachment gate on the roster actions.
async function scopeError(
  supabase: Awaited<ReturnType<typeof createClient>>, userId: string, roles: readonly string[], detachmentId: string,
): Promise<string | null> {
  const scope = await rosterScope(supabase, userId, roles)
  if (scope === 'all' || scope.has(detachmentId)) return null
  return roles.includes('sa') && !roles.includes('supervisor')
    ? 'You are not assigned to a store in this detachment.'
    : 'You are not assigned to this detachment.'
}

// authz-ok: role check + detachment-scope check (scopeError: admin tier → all, supervisor →
// getAccessibleDetachmentIds, SA → a store in the detachment) + the periodLockState()
// period-lock below — all three legs of CLAUDE.md invariant #8. A supervisor or SA —
// or an admin, since dmc_added_guards edits are never exempted here (see the note on
// the period-lock call below) — must not add a guard row to a payroll period whose
// DMC was already generated/signed, nor to a detachment they are not assigned to.
export async function addGuardToDmc(
  detachmentId: string,
  guardId: string,
  periodStart: string,
  periodEnd: string,
): Promise<Result> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated.' }

  // Per-user cap on DMC roster edits. Shares dtr_edit with the DTR cell writes:
  // same person, same payroll period, same attendance-grid family of work.
  const limit = await gate('dtr_edit', `user:${user.id}`, {
    userId: user.id, resourceType: 'dmc_added_guards', resourceId: detachmentId,
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'dtr_edit').message }

  const roles = await getUserRoles(supabase, user.id)
  if (!isAdminRole(roles) && !roles.includes('supervisor') && !roles.includes('sa')) return { error: 'Forbidden.' }
  const outOfScope = await scopeError(supabase, user.id, roles, detachmentId)
  if (outOfScope) return { error: outOfScope }

  // Period-lock: applied unconditionally to EVERY caller, admin included —
  // mirrors app/dashboard/admin/manhour/dmc/actions.ts (generateDmc,
  // regenerateDmc), which gate on periodLockState() with no isAdmin bypass.
  // Unlike lib/dtr-actions.ts's DTR-cell edits (where an admin CAN reopen a
  // closed period to fix a mistake), a DMC's guard roster must stay frozen
  // for everyone once the period locks, because the DMC document itself
  // (line-items, PDF, signatures) is only ever produced from a closed period.
  const addLock = await periodLockState(supabase, detachmentId, periodEnd)
  if (addLock === 'closed') return { error: 'Payroll period is closed — cannot add a guard to a locked DMC.' }
  const addLockError = periodLockMessage(addLock)
  if (addLockError) return { error: addLockError }

  const notServed = await servedInPeriodError(supabase, detachmentId, periodStart, periodEnd)
  if (notServed) return { error: notServed }

  // A guard added to a period whose EVERY date is DAR-owned could never get hand hours: refuse. A site
  // that switched mid-period still has hand-entry dates, so one owned date no longer blocks the add
  // (the per-cell createDtrEntry refuses the owned ones; the dtr_entries DB guard is the backstop).
  const darRefusal = await darWholePeriodRefusal(detachmentId, { from: periodStart, to: periodEnd })
  if (darRefusal) return { error: darRefusal }

  const { error } = await (supabase as any)
    .from('dmc_added_guards')
    .upsert(
      {
        detachment_id: detachmentId,
        guard_id: guardId,
        period_start: periodStart,
        period_end: periodEnd,
        added_by: user.id,
      },
      { onConflict: 'detachment_id,guard_id,period_start,period_end', ignoreDuplicates: true },
    )
  if (error) return { error: error.message }

  return { success: true }
}

// authz-ok: role check + detachment-scope check (scopeError, on the detachment of the row
// being removed) + the periodLockState() period-lock below — all three legs of CLAUDE.md
// invariant #8. A supervisor or SA — or an admin, since this mirrors the DMC actions.ts
// idiom of no admin bypass (see the note below) — must not delete a dmc_added_guards row
// out of a payroll period whose DMC was already generated/signed, nor from a detachment
// they are not assigned to.
export async function removeAddedGuard(
  id: string,
): Promise<Result> {
  // `wrote` is set immediately before the delete is issued: an exception after that point may follow a committed
  // delete whose response was lost (reported uncertain); one before it wrote nothing.
  let wrote = false
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { error: 'Not authenticated.' }

    // Per-user cap on DMC roster edits. Shares dtr_edit with the DTR cell writes:
    // same person, same payroll period, same attendance-grid family of work.
    const limit = await gate('dtr_edit', `user:${user.id}`, {
      userId: user.id, resourceType: 'dmc_added_guards', resourceId: id,
    })
    if (!limit.allowed) return { error: rateLimitError(limit, 'dtr_edit').message }

    const roles = await getUserRoles(supabase, user.id)
    if (!isAdminRole(roles) && !roles.includes('supervisor') && !roles.includes('sa')) return { error: 'Forbidden.' }

    const { data: existing } = await (supabase as any)
      .from('dmc_added_guards')
      .select('detachment_id, period_end')
      .eq('id', id)
      .maybeSingle()
    if (!existing) return { error: 'Not found.' }

    const outOfScope = await scopeError(supabase, user.id, roles, existing.detachment_id)
    if (outOfScope) return { error: outOfScope }

    // Period-lock: applied unconditionally to EVERY caller, admin included —
    // mirrors app/dashboard/admin/manhour/dmc/actions.ts (generateDmc,
    // regenerateDmc), which gate on periodLockState() with no isAdmin bypass.
    // A DMC's guard roster must stay frozen for everyone once the period
    // locks, because the DMC document itself is only ever produced from a
    // closed period.
    const removeLock = await periodLockState(supabase, existing.detachment_id, existing.period_end)
    if (removeLock === 'closed') return { error: 'Payroll period is closed — cannot remove a guard from a locked DMC.' }
    const removeLockError = periodLockMessage(removeLock)
    if (removeLockError) return { error: removeLockError }

    wrote = true
    const { error, status } = await (supabase as any).from('dmc_added_guards').delete().eq('id', id)
    if (error) return writeFailure(error, status, REMOVE)

    return { success: true }
  } catch (e) {
    return thrownFailure(e, { ...REMOVE, wrote })
  }
}

// Free-text add = ONE locked RPC (dmc_claim_free_text_placeholder): per-(detachment, name) advisory lock,
// the placeholder_open_key (who answers to the name now) and the permanent placeholder_name_key (every
// placeholder ever made for the name), then the roster link — all in one transaction.
// authz-ok: role check + detachment-scope check (scopeError: admin tier → all, supervisor →
// getAccessibleDetachmentIds, SA → a store in the detachment) + the fail-closed periodLockState()
// period-lock below — all three legs of CLAUDE.md invariant #8 — plus a live is_active_user() check,
// all BEFORE the claim RPC. The service-role client is created only after the active, role and scope
// checks, and only to read the lock and call the RPC (executable by service_role only).
export async function addFreeTextGuardToDmc(input: {
  detachmentId: string
  displayName: string
  periodStart: string
  periodEnd: string
}): Promise<Result> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated.' }

  // Per-user cap on DMC roster edits. Shares dtr_edit with the DTR cell writes:
  // same person, same payroll period, same attendance-grid family of work.
  const limit = await gate('dtr_edit', `user:${user.id}`, {
    userId: user.id, resourceType: 'dmc_added_guards', resourceId: input.detachmentId,
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'dtr_edit').message }

  // The ONLY roster action that writes with the service role, so it skips the is_active_user() RLS its siblings
  // lean on: a deactivated account whose session (or 60s profile cookie) is still alive must be refused here,
  // before any role/scope read and before the service-role client exists. Fails closed (a failed check reads as "try again", not "not active").
  const account = await accountState(supabase)
  if (account === 'unknown') return { error: noteAccountCheckUnavailable() }
  if (account !== 'active') return { error: 'Your account is not active.' } // explicit: only 'active' proceeds

  const roles = await getUserRoles(supabase, user.id)
  if (!isAdminRole(roles) && !roles.includes('supervisor') && !roles.includes('sa')) return { error: 'Forbidden.' }
  const outOfScope = await scopeError(supabase, user.id, roles, input.detachmentId)
  if (outOfScope) return { error: outOfScope }

  const displayName = input.displayName.trim()
  if (displayName.length < 2) return { error: 'Name must be at least 2 characters.' }

  // Period-lock: applied unconditionally to EVERY caller, admin included (see addGuardToDmc). Read with the
  // SERVICE ROLE and FAIL-CLOSED (periodLockState): a user-client lock read goes through RLS, so a
  // hidden row is a different thing from "not closed", which matters once the write below bypasses RLS.
  let admin: ReturnType<typeof createAdminClient>
  try { admin = createAdminClient() } catch { return { error: TRY_AGAIN } }
  const lock = await periodLockState(admin, input.detachmentId, input.periodEnd)
  if (lock === 'closed') return { error: 'Payroll period is closed — cannot add a guard to a locked DMC.' }
  if (lock !== 'open') return { error: 'Could not confirm the payroll period is open — try again.' }

  // Same served-in-period refusal as addGuardToDmc: a store that closed before this period has nothing to correct.
  const notServed = await servedInPeriodError(supabase, input.detachmentId, input.periodStart, input.periodEnd)
  if (notServed) return { error: notServed }

  // Every date in the period DAR-owned: refuse before the claim RPC creates a placeholder or roster link.
  const darRefusal = await darWholePeriodRefusal(input.detachmentId, { from: input.periodStart, to: input.periodEnd })
  if (darRefusal) return { error: darRefusal }

  // One locked transaction does the lookup, history check, retire, insert AND roster link
  // (dmc_claim_free_text_placeholder). Service role: employees INSERT/UPDATE RLS is admin-only, and the role
  // gate + scope + period lock above are the authorization. Only the outcome reaches the browser.
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (admin as any).rpc('dmc_claim_free_text_placeholder', {
      p_detachment_id: input.detachmentId, p_display_name: displayName,
      p_period_start: input.periodStart, p_period_end: input.periodEnd,
      p_added_by: user.id, p_history: GUARD_HISTORY_PAIRS,
    })
    if (error) {
      // 3b-1 B11: the claim RPC itself refuses a period the store did not serve (P0001 carrying exactly CLOSED_BEFORE_PERIOD, a raise that
      // rolled the whole call back, so no partial). Matched on the exact text, so any other P0001 keeps the generic answer.
      if (error.code === 'P0001' && error.message === CLOSED_BEFORE_PERIOD) return { error: CLOSED_BEFORE_PERIOD }
      return error.code === '22023' ? { error: TRY_AGAIN } : { error: TRY_AGAIN, partial: true }
    }
    const outcome = (Array.isArray(data) ? data[0] : data)?.outcome
    return outcome === 'already_on_dmc' ? { success: true, alreadyOnDmc: true } : { success: true }
  } catch {
    // A lost response may follow a committed claim: repaint. The retry is idempotent (already_on_dmc).
    return { error: TRY_AGAIN, partial: true }
  }
}
