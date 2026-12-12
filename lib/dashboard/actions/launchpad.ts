// lib/dashboard/actions/launchpad.ts
//
// Launchpad count helpers + the `getLaunchpadCounts` server action that
// fans them out in parallel. Each per-entity helper is wrapped in
// `safeCount` so a single query failure (or schema drift) renders the
// tile without a subtitle rather than blowing up the whole row.
//
// Section D of V3 Admin Dashboard Phase 2.

'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAdminUserId } from '@/lib/dashboard/auth'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { countPendingDailyReports, countPendingPostProposals } from '@/lib/nav/extra-counts'
import type { LaunchpadCounts } from '@/lib/dashboard/launchpad/types'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { countPendingAllowanceReviewRows } from '@/lib/allowance/launchpad-count'

/**
 * Wraps a count-producing helper so that any error (RLS denial, missing
 * table, network failure) becomes `null` instead of throwing. The Launchpad
 * tile renders without a subtitle when the count is null — that's the
 * intentional "degraded gracefully" state.
 *
 * Also coerces NaN / non-finite to null since `count` on PostgREST can
 * occasionally return a string when `head: true` + `count: 'exact'` is mis-
 * configured server-side.
 */
// authz-ok: not addressable — its only parameter is a callback, and a Flight POST
// can only carry JSON-serializable arguments, so there is no way to invoke this
// from outside. It reads nothing itself; the caller's thunk does, and every
// caller is a private helper in this file behind getLaunchpadCounts' gate. The
// `export` exists solely for lib/dashboard/actions/__tests__/launchpad.test.ts.
export async function safeCount(fn: () => Promise<number | null>): Promise<number | null> {
  try {
    const n = await fn()
    return Number.isFinite(n) ? n : null
  } catch {
    return null
  }
}

async function countActiveEmployees(): Promise<number> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count, error } = await (supabase as any)
    .from('employees')
    .select('id', { count: 'exact', head: true })
    .not(
      'status',
      'in',
      `(${EMPLOYEE_INACTIVE_STATUSES.map((s) => `"${s}"`).join(',')})`,
    )
  if (error) throw error
  return count ?? 0
}

async function countActiveDetachments(): Promise<number> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count, error } = await (supabase as any)
    .from('detachments')
    .select('id', { count: 'exact', head: true })
    .in('status', DETACHMENT_ACTIVE_STATUSES)
  if (error) throw error
  return count ?? 0
}

/**
 * SA Payroll Approval: count of weekly SA accomplishment DMCs that have
 * been submitted by the SA (submitted_at NOT NULL) and are awaiting admin
 * review. Mirrors the "Pending review" stat card on the admin SA-payroll
 * page (`/dashboard/reports/admin/sa-payroll`).
 *
 * Table is `sa_payroll_dmcs` (not `sa_payroll_batches`); status column
 * is `review_status` (values: pending / approved / denied). Verified
 * against `app/dashboard/reports/admin/sa-payroll/page.tsx`.
 */
async function countPendingSaPayroll(): Promise<number> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count, error } = await (supabase as any)
    .from('sa_payroll_dmcs')
    .select('id', { count: 'exact', head: true })
    .eq('review_status', 'pending')
    .not('submitted_at', 'is', null)
  if (error) throw error
  return count ?? 0
}

/**
 * Allowance Review: the underlying surface
 * (`/dashboard/admin/human-resources/supervisors?view=allowance`) does NOT store a
 * "pending review" flag — every row is computed live from
 * `detachment_supervisor_allowance` + IDOFs + tiers on each visit.
 * There's no clean per-row "needs review" predicate to count against.
 *
 * Until/unless a `review_status` column lands, we surface the count of
 * supervisor-allowance rows that are missing both subsidies AND don't
 * have a `count_override` — those are the rows the admin most likely
 * needs to fill in. This is a heuristic, not a workflow gate.
 *
 * If this proxy is wrong, the wrapping `safeCount` will degrade to null
 * and the tile renders without a subtitle — which is the same outcome
 * we'd get from a missing table.
 *
 * Pooling (plan E2): a main's supervisors are judged on the whole pool and HR types the
 * amount once, on whichever site holds it. A counted-on-main sub row therefore never
 * needs its own actual, and a main row is covered once a sub row of the same person has
 * money recorded; both are subtracted from the plain count. See
 * lib/allowance/launchpad-count.ts.
 */
async function countPendingAllowanceReview(): Promise<number> {
  const supabase = await createClient()
  return countPendingAllowanceReviewRows(supabase, getRequestTodayPHT())
}

/**
 * Manpower Deviation tile: pending-review count across the 3 deviation streams
 * (duty_extensions / undertime_reports / unmanned_post_reviews) for today (PHT).
 *
 * The original spec said "deviations marked 'red' today", but there's no
 * per-row 'red' column — severity tiers are computed in the demand-snapshot
 * pipeline (see lib/demand/totals.ts) which is far too expensive for a
 * Launchpad tile subtitle. Pending-review count is the cheapest practical
 * proxy for "ops health" and lights up exactly when admins need to act.
 *
 * Per-row latency: ~22ms summed across the 3 streams (verified via
 * EXPLAIN ANALYZE on live DB). Stays well under the <100ms budget.
 */
async function countDeviationPendingToday(): Promise<number> {
  const supabase = await createClient()
  const day = getRequestTodayPHT()
  const [{ count: ext, error: e1 }, { count: ut, error: e2 }, { count: un, error: e3 }] =
    await Promise.all([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('duty_extensions')
        .select('id', { count: 'exact', head: true })
        .eq('work_date', day)
        .eq('review_status', 'pending'),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('undertime_reports')
        .select('id', { count: 'exact', head: true })
        .eq('work_date', day)
        .eq('review_status', 'pending'),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('unmanned_post_reviews')
        .select('id', { count: 'exact', head: true })
        .eq('work_date', day)
        .eq('review_status', 'pending'),
    ])
  if (e1) throw e1
  if (e2) throw e2
  if (e3) throw e3
  return (ext ?? 0) + (ut ?? 0) + (un ?? 0)
}

/**
 * DAR Flexible Pool tile: total DAR entries for today (any status). Mirrors
 * what the DAR page renders for the day — gives admins a single-glance
 * "attendance volume" indicator.
 */
async function countDarTotalToday(): Promise<number> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count, error } = await (supabase as any)
    .from('dar_entries')
    .select('id', { count: 'exact', head: true })
    .eq('work_date', getRequestTodayPHT())
  if (error) throw error
  return count ?? 0
}

/**
 * Supervisors Portal tile: distinct supervisors who filed at least one
 * daily report (augmentation_reports) in the last 7 days. The table
 * exposes `submitted_by uuid` (auth user id).
 *
 * PostgREST doesn't support count(distinct …) via the HEAD trick, so we
 * fetch the `submitted_by` values across the 7-day window (a small set —
 * verified ≤100 rows on prod) and de-dupe in JS. Caps at limit(1000) as a
 * sanity check.
 */
async function countSupervisorsActive(): Promise<number> {
  const supabase = await createClient()
  const sevenDaysAgo = phtDayBoundsUtc(addDaysPHT(getRequestTodayPHT(), -7)).gteUtc
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const augRes = await (supabase as any)
    .from('augmentation_reports')
    .select('submitted_by')
    .gte('created_at', sevenDaysAgo)
    .not('submitted_by', 'is', null)
    .limit(1000)
  if (augRes.error) throw augRes.error
  const ids = new Set<string>()
  for (const r of (augRes.data ?? []) as Array<{ submitted_by: string | null }>) {
    if (r.submitted_by) ids.add(r.submitted_by)
  }
  return ids.size
}

/**
 * Pending DMCs tile: count of dmc_documents rows with period_type='payroll'
 * and signed_at IS NULL (payroll DMCs that have not yet been signed).
 * Scoped to the current/recent period: only rows whose period_end falls
 * within the last 31 days (covers the active period + a trailing buffer).
 */
async function countPendingDmcsThisPeriod(): Promise<number> {
  // Service role: this is an org-wide count behind getLaunchpadCounts' admin gate (getAdminUserId), and dmc_documents' SELECT policy follows the
  // manhour-dmc VIEW right (#3175), so a session read would show an admin barred from that section a falsely low count. Count only, no row read.
  const admin = createAdminClient()
  const cutoff = addDaysPHT(getRequestTodayPHT(), -31)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count, error } = await (admin as any)
    .from('dmc_documents')
    .select('id', { count: 'exact', head: true })
    .eq('period_type', 'payroll')
    .is('signed_at', null)
    .is('voided_at', null)
    .gte('period_end', cutoff)
  if (error) throw error
  return count ?? 0
}

// NOTE: these eight helpers were previously re-exported via a trailing
// `export { … }` list. Because this module is `'use server'`, that list made
// each one its own directly-callable POST endpoint — with NO auth check,
// since only `getLaunchpadCounts` (below) gated on `getAdminUserId()`. Any
// signed-in guard could hit `countPendingDmcsThisPeriod` or
// `countDeviationPendingToday` directly and pull org-wide ops metrics that
// the Launchpad tile only ever shows to admins. Nothing outside this file
// imports them (verified via repo-wide grep), so the list is deleted rather
// than gated — an internal helper with no `export` keyword is not a server
// action at all.

/**
 * Server action: returns all Launchpad tile counts in parallel.
 * Per-tile failures degrade to `null` via `safeCount`; the overall
 * envelope only fails on something catastrophic outside the helpers
 * (e.g., `createClient()` itself throwing).
 */
export async function getLaunchpadCounts(): Promise<
  { ok: true; data: LaunchpadCounts } | { error: string }
> {
  // RLS/role gate — this action had NO auth check at all (every sibling in
  // lib/dashboard/actions/ calls getAdminUserId() first; see
  // kpi-sparklines.ts:14). Any signed-in guard could call it directly and
  // pull org-wide ops metrics (active headcount, pending SA payroll,
  // manpower deviations, DMC backlog) that the Launchpad only renders to
  // admins. Matches the kpi-sparklines idiom exactly — throws for a
  // non-admin, so the `catch` below turns it into the same degraded
  // `{ error }` envelope a query failure would produce.
  try {
    await getAdminUserId()
    const [
      employees,
      detachments,
      saPayroll,
      allowanceReview,
      dailyReportsToday,
      deviationPendingToday,
      darTotalToday,
      supervisorsActive,
      pendingDmcsThisPeriod,
      pendingPostProposals,
    ] = await Promise.all([
      safeCount(countActiveEmployees),
      safeCount(countActiveDetachments),
      safeCount(countPendingSaPayroll),
      safeCount(countPendingAllowanceReview),
      // Daily Reports tile: re-pointed from "submitted today" to the
      // actionable backlog (pending review + awaiting closeout), matching
      // the sidebar badge semantics — reuses the same single-source-of-truth
      // helper as lib/nav/extra-counts.ts.
      safeCount(countPendingDailyReports),
      safeCount(countDeviationPendingToday),
      safeCount(countDarTotalToday),
      safeCount(countSupervisorsActive),
      safeCount(countPendingDmcsThisPeriod),
      // Post Proposals tile: same reused single-source-of-truth helper as
      // the sidebar badge.
      safeCount(countPendingPostProposals),
    ])
    return {
      ok: true,
      data: {
        employees,
        detachments,
        saPayroll,
        allowanceReview,
        dailyReportsToday,
        deviationPendingToday,
        darTotalToday,
        supervisorsActive,
        pendingDmcsThisPeriod,
        pendingPostProposals,
      },
    }
  } catch {
    return { error: 'Failed to load Launchpad counts' }
  }
}
