// app/dashboard/admin/deployment/guard-movement/borrowed/page.tsx
//
// Spec B (B2) — Borrowed Guards tab. Server Component: fetches active borrowed
// loans from guard_movement_reports (movement_type='on_duty_borrowed',
// review_status='borrowed') and renders BorrowedView with plain data props.
// RSC boundary: only plain strings/null cross into BorrowedView.
//
// Task 9 additions:
//   - getAdminAccess + canEditSection → plumb isSuperAdmin + canEdit into view.
//   - getCoverageForDetachments({ withRelievers: true }) keyed on the BORROWING
//     detachment id — a borrowed guard affects the borrowing site's coverage.
//   - borrowingDetId added to each row (was fetched but dropped in the flatten).
//
// 3b-1 B3: home:detachments!prior_detachment_id also reads status + end_date; homeClosed on an OPEN loan whose home store is terminated
//   (the "Home store closed" chip), so the admin sees before "Return now" that it will offer "Return without a store".
//
// PR 4b additions:
//   - guard_id on each row, and each row's count of the guard's OPEN loans (one bounded read, lib/movements/open-loans.ts): a guard with
//     two or more cannot be returned with "Return now", and the row says so before the click.
//   - Task 12: safeCancel on the one row of a two-loan chain whose cancel is provably safe (lib/movements/safe-cancel-loan.ts).
//   - guardStatus on each active row (loadGuardStatuses): "Return now" says so when the guard is no longer borrowed (the return only closes the loan).
//   - the main query's own error renders an error state instead of an empty table.
//   - returned_by on each row; submitter and returner names come from ONE resolveUserNames call (chunked), so a returned loan shows
//     "Returned by {name} on {date}".

import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import GuardMovementTabBarLive from '@/components/nav/GuardMovementTabBarLive'
import GuardMovementFilterControls from '@/components/movements/GuardMovementFilterControls'
import NewMovementButton from '../tracker/NewMovementButton'
import BorrowedView from '@/components/admin/movements/BorrowedView'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { getCoverageForDetachments } from '@/lib/detachments/coverage'
import { movementCoverageFields } from '@/lib/movements/pool-coverage-row'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { resolveUserNames } from '@/lib/movements/resolve-user-names'
import { reviewPlacementHref } from '@/lib/notifications/admin-notification-href'
import { needsPlacementReview } from '@/lib/movements/borrowed'
import { countOpenLoansByGuard, loadGuardStates, loadGuardStatuses, loadOpenLoanRows, loadSafeCancels, openLoanCountFor, type SafeCancel } from '@/lib/movements/open-loans'

export const metadata = { title: 'Borrowed guards' }


export const dynamic = 'force-dynamic'

const FILTERS = ['active', 'overdue', 'returned', 'all'] as const

type SearchParams = Promise<{
  /** The loan bucket. Absent (or not one of the four) = the view's own default: Overdue when it has rows, else Active. */
  filter?: string
  /** Borrowing detachment id — carried over from the tab bar; applied SERVER-SIDE
   *  as .eq('borrowed_to_detachment_id', det). */
  det?: string
  /** Free-text search (name/code) — passed to BorrowedView and applied there as
   *  a client-side substring filter alongside the active/overdue/returned bucket. */
  q?: string
}>

async function loadNewMovementDetachments(supabase: Awaited<ReturnType<typeof createClient>>): Promise<{ id: string; name: string }[] | null> {
  // The button is optional chrome: a failed or thrown read drops it and never takes the page down with it.
  try {
    const { data, error } = await supabase.from('detachments').select('id, name').neq('status', 'terminated').order('name')
    if (error) {
      console.error('[borrowed] detachments read failed', { code: error.code })
      return null
    }
    return (data ?? []) as { id: string; name: string }[]
  } catch {
    console.error('[borrowed] detachments read threw')
    return null
  }
}

export default async function BorrowedPage({ searchParams }: { searchParams: SearchParams }) {
  const { filter: filterParam, det, q = '' } = await searchParams
  // Pass the bucket only when the URL names a valid one: an Out Guards deep link (?filter=overdue) wins, a bare visit gets the default.
  const filter = FILTERS.find((f) => f === filterParam)
  const supabase = await createClient()

  // RBAC snapshot — cached per-request (no extra round-trip).
  const access = await getAdminAccess()
  const isSuperAdmin = access?.isSuperAdmin ?? false
  const canEdit = canEditSection(access, 'deployment')
  // "+ New movement" (editors only) opens the quick-file modal, which needs the open detachments; null on a failed read = no button.
  const newMovementDetachments = canEdit ? loadNewMovementDetachments(supabase) : Promise.resolve(null)

  // Dual-FK embeds required: guard_movement_reports has multiple FKs to
  // detachments (detachment_id + prior_detachment_id + borrowed_to_detachment_id)
  // and to employees (guard_id + reviewer_id etc.) — use explicit FK hint to
  // avoid PGRST201 (CLAUDE.md §19 / invariant #10).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let query = (supabase as any)
    .from('guard_movement_reports')
    .select(`
      id,
      guard_id,
      effective_date,
      expected_return,
      returned_at,
      notes,
      reviewer_notes,
      created_at,
      submitted_by,
      returned_by,
      return_status_audit_id,
      prior_detachment_id,
      borrowed_to_detachment_id,
      guard:employees!guard_id(full_name, guard_code),
      home:detachments!prior_detachment_id(name, status, end_date),
      borrowing:detachments!borrowed_to_detachment_id(name)
    `)
    .eq('movement_type', 'on_duty_borrowed')
    .eq('review_status', 'borrowed')
    .order('expected_return', { ascending: true })

  // Detachment filter targets the BORROWING detachment (the site a guard is
  // borrowed INTO), NOT the guard's home/prior detachment. Applied server-side
  // so the coverage/submitter batches below only run over the filtered set.
  if (det) query = query.eq('borrowed_to_detachment_id', det)

  const { data, error: loansError } = await query
  if (loansError) {
    // Constant line (h14); the database text never reaches the page (h34).
    console.error('[borrowed] loans read failed')
    return (
      <div className={cn(WIDE_PAGE, 'space-y-4 py-6')}>
        <GuardMovementTabBarLive today={getRequestTodayPHT()} />
        <h1 className="text-xl md:text-2xl font-semibold text-gray-900">Borrowed guards</h1>
        <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          Could not load the borrowed guards. Refresh the page to try again.
        </p>
      </div>
    )
  }

  const detachments = await newMovementDetachments

  // Flatten to plain-data props so the RSC boundary stays serializable.
  // borrowingDetId is preserved so the coverage map can key on it below.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rawRows = ((data ?? []) as any[]).map((r) => ({
    id: r.id as string,
    guardId: r.guard_id as string,
    guardName: (r.guard?.full_name as string | null) ?? '—',
    guardCode: (r.guard?.guard_code as string | null) ?? '',
    homeName: (r.home?.name as string | null) ?? '—',
    homeDetId: (r.prior_detachment_id as string | null) ?? null,
    // B3 (closed-store checks): an OPEN loan whose home store is terminated. Read-time only, no column; the closing day rides along.
    homeClosed: !r.returned_at && r.home?.status === 'terminated' ? { endDate: (r.home.end_date as string | null) ?? null } : null,
    borrowingName: (r.borrowing?.name as string | null) ?? '—',
    borrowingDetId: (r.borrowed_to_detachment_id as string | null) ?? null,
    priorDetId: (r.prior_detachment_id as string | null) ?? null,
    outDate: (r.effective_date as string | null) ?? null,
    expectedReturn: (r.expected_return as string | null) ?? null,
    returnedAt: (r.returned_at as string | null) ?? null,
    notes: (r.notes as string | null) ?? null,
    reviewerNotes: (r.reviewer_notes as string | null) ?? null,
    createdAt: (r.created_at as string | null) ?? null,
    submittedBy: (r.submitted_by as string | null) ?? null,
    returnedBy: (r.returned_by as string | null) ?? null,
    returnStatusAuditId: (r.return_status_audit_id as number | string | null) ?? null,
  }))

  // Resolve submitted_by (the Copy-details "Submitted By" line) and returned_by (the "Returned by" line) in ONE chunked call
  // (h12): employees.user_id first, profiles fallback (the records page resolver). A NULL returned_by is never sent.
  const userIds = [...new Set(rawRows.flatMap((r) => [r.submittedBy, r.returnedBy]).filter(Boolean) as string[])]
  const userNames = await resolveUserNames(supabase, userIds)

  // Reliever/MDDBDO coverage — batched, deduped. Keyed on the BORROWING
  // detachment because that's the site whose relief pool is affected.
  const borrowingDetIds = [...new Set(rawRows.map((r) => r.borrowingDetId).filter(Boolean) as string[])]
  const coverageMap = await getCoverageForDetachments(supabase, borrowingDetIds, getRequestTodayPHT(), { withRelievers: true })

  // Open loans per visible guard (any detachment, so the ?det= filter cannot hide a sibling loan). Advisory: null on a failed read.
  const openLoanRows = await loadOpenLoanRows(supabase, [...new Set(rawRows.map((r) => r.guardId).filter(Boolean))])
  const openLoanCounts = openLoanRows ? countOpenLoansByGuard(openLoanRows) : null
  // The one-click "Cancel this loan": only on the loan whose cancel is provably safe (exactly two open loans in a chain; Task 12).
  const safeCancels = openLoanRows ? await loadSafeCancels(supabase, openLoanRows) : new Map<string, SafeCancel>()

  // The guards' current status (active loans only), so "Return now" does not promise a restore for a guard who is no longer borrowed.
  // Advisory: unknown -> null -> the usual text; the database decides at click time.
  const guardStatuses = await loadGuardStatuses(supabase, [...new Set(rawRows.filter((r) => !r.returnedAt).map((r) => r.guardId).filter(Boolean))])

  // Returned loans: where the guard is now, so a loan closed WITHOUT moving the guard offers "Review placement" (#1907). Advisory.
  const returnedGuardStates = await loadGuardStates(supabase, [...new Set(rawRows.filter((r) => r.returnedAt).map((r) => r.guardId).filter(Boolean))])

  // Attach relievers + today coverage (plain data) to each row.
  const rows = rawRows.map((r) => {
    return {
      ...r,
      guardStatus: guardStatuses.get(r.guardId) ?? null,
      placementReviewHref: needsPlacementReview({ returned_at: r.returnedAt, prior_detachment_id: r.priorDetId, return_status_audit_id: r.returnStatusAuditId }, returnedGuardStates.get(r.guardId))
        ? reviewPlacementHref(r.guardId)
        : null,
      openLoanCount: openLoanCountFor(openLoanCounts, r.guardId),
      safeCancel: safeCancels.get(r.id) ?? null,
      submittedByName: r.submittedBy ? (userNames.get(r.submittedBy) ?? null) : null,
      returnedByName: r.returnedBy ? (userNames.get(r.returnedBy) ?? null) : null,
      // Admin page: a sub borrowing site shows its POOL's figures, labelled (spec §6.2/§8).
      ...movementCoverageFields(r.borrowingDetId ? coverageMap.get(r.borrowingDetId) : undefined),
    }
  })

  return (
    <div className={cn(WIDE_PAGE, 'space-y-4 py-6')}>
      <GuardMovementTabBarLive today={getRequestTodayPHT()} />
      <div>
        <h1 className="text-xl md:text-2xl font-semibold text-gray-900">Borrowed guards</h1>
        <p className="text-sm text-gray-500">
          Guards on loan to another detachment. They return automatically each night after their due date; use Return now or Action ··· to act early.
        </p>
      </div>
      {/* Shared auto-applying search + type-ahead DetachmentPicker. Client
          component (URL-driven via router.replace) rendered from this server
          page — writes ?q= (name/code) and ?det= (borrowing detachment). No
          resetParams: Borrowed paginates client-side, not via URL params. */}
      <GuardMovementFilterControls
        showSearch
        searchPlaceholder="Search name or code…"
        showDetachment
        detLabel="Borrowing detachment"
        extraSlots={detachments ? <NewMovementButton detachments={detachments} /> : undefined}
      />
      <BorrowedView
        rows={rows}
        today={getRequestTodayPHT()}
        filter={filter}
        search={q}
        isSuperAdmin={isSuperAdmin}
        canEdit={canEdit}
      />
    </div>
  )
}
