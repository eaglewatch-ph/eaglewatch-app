// app/dashboard/admin/deployment/expiring-files/renewals/funnel-queries.ts
// Adoption-funnel loader (backlog #18). Admin client on purpose: notifications
// RLS is recipient-scoped and this is an admin-only reporting read. All queries
// parallel; fetchAllRows everywhere a set can outgrow the 1,000-row cap.
import 'server-only'

import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { addDaysPHT, phtDateOf, diffDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { GUARD_DOCUMENTS_PAGE_KEY } from '@/lib/page-views'
import { isSelfSubmittedBy } from '@/lib/doc201/renewal'
import { DOC201_EXPIRING_WINDOW_DAYS } from '@/lib/doc201/expiry'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import {
  cycleWindows, buildCycleFunnel, decideFunnelVerdict, weeklySubmissionSplit,
  rejectReasonDistribution, summarizeCoverage, decideCoverageVerdict,
  REJECT_REASONS_WINDOW_DAYS, WEEKLY_SPLIT_WEEKS,
  type CycleFunnel, type FunnelVerdict, type WeeklySplit, type RejectReason,
  type FunnelEmployee, type FunnelSubmission, type CoverageInput,
  type FunnelCoverage, type CoverageVerdict,
} from '@/lib/doc201/funnel'

export type FunnelPanelData = {
  awaitingFirstFiring: boolean
  today: string
  cycles: CycleFunnel[]
  verdict: FunnelVerdict | null
  weekly: WeeklySplit[]
  rejectReasons: RejectReason[]
  coverage: FunnelCoverage
  coverageVerdict: CoverageVerdict
}

export async function loadFunnelPanelData(): Promise<FunnelPanelData> {
  const admin = createAdminClient()
  const today = getRequestTodayPHT()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = admin as any

  const nudgeRows = await fetchAllRows<{ recipient_id: string; created_at: string; read_at: string | null }>(
    () => sb.from('notifications')
      .select('id, recipient_id, created_at, read_at')
      .eq('kind', 'doc201_renewal.expiry_nudge'),
  )

  // Weekly chart + reject reasons render even before the first firing.
  const earliestNeeded = addDaysPHT(today, -Math.max(REJECT_REASONS_WINDOW_DAYS, WEEKLY_SPLIT_WEEKS * 7))
  const firstFiring = nudgeRows.length > 0
    ? nudgeRows.map((n) => phtDateOf(n.created_at)).sort()[0]
    : null
  const loadSince = firstFiring != null && diffDaysPHT(earliestNeeded, firstFiring) < 0 ? firstFiring : earliestNeeded

  // Coverage rows: every guard who currently needs a renewal, regardless of
  // whether they can be reached — mirrors runGuardDocNudge's own eligibility
  // scope (lib/doc201/guard-nudge.ts) EXCEPT the 14-day guard_last_nudged_at
  // re-nudge suppressor, which governs whether a nudge fires TODAY, not
  // whether the guard needs a renewal at all (that would understate the
  // denominator on the very guards most overdue for it).
  const coverageWindowEnd = addDaysPHT(today, DOC201_EXPIRING_WINDOW_DAYS)

  const [employeesRaw, pageViews, submissionsRaw, coverageRowsRaw] = await Promise.all([
    // ~200-of-10K+ per the Users-page pattern (lib/dashboard/actions/guards-multiple-logins.ts).
    // linked_user_ids is `uuid[] NOT NULL DEFAULT '{}'` — it is never SQL NULL, so
    // `linked_user_ids.not.is.null` would match every row (a no-op filter, not a
    // narrowing one). The array-empty check is `.neq.{}`, not `.not.is.null`.
    fetchAllRows<{ id: string; user_id: string | null; linked_user_ids: string[] | null }>(
      () => sb.from('employees')
        .select('id, user_id, linked_user_ids')
        .or('user_id.not.is.null,linked_user_ids.neq.{}'),
    ),
    // guard_page_views has NO `id` column (PK is user_id+page_key+view_date), so
    // fetchAllRows's default `id` tiebreak would 400. Pass the full PK — not just
    // (user_id, view_date), which is only unique *given* the page_key filter above —
    // so the ordering is unconditionally total regardless of the query shape.
    fetchAllRows<{ user_id: string; view_date: string }>(
      () => sb.from('guard_page_views')
        .select('user_id, page_key, view_date')
        .eq('page_key', GUARD_DOCUMENTS_PAGE_KEY),
      1000, { tiebreak: ['user_id', 'page_key', 'view_date'] },
    ),
    fetchAllRows<{
      employee_id: string; submitted_by: string | null; submitted_at: string
      status: string; rejected_reason: string | null; decided_at: string | null
      employees: { user_id: string | null; linked_user_ids: string[] | null } | null
    }>(
      () => sb.from('doc201_renewal_submissions')
        .select('id, employee_id, submitted_by, submitted_at, status, rejected_reason, decided_at, employees!employee_id(user_id, linked_user_ids)')
        .gte('submitted_at', phtDayBoundsUtc(loadSince).gteUtc),
    ),
    // ~1,900 rows across the whole 201 programme — over the 1,000-row
    // PostgREST cap, hence fetchAllRows. LESC exclusion + INACTIVE-status
    // exclusion happen in JS below (same as runGuardDocNudge) because
    // document_types.key and employees.status arrive via embeds, not raw
    // columns this query can filter server-side.
    fetchAllRows<{
      employee_id: string
      document_types: { key: string } | null
      employees: { status: string | null; user_id: string | null; linked_user_ids: string[] | null } | null
    }>(
      () => sb.from('employee_document_records')
        .select('id, employee_id, expiry_date, document_types!document_type_id(key), employees!employee_id(status, user_id, linked_user_ids)')
        .not('expiry_date', 'is', null)
        .is('pending_renewal_id', null)
        .lte('expiry_date', coverageWindowEnd),
    ),
  ])

  const allUserIds = [...new Set(employeesRaw.flatMap((e) => [e.user_id, ...(e.linked_user_ids ?? [])]))]
    .filter((x): x is string => typeof x === 'string')
  // Strict: a failed chunk must fail the load (the panel says so), not read as "never signed in" for those guards.
  const profiles = await selectInChunksStrict<{ id: string; last_seen_at: string | null }>(
    allUserIds,
    (chunk) => sb.from('profiles').select('id, last_seen_at').in('id', chunk),
  )
  const lastSeenByUserId = new Map(profiles.map((p) => [p.id, p.last_seen_at]))

  const employees: FunnelEmployee[] = employeesRaw.map((e) => {
    const userIds = [...new Set([e.user_id, ...(e.linked_user_ids ?? [])])]
      .filter((x): x is string => typeof x === 'string')
    const seen = userIds.map((u) => lastSeenByUserId.get(u)).filter((x): x is string => !!x).sort()
    return { employeeId: e.id, userIds, lastSeenAt: seen.length > 0 ? seen[seen.length - 1] : null }
  })

  // Dedupe to one CoverageInput per DISTINCT employee (a guard with several
  // expiring documents is one guard) and drop the LESC / inactive-status rows
  // — same two exclusions runGuardDocNudge applies. userIds + lastSeenAt
  // reuse the SAME lastSeenByUserId lookup built above (no second profiles
  // query) so this stat and the funnel above it can never disagree about who
  // has an account or when they were last seen.
  const INACTIVE = new Set<string>(EMPLOYEE_INACTIVE_STATUSES)
  const coverageByEmployee = new Map<string, CoverageInput>()
  for (const r of coverageRowsRaw) {
    if (r.document_types?.key === 'security_license') continue
    if (INACTIVE.has(r.employees?.status ?? '')) continue
    if (coverageByEmployee.has(r.employee_id)) continue
    const userIds = [...new Set([r.employees?.user_id, ...(r.employees?.linked_user_ids ?? [])])]
      .filter((x): x is string => typeof x === 'string')
    const seen = userIds.map((u) => lastSeenByUserId.get(u)).filter((x): x is string => !!x).sort()
    coverageByEmployee.set(r.employee_id, {
      employeeId: r.employee_id, userIds, lastSeenAt: seen.length > 0 ? seen[seen.length - 1] : null,
    })
  }
  const coverage = summarizeCoverage([...coverageByEmployee.values()], today)
  const coverageVerdict = decideCoverageVerdict(coverage)

  const submissions: FunnelSubmission[] = submissionsRaw.map((s) => ({
    employeeId: s.employee_id, submittedBy: s.submitted_by,
    submittedAt: s.submitted_at, status: s.status, rejectedReason: s.rejected_reason,
  }))
  const withSelf = submissionsRaw.map((s) => ({
    submittedAt: s.submitted_at, status: s.status, rejectedReason: s.rejected_reason,
    decidedAt: s.decided_at,
    self: isSelfSubmittedBy(s.submitted_by ?? null, {
      userId: s.employees?.user_id ?? null, linkedUserIds: s.employees?.linked_user_ids ?? null,
    }),
  }))

  const windows = firstFiring != null ? cycleWindows(firstFiring, today) : []
  const cycles = windows.map((window) => buildCycleFunnel({
    window, employees,
    nudges: nudgeRows.map((n) => ({ recipientId: n.recipient_id, createdAt: n.created_at, readAt: n.read_at })),
    pageViews: pageViews.map((v) => ({ userId: v.user_id, viewDate: v.view_date })),
    submissions,
  }))

  return {
    awaitingFirstFiring: firstFiring == null,
    today,
    cycles,
    verdict: cycles.length > 0 ? decideFunnelVerdict(cycles, today) : null,
    weekly: weeklySubmissionSplit(withSelf.map((s) => ({ submittedAt: s.submittedAt, self: s.self })), today),
    rejectReasons: rejectReasonDistribution(withSelf, today),
    coverage,
    coverageVerdict,
  }
}
