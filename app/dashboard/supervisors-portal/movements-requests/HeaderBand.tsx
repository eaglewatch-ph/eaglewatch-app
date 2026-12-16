// app/dashboard/supervisors-portal/movements-requests/HeaderBand.tsx
//
// Task 8 — compact header band for the portal Movements & Requests page:
// three click-to-filter summary chips + a fourth deep-link chip (Task 14,
// 201 Files) on the left, plus an "Upcoming this week" strip (right on
// desktop, below on mobile). Async Server Component — no client
// interactivity, Links only. Task 9 renders this inside its own Suspense
// boundary and passes the resolved detachment scope + the FULL raw
// searchParams (both tables' keys) so chip links preserve sibling state.

import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { buildHrefWithParams } from '@/lib/ui/build-href'
import { EMPLOYEE_OUT_STATUSES, PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { REQUEST_TYPE_LABEL, type RequestType } from '@/lib/guard-requests/types'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { getDoc201TypeMap, getDoc201Records } from '@/lib/doc201/read'
import { PORTAL_BASE, portalScopeHref } from '@/components/nav/portal-nav-config'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

type UpcomingRequest = {
  id: string
  guardName: string
  requestType: RequestType
  startDate: string // YYYY-MM-DD
}

type UpcomingReturn = {
  id: string
  guardName: string
  expectedReturn: string // YYYY-MM-DD
}

// Noon-UTC anchor pattern (CLAUDE.md #5) — safe for a YYYY-MM-DD date-only
// string in either timezone since it never crosses a calendar-day boundary.
function weekdayShort(dateOnly: string): string {
  return new Date(dateOnly + 'T12:00:00Z').toLocaleDateString('en-PH', {
    weekday: 'short',
    timeZone: 'UTC',
  })
}

function mmdd(dateOnly: string): string {
  return dateOnly.slice(5)
}

function Chip({ href, count, text }: { href: string; count: number; text: string }) {
  const active = count > 0
  return (
    <Link
      href={href}
      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${TAP_ALWAYS} ${
        active
          ? 'bg-amber-50 border-amber-200 text-amber-900 hover:bg-amber-100'
          : 'bg-gray-50 border-gray-200 text-gray-600 hover:bg-gray-100'
      }`}
    >
      <span className="font-semibold tabular-nums">{count}</span>
      <span>{text}</span>
    </Link>
  )
}

/**
 * Distinct in-scope guards with ≥1 expired 201 document, for the fourth
 * header chip. Deliberately reuses the SAME reader as the filing-time
 * quick-file callout (lib/doc201/guard-summary.ts, buildGuardDoc201Summary,
 * called via components/quick-file/doc201-actions.ts) and the roster popover
 * (roster/doc201-slots.ts, buildDoc201Slots) so this count can never
 * disagree with what those surfaces say about the same guard:
 *   - The record-backed 201 doc types count via `getDoc201Records`'s
 *     `expiredBefore`/`excludePendingRenewal` opts, which push the "expired"
 *     cutoff and the pending-renewal exclusion into the SQL predicate itself
 *     (see that function's JSDoc for why the comparison is exact, not an
 *     approximation, vs. `classifyExpiry`). This is a performance-motivated
 *     rewrite (review of an earlier commit measured ~250-1500 rows / up to 8
 *     round trips fetching every 201 record and filtering in JS) — the query
 *     now returns only the minority of records that actually qualify, and
 *     the definition still lives in ONE place (the reader), not duplicated
 *     here.
 *   - LESC (employees.license_expiry_date, the ninth grid document) counts too
 *     — the filing-time callout now includes it (doc201-actions.ts), so this
 *     chip must as well to stay in parity. It folds in the SAME way, without
 *     regressing into "fetch everything and filter": the expired
 *     cutoff is still pushed into SQL (`.lt('license_expiry_date', today)`,
 *     mirroring `expiredBefore`), and since employees has no
 *     `pending_renewal_id` column to push `excludePendingRenewal` through,
 *     the (small, exact-match-filtered) set of employee ids with a pending
 *     `doc201_renewal_submissions` row for `security_license` is fetched
 *     separately and subtracted in JS — over an already-narrow, SQL-filtered
 *     result set (LESC backfill is sparse, see portal-rows.ts's
 *     gridKeysForRows note), not the full roster.
 *
 * getDoc201TypeMap throws by design on failure (read.ts: "a failure must be
 * loud" for the full 201 Files page). A header chip is not that page —
 * degrade to 0 instead, so one bad doc201 read doesn't reject the whole
 * Promise.all below and take out the other three chips + the upcoming-this-
 * week list. Mirrors how doc201-actions.ts treats the same failure mode for
 * the filing-time callout.
 */
async function countGuardsWithExpiredDoc201(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  scopeIds: string[],
  today: string,
): Promise<number> {
  if (scopeIds.length === 0) return 0
  try {
    const [empRows, typeMap, pendingLescRes] = await Promise.all([
      // Same read-time terminal exclusion as the 201 Files page itself
      // (lib/doc201/read.ts header comment; expiring-files/page.tsx). Chunked
      // over scopeIds (detachment ids, not employee ids) — this component can
      // render for an admin previewing a clustered supervisor's combined
      // detachments via ?dets=, so scopeIds isn't guaranteed tiny the way a
      // single supervisor's own list usually is.
      //
      // license_expiry_date rides along so the LESC-expired subset can be
      // derived in memory. It used to be a SECOND chunked pass over the same
      // table, same scope, same status filter, differing only by two extra
      // predicates — i.e. always a strict subset of these rows, bought at a
      // full extra round trip per chunk.
      selectInChunks<{ id: string; license_expiry_date: string | null }>(scopeIds, (chunk) =>
        supabase
          .from('employees')
          .select('id, license_expiry_date')
          .in('detachment_id', chunk)
          .not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST),
      ),
      getDoc201TypeMap(supabase),
      // Pending LESC (security_license) renewal submissions, company-wide —
      // exact-match filtered (status + one document type) so this is a cheap
      // index lookup, not a scan, and it isn't scope-bound: subtracting a few
      // extra out-of-scope ids from an already-scoped expired set below is
      // harmless, and skipping the scope filter here keeps the query simple.
      supabase
        .from('doc201_renewal_submissions')
        .select('employee_id, document_types!document_type_id!inner(key)')
        .eq('status', 'pending')
        .eq('document_types.key', 'security_license'),
    ])
    const employeeIds = empRows.map((e) => e.id)
    // Same predicate the dropped query pushed into SQL. Both sides are
    // 'YYYY-MM-DD' (a `date` column and a PHT date string), so lexicographic
    // `<` is chronological, and `<` matches the strict `.lt()` it replaces.
    const lescExpiredRows = empRows.filter(
      (e) => e.license_expiry_date != null && e.license_expiry_date < today,
    )
    // Narrowed at the query level, not fetched-then-filtered — only records
    // that are both expired AND not mid-renewal cross the wire.
    const records = await getDoc201Records(supabase, employeeIds, typeMap, {
      expiredBefore: today,
      excludePendingRenewal: true,
    })
    const expiredGuardIds = new Set(records.map((r) => r.employeeId))

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pendingLescIds = new Set(
      ((pendingLescRes.data ?? []) as any[]).map((r) => r.employee_id as string),
    )
    for (const r of lescExpiredRows) {
      if (!pendingLescIds.has(r.id)) expiredGuardIds.add(r.id)
    }

    return expiredGuardIds.size
  } catch (e) {
    console.error('[doc201] countGuardsWithExpiredDoc201 failed', { error: e })
    return 0
  }
}

export default async function HeaderBand({
  scopeIds,
  rawParams,
  basePath,
}: {
  scopeIds: string[]
  /** FULL raw searchParams (both tables' keys) so chip links preserve sibling state. */
  rawParams: Record<string, string | undefined>
  basePath: string
}) {
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  const plus7 = addDaysPHT(today, 7)

  const [
    pendingRes,
    awaitingReviewRes,
    outRes,
    upcomingRequestsRes,
    upcomingReturnsRes,
    expiredDoc201Count,
  ] = await Promise.all([
    // 1. Pending guard requests in scope.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('guard_requests')
      .select('id', { count: 'exact', head: true })
      // wide-scope-ok: supervisor-portal scope, max 26 detachments
      .in('detachment_id', scopeIds)
      .eq('status', 'pending'),
    // 2. Movements awaiting admin review in scope.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('guard_movement_reports')
      .select('id', { count: 'exact', head: true })
      // wide-scope-ok: supervisor-portal scope, max 26 detachments
      .in('detachment_id', scopeIds)
      .eq('review_status', 'pending'),
    // 3. Guards currently out, scoped by their (current) detachment. Count
    // source = employees.status — the authoritative signal for "is this
    // guard out right now". This can legitimately differ slightly from what
    // the mv_status=out chip-through filter shows on the Movements table
    // (which surfaces the *movement rows* of out-guards, filtered via the
    // records view's guard_status column) — e.g. a guard with no movement
    // row on file still counts here but has nothing to show there.
    // Documented deviation #6 in the plan.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('employees')
      .select('id', { count: 'exact', head: true })
      // wide-scope-ok: supervisor-portal scope, max 26 detachments
      .in('detachment_id', scopeIds)
      .in('status', EMPLOYEE_OUT_STATUSES as readonly string[]),
    // 4. Upcoming approved requests starting within the next 7 days.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('guard_requests')
      .select('id, request_type, start_date, employees!subject_guard_id(full_name)')
      // wide-scope-ok: supervisor-portal scope, max 26 detachments
      .in('detachment_id', scopeIds)
      .eq('status', 'approved')
      .gte('start_date', today)
      .lte('start_date', plus7)
      .order('start_date')
      .limit(10),
    // 5. Upcoming expected returns within the next 7 days.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('guard_movement_reports')
      .select('id, guard_id, expected_return')
      // wide-scope-ok: supervisor-portal scope, max 26 detachments
      .in('detachment_id', scopeIds)
      .in('review_status', ['acknowledged', 'deployed', 'borrowed'])
      .gte('expected_return', today)
      .lte('expected_return', plus7)
      .order('expected_return')
      .limit(10),
    // 6. Distinct in-scope guards with ≥1 expired 201 document (Task 14 —
    // see countGuardsWithExpiredDoc201 above for the count-semantics
    // rationale). Runs alongside the other five so it doesn't add serial
    // latency to the header band.
    countGuardsWithExpiredDoc201(supabase, scopeIds, today),
  ])

  const pendingCount = pendingRes.count ?? 0
  const awaitingReviewCount = awaitingReviewRes.count ?? 0
  const outCount = outRes.count ?? 0

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const upcomingRequestRows = (upcomingRequestsRes.data ?? []) as any[]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const upcomingReturnRows = (upcomingReturnsRes.data ?? []) as any[]

  // Hydrate guard names for the returns list. Guard ids are page-bounded to
  // ≤10 (the .limit(10) above), so a single .in() is safe — no chunking
  // needed (lib/supabase/chunked-in.ts is for unbounded id lists).
  const guardIds = Array.from(
    new Set(upcomingReturnRows.map((m) => m.guard_id as string).filter(Boolean)),
  )
  const { data: guardRows } = guardIds.length
    ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (supabase as any).from('employees').select('id, full_name').in('id', guardIds)
    : { data: [] as { id: string; full_name: string }[] }
  const nameById = new Map<string, string>(
    (guardRows ?? []).map((g: { id: string; full_name: string }) => [g.id, g.full_name]),
  )

  const upcomingRequests: UpcomingRequest[] = upcomingRequestRows.map((r) => ({
    id: r.id,
    guardName: r.employees?.full_name ?? 'Guard',
    requestType: r.request_type as RequestType,
    startDate: r.start_date,
  }))

  const upcomingReturns: UpcomingReturn[] = upcomingReturnRows.map((m) => ({
    id: m.id,
    guardName: nameById.get(m.guard_id) ?? 'Guard',
    expectedReturn: m.expected_return,
  }))

  const hasUpcoming = upcomingRequests.length > 0 || upcomingReturns.length > 0

  // Deep link to the 201 Files tab, scoped to the same detachments and
  // pre-filtered to Expired. `dets` (not `det`) is the accepted param for a
  // multi-detachment scope — confirmed against expiring-files/page.tsx's SP
  // type + resolveRosterScope's `dets.split(',')` parsing, which re-
  // intersects against the caller's own access, so a tampered scopeIds list
  // can't widen what the destination page shows.
  // Carries the header scope too, so arriving on 201 Files doesn't blank the
  // supervisor/client/view-as filters. `dets` is overridden with the RESOLVED
  // scope; that's a no-op when `det`/`sup` already pin it (they win in
  // resolveRosterScope's precedence) and the right widening when they don't.
  const doc201Href = portalScopeHref(
    `${PORTAL_BASE}/expiring-files`,
    rawParams,
    { dets: scopeIds.join(','), tab: 'expired' },
  )

  return (
    <div className="bg-white border border-gray-200 rounded-lg p-4">
      <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
        <div className="flex flex-wrap gap-2">
          <Chip
            href={buildHrefWithParams(basePath, rawParams, { rq_status: 'pending', rq_page: undefined })}
            count={pendingCount}
            text="pending requests"
          />
          <Chip
            href={buildHrefWithParams(basePath, rawParams, { mv_status: 'pending', mv_page: undefined })}
            count={awaitingReviewCount}
            text="movements awaiting review"
          />
          <Chip
            href={buildHrefWithParams(basePath, rawParams, { mv_status: 'out', mv_page: undefined })}
            count={outCount}
            text="guards currently out"
          />
          {/* Link, not a click-to-filter, unlike the three siblings above.
              Those chips filter THIS page's own tables (movement/request
              RECORDS). This chip counts GUARDS, and there is no "movement/
              request record where the guard has an expired 201 doc" filter
              that would mean anything over this data — a guard can have
              zero, one, or many movement/request rows independent of their
              201 status. So this chip instead deep-links to the guard-keyed
              201 Files tab, pre-filtered to Expired, for the same
              detachment scope. Do not "fix" this to match the sibling
              chips' in-place filter pattern — it would be filtering the
              wrong table. */}
          <Chip href={doc201Href} count={expiredDoc201Count} text="guards with expired 201 files" />
        </div>

        {hasUpcoming && (
          <div className="min-w-0 md:w-80 md:shrink-0">
            <h3 className="text-xs font-medium uppercase tracking-wide text-gray-500">
              Upcoming this week
            </h3>
            <ul className="mt-1.5 space-y-1 text-xs text-gray-700">
              {upcomingRequests.map((r) => (
                <li key={`rq-${r.id}`} className="truncate">
                  {r.guardName} — {REQUEST_TYPE_LABEL[r.requestType] ?? r.requestType} starts{' '}
                  {weekdayShort(r.startDate)} {mmdd(r.startDate)}
                </li>
              ))}
              {upcomingReturns.map((m) => (
                <li key={`mv-${m.id}`} className="truncate">
                  {m.guardName} — expected return {weekdayShort(m.expectedReturn)} {mmdd(m.expectedReturn)}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  )
}

/** Pulse placeholder matching HeaderBand's rough height — Task 9's Suspense fallback. */
export function HeaderBandSkeleton() {
  return (
    <div className="bg-white border border-gray-200 rounded-lg p-4 animate-pulse">
      <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
        <div className="flex flex-wrap gap-2">
          <div className="h-7 w-32 rounded-full bg-gray-100" />
          <div className="h-7 w-52 rounded-full bg-gray-100" />
          <div className="h-7 w-44 rounded-full bg-gray-100" />
          <div className="h-7 w-48 rounded-full bg-gray-100" />
        </div>
        <div className="w-full space-y-1.5 md:w-80 md:shrink-0">
          <div className="h-3 w-32 rounded bg-gray-100" />
          <div className="h-3 w-full rounded bg-gray-100" />
          <div className="h-3 w-5/6 rounded bg-gray-100" />
        </div>
      </div>
    </div>
  )
}
