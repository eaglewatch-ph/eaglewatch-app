// @vitest-environment jsdom
// SA Payroll's select-all `filter` is `exportParams`, which carries `sort`. Re-sorting must NOT clear a
// select-all (the sort does not change which DMCs match); changing a MEMBERSHIP param must (the shell compares
// `membershipKey`, built on the server from `filterParams(filter)` only).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, fireEvent, screen, within, waitFor } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/admin/sa-payroll',
  useSearchParams: () => new URLSearchParams(),
}))
const h = vi.hoisted(() => ({ deny: vi.fn() }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-actions', () => ({
  transitionSaPayrollDmc: vi.fn(),
  bulkReviewSaPayrollDmcs: (...a: unknown[]) => h.deny(...a),
  resolveSaPayrollApproveIds: vi.fn(),
  recountSaPayrollSelection: vi.fn(async () => 30),
}))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/export-actions', () => ({ exportSaPayrollRows: vi.fn(async () => []) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/SaPayrollFilters', () => ({ default: () => null }))
vi.mock('@/components/admin/queue-page/FilterBar', () => ({ default: () => null }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))

import SaPayrollClient from '@/app/dashboard/reports/admin/sa-payroll/SaPayrollClient'
import { SA_PAYROLL_SECTIONS, filterParams, parseSaPayrollFilter } from '@/lib/sa-payroll/queue'
import { stableFilterKey } from '@/components/admin/queue-page/bulk-selection'
import type { SaPayrollRow } from '@/app/dashboard/reports/admin/sa-payroll/queue-config'

function row(id: string, name: string): SaPayrollRow {
  return {
    id, queue_status: 'pending', sa_id: `sa-${id}`, sa_name: name, sa_guard_code: null,
    payroll_period_id: 'p1', period_code: '2026-10-A', period_start: '2026-10-01', period_end: '2026-10-15',
    period_deadline: '2026-10-16',
    total_mcdo_hours: 0, total_operation_hours: 0, total_admin_hours: 0, total_hours: 0,
    submitted_at: '2026-10-02T00:00:00Z', reviewed_at: null, reviewer_id: null, reviewer_name: null,
    reviewer_notes: null, provisional: null,
  }
}
const ROWS = [row('pend-1', 'Pia Pending'), row('pend-2', 'Pablo Pending')]

/** What page.tsx builds: exportParams = membership params + sort; membershipKey = membership params only. */
function pageProps(q: Record<string, string>, sort?: string) {
  const filter = parseSaPayrollFilter(q)
  return {
    filter,
    exportParams: { ...filterParams(filter), ...(sort ? { sort } : {}) } as Record<string, string | undefined>,
    membershipKey: stableFilterKey(filterParams(filter)),
    sortRaw: sort ?? null,
  }
}

function tree(p: ReturnType<typeof pageProps>) {
  return (
    <SaPayrollClient
      sections={SA_PAYROLL_SECTIONS.map((statusId) => ({
        statusId, rows: statusId === 'pending' ? ROWS : [], totalRows: statusId === 'pending' ? 2 : 0, page: 1,
      }))}
      perPage={25}
      sortRaw={p.sortRaw}
      filter={p.filter}
      todayPht="2026-10-05"
      canReview
      ownSaIds={[]}
      periods={[]}
      sas={[]}
      reviewers={[]}
      periodCounts={{}}
      saCounts={{}}
      lensCounts={{}}
      listsUnavailable={{ periods: false, sas: false, reviewers: false }}
      grandTotal={50}
      pendingMatching={50}
      stats={{ pending: 50, drafts: 0, overdueDrafts: 0, oldestPendingSubmittedAt: null, oldestPendingUnavailable: false }}
      provisionalTruncated={0} pendingUnavailable={false}
      exportParams={p.exportParams}
      membershipKey={p.membershipKey}
      exportFilename="sa-payroll.csv"
    />
  )
}

const pendingRow = (name: string) => screen.getAllByText(name)[0].closest('tr') as HTMLElement

function enterSelectAll() {
  fireEvent.click(screen.getByRole('button', { name: 'Select' }))
  fireEvent.click(within(pendingRow('Pia Pending')).getByRole('checkbox'))
  fireEvent.click(screen.getByRole('button', { name: /Select all 50 DMCs matching/ }))
  expect(screen.getByText(/All 50 DMCs matching/)).toBeTruthy()
}

beforeEach(() => {
  cleanup()
  h.deny.mockReset().mockResolvedValue({ ok: true })
  window.matchMedia = ((q: string) => ({
    matches: false, media: q, onchange: null, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})
afterEach(cleanup)

describe('SaPayrollClient: select-all across a re-sort', () => {
  it('changing only `sort` keeps select-all, and Deny receives a filter-mode selection', { timeout: 30_000 }, async () => {
    const view = render(tree(pageProps({ q: 'dela' })))
    enterSelectAll()

    view.rerender(tree(pageProps({ q: 'dela' }, 'total_hours:desc')))
    expect(screen.getByText(/All 50 DMCs matching/)).toBeTruthy()

    fireEvent.click(within(screen.getByText(/\d+ selected/).closest('div') as HTMLElement).getByRole('button', { name: 'Deny' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByPlaceholderText(/Required/), { target: { value: 'no' } })
    await waitFor(() => expect(within(dialog).getByLabelText(/type 30 to confirm/i)).toBeTruthy())
    fireEvent.change(within(dialog).getByLabelText(/type 30 to confirm/i), { target: { value: '30' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Deny' }))
    await waitFor(() => expect(h.deny).toHaveBeenCalled())
    const [selection, decision, reason] = h.deny.mock.calls[0]
    expect(selection).toMatchObject({ mode: 'filter', excludedIds: [] })
    expect(decision).toBe('denied')
    expect(reason).toBe('no')
  })

  it('changing a MEMBERSHIP param (the search) clears select-all', { timeout: 30_000 }, () => {
    const view = render(tree(pageProps({ q: 'dela' })))
    enterSelectAll()
    view.rerender(tree(pageProps({ q: 'cruz' })))
    expect(screen.queryByText(/All 50 DMCs matching/)).toBeNull()
    expect(screen.queryByText(/\d+ selected/)).toBeNull()
  })

  it('the page builds the membership key from filterParams only (no sort)', () => {
    const a = pageProps({ q: 'dela' }, 'total_hours:asc')
    const b = pageProps({ q: 'dela' }, 'sa_name:desc')
    expect(a.membershipKey).toBe(b.membershipKey)
    expect(a.exportParams).not.toEqual(b.exportParams)
    expect(a.membershipKey).not.toMatch(/sort/)
  })
})
