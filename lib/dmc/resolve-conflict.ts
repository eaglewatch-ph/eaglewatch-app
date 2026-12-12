'use server'
// Resolve one DAR ↔ sound-off disagreement on the DMC. Who: whoever can amend
// that day's DAR (site supervisor, covering supervisor in window, admin).
// The detachment and DAR entry id come from the page's own server-computed
// conflict view; resolve_dtr_conflict re-verifies both against the locked row,
// so a forged request cannot reach another site. No revalidatePath (the panel
// closes and the grid refreshes once — CLAUDE.md revalidatePath trap).
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { requireSectionEdit, INACTIVE_ACCOUNT_ERROR } from '@/lib/admin-rbac/require'
import { hasSupervisorCoverage } from '@/lib/dar-scope'
import { periodLockState, periodLockMessage } from '@/lib/dtr-scope'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { withDeadlockRetry } from '@/lib/dar/db-error'
import { OWN_DMC_RESOLVE_REFUSED, GUARD_ID_INVALID, canonicalUuid, isOwnDarRefusedError, ownDtrGuardIds } from '@/lib/dtr/own-record'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import type { ConflictToken } from '@/lib/dmc/dar-source'

const GENERIC = 'Could not resolve this cell. Try again.'
const NOT_AUTHORISED_FOR_DAY = 'You can only resolve days you can amend in the DAR.'
// the sentence requireSectionEdit gives an admin whose classification may not write the section (lib/admin-rbac/require.ts)
const MANHOUR_READ_ONLY = 'Read-only access for your classification'

export async function resolveDarConflict(input: {
  guardId: string; workDate: string; detachmentId: string; darEntryId: string
  choice: 'keep_dar' | 'use_soundoff'; token: ConflictToken; note: string | null
}): Promise<{ ok: true } | { error: string; stale?: boolean }> {
  try {
    if (input.choice !== 'keep_dar' && input.choice !== 'use_soundoff') return { error: 'Unknown choice.' }
    if (!input.darEntryId) return { error: 'This cell cannot be resolved here — open the DAR.' }
    const note = input.note?.trim() || null
    if (note && note.length > 500) return { error: 'Note is too long (500 characters max).' }

    const guardId = canonicalUuid(input.guardId)
    let access
    try { access = await requireSupervisorOrAdmin() } catch { return { error: 'Not authorised.' } }
    // What the role allows, judged on a role read just now: it runs for the first attempt AND again (after a fresh requireSupervisorOrAdmin) before every repeat,
    // because a role or right can change while a deadlocked resolve waits.
    const refuseFor = async (a: typeof access): Promise<string | null> => {
      if (!a.isAdmin && !(await hasSupervisorCoverage(input.detachmentId, input.workDate))) {
        return NOT_AUTHORISED_FOR_DAY
      }
      // #3259 (owner 2026-12-08): a non-admin does not pick which hours are paid on their own record (keep the DAR or use the sound-off). resolve_dtr_conflict is service-role only
      // (REVOKE from public, anon, authenticated; GRANT service_role, 20270123100100), so no database trigger sees the caller: this app check is the first gate and the RPC re-judges the explicit
      // actor inside its own transaction (own record, closed period, and since #3250 the actor's authority: active, supervisor / coverage, Manhour edit right). Fails closed on an unreadable lookup.
      if (!a.isAdmin) {
        // R2-B1: judged and written in the canonical spelling (Postgres reads a braced / hyphenless uuid as the same employee, which the own set would not match): any other spelling is refused.
        if (!guardId) return GUARD_ID_INVALID
        const own = await ownDtrGuardIds(a.userId, false)
        if ('error' in own) return own.error
        if (own.ids.has(guardId!)) return OWN_DMC_RESOLVE_REFUSED
      }
      // Resolving can rewrite the DAR (use_soundoff), so an admin needs the same classification-axis
      // edit right the admin DAR amend actions require: requireSectionEdit('manhour') (the section the
      // DAR page lives under). It passes every non-admin, who keep the coverage gate above.
      if (a.isAdmin) {
        const edit = await requireSectionEdit('manhour')
        if (!edit.ok) return edit.error
      }
      return null
    }
    const denied = await refuseFor(access)
    if (denied) return { error: denied }
    const limit = await gate('dmc_conflict_resolve', `user:${access.userId}`, {
      userId: access.userId, resourceType: 'dtr_conflict_resolutions', resourceId: `${input.guardId}:${input.workDate}`,
    })
    if (!limit.allowed) return { error: rateLimitError(limit, 'dmc_conflict_resolve').message }
    // The payroll period is judged again INSIDE resolve_dtr_conflict (under the pay-membership lock a period close takes exclusively, for a non-admin actor),
    // so a close that commits after this read cannot be written over. This earlier read keeps the plain refusal text and the try-again answer for an unreadable lock,
    // and it runs again before EVERY attempt (a period can close while a deadlocked resolve waits to be repeated), so it sits inside the retried call.
    const periodRefusal = async (isAdmin: boolean): Promise<string | null> => {
      if (isAdmin) return null
      const supabase = await createClient()
      // Fail closed: an unreadable lock is "try again", not "open".
      const lock = await periodLockState(supabase, input.detachmentId, input.workDate)
      if (lock === 'closed') return 'Payroll period is closed for this date.'
      return periodLockMessage(lock)
    }

    const args = {
      p_guard_id: guardId ?? input.guardId, p_work_date: input.workDate, p_detachment_id: input.detachmentId,
      p_dar_entry_id: input.darEntryId, p_choice: input.choice, p_actor: access.userId,
      p_expected: input.token, p_note: note,
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    // A resolve can deadlock against an ordinary DAR save of another guard at the
    // same site/date (the flag trigger re-flags every cell there). Postgres rolled
    // the whole call back, so repeating it is safe (Decision 16); withDeadlockRetry does 3 tries in all.
    let refusal: string | null = null
    let tries = 0
    const { data, error } = await withDeadlockRetry(async () => {
      // A repeat is a new write: it re-runs the whole first-attempt gate from fresh reads and takes isAdmin from that result, so an admin demoted
      // or stripped of the Manhour edit right while the first attempt waited is judged as the person they now are.
      let isAdmin = access.isAdmin
      if (tries++ > 0) {
        let fresh
        try { fresh = await requireSupervisorOrAdmin() } catch { fresh = null }
        refusal = fresh ? await refuseFor(fresh) : 'Not authorised.'
        if (refusal) return { data: null, error: { code: 'EW_PERIOD_CLOSED', message: null } }
        isAdmin = fresh!.isAdmin
      }
      refusal = await periodRefusal(isAdmin)
      // A non-deadlock code, so the retry loop stops here and nothing is written.
      if (refusal) return { data: null, error: { code: 'EW_PERIOD_CLOSED', message: null } }
      return await admin.rpc('resolve_dtr_conflict', args)
    }, { label: 'dmc-resolve-conflict', deadlockOnly: true })
    if (refusal) return { error: refusal }
    if (error) {
      if (error.code === '40P01') return { error: 'Someone saved this site at the same moment — try again.' }
      // #3302 R2-B5: an account linked to the actor after the lookup above; the RPC checks the actor against the locked employee row.
      if (isOwnDarRefusedError(error)) return { error: OWN_DMC_RESOLVE_REFUSED }
      // #3250: the RPC judged the actor's authority over this site and date itself (a role, classification or coverage change after the checks above). The hint says which rule; no audit, not stale.
      if (error.code === '42501' && error.message === 'dtr_resolve_not_authorised') {
        if (error.hint === 'manhour') return { error: MANHOUR_READ_ONLY }
        if (error.hint === 'inactive') return { error: INACTIVE_ACCOUNT_ERROR }
        return { error: NOT_AUTHORISED_FOR_DAY }
      }
      if (error.code === 'EWT01') return { error: 'This cell changed while you were looking — reloaded.', stale: true }
      if (error.code === '42501' && /belongs to another site/i.test(String(error.message ?? ''))) {
        return { error: 'This DAR entry is at a different site — reload the page.', stale: true }
      }
      if (error.code === 'P0001') return { error: String(error.message ?? '').replace(/^P0001:\s*/, '').trim() || GENERIC }
      console.error('[dmc] resolve_dtr_conflict failed', { code: error.code, message: error.message })
      return { error: GENERIC }
    }
    const meta = {
      guard_id: input.guardId, work_date: input.workDate, detachment_id: input.detachmentId,
      choice: input.choice, note, resolution_id: data?.resolution_id ?? null, dar_entry_id: data?.dar_entry_id ?? null,
    }
    await logAuditEvent({
      action: AUDIT_ACTIONS.dmc.conflict_resolved, actor: { id: access.userId },
      resourceType: 'dtr_conflict_resolutions', resourceId: data?.resolution_id ?? undefined, metadata: meta,
    })
    if (input.choice === 'use_soundoff') {
      await logAuditEvent({
        action: AUDIT_ACTIONS.dar.amend, actor: { id: access.userId },
        resourceType: 'dar_entries', resourceId: input.darEntryId, metadata: { ...meta, via: 'dmc_conflict_use_soundoff' },
      })
    }
    return { ok: true }
  } catch (e: unknown) {
    if ((e as { digest?: string })?.digest?.startsWith('NEXT_REDIRECT')) throw e
    console.error('[dmc] resolveDarConflict crashed', e)
    return { error: GENERIC }
  }
}
