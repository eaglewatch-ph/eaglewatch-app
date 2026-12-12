// lib/nav/extra-counts.ts
//
// Inline head-counts for sidebar/tab badges that are NOT served by the
// nav_counts() RPC. Kept as plain head-counts (no RPC) so PR8b/8c stay
// migration-free (sprint §9). None throws by default, so a transient DB blip never breaks
// the sidebar. Most swallow errors → 0; countPendingSaPayroll, countPendingDailyReports and
// countSubmittedProposals (countPendingPostProposals) instead return null on a failed read, and
// countShiftChangesToReviewBadge reports `failed`: UNKNOWN (a "?" pill), never a hidden zero.
// The three that a live badge re-reads (countOutGuards / countOpenNcTags / countNewWebsiteLeads)
// also take { strict: true } for /api/nav/count, where a database error must surface as an
// error rather than as a confident 0 (lib/nav/nav-count.ts).

/** `strict`: rethrow a database error instead of answering 0. Default (SSR): swallow. */
export type CountReadOptions = { strict?: boolean }

import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { EMPLOYEE_OUT_GUARD_TRACKER_STATUSES } from '@/lib/employee-statuses'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { isOverdue } from '@/lib/accessibility/overdue'
import { groupProfilesByGuard, groupMaxStamp } from '@/lib/accessibility/group'
import { fetchMultiAccountLinks } from '@/lib/accessibility/resolve'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { countSubmittedProposals } from '@/lib/post-proposals/read'
import { isAdminRole } from '@/lib/roles'
import { countShiftChangesNeedingReview } from '@/lib/shift-audit/needs-review-count'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { countNeedsAction, type LatestReport } from '@/app/dashboard/admin/deployment/guard-movement/tracker/bucket'
import { ON_LEAVE_MOVEMENTS, ALL_TRACKER_MOVEMENTS } from '@/app/dashboard/admin/deployment/guard-movement/tracker/categories'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

/** Guards whose latest leave passed expected_return with no closing movement. */
export async function countOverdueOutGuards(): Promise<number> {
  try {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { count, error } = await (supabase as any)
      .from('v_overdue_movements')
      .select('id', { count: 'exact', head: true })
    return error ? 0 : count ?? 0
  } catch {
    return 0
  }
}

/** Full out-by-status population for the navigational Out-Guards badge (the 13
 *  out-guard statuses). Neutral count (not an alert) — distinct from
 *  countOverdueOutGuards() which feeds the dashboard anomaly. */
export async function countOutGuards({ strict = false }: CountReadOptions = {}): Promise<number> {
  try {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { count, error } = await (supabase as any)
      .from('employees')
      .select('id', { count: 'exact', head: true })
      .in('status', EMPLOYEE_OUT_GUARD_TRACKER_STATUSES as readonly string[])
    if (error) throw error
    return count ?? 0
  } catch (e) {
    if (strict) throw e
    return 0
  }
}

/** Out Guards tab badge: guards in the tracker's "Needs action" group (status awol_unverified, or a
 *  leave status present in v_overdue_movements, unless its return request was already approved).
 *  Same bucketing as the group chip (tracker/bucket.ts), computed in memory; the latest-report read covers every
 *  loaded employee and is chunked (h12). */
export async function countOutGuardsNeedingAction({ strict = false }: CountReadOptions = {}): Promise<number> {
  try {
    const supabase = await createClient()
    const [employees, overdue] = await Promise.all([
      fetchAllRows<{ id: string; status: string }>(() => (supabase as any)
        .from('employees')
        .select('id, status')
        .in('status', ['awol_unverified', ...ON_LEAVE_MOVEMENTS])),
      fetchAllRows<{ guard_id: string | null }>(() => (supabase as any)
        .from('v_overdue_movements')
        .select('id, guard_id')),
    ])
    const overdueIds = new Set(overdue.map((r) => r.guard_id).filter(Boolean) as string[])
    // Latest tracker report per loaded employee (the tracker groups a leave-status guard by its latest report's type,
    // so every row needs it, not just the status-based candidates), selected the way the tracker's movement enrichment does
    // (lib/movements/tracker-data.ts): first-seen per guard, newest reviewed first.
    const reports = employees.length === 0 ? [] : await selectAllInChunks<{ guard_id: string; movement_type: string; review_status: string }>(
      employees.map((e) => e.id),
      (chunk) => (supabase as any)
        .from('guard_movement_reports')
        .select('id, guard_id, movement_type, review_status')
        .in('review_status', ['acknowledged', 'flagged', 'approved_back_to_duty'])
        .in('movement_type', ALL_TRACKER_MOVEMENTS as readonly string[])
        .in('guard_id', chunk)
        .order('reviewed_at', { ascending: false }),
    )
    const latestByGuard = new Map<string, LatestReport>()
    for (const r of reports) if (r.guard_id && !latestByGuard.has(r.guard_id)) latestByGuard.set(r.guard_id, r)
    return countNeedsAction(employees, overdueIds, latestByGuard)
  } catch (e) {
    if (strict) throw e
    return 0
  }
}

/** Unresolved non-conforming tags (the page's default "open" view). */
export async function countOpenNcTags({ strict = false }: CountReadOptions = {}): Promise<number> {
  try {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { count, error } = await (supabase as any)
      .from('non_conforming_tags')
      .select('id', { count: 'exact', head: true })
      .is('resolved_at', null)
    if (error) throw error
    return count ?? 0
  } catch (e) {
    if (strict) throw e
    return 0
  }
}

/** New (unreviewed) website inquiries + applications combined. */
export async function countNewWebsiteLeads({ strict = false }: CountReadOptions = {}): Promise<number> {
  try {
    const supabase = await createClient()
    const [inq, app] = await Promise.all([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('website_inquiries').select('id', { count: 'exact', head: true }).eq('status', 'new'),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('website_applications').select('id', { count: 'exact', head: true }).eq('status', 'new'),
    ])
    if (strict && (inq.error || app.error)) throw inq.error ?? app.error
    return (inq.error ? 0 : inq.count ?? 0) + (app.error ? 0 : app.count ?? 0)
  } catch (e) {
    if (strict) throw e
    return 0
  }
}

/** Augmentation reports needing admin action (Management badge): pending
 *  review OR awaiting closeout (approved, end_date already passed, not yet
 *  completed — the derived state from lib/augmentation/derived.ts). Widened
 *  from a pending-only count so the badge reflects the full actionable
 *  backlog, not just freshly-submitted reports. A lost read returns `null` (UNKNOWN, never 0) so the tab and the IDOF
 *  hub sum read "?" instead of passing for "nothing pending". */
export async function countPendingDailyReports(): Promise<number | null> {
  try {
    const supabase = await createClient()
    const today = getRequestTodayPHT()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const aug = await (supabase as any)
      .from('augmentation_reports')
      .select('id', { count: 'exact', head: true })
      .or(`review_status.eq.pending,and(review_status.eq.approved,end_date.lt.${today},completed_at.is.null)`)
    if (readFailed(aug)) {
      console.error('[nav] pending augmentation count failed', { code: aug.error?.code, status: aug.status })
      return null
    }
    return aug.count ?? 0
  } catch (error) {
    console.error('[nav] pending augmentation count threw', { error })
    return null
  }
}

/** Submitted-but-unreviewed SA payroll DMCs (Management badge). Mirrors the SA
 *  Payroll page's own metric: review_status='pending' AND submitted_at IS NOT NULL
 *  (excludes unsubmitted drafts, which also sit at review_status='pending').
 *
 *  A count that could not be read returns `null` (UNKNOWN, never 0): the sidebar shows a "?" pill titled "Couldn't check"
 *  rather than hiding the badge, so a lost read can't pass for "nothing pending" (FU-8c). Like countPendingDailyReports
 *  and countSubmittedProposals, and unlike the plain decorative head-counts that swallow errors to 0, this one drives an
 *  approval queue. The failure is logged so it is observable. */
export async function countPendingSaPayroll(): Promise<number | null> {
  try {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await (supabase as any)
      .from('sa_payroll_dmcs')
      .select('id', { count: 'exact', head: true })
      .eq('review_status', 'pending')
      .not('submitted_at', 'is', null)
    if (readFailed(res)) {
      console.error('[nav] pending SA payroll count failed', { code: res.error?.code, status: res.status })
      return null
    }
    return res.count ?? 0
  } catch (error) {
    console.error('[nav] pending SA payroll count threw', { error })
    return null
  }
}

/** Admin-excluded, active, overdue accessibility GUARDS (nav badge). Small
 *  active set (~333) — two plain queries, not the RPC path. Guard-centric:
 *  a guard's linked accounts collapse to one, matching the Overdue tab. */
export async function countOverdueAccessibility(): Promise<number> {
  try {
    const supabase = await createClient()
    const now = Date.now()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const [{ data, error }, links] = await Promise.all([
      (supabase as any)
        .from('profiles')
        .select('id, roles, last_accessibility_at')
        .eq('status', 'active'),
      fetchMultiAccountLinks(supabase),
    ])
    if (error) return 0
    const activeNonAdmins = (data as Array<{ id: string; roles: string[] | null; last_accessibility_at: string | null }>)
      .filter((p) => !isAdminRole(p.roles))
    return Array.from(groupProfilesByGuard(activeNonAdmins, links).values())
      .filter((g) => isOverdue(groupMaxStamp(g), now)).length
  } catch {
    return 0
  }
}

/** Total soft-deleted rows across all 8 Trash tables (super-admin Trash badge).
 *  Uses the service-role client because trash rows are RLS-excluded from the
 *  normal client — same reason the Trash page reads via the admin client. */
const TRASH_TABLES = [
  'guard_uirs',
  'sa_critical_incidents',
  'sa_soundoffs',
  'guard_soundoffs',
  'sa_inspections_sp',
  'sa_inspections_planet_sports_sp',
  'sa_inspections_det',
  'sa_inspections_planet_sports_det',
] as const

export async function countTrashedRows(): Promise<number> {
  if (!hasAdminClient()) return 0
  try {
    const supabase = createAdminClient()
    const results = await Promise.all(
      TRASH_TABLES.map((t) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any).from(t).select('id', { count: 'exact', head: true }).not('deleted_at', 'is', null),
      ),
    )
    return results.reduce(
      (sum: number, r: { error: unknown; count: number | null }) => sum + (r.error ? 0 : r.count ?? 0),
      0,
    )
  } catch {
    return 0
  }
}

/** Post proposals awaiting admin review (Management badge + Launchpad
 *  tile): status='submitted', excludes the template rows (template_name IS
 *  NOT NULL). Reuses lib/post-proposals/read.ts's own head-count so the
 *  sidebar/Launchpad and the review queue never diverge on the predicate —
 *  it never throws and returns null (UNKNOWN, a "?" pill) on a failed read. */
export const countPendingPostProposals = countSubmittedProposals

/** Shift-time changes by SAs that no admin has marked reviewed (last 30 days) - the Shift-Time Changes link's pill.
 *  Same rule as the page and the admin-home card (lib/shift-audit). `capped` = the scan hit its cap, so `count` is a
 *  lower bound and the pill reads "N+". Never throws: a failed read returns `failed: true` (count 0), which the pill
 *  shows as "?" (UNKNOWN) rather than a hidden zero; the failure is logged. */
export async function countShiftChangesToReviewBadge(): Promise<{ count: number; capped: boolean; failed: boolean }> {
  try {
    const supabase = await createClient()
    const { count, truncated } = await countShiftChangesNeedingReview(supabase, getRequestTodayPHT())
    return { count, capped: truncated, failed: false }
  } catch (error) {
    console.error('[nav] shift changes to review count failed', { error })
    // `failed` lets the pill (and the hub sum) read "?" instead of a hidden zero.
    return { count: 0, capped: false, failed: true }
  }
}
