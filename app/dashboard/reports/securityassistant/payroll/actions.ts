'use server'

import { revalidatePath } from 'next/cache'
import * as Sentry from '@sentry/nextjs'
import { createClient } from '@/lib/supabase/server'
import { loadSaPayrollLedgerStrict, LedgerUnavailableError, type StrictSaPayrollLedger } from '@/lib/sa-payroll/ledger-loader'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import {
  LEDGER_UNAVAILABLE_ERROR, SUBMIT_GENERIC_ERROR, SUBMIT_OUTCOME_ERRORS, REFUSAL_AUDIT_MAX_DUTIES,
  openDutyRefusalMessage, onDutyNowRefusalMessage, submitOpensOn, submitTooEarlyMessage, type SubmitResult, type RefusedOpenDuty, type RefusedOnDutyNow,
} from '@/lib/sa-payroll/submit-outcome'
import { minsToHoursDecimal } from '@/lib/sa-payroll/format'
import { COVERUP_PAY_STATUSES, type CoverupPayStatus } from '@/lib/sa-payroll/coverup-reviews'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { authorizeDmcSubmit, DMC_AUTHORITY_UNCONFIRMED, type DmcRefusalReason } from '@/lib/sa-payroll/dmc-write-authority'
import { findEmployeeIdForUserRead } from '@/lib/auth'
import { dmcLockedMessage } from '@/lib/sa-payroll/dmc-lock'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { OWN_DMC_ERROR, isOwnDmc, casOnReadState } from '@/lib/sa-payroll/review-authority'
import { loadOwnEmployeeIds, OWN_LOOKUP_ERROR } from '@/lib/sa-payroll/own-employees'
import { loadWindowDmc } from '@/lib/sa-payroll/window-dmc'
import { splitOnDutyNow } from '@/lib/sa-payroll/on-duty-now'
import { todayPHT } from '@/lib/datetime/pht'

const PATH = '/dashboard/reports/securityassistant/payroll'
const ADMIN_PATH = '/dashboard/reports/admin/sa-payroll'

// The DB backstop (20261107110000) refused an early submit the app gate above it had let through. That should almost never happen: it means
// a gate bug, or the accepted case of an admin linked to a second SA row (the app judges the DMC's SA, the DB the caller's). A Sentry MESSAGE
// (an Issue, not a Sentry Logs line) so the team hears about it. Constant text and fingerprint; only allowlisted ids / dates / the enum flag
// go in `extra` (hard rule h14): no names, no free text, never an error message. Best effort: an alert failure must never change the outcome.
// No flush: server code here never flushes (lib/ai-grammar/record-filing.ts captures the same way); @sentry/nextjs delivers on its own.
const TOO_EARLY_BACKSTOP_MESSAGE = '[sa-payroll] submit: database refused too_early after the app gate passed'
function alertTooEarlyBackstop(ids: { dmcId: string; payrollPeriodId: string; periodEnd: string; onBehalf: boolean }): void {
  try {
    Sentry.captureMessage(TOO_EARLY_BACKSTOP_MESSAGE, {
      level: 'warning',
      fingerprint: ['sa-payroll-submit-too-early-backstop'],
      tags: { area: 'sa_payroll_submit' },
      extra: ids,
    })
  } catch { /* observability must never fail the submit */ }
}

// The tracked submit RPC (20261225100000) was missing from the schema cache, or answered 'submitted' with no submitted_at to compare against.
// Either way this Submit skips the verify / restamp. Constant text and fingerprint, allowlisted ids / enums only (h14). Best effort.
const TRACKED_SUBMIT_UNAVAILABLE_MESSAGE = '[sa-payroll] submit: tracked submit unavailable, verify and restamp skipped'
function alertTrackedSubmitUnavailable(ids: { dmcId: string; code: string }): void {
  try {
    console.warn('[sa-payroll] submit: tracked submit unavailable, verify and restamp skipped', { id: ids.dmcId, code: ids.code })
    Sentry.captureMessage(TRACKED_SUBMIT_UNAVAILABLE_MESSAGE, {
      level: 'warning',
      fingerprint: ['sa-payroll-submit-tracked-unavailable'],
      tags: { area: 'sa_payroll_submit' },
      extra: ids,
    })
  } catch { /* observability must never fail the submit */ }
}

// A verify or restamp outcome that is not a clean repair (lost race, RPC error, unreadable verify): logged and sent to Sentry, never an error for the SA.
const RESTAMP_ALERT_MESSAGE = '[sa-payroll] submit: post-submit verify or restamp did not complete'
function alertRestampIncomplete(ids: { dmcId: string; stage: string; outcome: string }): void {
  try {
    Sentry.captureMessage(RESTAMP_ALERT_MESSAGE, {
      level: 'warning',
      fingerprint: ['sa-payroll-submit-restamp-incomplete', ids.stage],
      tags: { area: 'sa_payroll_submit' },
      extra: ids,
    })
  } catch { /* observability must never fail the submit */ }
}

type Buckets = { mcdo: number; operation: number; admin: number }
const hoursOf = (l: StrictSaPayrollLedger): Buckets => {
  const m = l.summary.totals.bucketMins
  return { mcdo: minsToHoursDecimal(m.mcdo), operation: minsToHoursDecimal(m.operation), admin: minsToHoursDecimal(m.admin) }
}
const sameHours = (x: Buckets, y: Buckets) => x.mcdo === y.mcdo && x.operation === y.operation && x.admin === y.admin
const totalHoursOf = (l: StrictSaPayrollLedger) => { const m = l.summary.totals.bucketMins; return minsToHoursDecimal(m.mcdo + m.operation + m.admin) }

/**
 * Task 8 of submitPayrollForApproval: after the submit committed, read the ledger once more and, when it differs from the one the stored totals
 * came from, restamp them (restamp_sa_payroll_submit: compare-and-set on the submission generation + the first fingerprint). Never throws and never
 * changes what the SA is told: every failure leaves the stale totals for approval's re-check to refuse (best-effort guarantee). A verify read that
 * shows an open duty is NOT restamped either (owner 2026-11-20): the stale fingerprint stays, so approval refuses until an admin sends the payroll
 * back (the SA cannot close a duty that started in a settled period), and the alert below is raised. No automatic send-back.
 */
async function verifyAndRestamp(a: {
  admin: ReturnType<typeof createAdminClient>
  dmcId: string; saId: string; payrollPeriodId: string; periodStart: string; periodEnd: string
  submittedAt: string
  first: StrictSaPayrollLedger
}): Promise<void> {
  const { admin, dmcId, submittedAt, first } = a
  let verify: StrictSaPayrollLedger
  try {
    verify = await loadSaPayrollLedgerStrict(admin, { saId: a.saId, periodStart: a.periodStart, periodEnd: a.periodEnd })
  } catch (e) {
    console.error('[sa-payroll] submit: post-submit verify read failed', e)
    alertRestampIncomplete({ dmcId, stage: 'verify_read', outcome: 'failed' })
    return
  }
  const from = hoursOf(first)
  const to = hoursOf(verify)
  if (verify.fingerprint === first.fingerprint && sameHours(from, to)) return
  if (verify.summary.openDuties.length > 0) {
    console.warn('[sa-payroll] submit: open duty at verify read, restamp skipped', { id: dmcId })
    alertRestampIncomplete({ dmcId, stage: 'verify_open_duty', outcome: 'open_duty' })
    return
  }

  const restampAudit = () => logAuditEvent({
    action: AUDIT_ACTIONS.sa_payroll.submit_restamped,
    resourceType: 'sa_payroll_dmcs',
    resourceId: dmcId,
    metadata: {
      saId: a.saId,
      payrollPeriodId: a.payrollPeriodId,
      periodStart: a.periodStart,
      periodEnd: a.periodEnd,
      submittedAt,
      // Approval compares per bucket, so a shift between buckets with an equal total must be visible.
      from, to,
      fromTotalHours: totalHoursOf(first), toTotalHours: totalHoursOf(verify),
      fromFingerprint: first.fingerprint, toFingerprint: verify.fingerprint,
      fingerprintVersion: verify.fingerprintVersion,
    },
  })

  let restampError: unknown = null
  let result: unknown = null
  try {
    const r = await (admin as any).rpc('restamp_sa_payroll_submit', {
      p_dmc_id: dmcId,
      p_expected_submitted_at: submittedAt,
      p_expected_fingerprint: first.fingerprint,
      p_mcdo_hours: to.mcdo,
      p_operation_hours: to.operation,
      p_admin_hours: to.admin,
      p_fingerprint: verify.fingerprint,
      p_fingerprint_version: verify.fingerprintVersion,
    })
    restampError = r.error
    result = r.data
  } catch (e) {
    restampError = e
  }

  if (!restampError) {
    if (result === 'restamped') {
      await restampAudit()
      return
    }
    // not_pending (sent back / approved / withdrawn), superseded (a later submission) or changed: someone else's state wins.
    console.warn('[sa-payroll] submit: restamp not applied', { id: dmcId, status: typeof result === 'string' ? result : 'unknown' })
    alertRestampIncomplete({ dmcId, stage: 'restamp', outcome: typeof result === 'string' ? result : 'unknown' })
    return
  }

  // RPC error or a lost response: the restamp may still have committed. ONE read-back; audit only what the DB provably holds.
  console.error('[sa-payroll] submit: restamp RPC failed', restampError)
  try {
    const { data: row, error: readBackError } = await (admin as any)
      .from('sa_payroll_dmcs').select('submitted_at, source_fingerprint').eq('id', dmcId).maybeSingle()
    if (!readBackError && row && row.submitted_at != null && row.source_fingerprint === verify.fingerprint
        && new Date(row.submitted_at).getTime() === new Date(submittedAt).getTime()) {
      await restampAudit()
      return
    }
  } catch (e) {
    console.error('[sa-payroll] submit: restamp read-back failed', e)
  }
  alertRestampIncomplete({ dmcId, stage: 'restamp', outcome: 'unknown' })
}

/**
 * Create the (sa, period window) DMC row if it doesn't exist yet, and return its id.
 * "Exists" is judged by WINDOW (SA + start + end), so a row already started under
 * the twin payroll_periods id is returned instead of creating a second DMC.
 *
 * WHY THIS EXISTS: the payroll page used to INSERT this row as a side effect of
 * merely RENDERING — opening a period created a `pending` DMC with 0.00 totals.
 * That is where the admin approval queue's 74-of-75 draft pile came from: rows
 * that recorded "someone looked at this period", not work. Creation is now
 * deferred to the first actual WRITE (an override, or Submit), so a period an SA
 * only glanced at leaves no trace.
 *
 * Idempotent: a concurrent create (two tabs, or a double-click) hits the
 * `(sa_id, payroll_period_id)` unique constraint and is resolved by re-reading
 * rather than surfacing a 23505 to the user. (Two tabs on DIFFERENT twin ids do not
 * collide on that constraint; submit_sa_payroll_dmc refuses the second twin.)
 *
 * authz-ok: role-checked — an SA (or anyone carrying the supervisor role, which
 * every SA account does) may only ensure their OWN row (the explicit ownership
 * check below); only an admin with reports-admin edit may ensure another SA's.
 * RLS (`sa_dmc: insert own or admin`, 20261002090000) admits own (primary or
 * linked login) or any admin; this check is stricter for admins (reports-admin
 * edit required) and stays the authority.
 */
export async function ensureSaPayrollDmc(input: {
  saId: string
  payrollPeriodId: string
}): Promise<{ id?: string; error?: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  // Same resolver as saveCellOverride / submit (authorizeDmcSubmit): a plain
  // .or(aliasMatchOr) match and findEmployeeIdForUser disagree on an AMBIGUOUS
  // alias (same login linked on two employee rows), which let ensure succeed and
  // then refused the first write. findEmployeeIdForUser is alias-aware (user_id OR
  // linked_user_ids), so a linked login still reaches its own DMC.
  // A failed read is "could not confirm" (retry), never "not your DMC" and never an admin-gate fall-through (#2096).
  const ownLink = await findEmployeeIdForUserRead(supabase, user.id)
  if (ownLink.readFailed) return { error: DMC_AUTHORITY_UNCONFIRMED }
  const ownId = ownLink.employeeId
  if (!ownId || ownId !== input.saId) {
    // Someone else's record: admins only. The supervisor role is NOT an
    // elevation — every SA account carries it.
    const gate = await requireAdminSectionEdit('reports-admin', 'start a DMC for another SA.')
    if (!gate.ok) return { error: 'You can only start your own DMC.' }
  }

  const { data: period, error: perErr } = await (supabase as any)
    .from('payroll_periods').select('start_date, end_date').eq('id', input.payrollPeriodId).maybeSingle()
  if (perErr || !period) return { error: 'Could not start this DMC — try again.' }
  const win = { saId: input.saId, periodStart: period.start_date, periodEnd: period.end_date }

  // By WINDOW, not period id: a row started under the twin period id is THE DMC.
  const existing = await loadWindowDmc(supabase, win)
  if (!existing.ok) return { error: 'Could not start this DMC — try again.' }
  if (existing.dmc) return { id: existing.dmc.id }

  const { data: ins } = await (supabase as any)
    .from('sa_payroll_dmcs')
    .insert({ sa_id: input.saId, payroll_period_id: input.payrollPeriodId })
    .select('id')
    .single()
  if (ins?.id) return { id: ins.id }

  // A racing create won the unique constraint — read its row instead of failing.
  const raced = await loadWindowDmc(supabase, win)
  if (raced.ok && raced.dmc) return { id: raced.dmc.id }
  return { error: 'Could not start this DMC — try again.' }
}

// A cell edit's wording for each authorizeDmcSubmit refusal (the authority's own text says "submit"). Keyed by reason, so
// no error text is compared. A function, not a module-level table, so the constant is read at call time.
const cellEditRefusal = (reason: DmcRefusalReason): string => ({
  unconfirmed: DMC_AUTHORITY_UNCONFIRMED, // a failed read: "try again", not a verdict on the account
  not_authorised: 'Not authorised to edit SA payroll.',
  no_sa_record: 'No Security Assistant record is linked to your account.',
  not_own: 'You can only edit your own payroll.',
} satisfies Record<DmcRefusalReason, string>)[reason]

// authz-ok: role-checked — authorizeDmcSubmit (lib/sa-payroll/dmc-write-authority.ts) requires the caller to own the DMC's SA record (user_id OR linked_user_ids) or to be an admin passing requireAdminSectionEdit('reports-admin'), and isDmcLocked refuses a submitted or approved DMC, BEFORE any override row is deleted or inserted. The supervisor role is NOT an elevation (every SA account carries it). RLS (20261002090000) enforces the same own-or-admin + lock rule on every row the replace RPC (20261002090200, SECURITY INVOKER) writes; this check stays the stricter authority (admins need reports-admin edit).
export async function saveCellOverride(input: {
  payrollDmcId: string
  cellDate: string         // yyyy-mm-dd
  cellHourStart: string    // HH:00 — inclusive start hour
  cellHourEnd?: string     // HH:00 — exclusive end hour (defaults to start + 1)
  originalValue: string | null
  overrideValue: string
  reason: string
}): Promise<{ error?: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  const reason = input.reason.trim()
  const overrideValue = input.overrideValue.trim()
  if (!overrideValue) return { error: 'New label is required.' }
  if (!reason) return { error: 'Reason is required.' }

  const startH = parseInt(input.cellHourStart.slice(0, 2), 10)
  const endH = input.cellHourEnd
    ? parseInt(input.cellHourEnd.slice(0, 2), 10)
    : startH + 1
  if (!Number.isFinite(startH) || !Number.isFinite(endH)) return { error: 'Invalid time range.' }
  if (endH <= startH) return { error: 'End time must be after start time.' }
  if (endH - startH > 24) return { error: 'Range too large.' }
  if (startH < 0 || endH > 24) return { error: 'Invalid time range.' }

  // Ownership BEFORE any write: same check submitPayrollForApproval uses. Fail
  // closed — an unreadable or missing DMC is refused, never written to.
  const { data: dmc, error: dmcErr } = await (supabase as any)
    .from('sa_payroll_dmcs')
    .select('sa_id, submitted_at, review_status')
    .eq('id', input.payrollDmcId)
    .maybeSingle()
  if (dmcErr) return { error: 'Could not load this DMC — try again.' }
  if (!dmc) return { error: 'DMC not found.' }
  const authority = await authorizeDmcSubmit(supabase, user.id, dmc.sa_id)
  // A failed read is unknown, not a refusal: say "try again" rather than blame the account.
  if (!authority.ok) return { error: cellEditRefusal(authority.reason) }
  // Server-side edit lock — the SAME rule the page uses to grey the grid. Applies
  // to admins too (a submitted DMC is changed by sending it back, not by editing).
  const lockedMsg = dmcLockedMessage(dmc)
  if (lockedMsg) return { error: lockedMsg }

  // One row per hour in the range, so the grid renders the override as a merged
  // block (cellPlan auto-collapses runs of identical content). Clearing the old
  // rows in the range and inserting the new ones is ONE database call
  // (20261002090200, SECURITY INVOKER — the caller's RLS still judges every
  // row): a failure leaves the old label in place, never an empty or doubled
  // cell. The UNIQUE cell key (20261002090100) turns a same-cell race into 23505.
  const { error } = await (supabase as any).rpc('sa_payroll_replace_cell_overrides', {
    p_payroll_dmc_id: input.payrollDmcId,
    p_cell_date:      input.cellDate,
    p_start_hour:     startH,
    p_end_hour:       endH,
    p_original_value: input.originalValue,
    p_override_value: overrideValue,
    p_reason:         reason,
  })
  if (error?.code === '23505') {
    return { error: 'These hours were just changed in another tab — reload to see the latest, then try again.' }
  }
  if (error) return { error: 'Could not save the change — try again.' }
  revalidatePath(PATH)
  return {}
}

// authz-ok: role-checked — authorizeDmcSubmit (lib/sa-payroll/dmc-write-authority.ts) requires the caller to own the DMC's SA record (user_id OR linked_user_ids) or to be an admin passing requireAdminSectionEdit('reports-admin'), BEFORE the service-role ledger read and the service-role-only submit_sa_payroll_dmc RPC (20261003100000). Since 20260930170000 no signed-in session can change a DMC.
export async function submitPayrollForApproval(input: {
  payrollDmcId: string
}): Promise<SubmitResult> {
  // 1. Auth
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  // 2. Rate limit BEFORE any ledger work (each attempt is ~9 strict reads).
  const rl = await rateGate('sa_payroll_submit', `user:${user.id}`, { userId: user.id, resourceType: 'sa_payroll_dmcs', resourceId: input.payrollDmcId })
  if (!rl.allowed) return { error: rateLimitError(rl, 'sa_payroll_submit').message }

  // 3. Ownership (PR S) — nothing is read past RLS before it passes.
  const { data: dmc, error: readErr } = await (supabase as any)
    .from('sa_payroll_dmcs')
    .select('id, sa_id, payroll_period_id, submitted_at, payroll_periods(start_date, end_date)')
    .eq('id', input.payrollDmcId)
    .maybeSingle()
  if (readErr) return { error: 'Could not load this DMC — try again.' }
  if (!dmc) return { error: SUBMIT_OUTCOME_ERRORS.not_found }
  const authority = await authorizeDmcSubmit(supabase, user.id, dmc.sa_id)
  if (!authority.ok) return { error: authority.error }
  if (dmc.submitted_at) return { error: SUBMIT_OUTCOME_ERRORS.already_submitted }
  const periodStart: string | undefined = dmc.payroll_periods?.start_date
  const periodEnd: string | undefined = dmc.payroll_periods?.end_date
  if (!periodStart || !periodEnd) return { error: SUBMIT_OUTCOME_ERRORS.no_period }
  // Not before the period's last day (PHT) for the SA themself: a submitted period is settled, so the DB guards would then refuse every
  // sound-off and inspection dated in it. An admin on someone else's behalf is never gated. Plain refusal: no audit row (the queue pill
  // reads submit_refused rows as open duties) and no ledger work.
  if (submitOpensOn({ periodEnd, today: todayPHT(), onBehalf: authority.elevated })) return { error: submitTooEarlyMessage(periodEnd) }
  if (!hasAdminClient()) return { error: 'Submitting is unavailable right now — try again later.' }
  const admin = createAdminClient()

  // 4. Strict ledger + fingerprint, service role (a linked login is judged on
  //    every row of its SA record). Any unreadable source = unknown → nothing written.
  //    Only a LedgerUnavailableError means "couldn't check"; anything else is an
  //    unexpected failure and gets the generic retry message.
  let ledger: StrictSaPayrollLedger
  try {
    ledger = await loadSaPayrollLedgerStrict(admin, { saId: dmc.sa_id, periodStart, periodEnd })
  } catch (e) {
    if (e instanceof LedgerUnavailableError) {
      console.error('[sa-payroll] submit: strict ledger unavailable', e)
      return { error: LEDGER_UNAVAILABLE_ERROR }
    }
    console.error('[sa-payroll] submit: unexpected error loading the ledger', e)
    return { error: SUBMIT_GENERIC_ERROR }
  }

  // 5. Open duties → refuse, audit (the queue pill reads this), and hand the SA
  //    the exact list (the page renders from THIS return value). A Start the SA is
  //    still on shift for (< 24h, can still pair) is refused too — its hours would be
  //    lost — but worded as "on duty now" and kept out of the incomplete-duty count.
  //    The fingerprint above hashes the RAW engine output; the split is read-only.
  const split = splitOnDutyNow(ledger.summary, new Date().toISOString())
  const open: RefusedOpenDuty[] = split.openDuties.map((o) => ({
    id: o.id ?? null, kind: o.kind, at: o.at, workDate: o.workDate,
  }))
  const onDuty: RefusedOnDutyNow | null = split.onDutyNow
    ? { id: split.onDutyNow.id ?? null, at: split.onDutyNow.at, workDate: split.onDutyNow.workDate }
    : null
  if (open.length > 0 || onDuty) {
    await logAuditEvent({
      action: AUDIT_ACTIONS.sa_payroll.submit_refused,
      resourceType: 'sa_payroll_dmcs',
      resourceId: dmc.id,
      metadata: {
        saId: dmc.sa_id,
        payrollPeriodId: dmc.payroll_period_id,
        periodStart,
        periodEnd,
        // Real incomplete duties only (0 when the SA is merely still on duty) —
        // the queue pill reads this and must not call an on-duty SA's Start "incomplete".
        openDutyCount: open.length,
        openDuties: open.slice(0, REFUSAL_AUDIT_MAX_DUTIES),
        ...(onDuty ? { onDutyNow: { id: onDuty.id, at: onDuty.at } } : {}),
      },
    })
    return {
      error: open.length > 0 ? openDutyRefusalMessage(open.length) : onDutyNowRefusalMessage(onDuty!.at),
      ...(open.length > 0 ? { openDuties: open } : {}),
      ...(onDuty ? { onDutyNow: onDuty } : {}),
    }
  }

  // 6. The ONLY submit write: service-role RPC (per-SA lock, twin refusal,
  //    fingerprint stored). Totals are the server's, never the client's. The tracked wrapper (20261225100000) also returns the
  //    submission-generation token (the DMC's submitted_at) that the post-submit restamp below compares against.
  const b = ledger.summary.totals.bucketMins
  const submitArgs = {
    p_dmc_id: dmc.id,
    p_actor: user.id,
    p_mcdo_hours: minsToHoursDecimal(b.mcdo),
    p_operation_hours: minsToHoursDecimal(b.operation),
    p_admin_hours: minsToHoursDecimal(b.admin),
    p_fingerprint: ledger.fingerprint,
    p_fingerprint_version: ledger.fingerprintVersion,
  }
  const tracked = await (admin as any).rpc('submit_sa_payroll_dmc_tracked', submitArgs)
  let error: { code?: string } | null = tracked.error
  let outcome: string | null | undefined
  // submitted_at stays the VERBATIM string PostgREST returned: through new Date() / toISOString() it would lose microseconds and every restamp would read as superseded.
  let submittedAt: string | null = null
  let tokenExpected = true
  if (error && (error.code === 'PGRST202' || error.code === '42883')) {
    // The function is not in the schema cache (migration not applied yet, or a stale cache): nothing executed, so the plain RPC cannot double-submit.
    // Submit works exactly as before, without the verify / restamp.
    alertTrackedSubmitUnavailable({ dmcId: dmc.id, code: error.code })
    const plain = await (admin as any).rpc('submit_sa_payroll_dmc', submitArgs)
    error = plain.error
    outcome = plain.data
    tokenExpected = false
  } else if (!error) {
    outcome = tracked.data?.status
    submittedAt = typeof tracked.data?.submitted_at === 'string' && tracked.data.submitted_at ? tracked.data.submitted_at : null
  }
  if (error) {
    console.error('[sa-payroll] submit: submit_sa_payroll_dmc failed', error)
    return { error: SUBMIT_GENERIC_ERROR }
  }
  if (outcome !== 'submitted') {
    // The DB backstop (20261107110000) refused an early own-login submit the app gate missed: same words as that gate.
    if (outcome === 'too_early') {
      alertTooEarlyBackstop({ dmcId: dmc.id, payrollPeriodId: dmc.payroll_period_id, periodEnd, onBehalf: authority.elevated === true })
      return { error: submitTooEarlyMessage(periodEnd) }
    }
    // Unknown / null outcome is a failure, never a success. hasOwn: an outcome
    // string like 'constructor' must not resolve to an Object.prototype member.
    const named = typeof outcome === 'string' && Object.hasOwn(SUBMIT_OUTCOME_ERRORS, outcome)
    return { error: named ? SUBMIT_OUTCOME_ERRORS[outcome as string] : SUBMIT_GENERIC_ERROR }
  }

  // 7. Audit, immediately after the commit and before any verify work: the queue pill reads the latest submit event per DMC.
  await logAuditEvent({
    action: AUDIT_ACTIONS.sa_payroll.submitted,
    resourceType: 'sa_payroll_dmcs',
    resourceId: dmc.id,
    metadata: {
      saId: dmc.sa_id,
      payrollPeriodId: dmc.payroll_period_id,
      periodStart,
      periodEnd,
      totalHours: minsToHoursDecimal(b.mcdo + b.operation + b.admin),
      fingerprintVersion: ledger.fingerprintVersion,
      onBehalf: authority.elevated === true,
    },
  })

  // 8. Verify under settlement (best effort, owner ruling 2026-11-20): the submit is committed, so the covered writers are now refused. One more
  //    strict read; if it differs from the one the totals came from, restamp them. Any failure here leaves today's behaviour: approval's re-check
  //    refuses the stale totals and an admin sends the payroll back.
  if (submittedAt) {
    await verifyAndRestamp({ admin, dmcId: dmc.id, saId: dmc.sa_id, payrollPeriodId: dmc.payroll_period_id, periodStart, periodEnd, submittedAt, first: ledger })
  } else if (tokenExpected) {
    alertTrackedSubmitUnavailable({ dmcId: dmc.id, code: 'no_submitted_at' })
  }
  revalidatePath(PATH)
  revalidatePath(ADMIN_PATH)
  return { ok: true }
}

// The SA un-submits their OWN submission while it is waiting for review, to edit
// and resubmit (owner decision 2026-10-01). Approved and denied records are not
// withdrawable; admins use send back (sendBackSAPayroll), not this.
// authz-ok: role-checked — only the DMC's own SA (findEmployeeIdForUser, alias-aware: user_id OR linked_user_ids) may withdraw, and only a pending+submitted DMC; the service-role write happens AFTER that check, with a compare-and-set on the state it read (PR S's trigger blocks every authenticated UPDATE).
export async function withdrawPayrollSubmission(input: {
  payrollDmcId: string
}): Promise<{ error?: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  const { data: dmc, error: readErr } = await (supabase as any)
    .from('sa_payroll_dmcs')
    .select('id, sa_id, review_status, submitted_at')
    .eq('id', input.payrollDmcId)
    .maybeSingle()
  if (readErr) return { error: 'Could not load this DMC — try again.' }
  if (!dmc) return { error: 'DMC not found.' }

  // Ownership first; nothing is written (or revealed) before it is confirmed.
  const ownLink = await findEmployeeIdForUserRead(supabase, user.id)
  if (ownLink.readFailed) return { error: DMC_AUTHORITY_UNCONFIRMED }
  const ownId = ownLink.employeeId
  if (!ownId || ownId !== dmc.sa_id) return { error: 'You can only withdraw your own payroll.' }

  if (dmc.review_status === 'approved') return { error: "This payroll is approved and can't be withdrawn." }
  if (!dmc.submitted_at) return { error: 'This payroll is not submitted.' }
  if (dmc.review_status !== 'pending') return { error: 'Only a payroll awaiting review can be withdrawn.' }
  if (!hasAdminClient()) return { error: 'Withdrawing is unavailable right now — try again later.' }

  // submitted_at -> null returns it to draft (and resets the totals, below). CAS on the read state so a concurrent admin approve cannot be undone.
  const { data: done, error: updErr } = await casOnReadState(
    (createAdminClient() as any)
      .from('sa_payroll_dmcs')
      // Totals reset too: NOT NULL DEFAULT 0 columns, written only on submit, so
      // they would otherwise stay stale until resubmit. Reviewer fields untouched.
      .update({ submitted_at: null, total_mcdo_hours: 0, total_operation_hours: 0, total_admin_hours: 0 })
      .eq('id', input.payrollDmcId),
    dmc,
  ).select('id')
  if (updErr) return { error: 'Could not withdraw — try again.' }
  if (!done || done.length === 0) return { error: 'This changed while you were withdrawing — refresh and try again.' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.sa_payroll.withdrawn,
    resourceType: 'sa_payroll_dmcs',
    resourceId: input.payrollDmcId,
    metadata: { saId: dmc.sa_id },
  })
  revalidatePath(PATH)
  revalidatePath(ADMIN_PATH)
  revalidatePath(`${ADMIN_PATH}/${input.payrollDmcId}`)
  return {}
}

const CELL_MOVED_ERROR = 'This duty changed after you opened it (it moved or is no longer a worked cover-up). Reload the page and check it again.'

// Cover-up pay-status review (PR4, sa_coverup_reviews). Admin with reports-admin
// edit, never on a cover-up that belongs to the admin's OWN SA record (owner
// decision 2026-10-01, same rule as the DMC decisions). Absence of a row means
// the default (via_guard_payroll); this upserts a row only when an admin overrides that.
// authz-ok: role-checked — requireAdminSectionEdit('reports-admin') (admin role + classification edit) plus an own-record refusal derived from the dtr entry itself.
export async function setCoverupReview(input: {
  dtrEntryId: string
  payStatus: CoverupPayStatus
  notes: string
  /** The cover-up's post + store the admin opened it at (coverupScopeKey): the review is refused if the cell is elsewhere by the time it is saved. */
  scopeKey: string
  /** When set (admin review page), also revalidates that DMC's detail path. */
  payrollDmcId?: string
}): Promise<{ ok?: true; error?: string }> {
  const gate = await requireAdminSectionEdit('reports-admin', 'set cover-up pay status.')
  if (!gate.ok) return { error: gate.error }
  const userId = gate.access.userId
  if (!COVERUP_PAY_STATUSES.includes(input.payStatus)) return { error: 'Unknown pay status.' }
  // R4-B1: no scope, no review: an omitted key would be stored as "not checked" and attach the review to whatever duty the cell now is
  // R5-B2: a non-string that is truthy (Infinity, an invalid Date) would be serialized to null at the upsert
  if (typeof input.scopeKey !== 'string' || !input.scopeKey) return { error: CELL_MOVED_ERROR }

  // Never on the admin's own record. Ownership comes from the dtr entry
  // (dtr_entries.guard_id = the SA's employees.id — the same key the ledger
  // reads cover-ups by), NOT from the client-supplied payrollDmcId, which could
  // name any DMC. Every read is service-role (RLS must not hide a row) and
  // fails CLOSED: unknown owner or unknown own-set decides nothing.
  if (!hasAdminClient()) return { error: 'Saving is unavailable right now — try again later.' }
  const writer = createAdminClient()
  const [own, { data: dtr, error: dtrErr }] = await Promise.all([
    loadOwnEmployeeIds(writer, userId),
    (writer as any).from('dtr_entries').select('guard_id').eq('id', input.dtrEntryId).maybeSingle(),
  ])
  if (!own.ok) return { error: OWN_LOOKUP_ERROR }
  if (dtrErr) return { error: 'Could not load this cover-up — try again.' }
  if (!dtr?.guard_id) return { error: 'Cover-up not found.' }
  if (isOwnDmc(own.ids, dtr.guard_id)) return { error: OWN_DMC_ERROR }

  const supabase = await createClient()

  const notes = input.notes.trim().slice(0, 500) || null
  const { error } = await (supabase as any).from('sa_coverup_reviews').upsert({
    dtr_entry_id: input.dtrEntryId,
    pay_status: input.payStatus,
    notes,
    noted_by: userId,
    noted_at: new Date().toISOString(),
    // checked (and never stored) by the review trigger under its lock on the cell
    reviewed_scope: input.scopeKey,
  }, { onConflict: 'dtr_entry_id' })
  // the database refuses a review on a cell that changed since the admin opened it (a Day-Off replaced the worked cover-up)
  if (error?.message?.includes('sa_coverup_review_cell_changed')) return { error: CELL_MOVED_ERROR }
  if (error) return { error: 'Could not save the review. Try again.' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.sa_payroll.coverup_reviewed,
    resourceType: 'sa_coverup_reviews',
    resourceId: input.dtrEntryId,
    metadata: { payStatus: input.payStatus },
  })
  revalidatePath(PATH)
  if (input.payrollDmcId) revalidatePath(`${ADMIN_PATH}/${input.payrollDmcId}`)
  return { ok: true }
}
