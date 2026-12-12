// app/dashboard/admin/clients/idof/(hub)/(ledger)/HistorySection.tsx
//
// The ledger body (filters, table, pagination, CSV export link) shared by the
// History Log tab ((ledger)/page.tsx) and the Waiting on Accounting tab
// ((ledger)/waiting-on-accounting/page.tsx). The second tab is the same
// ledger with the "sent to Accounting 7+ days ago, not yet acknowledged"
// filter always on, so it is one component with a `waitingOnly` switch rather
// than a copy of the page.
//
// Async server component, no 'use client' — render it as a JSX sibling of
// <LedgerHeader /> (never awaited by the page) so the two fetches run
// concurrently.
import Link from 'next/link'
import { requireLedgerAccess } from './ledger-gate'
import { createAdminClient } from '@/lib/supabase/admin'
import { parseHistoryFilters, activeFilterChips, WAITING_ON_ACCOUNTING_DAYS } from '@/lib/idof/history-filters'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadIdofHistory } from '@/lib/idof/history-query'
import { loadIdofYears } from '@/lib/idof/yearly-query'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { HistoryFilters } from '../../HistoryFilters'
import { HistoryTableClient } from '../../HistoryTableClient'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const PAGE_SIZE = 25

export const HISTORY_BASE_PATH = '/dashboard/admin/clients/idof'
export const WAITING_BASE_PATH = '/dashboard/admin/clients/idof/waiting-on-accounting'

export async function HistorySection({
  params,
  waitingOnly = false,
}: {
  params: Record<string, string | string[] | undefined>
  /** Waiting on Accounting tab: the waiting predicate is applied whatever the URL says. */
  waitingOnly?: boolean
}) {
  // Reads the ledger with the service-role client and renders concurrently with
  // the layout, so it gates itself (covers both ledger tabs).
  await requireLedgerAccess()

  const basePath = waitingOnly ? WAITING_BASE_PATH : HISTORY_BASE_PATH
  const parsed = parseHistoryFilters(params)
  // The History Log never filters on waiting (a legacy ?waiting=1 is redirected to the tab before this renders);
  // the tab always does.
  const filters = { ...parsed, waitingOnAccounting: waitingOnly }
  const page = Math.max(1, parseInt(typeof params.page === 'string' ? params.page : '1', 10) || 1)
  const { rows, count } = await loadIdofHistory(filters, page, PAGE_SIZE, getRequestTodayPHT())

  // Resolve client + detachment name maps for the filter dropdowns + chips.
  const admin = createAdminClient()
  const [{ data: clients }, { data: dets }, years] = await Promise.all([
    (admin as any).from('clients').select('id,name').order('name'),
    (admin as any).from('detachments').select('id,name').in('status', [...DETACHMENT_ACTIVE_STATUSES]).order('name').limit(1000),
    loadIdofYears(),
  ])
  const clientNames: Record<string, string> = Object.fromEntries((clients ?? []).map((c: any) => [c.id, c.name]))
  const detachmentNames: Record<string, string> = Object.fromEntries((dets ?? []).map((d: any) => [d.id, d.name]))
  const chips = activeFilterChips(filters, { clientNames, detachmentNames })

  const totalPages = Math.max(1, Math.ceil(count / PAGE_SIZE))
  const offset = (page - 1) * PAGE_SIZE

  function pageHref(p: number) {
    const q = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) if (typeof v === 'string' && k !== 'page' && k !== 'tab') q.set(k, v)
    q.set('page', String(p))
    return `${basePath}?${q.toString()}`
  }

  return (
    <>
      {waitingOnly && (
        <p className="text-sm text-gray-600 mb-3">
          IDOF lines sent to Accounting {WAITING_ON_ACCOUNTING_DAYS}+ days ago that Accounting has not yet acknowledged.
        </p>
      )}
      <HistoryFilters
        clients={(clients ?? []).map((c: any) => ({ id: c.id, name: c.name }))}
        detachments={(dets ?? []).map((d: any) => ({ id: d.id, name: d.name }))}
        chips={chips}
        initial={filters}
        years={years}
        basePath={basePath}
      />
      <HistoryTableClient rows={rows} waitingOnly={waitingOnly} />
      <div className="flex items-center justify-between text-xs text-gray-500 mt-3">
        <span>{count === 0 ? '0 rows' : `${offset + 1}–${Math.min(offset + PAGE_SIZE, count)} of ${count.toLocaleString()}`}</span>
        <div className="flex items-center gap-3">
          <Link href={pageHref(Math.max(1, page - 1))} aria-disabled={page <= 1} className={cn(TAP_MD, `inline-flex items-center focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded ${page <= 1 ? 'opacity-40 pointer-events-none' : 'hover:underline'}`)}>‹ Prev</Link>
          <span className="tabular-nums">Page {page} of {totalPages}</span>
          <Link href={pageHref(Math.min(totalPages, page + 1))} aria-disabled={page >= totalPages} className={cn(TAP_MD, `inline-flex items-center focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded ${page >= totalPages ? 'opacity-40 pointer-events-none' : 'hover:underline'}`)}>Next ›</Link>
        </div>
      </div>
    </>
  )
}
