// @vitest-environment jsdom
// The queue defined bulk Approve / Deny but never passed `bulkMode` to the shell,
// so no admin could ever tick a row or reach the bulk bar. This renders the REAL
// shell and pins the entry point: a "Select" toggle (reviewers only) that turns on
// row checkboxes — Pending only, since only a pending DMC can be bulk-decided —
// and reveals the bulk bar once a row is ticked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, fireEvent, screen, within, waitFor } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/admin/sa-payroll',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-actions', () => ({
  transitionSaPayrollDmc: vi.fn(),
  bulkReviewSaPayrollDmcs: vi.fn(),
  resolveSaPayrollApproveIds: vi.fn(),
  recountSaPayrollSelection: vi.fn(async () => 0),
}))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/export-actions', () => ({ exportSaPayrollRows: vi.fn(async () => []) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/SaPayrollFilters', () => ({ default: () => null }))
vi.mock('@/components/admin/queue-page/FilterBar', () => ({ default: () => null }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({
  useDisplayPrefs: () => ({ tableDensity: 'comfortable' }),
}))

import { recountSaPayrollSelection } from '@/app/dashboard/reports/admin/sa-payroll/queue-actions'
import SaPayrollClient from '@/app/dashboard/reports/admin/sa-payroll/SaPayrollClient'
import { SA_PAYROLL_SECTIONS, parseSaPayrollFilter } from '@/lib/sa-payroll/queue'
import type { SaPayrollRow } from '@/app/dashboard/reports/admin/sa-payroll/queue-config'

function row(id: string, queue_status: SaPayrollRow['queue_status'], name: string): SaPayrollRow {
  return {
    id, queue_status, sa_id: `sa-${id}`, sa_name: name, sa_guard_code: null,
    payroll_period_id: 'p1', period_code: '2026-10-A', period_start: '2026-10-01', period_end: '2026-10-15',
    period_deadline: '2026-10-16',
    total_mcdo_hours: 0, total_operation_hours: 0, total_admin_hours: 0, total_hours: 0,
    submitted_at: '2026-10-02T00:00:00Z', reviewed_at: null, reviewer_id: null, reviewer_name: null,
    reviewer_notes: null, provisional: null,
  }
}

const ROWS: Record<string, SaPayrollRow[]> = {
  pending: [row('pend-1', 'pending', 'Pia Pending'), row('pend-2', 'pending', 'Pablo Pending')],
  approved: [row('appr-1', 'approved', 'Ana Approved')],
  denied: [row('den-1', 'denied', 'Dan Denied')],
  draft: [row('dra-1', 'draft', 'Dee Draft')],
}

function mount(canReview: boolean, pendingMatching = 2) {
  return render(
    <SaPayrollClient
      sections={SA_PAYROLL_SECTIONS.map((statusId) => ({
        statusId, rows: ROWS[statusId] ?? [], totalRows: (ROWS[statusId] ?? []).length, page: 1,
      }))}
      perPage={25}
      sortRaw={null}
      filter={parseSaPayrollFilter({})}
      todayPht="2026-10-05"
      canReview={canReview}
      ownSaIds={[]}
      periods={[]}
      sas={[]}
      reviewers={[]}
      periodCounts={{}}
      saCounts={{}}
      lensCounts={{}}
      listsUnavailable={{ periods: false, sas: false, reviewers: false }}
      grandTotal={5}
      pendingMatching={pendingMatching}
      stats={{ pending: 2, drafts: 1, overdueDrafts: 0, oldestPendingSubmittedAt: null, oldestPendingUnavailable: false }}
      provisionalTruncated={0} pendingUnavailable={false}
      exportParams={{}}
      membershipKey="{}"
      exportFilename="sa-payroll.csv"
    />,
  )
}

afterEach(cleanup)
beforeEach(() => {
  cleanup()
  // jsdom has no matchMedia; the shell reads it for the desktop/card view switch.
  window.matchMedia = ((q: string) => ({
    matches: false, media: q, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})

describe('SaPayrollClient: Select mode', () => {
  // One synchronous test that renders the full queue shell and runs ~12 role
  // queries (getByRole computes accessible names across the whole table) — pure
  // CPU: ~0.4s warm, 1.7s inside a full-suite run, and over the 5s default on a
  // loaded machine (it timed out there). 30s keeps load from failing it.
  it('reviewer: Select toggle turns on Pending row checkboxes and the bulk bar appears on selection', { timeout: 30_000 }, () => {
    mount(true)
    const toggle = screen.getByRole('button', { name: 'Select' })
    // Query the toggle's own toolbar after each click, not the whole document: a whole-document
    // getByRole recomputes visibility + accessible name for every button in the table on each
    // call, and that is what pushed this test past its timeout on a loaded machine.
    const toolbar = toggle.parentElement as HTMLElement
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)

    fireEvent.click(toggle)

    const done = within(toolbar).getByRole('button', { name: 'Done selecting' })
    expect(done.getAttribute('aria-pressed')).toBe('true')
    // Pending rows (and their select-all) are selectable. Approved / Denied / Draft are not.
    const boxes = screen.getAllByRole('checkbox')
    expect(boxes.length).toBeGreaterThanOrEqual(2)
    for (const name of ['Ana Approved', 'Dan Denied', 'Dee Draft']) {
      const tr = screen.getAllByText(name)[0].closest('tr')
      expect(tr).not.toBeNull()
      expect(within(tr as HTMLElement).queryAllByRole('checkbox')).toHaveLength(0)
    }
    const pendingRow = screen.getAllByText('Pia Pending')[0].closest('tr') as HTMLElement
    const box = within(pendingRow).getByRole('checkbox')

    expect(screen.queryByText('1 selected')).toBeNull()
    fireEvent.click(box)
    const bar = screen.getByText('1 selected').closest('div') as HTMLElement
    expect(within(bar).getByRole('button', { name: 'Approve' })).toBeTruthy()
    expect(within(bar).getByRole('button', { name: 'Deny' })).toBeTruthy()

    // Leaving select mode hides the checkboxes again.
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Done selecting' }))
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    expect(within(toolbar).getByRole('button', { name: 'Select' })).toBeTruthy()
  })

  it('non-reviewer: no Select toggle and no checkboxes', () => {
    mount(false)
    expect(screen.queryByRole('button', { name: 'Select' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Done selecting' })).toBeNull()
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
  })
})

// "Select all N matching" -> untick a row -> Approve: the commit dialog's live recount is the
// ELIGIBLE count (server resolver: pending, minus unticked, minus own), not a pending-only
// count that ignores the unticked rows. The dialog hands the live selection to the action.
describe('SaPayrollClient: select-all recount', () => {
  const recountMock = vi.mocked(recountSaPayrollSelection)

  async function openApproveDialog() {
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    const pendingRow = (name: string) => screen.getAllByText(name)[0].closest('tr') as HTMLElement
    fireEvent.click(within(pendingRow('Pia Pending')).getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: /Select all 50 DMCs matching/ }))
    // Untick one row: it becomes an exclusion the recount must honour.
    fireEvent.click(within(pendingRow('Pablo Pending')).getByRole('checkbox'))
    fireEvent.click(within(screen.getByText(/\d+ selected/).closest('div') as HTMLElement).getByRole('button', { name: 'Approve' }))
    return await screen.findByRole('dialog')
  }

  beforeEach(() => { recountMock.mockReset() })

  it('passes the live filter-mode selection (with the unticked id) to recountSelection, and shows its number', { timeout: 30_000 }, async () => {
    recountMock.mockResolvedValue(20)
    mount(true, 50)
    const dialog = await openApproveDialog()
    await waitFor(() => expect(recountMock).toHaveBeenCalledWith({ mode: 'filter', filter: {}, excludedIds: ['pend-2'] }))
    await waitFor(() => expect(within(dialog).getByText(/Approve 20 DMCs/)).toBeTruthy())
  })

  it('a recount of 30 (> 25) shows the typed-count gate; a recount of 20 does not (same totalMatching)', { timeout: 30_000 }, async () => {
    recountMock.mockResolvedValue(30)
    mount(true, 50)
    const dialog = await openApproveDialog()
    expect(await within(dialog).findByLabelText(/type 30 to confirm/i)).toBeTruthy()
    cleanup()

    recountMock.mockReset().mockResolvedValue(20)
    mount(true, 50)
    const dialog2 = await openApproveDialog()
    await waitFor(() => expect(within(dialog2).getByText(/Approve 20 DMCs/)).toBeTruthy())
    expect(within(dialog2).queryByLabelText(/to confirm/i)).toBeNull()
    expect((within(dialog2).getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('a rejecting recount shows the recount error and Confirm stays disabled', { timeout: 30_000 }, async () => {
    recountMock.mockRejectedValue(new Error('boom'))
    mount(true, 50)
    const dialog = await openApproveDialog()
    expect(await within(dialog).findByText(/Couldn.t recount the selection/)).toBeTruthy()
    expect((within(dialog).getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
