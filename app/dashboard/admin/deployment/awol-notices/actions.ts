'use server'

import { safeExtension } from '@/lib/storage/safe-extension'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, createAdminClientAs } from '@/lib/supabase/admin'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { submitMovement } from '@/lib/movements/submit'
import { todayPHT, phtDateOf } from '@/lib/datetime/pht'
import { classifyFiling, isBulkDismissable, bulkDismissReason, BUCKET_LABEL } from '@/lib/awol/resumed-filing'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { AWOL_CONFIRMED_TITLE, buildAwolConfirmedBody } from '@/lib/awol/confirm-notify-content'
import { generateAndStoreLetter } from '@/lib/awol/letter-generate'
import { requireUser } from '@/lib/auth'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { getAwolSettings } from '@/lib/awol/settings'
import { canConfirmHold, type DmcGatePolicy } from '@/lib/awol/dmc-gate'
import { computeGateForGuard } from '@/lib/awol/sweep'
import { shouldSkipConfirmMovement, validateBackfillDate } from '@/lib/awol/backfill-pure'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { remailDesync } from '@/lib/awol/returned-queue'
import { createIasFromAwolCase } from '@/lib/awol/discipline-link'

type Result = { ok: true } | { ok: false; error: string }

type ConfirmReason = 'plain' | 'sick_leave' | 'emergency_leave'
const CONFIRM_REASONS = new Set<ConfirmReason>(['plain', 'sick_leave', 'emergency_leave'])

const HOLD_BLOCK_MESSAGE: Record<string, string> = {
  dmc_hold: 'On hold — DMC not signed for this period. Get the DMC signed, or switch the DMC gate to warn-only in Settings.',
  needs_attention: "Needs attention — the site isn't linked to a payroll batch. Fix the detachment record first.",
  no_attendance: 'No attendance record — investigate before confirming.',
}

type ConfirmCaseRow = {
  id: string
  employee_id: string
  detachment_id: string | null
  hold_state: string
  confirmed_at: string | null
  closed_at: string | null
  last_duty_date: string | null
  employees?: { full_name?: string | null; guard_code?: string | null; status?: string | null } | null
  detachments?: { name?: string | null } | null
}

/** Shared confirm body — movement-first, then stamp, then fire-and-forget
 *  notify + audit. Used by confirmAwolCase and bulkConfirmAwolCases so the
 *  two paths can never drift. Caller has already validated the case + policy. */
async function confirmCore(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sbAdmin: any,
  c: ConfirmCaseRow,
  reason: ConfirmReason,
  reasonClause: string | null,
  actorUserId: string | null,
  dmcOverride: { missingPeriods: string[] } | null,
): Promise<Result> {
  // Pipeline-aware skip (PR5): if the guard's status is already at/past
  // awol_confirmed, filing would REGRESS awol_notice_sent → awol_confirmed
  // (statusForMovement returns the type verbatim; the apply path writes
  // unconditionally), desync the sequence mirror, write a stray movement row,
  // and re-fire the "post vacated" notice for a post vacated long ago. The
  // off-ramp trigger is value-change-guarded, so skipping cannot close anything.
  const priorStatus = c.employees?.status ?? null
  const skipMovement = shouldSkipConfirmMovement(priorStatus)

  if (!skipMovement) {
    const fd = new FormData()
    fd.set('guardId', c.employee_id)
    fd.set('movementType', 'awol_confirmed')
    fd.set('detachmentId', c.detachment_id!)
    fd.set('effectiveDate', todayPHT())
    // expectedGuardStatus: the status this case was loaded with. A guard that moved since (the roster import returned him, another
    // admin filed) is a conflict BEFORE the case is stamped; an empty embed is null = fail closed, never "no check".
    const mv = await submitMovement(fd, { audience: 'admin', revalidate: false, expectedGuardStatus: priorStatus })
    if (!mv.ok) return { ok: false, error: mv.error }
  }

  const { error: updateErr } = await sbAdmin.from('awol_cases').update({
    reason,
    reason_clause: reasonClause,
    confirmed_by: actorUserId,
    confirmed_at: new Date().toISOString(),
  }).eq('id', c.id)
  if (updateErr) return { ok: false, error: updateErr.message }

  // #8 — notify the detachment supervisor(s) + SA + deployment/discipline admins
  // that the post is vacated. Fire-and-forget; a notify failure must not fail the
  // committed confirm. Routed via the registry (supervisor:awol_confirmed,
  // route_via_registry=true) so recipients resolve with the service-role client.
  // Skipped along with the movement — the post was vacated long ago.
  if (!skipMovement && c.detachment_id) {
    try {
      await notifySupervisors({
        allFailed: 'queue',
        type: 'awol_confirmed',
        priority: 'high',
        detachmentId: c.detachment_id,
        title: AWOL_CONFIRMED_TITLE,
        body: buildAwolConfirmedBody({
          name: c.employees?.full_name ?? '(unnamed guard)',
          code: c.employees?.guard_code ?? '—',
          detachment: c.detachments?.name ?? null,
        }),
        payload: { guard_id: c.employee_id, case_id: c.id },
      })
    } catch (e) {
      console.error('[awol] supervisor confirm-notice failed', { caseId: c.id, error: e })
    }
  }

  void logAuditEvent({
    action: AUDIT_ACTIONS.awol.confirm,
    resourceType: 'awol_case',
    resourceId: c.id,
    metadata: {
      employee_id: c.employee_id,
      reason,
      ...(skipMovement ? { movement_skipped: true, prior_status: priorStatus } : {}),
      ...(dmcOverride
        ? { dmc_override: true, dmc_policy: 'warn_only', missing_periods: dmcOverride.missingPeriods }
        : {}),
    },
  }).catch(() => {})

  return { ok: true }
}

/** The DMC gate policy for a confirm. A failed settings read is a plain failure, never a silent "strict". */
async function readDmcGatePolicy(): Promise<{ ok: true; policy: DmcGatePolicy } | { ok: false; error: string }> {
  try {
    return { ok: true, policy: (await getAwolSettings()).dmcGatePolicy }
  } catch (e) {
    console.error('[awol] confirm settings read', { error: e })
    return { ok: false, error: 'Couldn\'t read the DMC setting, so nothing was confirmed. Try again.' }
  }
}

export async function confirmAwolCase(input: {
  caseId: string
  reason: ConfirmReason
  reasonClause?: string | null
}): Promise<Result> {
  const gate = await requireAdminSectionEdit('deployment', 'confirm AWOL cases')
  if (!gate.ok) return gate

  const sbAdmin: any = createAdminClient()
  const { data: c } = await sbAdmin
    .from('awol_cases')
    .select('id, employee_id, detachment_id, hold_state, confirmed_at, closed_at, last_duty_date, employees(full_name, guard_code, status), detachments!detachment_id(name)')
    .eq('id', input.caseId)
    .maybeSingle()
  if (!c) return { ok: false, error: 'Case not found' }
  if (c.closed_at) return { ok: false, error: 'Case is already closed' }
  if (c.confirmed_at) return { ok: false, error: 'Already confirmed' }

  // A failed settings read must not turn into "strict": the officer would be told the case is blocked for a reason that is not the rule.
  const policyRead = await readDmcGatePolicy()
  if (!policyRead.ok) return policyRead
  const policy = policyRead.policy
  if (!canConfirmHold(c.hold_state, policy)) {
    return { ok: false, error: HOLD_BLOCK_MESSAGE[c.hold_state] ?? 'On hold — cannot confirm.' }
  }
  if (!c.detachment_id) return { ok: false, error: 'No detachment on record — cannot file movement' }

  // Warn-only override of a dmc_hold case: recompute the gate server-side so
  // the audit row records exactly which period codes were unsigned (spec Part B).
  // Only a REAL override counts: hold_state is refreshed by a once-daily sweep, so
  // a DMC signed since the last run makes the fresh recompute return no missing
  // periods — that's a plain confirm, not an override, and mustn't be audited as one.
  let dmcOverride: { missingPeriods: string[] } | null = null
  if (c.hold_state === 'dmc_hold') {
    const g = await computeGateForGuard(sbAdmin, c.employee_id, c.detachment_id, c.last_duty_date, todayPHT())
    if (g.missingPeriods.length > 0) dmcOverride = { missingPeriods: g.missingPeriods }
  }

  const sb = await createClient()
  const { data: { user } } = await sb.auth.getUser()

  const res = await confirmCore(sbAdmin, c as ConfirmCaseRow, input.reason, input.reasonClause ?? null, user?.id ?? null, dmcOverride)
  if (!res.ok) return res

  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return { ok: true }
}

const BULK_CONFIRM_CAP = 200

const HOLD_SKIP_REASON: Record<string, string> = {
  dmc_hold: 'DMC not signed (strict mode)',
  needs_attention: 'needs attention',
  no_attendance: 'no attendance record',
}

export async function bulkConfirmAwolCases(
  caseIds: string[],
  reason: ConfirmReason,
): Promise<
  | { ok: true; data: { confirmed: number; skipped: { key: string; reason: string }[]; failed: { key: string; error: string }[] } }
  | { ok: false; error: string }
> {
  const g = await requireAdminSectionEdit('deployment', 'confirm AWOL cases')
  if (!g.ok) return { ok: false, error: g.error ?? 'Not authorized.' }

  // Standard rate-limit gate (peer pattern: addresses/actions.ts, #601) —
  // by-choice hardening for a bulk (up to 200) movement action; the file stays
  // on the enforcement-ratchet allowlist.
  const user = await requireUser()
  const limit = await rateGate('default_server_action', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }

  const ids = [...new Set(caseIds)].filter(Boolean)
  if (ids.length === 0) return { ok: false, error: 'Nothing selected.' }
  if (ids.length > BULK_CONFIRM_CAP) return { ok: false, error: `Too many cases selected (max ${BULK_CONFIRM_CAP} per run).` }
  if (!CONFIRM_REASONS.has(reason)) return { ok: false, error: 'Pick a valid reason.' }

  const policyRead = await readDmcGatePolicy()
  if (!policyRead.ok) return policyRead
  const policy = policyRead.policy
  const sbAdmin: any = createAdminClient()

  // Server-side re-validation of every id — never trusts the client selection.
  const rows = await selectInChunks<ConfirmCaseRow>(ids, (chunk) =>
    sbAdmin
      .from('awol_cases')
      .select('id, employee_id, detachment_id, hold_state, confirmed_at, closed_at, last_duty_date, employees(full_name, guard_code, status), detachments!detachment_id(name)')
      .in('id', chunk),
  )
  const byId = new Map(rows.map((r) => [r.id, r]))
  const keyOf = (c: ConfirmCaseRow) => c.employees?.guard_code || c.employees?.full_name || c.id

  const skipped: { key: string; reason: string }[] = []
  const failed: { key: string; error: string }[] = []
  const runnable: ConfirmCaseRow[] = []
  for (const id of ids) {
    const c = byId.get(id)
    if (!c) { skipped.push({ key: id, reason: 'not found' }); continue }
    if (c.closed_at) { skipped.push({ key: keyOf(c), reason: 'already closed' }); continue }
    if (c.confirmed_at) { skipped.push({ key: keyOf(c), reason: 'already confirmed' }); continue }
    if (!canConfirmHold(c.hold_state, policy)) {
      skipped.push({ key: keyOf(c), reason: HOLD_SKIP_REASON[c.hold_state] ?? 'on hold' })
      continue
    }
    if (!c.detachment_id) { skipped.push({ key: keyOf(c), reason: 'no detachment on record' }); continue }
    runnable.push(c)
  }

  const sb = await createClient()
  const { data: { user: authUser } } = await sb.auth.getUser()
  const today = todayPHT()

  let confirmed = 0
  let dmcOverrides = 0
  // Small batches: each confirm files a movement + notifies — 5 at a time keeps
  // PostgREST happy; per-row failure is isolated (counters are safe: single-
  // threaded JS, no interleaving of synchronous statements).
  for (let i = 0; i < runnable.length; i += 5) {
    const batch = runnable.slice(i, i + 5)
    await Promise.all(batch.map(async (c) => {
      try {
        // Only a REAL override counts — see confirmAwolCase: a DMC signed since the
        // last daily sweep leaves hold_state stale but the fresh recompute empty.
        let override: { missingPeriods: string[] } | null = null
        if (c.hold_state === 'dmc_hold') {
          const gr = await computeGateForGuard(sbAdmin, c.employee_id, c.detachment_id, c.last_duty_date, today)
          if (gr.missingPeriods.length > 0) override = { missingPeriods: gr.missingPeriods }
        }
        const res = await confirmCore(sbAdmin, c, reason, null, authUser?.id ?? null, override)
        if (res.ok) { confirmed++; if (override) dmcOverrides++ }
        else failed.push({ key: keyOf(c), error: res.error })
      } catch (e) {
        failed.push({ key: keyOf(c), error: e instanceof Error ? e.message : 'Unexpected error' })
      }
    }))
  }

  // One bulk-summary audit row on top of the per-case rows confirmCore wrote.
  void logAuditEvent({
    action: AUDIT_ACTIONS.awol.confirm,
    metadata: {
      bulk: true,
      requested: ids.length,
      confirmed,
      skipped: skipped.length,
      failed: failed.length,
      dmc_overrides: dmcOverrides,
      reason,
    },
  }).catch(() => {})

  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return { ok: true, data: { confirmed, skipped, failed } }
}

const BULK_DISMISS_CAP = 200

/**
 * Bulk-dismiss stale candidates whose DTR shows they resumed filing.
 *
 * The Review queue accumulates candidates the detection sweep opened and
 * nothing ever closed: `awol_auto_offramp` only fires on an `employees.status`
 * CHANGE, so a guard who simply started filing attendance again — no movement,
 * no status flip — sits on the queue forever. 39 of 193 open candidates were in
 * that state on 2026-08-27, several filing DTR the same day an 80-day-old case
 * was still listed. They are noise, and they hide the real exposure.
 *
 * 🚨 **The client's idea of "resumed" is never trusted.** Every id is re-read
 * and re-classified here against a fresh `awol_last_present_dates` result, and
 * anything that is not `resumed` AND recent (`isBulkDismissable`) is SKIPPED,
 * not dismissed. Dismissing a genuinely-absent guard closes a live case and
 * stops a notice that should go out, so the failure has to be one-directional.
 * Per-case reasons quote the evidence (`bulkDismissReason`) so the audit row
 * says WHY, not just that a human clicked a button.
 *
 * Deliberately NOT delegating to `dismissAwolCandidate`: that action takes a
 * free-text reason and re-reads one case at a time. This path needs the
 * per-case evidence string and one batched re-read, so it repeats the same
 * guards (open, unconfirmed) rather than looping a 193-row action.
 */
export async function bulkDismissAwolCandidates(
  caseIds: string[],
): Promise<
  | { ok: true; data: { dismissed: number; skipped: { key: string; reason: string }[]; failed: { key: string; error: string }[] } }
  | { ok: false; error: string }
> {
  const g = await requireAdminSectionEdit('deployment', 'dismiss AWOL candidates')
  if (!g.ok) return { ok: false, error: g.error ?? 'Not authorized.' }

  const user = await requireUser()
  const limit = await rateGate('default_server_action', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }

  const ids = [...new Set(caseIds)].filter(Boolean)
  if (ids.length === 0) return { ok: false, error: 'Nothing selected.' }
  if (ids.length > BULK_DISMISS_CAP) return { ok: false, error: `Too many cases selected (max ${BULK_DISMISS_CAP} per run).` }

  const sbAdmin: any = createAdminClient()
  const rows = await selectInChunks<any>(ids, (chunk) =>
    sbAdmin
      .from('awol_cases')
      .select('id, employee_id, created_at, closed_at, confirmed_at, employees(full_name, guard_code)')
      .in('id', chunk),
  )
  const byId = new Map(rows.map((r: any) => [r.id, r]))
  const keyOf = (c: any) => c.employees?.guard_code || c.employees?.full_name || c.id

  // Fresh attendance read for the whole selection — the page's copy may be
  // minutes old, and a guard who filed since then must not be missed either way.
  const guardIds = [...new Set(rows.map((r: any) => r.employee_id).filter(Boolean))] as string[]
  const lastPresent = new Map<string, string>()
  if (guardIds.length) {
    const { data: lp, error: lpErr } = await sbAdmin.rpc('awol_last_present_dates', { p_guard_ids: guardIds })
    // Fail CLOSED: with no attendance evidence nothing is dismissable, so abort
    // rather than fall through to a state where every row looks never-filed and
    // gets skipped — an "0 dismissed" that silently means "the read broke".
    if (lpErr) return { ok: false, error: 'Could not read attendance records — nothing was dismissed.' }
    for (const r of (lp ?? []) as { guard_id: string; last_present: string | null }[]) {
      if (r.last_present) lastPresent.set(r.guard_id, r.last_present)
    }
  }

  const today = todayPHT()
  const skipped: { key: string; reason: string }[] = []
  const failed: { key: string; error: string }[] = []
  const runnable: { row: any; reason: string }[] = []
  for (const id of ids) {
    const c = byId.get(id)
    if (!c) { skipped.push({ key: id, reason: 'not found' }); continue }
    if (c.closed_at) { skipped.push({ key: keyOf(c), reason: 'already closed' }); continue }
    if (c.confirmed_at) { skipped.push({ key: keyOf(c), reason: 'already confirmed — use Clear on the Active tab' }); continue }
    const sig = classifyFiling({
      detectedOn: phtDateOf(c.created_at),
      lastPresent: lastPresent.get(c.employee_id) ?? null,
      today,
    })
    if (!isBulkDismissable(sig)) {
      skipped.push({
        key: keyOf(c),
        reason: sig.bucket === 'resumed'
          ? `last filed ${sig.lastPresent} — too long ago to auto-dismiss`
          : BUCKET_LABEL[sig.bucket].toLowerCase(),
      })
      continue
    }
    runnable.push({ row: c, reason: bulkDismissReason(sig) })
  }

  let dismissed = 0
  for (let i = 0; i < runnable.length; i += 10) {
    const batch = runnable.slice(i, i + 10)
    await Promise.all(batch.map(async ({ row: c, reason }) => {
      try {
        // `.is('closed_at', null)` is the concurrency guard: if the nightly
        // off-ramp or another admin closed it between the read and here, this
        // matches zero rows and we report it rather than double-closing.
        const { error: updErr, count } = await sbAdmin
          .from('awol_cases')
          .update({ closed_at: new Date().toISOString(), outcome: 'cleared' }, { count: 'exact' })
          .eq('id', c.id)
          .is('closed_at', null)
        if (updErr) { failed.push({ key: keyOf(c), error: updErr.message }); return }
        if (count === 0) { skipped.push({ key: keyOf(c), reason: 'closed by someone else first' }); return }
        dismissed++
        await logAuditEvent({
          action: AUDIT_ACTIONS.awol.dismiss,
          resourceType: 'awol_case',
          resourceId: c.id,
          metadata: { reason, employee_id: c.employee_id, bulk: true, source: 'resumed_filing' },
        })
      } catch (e) {
        failed.push({ key: keyOf(c), error: e instanceof Error ? e.message : 'Unexpected error' })
      }
    }))
  }

  void logAuditEvent({
    action: AUDIT_ACTIONS.awol.dismiss,
    metadata: { bulk: true, source: 'resumed_filing', requested: ids.length, dismissed, skipped: skipped.length, failed: failed.length },
  }).catch(() => {})

  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return { ok: true, data: { dismissed, skipped, failed } }
}

const BULK_RETURNED_CAP = 200

/** Bulk queue-for-remail — per-item delegation to queueNoticeRemail (full
 *  server-side re-validation happens there), 5-at-a-time, one bulk-summary
 *  audit row. Mirrors bulkConfirmAwolCases's shell. */
export async function bulkQueueRemail(noticeIds: string[]): Promise<
  | { ok: true; data: { done: number; skipped: { key: string; reason: string }[]; failed: { key: string; error: string }[] } }
  | { ok: false; error: string }
> {
  const g = await requireAdminSectionEdit('deployment', 'queue AWOL notice re-mails')
  if (!g.ok) return { ok: false, error: g.error ?? 'Not authorized.' }
  const user = await requireUser()
  const limit = await rateGate('default_server_action', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }

  const ids = [...new Set(noticeIds)].filter(Boolean)
  if (ids.length === 0) return { ok: false, error: 'Nothing selected.' }
  if (ids.length > BULK_RETURNED_CAP) return { ok: false, error: `Too many letters selected (max ${BULK_RETURNED_CAP} per run).` }

  const skipped: { key: string; reason: string }[] = []
  const failed: { key: string; error: string }[] = []
  let done = 0
  for (let i = 0; i < ids.length; i += 5) {
    await Promise.all(ids.slice(i, i + 5).map(async (id) => {
      try {
        const res = await queueNoticeRemail(id) // full validation per item
        if (res.ok) done++
        else if (/already queued|closed|Only a returned|not found/i.test(res.error)) skipped.push({ key: id, reason: res.error })
        else failed.push({ key: id, error: res.error })
      } catch (e) {
        failed.push({ key: id, error: e instanceof Error ? e.message : 'Unexpected error' })
      }
    }))
  }
  void logAuditEvent({
    action: AUDIT_ACTIONS.awol.remail_queue, resourceType: 'awol_notice',
    metadata: { bulk: true, requested: ids.length, done, skipped: skipped.length, failed: failed.length },
  }).catch(() => {})
  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return { ok: true, data: { done, skipped, failed } }
}

/** Bulk write-off (acknowledge) of returned letters with a shared note —
 *  same shell as bulkQueueRemail, delegating per-item to
 *  acknowledgeReturnedNotice. */
export async function bulkAcknowledgeReturned(noticeIds: string[], note: string): Promise<
  | { ok: true; data: { done: number; skipped: { key: string; reason: string }[]; failed: { key: string; error: string }[] } }
  | { ok: false; error: string }
> {
  const trimmed = (note ?? '').trim()
  if (trimmed.length < 3) return { ok: false, error: 'A short note is required (why no better address exists).' }

  const g = await requireAdminSectionEdit('deployment', 'write off returned AWOL notices')
  if (!g.ok) return { ok: false, error: g.error ?? 'Not authorized.' }
  const user = await requireUser()
  const limit = await rateGate('default_server_action', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }

  const ids = [...new Set(noticeIds)].filter(Boolean)
  if (ids.length === 0) return { ok: false, error: 'Nothing selected.' }
  if (ids.length > BULK_RETURNED_CAP) return { ok: false, error: `Too many letters selected (max ${BULK_RETURNED_CAP} per run).` }

  const skipped: { key: string; reason: string }[] = []
  const failed: { key: string; error: string }[] = []
  let done = 0
  for (let i = 0; i < ids.length; i += 5) {
    await Promise.all(ids.slice(i, i + 5).map(async (id) => {
      try {
        const res = await acknowledgeReturnedNotice(id, trimmed) // full validation per item
        if (res.ok) done++
        else if (/closed|Only a returned|not found/i.test(res.error)) skipped.push({ key: id, reason: res.error })
        else failed.push({ key: id, error: res.error })
      } catch (e) {
        failed.push({ key: id, error: e instanceof Error ? e.message : 'Unexpected error' })
      }
    }))
  }
  void logAuditEvent({
    action: AUDIT_ACTIONS.awol.returned_acknowledge, resourceType: 'awol_notice',
    metadata: { bulk: true, requested: ids.length, done, skipped: skipped.length, failed: failed.length, note: trimmed },
  }).catch(() => {})
  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return { ok: true, data: { done, skipped, failed } }
}

const VALID_CLEAR_LEAVE = new Set([
  'on_vacation_leave', 'on_sick_leave', 'on_emergency_leave', 'on_maternity_leave',
  'on_paternity_leave', 'on_201_completion_leave', 'on_educational_leave',
])

export async function clearConfirmedCase(input: {
  caseId: string; leaveType: string; startDate: string; endDate: string; reason: string
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('deployment', 'clear confirmed AWOL cases')
  if (!gate.ok) return { ok: false, error: gate.error ?? 'Not authorized.' }
  if (!VALID_CLEAR_LEAVE.has(input.leaveType)) return { ok: false, error: 'Pick a valid leave type.' }
  if (!input.startDate) return { ok: false, error: 'A return/leave date is required.' }
  if (!input.endDate) return { ok: false, error: 'A return/end date is required.' }
  const reason = (input.reason ?? '').trim()
  if (reason.length < 3) return { ok: false, error: 'A reason is required.' }

  const sb: any = createAdminClient()
  const { data: c } = await sb.from('awol_cases')
    .select('id, employee_id, detachment_id, closed_at, confirmed_at, employees(status)')
    .eq('id', input.caseId).maybeSingle()
  if (!c) return { ok: false, error: 'Case not found.' }
  if (c.closed_at) return { ok: false, error: 'Case is already closed.' }
  if (!c.confirmed_at) return { ok: false, error: 'Case is not confirmed — use Dismiss on the Review tab.' }
  if (!c.detachment_id) return { ok: false, error: 'Case has no detachment; resolve that first.' }

  const fd = new FormData()
  fd.set('guardId', c.employee_id)
  fd.set('detachmentId', c.detachment_id)
  fd.set('movementType', input.leaveType)
  fd.set('effectiveDate', input.startDate)
  fd.set('expectedReturn', input.endDate)
  fd.set('notes', `AWOL cleared (valid leave found): ${reason}`)
  // expectedGuardStatus: the status the open-case check above was made against (empty embed = null = fail closed). A conflict returns
  // before the audit event below.
  const res = await submitMovement(fd, { audience: 'admin', revalidate: false, expectedGuardStatus: c.employees?.status ?? null })
  if (!res.ok) return { ok: false, error: res.error ?? 'Could not file the corrective leave movement.' }

  // The off-ramp trigger closes the case (outcome='cleared') on the status change.
  await logAuditEvent({
    action: AUDIT_ACTIONS.awol.clear,
    resourceType: 'awol_case', resourceId: input.caseId,
    metadata: { leave_type: input.leaveType, reason, movement_id: (res as any).id ?? null },
  })
  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return { ok: true }
}

export async function dismissAwolCandidate(
  caseId: string,
  reason: string,
): Promise<{ ok: true; data: { awolUnverified: boolean } } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('deployment', 'dismiss AWOL candidates')
  if (!gate.ok) return { ok: false, error: gate.error ?? 'Not authorized.' }
  const trimmed = (reason ?? '').trim()
  if (trimmed.length < 3) return { ok: false, error: 'A reason is required to dismiss a candidate.' }

  const sb: any = createAdminClient()
  const { data: c, error: readErr } = await sb
    .from('awol_cases')
    .select('id, employee_id, closed_at, confirmed_at, employees(status)')
    .eq('id', caseId).maybeSingle()
  if (readErr || !c) return { ok: false, error: 'Case not found.' }
  if (c.closed_at) return { ok: false, error: 'Case is already closed.' }
  if (c.confirmed_at) return { ok: false, error: 'Case is already confirmed — use Clear (valid leave) on the Active tab.' }

  const { error: updErr } = await sb.from('awol_cases')
    .update({ closed_at: new Date().toISOString(), outcome: 'cleared' })
    .eq('id', caseId).is('closed_at', null)
  if (updErr) return { ok: false, error: 'Could not dismiss the candidate.' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.awol.dismiss,
    resourceType: 'awol_case', resourceId: caseId,
    metadata: { reason: trimmed, employee_id: c.employee_id },
  })
  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return { ok: true, data: { awolUnverified: c.employees?.status === 'awol_unverified' } }
}

const PROOF_MAX_BYTES = 8 * 1024 * 1024
const PROOF_TYPES = /^(image\/(png|jpe?g|webp|heic)|application\/pdf)$/i

export async function uploadNoticeProof(
  fd: FormData,
): Promise<{ ok: true; data: { proofPath: string } } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('deployment', 'upload AWOL notice delivery proof')
  if (!gate.ok) return { ok: false, error: gate.error ?? 'Not authorized.' }
  const noticeId = String(fd.get('noticeId') ?? '')
  const file = fd.get('file') as File | null
  if (!noticeId) return { ok: false, error: 'Missing notice.' }
  if (!file || file.size === 0) return { ok: false, error: 'Choose a file to upload.' }
  if (file.size > PROOF_MAX_BYTES) return { ok: false, error: 'File too large (max 8 MB).' }
  if (!PROOF_TYPES.test(file.type)) return { ok: false, error: 'Upload an image or PDF.' }

  const sb: any = createAdminClient()
  const { data: n } = await sb.from('awol_notices').select('id, case_id').eq('id', noticeId).maybeSingle()
  if (!n) return { ok: false, error: 'Notice not found.' }

  const ext = safeExtension(file, 'bin')
  const ts = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace(/[:.]/g, '-')
  const path = `proof/${n.case_id}/${noticeId}/${ts}.${ext}`
  const { error: upErr } = await sb.storage.from('awol-letters')
    .upload(path, file, { contentType: file.type, upsert: true })
  if (upErr) return { ok: false, error: 'Upload failed.' }

  const sbServer = await createClient()
  const { data: { user } } = await sbServer.auth.getUser()
  const { error: wErr } = await sb.from('awol_notices')
    .update({ proof_path: path, proof_uploaded_by: user?.id ?? null, proof_uploaded_at: new Date().toISOString() })
    .eq('id', noticeId)
  if (wErr) return { ok: false, error: 'Saved the file but could not record it.' }

  await logAuditEvent({ action: AUDIT_ACTIONS.awol.proof_upload, resourceType: 'awol_notice', resourceId: noticeId, metadata: { path } })
  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return { ok: true, data: { proofPath: path } }
}

export async function getNoticeProofUrl(proofPath: string): Promise<string | null> {
  if (!proofPath) return null
  const access = await getAdminAccess()
  // canViewSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access || !access.isAdmin || !canViewSection(access, 'deployment')) return null
  const sb: any = createAdminClient()
  const { data } = await sb.storage.from('awol-letters').createSignedUrl(proofPath, 600)
  return data?.signedUrl ?? null
}

export async function removeNoticeProof(noticeId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('deployment', 'remove AWOL notice delivery proof')
  if (!gate.ok) return { ok: false, error: gate.error ?? 'Not authorized.' }
  const sb: any = createAdminClient()
  const { data: n } = await sb.from('awol_notices').select('id, proof_path').eq('id', noticeId).maybeSingle()
  if (!n) return { ok: false, error: 'Notice not found.' }
  if (n.proof_path) await sb.storage.from('awol-letters').remove([n.proof_path])
  const { error } = await sb.from('awol_notices')
    .update({ proof_path: null, proof_uploaded_by: null, proof_uploaded_at: null }).eq('id', noticeId)
  if (error) return { ok: false, error: 'Could not remove the proof.' }
  await logAuditEvent({ action: AUDIT_ACTIONS.awol.proof_remove, resourceType: 'awol_notice', resourceId: noticeId, metadata: { path: n.proof_path } })
  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return { ok: true }
}

const DELIVERY_STATUSES = new Set(['mailed', 'delivered', 'returned'])

const ORDINALS = ['1st', '2nd', '3rd', '4th'] as const
const ordinal = (seq: number) => ORDINALS[seq - 1] ?? `#${seq}`

/** Notice + case + guard + active (un-mailed) remail row, for the resolution actions. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadNoticeForResolution(sb: any, noticeId: string) {
  const { data: n } = await sb
    .from('awol_notices')
    .select('id, sequence, case_id, delivery_status, returned_resolution, resolution_note, awol_cases(id, employee_id, closed_at, employees(full_name, guard_code))')
    .eq('id', noticeId)
    .maybeSingle()
  if (!n) return { n: null, activeRemail: null }
  const { data: r } = await sb
    .from('awol_notice_remails')
    .select('id, batch_id, requested_at')
    .eq('notice_id', noticeId)
    .is('remailed_at', null)
    .maybeSingle()
  return { n, activeRemail: r ?? null }
}

export async function queueNoticeRemail(noticeId: string): Promise<Result> {
  const gate = await requireAdminSectionEdit('deployment', 'queue an AWOL notice re-mail')
  if (!gate.ok) return gate

  const sb: any = createAdminClient()
  const { n, activeRemail } = await loadNoticeForResolution(sb, noticeId)
  if (!n) return { ok: false, error: 'Notice not found.' }
  if (n.delivery_status !== 'returned') return { ok: false, error: 'Only a returned letter can be queued for re-mail.' }
  if (n.awol_cases?.closed_at) return { ok: false, error: 'Case is closed — re-mails are not chased for closed cases.' }
  if (activeRemail) return { ok: false, error: 'A re-mail is already queued for this letter.' }

  // A desynced notice (already physically re-mailed, notice status just out of
  // sync) must NOT accept a fresh rider — that would re-mail the guard a second
  // time. Point the user to Repair.
  const { data: dRows } = await sb.from('awol_notice_remails').select('id, remailed_at').eq('notice_id', noticeId)
  if (remailDesync(
    { deliveryStatus: n.delivery_status, returnedResolution: n.returned_resolution },
    ((dRows ?? []) as { remailed_at: string | null }[]).map((r) => ({ remailedAt: r.remailed_at })),
  )) {
    return { ok: false, error: 'This letter was already re-mailed — reconcile its status with Repair before queuing another re-mail.' }
  }

  const sbServer = await createClient()
  const { data: { user } } = await sbServer.auth.getUser()

  // Insert first — the partial unique index is the race lock (23505 → friendly).
  const { error: insErr } = await sb.from('awol_notice_remails')
    .insert({ notice_id: noticeId, requested_by: user?.id ?? null })
  if (insErr) {
    if (insErr.code === '23505') return { ok: false, error: 'A re-mail is already queued for this letter.' }
    return { ok: false, error: 'Could not queue the re-mail.' }
  }
  const previousResolution = n.returned_resolution ?? null // 'acknowledged' re-queue keeps its note in audit
  const { error: updErr } = await sb.from('awol_notices')
    .update({ returned_resolution: 'remail_queued', resolved_by: user?.id ?? null, resolved_at: new Date().toISOString() })
    .eq('id', noticeId)
  if (updErr) return { ok: false, error: 'Queued the re-mail but could not update the letter — refresh and retry.' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.awol.remail_queue,
    resourceType: 'awol_notice', resourceId: noticeId,
    metadata: { case_id: n.case_id, sequence: n.sequence, previous_resolution: previousResolution, previous_note: n.resolution_note ?? null },
  })
  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return { ok: true }
}

export async function cancelNoticeRemail(noticeId: string): Promise<Result> {
  const gate = await requireAdminSectionEdit('deployment', 'cancel an AWOL notice re-mail')
  if (!gate.ok) return gate
  const sb: any = createAdminClient()
  const { n, activeRemail } = await loadNoticeForResolution(sb, noticeId)
  if (!n) return { ok: false, error: 'Notice not found.' }
  if (!activeRemail) {
    // A prior cancel — or approveBatch's rider stamping — may have left the
    // notice stuck 'remail_queued' with no active rider. Two distinct states
    // hide behind that shape: a genuine stuck-cancel (never actually re-mailed,
    // safe to wipe) vs a re-mail DESYNC (a completed rider means the letter WAS
    // physically re-mailed — wiping would discard that history and leave the
    // notice lying). Distinguish via remailDesync before deciding how to heal.
    const { data: remailRows } = await sb
      .from('awol_notice_remails')
      .select('id, remailed_at')
      .eq('notice_id', noticeId)
    const rows = ((remailRows ?? []) as { id: string; remailed_at: string | null }[])
    const isDesync = remailDesync(
      { deliveryStatus: n.delivery_status, returnedResolution: n.returned_resolution },
      rows.map((r) => ({ remailedAt: r.remailed_at })),
    )
    if (isDesync) {
      // Reconcile to the re-mailed state — same flip as repairRemailDesync —
      // instead of wiping the record of the completed re-mail.
      const completedRemailId = rows.find((r) => r.remailed_at != null)?.id ?? null
      const sbServer = await createClient()
      const { data: { user } } = await sbServer.auth.getUser()
      const { error: repairErr } = await sb.from('awol_notices').update({
        delivery_status: 'mailed',
        returned_resolution: 'remailed',
        resolved_by: user?.id ?? null,
        resolved_at: new Date().toISOString(),
        returned_at: null,
        returned_reason: null,
      }).eq('id', noticeId)
      if (repairErr) return { ok: false, error: 'Could not reconcile the letter\'s state — refresh and retry.' }
      await logAuditEvent({
        action: AUDIT_ACTIONS.awol.remail_repair,
        resourceType: 'awol_notice', resourceId: noticeId,
        metadata: { case_id: n.case_id, sequence: n.sequence, remail_id: completedRemailId, via: 'cancel_desync' },
      })
      // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
      return { ok: true }
    }
    // Self-heal: a prior cancel may have deleted the sidecar row but failed to
    // reset the notice, leaving it stuck 'remail_queued' with no active rider
    // (invisible to needsFollowUp). Repair it here so cancel is idempotent.
    if (n.returned_resolution === 'remail_queued') {
      const { error: healErr } = await sb.from('awol_notices')
        .update({ returned_resolution: null, resolved_by: null, resolved_at: null })
        .eq('id', noticeId)
      if (healErr) return { ok: false, error: 'Could not reset the letter\'s state — refresh and retry.' }
      await logAuditEvent({
        action: AUDIT_ACTIONS.awol.remail_cancel,
        resourceType: 'awol_notice', resourceId: noticeId,
        metadata: { case_id: n.case_id, sequence: n.sequence, self_heal: true },
      })
      // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
      return { ok: true }
    }
    return { ok: false, error: 'No queued re-mail to cancel.' }
  }

  const { error: delErr } = await sb.from('awol_notice_remails')
    .delete().eq('id', activeRemail.id).is('remailed_at', null)
  if (delErr) return { ok: false, error: 'Could not cancel the re-mail.' }
  const { error: updErr } = await sb.from('awol_notices')
    .update({ returned_resolution: null, resolved_by: null, resolved_at: null })
    .eq('id', noticeId)
  if (updErr) return { ok: false, error: 'Cancelled the re-mail but could not reset the letter\'s state — refresh and retry.' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.awol.remail_cancel,
    resourceType: 'awol_notice', resourceId: noticeId,
    metadata: { case_id: n.case_id, sequence: n.sequence, remail_id: activeRemail.id, was_batched: activeRemail.batch_id != null },
  })
  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return { ok: true }
}

export async function acknowledgeReturnedNotice(noticeId: string, note: string): Promise<Result> {
  const gate = await requireAdminSectionEdit('deployment', 'write off a returned AWOL notice')
  if (!gate.ok) return gate
  const trimmed = (note ?? '').trim()
  if (trimmed.length < 3) return { ok: false, error: 'A short note is required (why no better address exists).' }

  const sb: any = createAdminClient()
  const { n, activeRemail } = await loadNoticeForResolution(sb, noticeId)
  if (!n) return { ok: false, error: 'Notice not found.' }
  if (n.delivery_status !== 'returned') return { ok: false, error: 'Only a returned letter can be written off.' }
  if (n.awol_cases?.closed_at) return { ok: false, error: 'Case is closed — nothing to write off.' }

  // A desynced notice (already physically re-mailed, notice status just out of
  // sync) must NOT be written off — that would falsely record the letter as
  // undeliverable when it's actually back in the mail. Point the user to Repair.
  const { data: dRows } = await sb.from('awol_notice_remails').select('id, remailed_at').eq('notice_id', noticeId)
  if (remailDesync(
    { deliveryStatus: n.delivery_status, returnedResolution: n.returned_resolution },
    ((dRows ?? []) as { remailed_at: string | null }[]).map((r) => ({ remailedAt: r.remailed_at })),
  )) {
    return { ok: false, error: 'This letter was already re-mailed — reconcile its status with Repair before writing it off.' }
  }

  if (activeRemail) {
    const { error: delErr } = await sb.from('awol_notice_remails')
      .delete().eq('id', activeRemail.id).is('remailed_at', null)
    if (delErr) return { ok: false, error: 'Could not cancel the queued re-mail — refresh and retry.' }
  }
  const sbServer = await createClient()
  const { data: { user } } = await sbServer.auth.getUser()
  const { error } = await sb.from('awol_notices')
    .update({ returned_resolution: 'acknowledged', resolution_note: trimmed, resolved_by: user?.id ?? null, resolved_at: new Date().toISOString() })
    .eq('id', noticeId)
  if (error) return { ok: false, error: 'Could not save the write-off.' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.awol.returned_acknowledge,
    resourceType: 'awol_notice', resourceId: noticeId,
    metadata: { case_id: n.case_id, sequence: n.sequence, note: trimmed, cancelled_remail: activeRemail?.id ?? null },
  })
  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return { ok: true }
}

/**
 * Repair a re-mail desync (PR8b): approveBatch's rider stamping loop counts a
 * rider as succeeded once its sidecar `remailed_at` is stamped, even if BOTH
 * retries of the notice flip (delivery_status→'mailed', returned_resolution→
 * 'remailed') fail — the letter is genuinely back in the mail, but the notice
 * still reads returned/remail_queued forever (risking a manual double-mail).
 * `remailDesync` (lib/awol/returned-queue.ts) is the single source of truth for
 * that precise signature; this action re-checks it against live rows before
 * idempotently re-applying the flip, so it can never clobber a legitimate
 * bounced-again (resolution null) or in-progress second-cycle (active row) state.
 */
export async function repairRemailDesync(noticeId: string): Promise<Result> {
  const gate = await requireAdminSectionEdit('deployment', 'repair AWOL re-mail records')
  if (!gate.ok) return gate

  const sb: any = createAdminClient()
  const { data: n } = await sb
    .from('awol_notices')
    .select('id, sequence, case_id, delivery_status, returned_resolution')
    .eq('id', noticeId)
    .maybeSingle()
  if (!n) return { ok: false, error: 'Notice not found.' }

  const { data: remailRows } = await sb
    .from('awol_notice_remails')
    .select('id, remailed_at')
    .eq('notice_id', noticeId)
  const rows = ((remailRows ?? []) as { id: string; remailed_at: string | null }[])
  const isDesync = remailDesync(
    { deliveryStatus: n.delivery_status, returnedResolution: n.returned_resolution },
    rows.map((r) => ({ remailedAt: r.remailed_at })),
  )
  if (!isDesync) return { ok: false, error: 'No re-mail desync to repair for this letter.' }
  const completedRemailId = rows.find((r) => r.remailed_at != null)?.id ?? null

  const sbServer = await createClient()
  const { data: { user } } = await sbServer.auth.getUser()
  const now = new Date().toISOString()

  const { error: updErr } = await sb.from('awol_notices').update({
    delivery_status: 'mailed',
    returned_resolution: 'remailed',
    resolved_by: user?.id ?? null,
    resolved_at: now,
    returned_at: null,
    returned_reason: null,
  }).eq('id', noticeId)
  if (updErr) return { ok: false, error: 'Could not repair the letter\'s state.' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.awol.remail_repair,
    resourceType: 'awol_notice', resourceId: noticeId,
    metadata: { case_id: n.case_id, sequence: n.sequence, remail_id: completedRemailId },
  })
  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return { ok: true }
}

export async function setNoticeDelivery(input: {
  noticeId: string; status: 'mailed' | 'delivered' | 'returned'; returnedReason?: string | null
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('deployment', 'update AWOL notice delivery status')
  if (!gate.ok) return { ok: false, error: gate.error ?? 'Not authorized.' }
  if (!DELIVERY_STATUSES.has(input.status)) return { ok: false, error: 'Invalid delivery status.' }
  const reason = (input.returnedReason ?? '').trim()
  if (input.status === 'returned' && reason.length < 3) return { ok: false, error: 'A reason is required when marking returned.' }

  const sb: any = createAdminClient()
  const { n, activeRemail } = await loadNoticeForResolution(sb, input.noticeId)
  if (!n) return { ok: false, error: 'Notice not found.' }
  // Spec §3a guard: a queued rider must be explicitly cancelled before the
  // letter's delivery state can change (it would otherwise ride a batch for a
  // letter already re-marked delivered/returned).
  if (activeRemail) return { ok: false, error: 'A re-mail is queued for this letter — cancel the queued re-mail first.' }

  const patch: Record<string, unknown> = {
    delivery_status: input.status,
    returned_at: input.status === 'returned' ? todayPHT() : null,
    returned_reason: input.status === 'returned' ? reason : null,
    // Every status write resets the resolution machine (spec §3a): a re-mailed
    // letter that bounces again re-enters the queue; delivered/mailed clears stale state.
    returned_resolution: null, resolution_note: null, resolved_by: null, resolved_at: null,
  }
  const { error } = await sb.from('awol_notices').update(patch).eq('id', input.noticeId)
  if (error) return { ok: false, error: 'Could not update delivery status.' }
  await logAuditEvent({ action: AUDIT_ACTIONS.awol.delivery_update, resourceType: 'awol_notice', resourceId: input.noticeId, metadata: { status: input.status, reason: reason || null } })

  // Bounce notification — registry-routed, fire-and-forget (confirmAwolCase precedent).
  // Fires for closed cases too (informative: 4th-letter bounces arrive post-closure).
  if (input.status === 'returned') {
    try {
      const guard = n.awol_cases?.employees
      await notifyAdmins({
        allFailed: 'queue',
        type: 'awol.letter_returned',
        priority: 'medium',
        resourceType: 'awol_notice',
        resourceId: input.noticeId,
        title: `Letter returned — ${guard?.full_name ?? 'a guard'} (${ordinal(n.sequence)} notice)`,
        body: `${reason}. Fix the address and queue a re-mail, or write it off. Open AWOL Notices → Active → Returned.`,
        payload: { notice_id: input.noticeId, case_id: n.case_id, employee_id: n.awol_cases?.employee_id ?? null, sequence: n.sequence },
      })
    } catch (e) {
      console.error('[awol] letter-returned notify failed', { noticeId: input.noticeId, error: e })
    }
  }

  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return { ok: true }
}

export async function regenerateNoticeFromSnapshot(
  noticeId: string,
): Promise<{ ok: true; data: { url: string | null } } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('deployment', 'regenerate AWOL notice letters')
  if (!gate.ok) return { ok: false, error: gate.error ?? 'Not authorized.' }
  const sb: any = createAdminClient()
  const { data: n } = await sb.from('awol_notices')
    .select('id, case_id, sequence, awol_batch_id, address_snapshot, pdf_path')
    .eq('id', noticeId).maybeSingle()
  if (!n) return { ok: false, error: 'Notice not found.' }
  if (!n.awol_batch_id) return { ok: false, error: 'Notice has no batch.' }

  const res = await generateAndStoreLetter({ noticeId, batchId: n.awol_batch_id, useStoredAddressSnapshot: true })
  if (!res.ok) return { ok: false, error: res.error ?? 'Could not regenerate the letter.' }

  // Sign the newly stored PDF for immediate preview
  const { data: signed } = await sb.storage.from('awol-letters').createSignedUrl(res.pdfPath, 600)
  const url: string | null = signed?.signedUrl ?? null

  await logAuditEvent({ action: AUDIT_ACTIONS.awol.regenerate, resourceType: 'awol_notice', resourceId: noticeId, metadata: { sequence: n.sequence } })
  return { ok: true, data: { url } }
}

export async function updateGuardMailingAddress(input: {
  employeeId: string
  address_street?: string | null
  address_barangay?: string | null
  address_city?: string | null
  address_postal_code?: string | null
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('deployment', 'edit guard mailing addresses')
  if (!gate.ok) return { ok: false, error: gate.error ?? 'Not authorized.' }
  if (!input.employeeId) return { ok: false, error: 'Missing guard.' }
  const patch: Record<string, string | null> = {}
  for (const f of ['address_street', 'address_barangay', 'address_city', 'address_postal_code'] as const) {
    if (f in input) patch[f] = (input[f] ?? '').toString().trim() || null
  }
  if (Object.keys(patch).length === 0) return { ok: false, error: 'Nothing to update.' }
  // Written as the signed-in editor (x-ew-actor) so the employee edit history names them (#2746).
  const sb: any = createAdminClientAs(gate.access.userId)
  const { error } = await sb.from('employees').update(patch).eq('id', input.employeeId)
  if (error) return { ok: false, error: 'Could not update the address.' }
  await logAuditEvent({ action: AUDIT_ACTIONS.awol.address_edit, resourceType: 'employee', resourceId: input.employeeId, metadata: patch })
  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return { ok: true }
}

export async function updateCaseLastDutyDate(input: {
  caseId: string
  lastDutyDate: string
}): Promise<Result> {
  const gate = await requireAdminSectionEdit('deployment', 'edit AWOL case last-duty dates')
  if (!gate.ok) return gate

  if (!input.lastDutyDate) return { ok: false, error: 'A date is required.' }
  const today = todayPHT()
  const v = validateBackfillDate(input.lastDutyDate, today)
  if (!v.ok) return { ok: false, error: v.error }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sbAdmin: any = createAdminClient()
  const { data: c } = await sbAdmin
    .from('awol_cases')
    .select('id, employee_id, detachment_id, last_duty_date, confirmed_at, closed_at')
    .eq('id', input.caseId)
    .maybeSingle()
  if (!c) return { ok: false, error: 'Case not found.' }
  if (c.closed_at) return { ok: false, error: 'Case is already closed.' }
  if (c.confirmed_at) return { ok: false, error: 'Case is already confirmed.' }

  // Immediately recompute the hold state — the whole point is unblocking
  // confirm NOW, not after the nightly sweep.
  const g = await computeGateForGuard(sbAdmin, c.employee_id, c.detachment_id ?? null, input.lastDutyDate, today)
  const { error: updErr } = await sbAdmin.from('awol_cases').update({
    last_duty_date: input.lastDutyDate,
    hold_state: g.state,
    period_code: g.periodCode,
    dmc_document_id: g.dmcDocumentId,
  }).eq('id', c.id)
  if (updErr) return { ok: false, error: 'Could not save the date.' }

  // Mirrors awol.address.edit: metadata carries from/to values.
  await logAuditEvent({
    action: AUDIT_ACTIONS.awol.last_duty_edit,
    resourceType: 'awol_case',
    resourceId: c.id,
    metadata: { employee_id: c.employee_id, from: c.last_duty_date, to: input.lastDutyDate, hold_state: g.state },
  })
  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return { ok: true }
}

/**
 * PR11 — manually file a discipline (IAS) case from an AWOL case. Available on
 * Active (any confirmed open case) and Resolved (closed-permanent, catch-up).
 * Server re-validates eligibility; dedup is structural (partial unique index),
 * so a double-click or auto/manual race safely adopts the existing record.
 */
export async function fileDisciplineCase(caseId: string): Promise<
  | { ok: true; iasId: string; blotterCaseNo: string; alreadyExisted: boolean }
  | { ok: false; error: string }
> {
  const g = await requireAdminSectionEdit('deployment', 'file discipline cases from AWOL')
  if (!g.ok) return { ok: false, error: g.error ?? 'Not authorized.' }

  // Standard rate-limit gate (peer pattern: bulkConfirmAwolCases above, #601).
  const user = await requireUser()
  const limit = await rateGate('default_server_action', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }

  if (!caseId) return { ok: false, error: 'No case selected.' }
  const res = await createIasFromAwolCase(caseId, user.id, { auto: false })
  if (!res.ok) return res

  // No revalidatePath: every caller router.refresh()es (or location.reload()s) on success (one render per click).
  return res
}
