import Link from 'next/link'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { redirectToVisibleTabIfDenied } from '../../hub-access'
import { canEditSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import {
  REVIEW_FILTER_LABELS,
  SHIFT_FEED_PAGE_SIZE,
  SHIFT_FEED_SCAN_CAP,
  paginateFeed,
  parseShiftFeedFilters,
  shiftFeedQuery,
  type ReviewFilter,
} from '@/lib/shift-audit/shift-change-feed'
import { readOrderRows, shiftHours, type ShiftHours } from '@/lib/shift-audit/order-hours'
import { loadShiftChangeFeed, type ShiftChangeFeed } from './load-shift-changes'
import ShiftChangesTable from './ShiftChangesTable'

export const metadata = { title: 'Shift-time changes' }
export const dynamic = 'force-dynamic'

const BASE = '/dashboard/admin/clients/idof/shift-changes'

const INPUT = `${TAP_SELECT_MD} rounded-md border border-gray-300 bg-white px-2 text-sm`

export default async function ShiftChangesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  // The 'clients' view gate also comes from this tab's layout.tsx; repeated
  // here because Next renders a page and its layout concurrently. The steer
  // runs first for the same reason (a reports-admin-only admin is sent to
  // Augmentation rather than bounced to /dashboard by the gate below).
  await redirectToVisibleTabIfDenied('clients')
  const access = await requireAdminSection('clients')
  // Only hides the review buttons: the actions re-check Clients edit access themselves.
  const canReview = canEditSection(access, 'clients') && access.isAdmin
  const filters = parseShiftFeedFilters(await searchParams, getRequestTodayPHT())

  let feed: ShiftChangeFeed | null = null
  let failed = false
  try {
    feed = await loadShiftChangeFeed(await createClient(), filters)
  } catch (e) {
    // fetchAllRows / selectAllInChunks throw on a failed read; the detail stays
    // in the server log, the admin gets an honest notice (never raw DB text).
    console.error('[shift-changes] load failed', e)
    failed = true
  }

  const paged = feed ? paginateFeed(feed.rows, filters.page) : null

  // Each changed shift's new hours against the guard order: one read for this page's stores. The order is TODAY's, not the
  // one in force when the change was saved; a failed read stays "could not check" (rates null).
  let hourChecks: Record<string, ShiftHours[]> = {}
  if (paged?.rows.length) {
    const today = getRequestTodayPHT()
    const orders = await readOrderRows(await createClient(), [...new Set(paged.rows.map((r) => r.detachmentId))], today)
    hourChecks = Object.fromEntries(paged.rows.map((r) => [
      r.id,
      (['ds', 'ns'] as const)
        .filter((shift) => r.changes.some((c) => c.field.startsWith(`duty_${shift}_`)))
        .map((shift) => shiftHours(
          orders && (orders.get(r.detachmentId) ?? []), shift,
          r.newTimes[`duty_${shift}_start`] ?? null, r.newTimes[`duty_${shift}_end`] ?? null, today,
        )),
    ]))
  }

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Shift-time changes</h2>
        <p className="mt-1 text-sm text-gray-600">
          Every change to a detachment&apos;s day / night shift start and end times, across all detachments, newest first.
          Security Assistants save these directly, so this is where you review them after the fact.
          Each new shift length is set against the guard order as it stands today.
        </p>
        {/* The list's own gate is requireAdmin. */}
        {access.isAdmin && (
          <Link href="/dashboard/admin/anomalies/idof-hours-drift" className={cn(TAP_MD, 'inline-flex items-center text-sm text-link hover:underline')}>
            See every store whose shift hours differ from the order
          </Link>
        )}
        {feed && (
          <p className="mt-2 text-sm font-medium text-gray-800" data-testid="shift-changes-needs-review">
            {/* A truncated scan only saw the newest changes, so its count is a floor, never the total. */}
            {feed.truncated
              ? feed.needsReviewCount === 0
                ? `None need review among the newest ${SHIFT_FEED_SCAN_CAP.toLocaleString('en-PH')} changes — older changes were not scanned.`
                : `${feed.needsReviewCount.toLocaleString('en-PH')}+ need review (at least — older changes were not scanned)`
              : `${feed.needsReviewCount.toLocaleString('en-PH')} need review`}
          </p>
        )}
      </div>

      <form method="get" action={BASE} className="flex flex-wrap items-end gap-3 rounded-xl border border-gray-200 bg-white p-3">
        <label className="text-xs text-gray-600">
          <span className="block mb-1">From</span>
          <input type="date" name="from" defaultValue={filters.from} className={cn(TAP_MD, INPUT)} />
        </label>
        <label className="text-xs text-gray-600">
          <span className="block mb-1">To</span>
          <input type="date" name="to" defaultValue={filters.to} className={cn(TAP_MD, INPUT)} />
        </label>
        <label className="text-xs text-gray-600">
          <span className="block mb-1">Client</span>
          <select name="client" defaultValue={filters.client ?? ''} className={cn(INPUT, 'min-w-44')}>
            <option value="">All clients</option>
            {(feed?.clients ?? []).map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </label>
        <label className="text-xs text-gray-600">
          <span className="block mb-1">Changed by</span>
          <select name="by" defaultValue={filters.by} className={INPUT}>
            <option value="sa">SAs (not admins)</option>
            <option value="admin">Admins</option>
            <option value="any">Anyone</option>
          </select>
        </label>
        <label className="text-xs text-gray-600">
          <span className="block mb-1">Review</span>
          <select name="review" defaultValue={filters.review} className={INPUT}>
            {(['needs', 'reviewed', 'all'] as ReviewFilter[]).map((v) => (
              <option key={v} value={v}>{REVIEW_FILTER_LABELS[v]}</option>
            ))}
          </select>
        </label>
        <label className="text-xs text-gray-600">
          <span className="block mb-1">Detachment</span>
          <input type="search" name="q" defaultValue={filters.q} maxLength={80} placeholder="Name or code" className={cn(TAP_MD, INPUT, 'w-48')} />
        </label>
        <button type="submit" className={cn(TAP_MD, 'inline-flex items-center rounded-md bg-gray-900 px-4 text-sm font-medium text-white')}>Apply</button>
        <a href={`${BASE}/export?${shiftFeedQuery(filters, 1)}`} className={cn(TAP_MD, 'inline-flex items-center rounded-md border border-gray-300 bg-white px-3 text-sm text-gray-800')}>Export CSV</a>
        <Link href={BASE} className={cn(TAP_MD, 'inline-flex items-center px-2 text-sm text-gray-600 underline')}>Reset</Link>
      </form>

      {failed && (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          Couldn&apos;t load the shift-time history just now, so nothing below is a real &ldquo;no changes&rdquo;. Reload the page; if it keeps happening, tell the developers.
        </p>
      )}

      {feed?.truncated && (
        <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          This date range holds more than {SHIFT_FEED_SCAN_CAP.toLocaleString('en-PH')} changes, so only the newest{' '}
          {SHIFT_FEED_SCAN_CAP.toLocaleString('en-PH')} were scanned. Narrow the dates to see older ones.
        </p>
      )}

      {paged && feed && (
        <>
          <p className="text-sm text-gray-600" data-testid="shift-changes-count">
            {paged.total === 0
              ? 'Showing 0 changes'
              : `Showing ${(paged.page - 1) * SHIFT_FEED_PAGE_SIZE + 1}–${(paged.page - 1) * SHIFT_FEED_PAGE_SIZE + paged.rows.length} of ${paged.total.toLocaleString('en-PH')} changes`}
            {feed.truncated ? ` (newest ${SHIFT_FEED_SCAN_CAP.toLocaleString('en-PH')} scanned)` : ''}
          </p>

          {paged.total === 0 ? (
            <p className="rounded-xl border border-gray-200 bg-white px-4 py-8 text-center text-sm text-gray-500">
              No shift-time changes match these filters.
            </p>
          ) : (
            <ShiftChangesTable rows={paged.rows} canReview={canReview} hourChecks={hourChecks} />
          )}

          {paged.totalPages > 1 && (
            <nav aria-label="Pagination" className="flex items-center justify-between text-sm">
              {paged.page > 1 ? (
                <Link href={`${BASE}?${shiftFeedQuery(filters, paged.page - 1)}`} className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:underline')}>← Newer</Link>
              ) : <span />}
              <span className="text-gray-500">Page {paged.page} of {paged.totalPages}</span>
              {paged.page < paged.totalPages ? (
                <Link href={`${BASE}?${shiftFeedQuery(filters, paged.page + 1)}`} className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:underline')}>Older →</Link>
              ) : <span />}
            </nav>
          )}
        </>
      )}
    </div>
  )
}
