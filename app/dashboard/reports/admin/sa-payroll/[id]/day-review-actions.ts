'use server'

// Day-review ticks for SA payroll (spec 2026-11-03 sections 2.3-2.4). Writes go through the service role AFTER requireDecider
// (reports-admin edit, never your own DMC) - the table has no session write path. A tick certifies only what the admin SAW: the caller sends the
// day fingerprint of every date it rendered, the server recomputes each target day fresh and REFUSES the whole tick if any differs (or has no expected
// fingerprint). The stored fingerprint is always the server's own, never the client string. The period (ledger) fingerprint check stays ahead of it.
// Only the dates the client lists are ever ticked: there is no server-side "all remaining" expansion. ONE call to the SQL function sa_payroll_apply_day_reviews for all days = all-or-nothing AND serialised with Approve (it locks the
// DMC row, refuses a non-pending DMC with SP001, bumps day_review_rev; spec 2.1a). The client calls router.refresh() once; no revalidatePath here (hard rule h21).

import { requireDecider } from '@/lib/sa-payroll/decider-gate'
import { loadSaPayrollLedgerStrict } from '@/lib/sa-payroll/ledger-loader'
import { loadDayVisits } from '@/lib/sa-payroll/day-data'
import { DAY_FINGERPRINT_VERSION, fingerprintDay } from '@/lib/sa-payroll/day-fingerprint'
import { DAY_CHANGED_MANY, DAY_CHANGED_ONE, DAY_TICK_BAD_INPUT, PAYROLL_CHANGED } from '@/lib/sa-payroll/day-review-copy'
import { eachDayPHT } from '@/lib/datetime/pht'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'

/* eslint-disable @typescript-eslint/no-explicit-any */

export type DayReviewResult<T> = { ok: true; data: T } | { error: string }

const NOT_PENDING = 'This payroll is no longer pending.'
const OUTSIDE = 'That day is outside this payroll period.'
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/
/** A client can send anything to a server action: only a bounded list of YYYY-MM-DD strings gets past this. A pay period is ~16 days; 62 is a sane ceiling. */
const MAX_DATES = 62
const FINGERPRINT = /^[0-9a-f]{64}$/
const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k)

/** The expected-fingerprint map must be a plain object of in-period dates -> 64-hex strings, at most MAX_DATES keys. Anything else is a crafted call. */
function validExpected(expected: unknown, periodDays: Set<string>): expected is Record<string, string> {
  if (typeof expected !== 'object' || expected === null || Array.isArray(expected)) return false
  const keys = Object.keys(expected)
  if (keys.length > MAX_DATES) return false
  return keys.every((k) => periodDays.has(k) && typeof (expected as Record<string, unknown>)[k] === 'string' && FINGERPRINT.test((expected as Record<string, string>)[k]))
}

/** Maps the function's refusals (SQLSTATE SP001 = not pending under the lock, SP002 = no such DMC) to fixed copy; anything else is a generic save failure (never the database text). */
function applyError(err: { code?: string }, fallback: string): string {
  if (err.code === 'SP001') return NOT_PENDING
  if (err.code === 'SP002') return 'Could not load this DMC — try again.'
  return fallback
}

type Ctx = { writer: any; userId: string; saId: string; periodStart: string; periodEnd: string; days: string[] }

/** requireDecider + pending-only + the period. Returns an error string or the context. */
async function openContext(dmcId: string): Promise<{ error: string } | { ctx: Ctx }> {
  const decider = await requireDecider(dmcId)
  if (decider.error !== null) return { error: decider.error }
  if (!decider.dmc.submitted_at || decider.dmc.review_status !== 'pending') return { error: NOT_PENDING }
  const { data, error } = await decider.writer.from('sa_payroll_dmcs').select('payroll_periods(start_date, end_date)').eq('id', dmcId).maybeSingle()
  const p = data?.payroll_periods
  if (error || !p) return { error: 'Could not load this payroll period — try again.' }
  return { ctx: { writer: decider.writer, userId: decider.userId, saId: decider.dmc.sa_id, periodStart: p.start_date, periodEnd: p.end_date, days: eachDayPHT(p.start_date, p.end_date) } }
}

// authz-ok: gated by requireDecider (lib/sa-payroll/decider-gate.ts) = requireAdminSectionEdit('reports-admin') + never-your-own-DMC, pending-only; service-role writes happen only after it and the rate gate; the day fingerprints are computed server-side.
export async function tickSaPayrollDays(
  dmcId: string,
  dates: string[],
  expectedSourceFingerprint: string,
  /** date -> the day fingerprint the page RENDERED for it. Must cover every date in `dates`; the server refuses the whole tick if any fresh fingerprint differs. */
  expectedDayFingerprints: Record<string, string>,
): Promise<DayReviewResult<{ ticked: number; dates: string[] }>> {
  const opened = await openContext(dmcId)
  if ('error' in opened) return { error: opened.error }
  const { ctx } = opened
  const rl = await rateGate('sa_payroll_day_tick', ctx.userId, { userId: ctx.userId, resourceType: 'sa_payroll_dmcs', resourceId: dmcId })
  if (!rl.allowed) return { error: rateLimitError(rl, 'sa_payroll_day_tick').message }

  if (!Array.isArray(dates) || dates.length > MAX_DATES || dates.some((d) => typeof d !== 'string' || !DATE_KEY.test(d))) return { error: OUTSIDE }
  if (dates.length === 0) return { error: 'Pick at least one day to mark reviewed.' }
  const inPeriod = new Set(ctx.days)
  if (dates.some((d) => !inPeriod.has(d))) return { error: OUTSIDE }
  if (!validExpected(expectedDayFingerprints, inPeriod)) return { error: DAY_TICK_BAD_INPUT }

  let ledger: Awaited<ReturnType<typeof loadSaPayrollLedgerStrict>>
  try {
    ledger = await loadSaPayrollLedgerStrict(ctx.writer, { saId: ctx.saId, periodStart: ctx.periodStart, periodEnd: ctx.periodEnd })
  } catch (e) {
    console.error('[sa-payroll] day tick: strict ledger unavailable', e)
    return { error: "Couldn't check the payroll data — try again." }
  }
  if (ledger.fingerprint !== expectedSourceFingerprint) return { error: PAYROLL_CHANGED }
  const visits = await loadDayVisits(ctx.writer, { saId: ctx.saId, periodStart: ctx.periodStart, periodEnd: ctx.periodEnd })
  if (!visits.ok) return { error: "Couldn't load this day's visits — try again." }

  // Exactly the dates the client listed (in period order). Each is hashed fresh; the tick is all-or-nothing on the comparison with what the admin saw.
  const targets = ctx.days.filter((d) => dates.includes(d))
  const fresh = new Map(targets.map((d) => [d, fingerprintDay(ledger.summary, visits.byDay.get(d) ?? [], d)]))
  if (targets.some((d) => !hasOwn(expectedDayFingerprints, d) || expectedDayFingerprints[d] !== fresh.get(d))) {
    return { error: targets.length === 1 ? DAY_CHANGED_ONE : DAY_CHANGED_MANY }
  }

  // ONE call: locks the DMC, refuses a non-pending one (SP001), upserts every row, bumps day_review_rev. The stored fingerprints are the server's own (`fresh`).
  const { error } = await ctx.writer.rpc('sa_payroll_apply_day_reviews', {
    p_dmc_id: dmcId,
    p_reviewer: ctx.userId,
    p_upserts: targets.map((d) => ({
      work_date: d,
      day_fingerprint: fresh.get(d)!,
      day_fingerprint_version: DAY_FINGERPRINT_VERSION,
    })),
    p_delete_dates: [],
  })
  if (error) return { error: applyError(error, 'Could not save the review — try again.') }
  await logAuditEvent({
    action: AUDIT_ACTIONS.sa_payroll.day_reviewed, resourceType: 'sa_payroll_dmcs', resourceId: dmcId,
    metadata: { days: targets.length, mode: 'days' },
  })
  return { ok: true, data: { ticked: targets.length, dates: targets } }
}

// authz-ok: gated by requireDecider (lib/sa-payroll/decider-gate.ts) = requireAdminSectionEdit('reports-admin') + never-your-own-DMC, pending-only, rate gated; the SQL function deletes only the caller's own row (reviewer = session user).
export async function untickSaPayrollDay(dmcId: string, date: string): Promise<DayReviewResult<{ date: string }>> {
  const opened = await openContext(dmcId)
  if ('error' in opened) return { error: opened.error }
  const { ctx } = opened
  const rl = await rateGate('sa_payroll_day_tick', ctx.userId, { userId: ctx.userId, resourceType: 'sa_payroll_dmcs', resourceId: dmcId })
  if (!rl.allowed) return { error: rateLimitError(rl, 'sa_payroll_day_tick').message }
  if (typeof date !== 'string' || !ctx.days.includes(date)) return { error: OUTSIDE }
  // Same function, delete side: the reviewer is the session user, so only the caller's OWN row can go; still locks + bumps the rev.
  const { error } = await ctx.writer.rpc('sa_payroll_apply_day_reviews', { p_dmc_id: dmcId, p_reviewer: ctx.userId, p_upserts: [], p_delete_dates: [date] })
  if (error) return { error: applyError(error, 'Could not undo the review — try again.') }
  await logAuditEvent({ action: AUDIT_ACTIONS.sa_payroll.day_unreviewed, resourceType: 'sa_payroll_dmcs', resourceId: dmcId, metadata: { date } })
  return { ok: true, data: { date } }
}
