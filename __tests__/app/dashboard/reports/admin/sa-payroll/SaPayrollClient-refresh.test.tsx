// @vitest-environment jsdom
// One render per decision: the queue actions no longer revalidatePath (the
// action response would carry a full re-render of the route), so the client's
// refresh (safeRefresh) on `ok` is now the ONLY thing that refreshes the list. This
// pins it: a successful decision refreshes exactly once, a refused one never.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import type { QueuePageConfig } from '@/components/admin/queue-page/types'
import type { BulkSelection } from '@/components/admin/queue-page/bulk-selection'
import BulkActionBar from '@/components/admin/queue-page/BulkActionBar'

const h = vi.hoisted(() => ({
  config: null as unknown,
  refresh: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  transition: vi.fn(),
  bulk: vi.fn(),
  resolve: vi.fn(),
}))

vi.mock('@/components/admin/queue-page/QueuePageShell', () => ({
  default: (p: { config: unknown }) => {
    h.config = p.config
    return null
  },
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: h.refresh, push: h.push, replace: h.replace }),
  usePathname: () => '/dashboard/reports/admin/sa-payroll',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-actions', () => ({
  transitionSaPayrollDmc: (...a: unknown[]) => h.transition(...a),
  bulkReviewSaPayrollDmcs: (...a: unknown[]) => h.bulk(...a),
  resolveSaPayrollApproveIds: (...a: unknown[]) => h.resolve(...a),
  recountSaPayrollSelection: vi.fn(async () => 0),
}))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/export-actions', () => ({ exportSaPayrollRows: vi.fn(async () => []) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/SaPayrollFilters', () => ({ default: () => null }))

import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from 'sonner'
import SaPayrollClient from '@/app/dashboard/reports/admin/sa-payroll/SaPayrollClient'
import { SA_PAYROLL_SECTIONS, parseSaPayrollFilter } from '@/lib/sa-payroll/queue'

function mount() {
  render(
    <SaPayrollClient
      sections={SA_PAYROLL_SECTIONS.map((statusId) => ({ statusId, rows: [], totalRows: 0, page: 1 }))}
      perPage={25}
      sortRaw={null}
      filter={parseSaPayrollFilter({})}
      todayPht="2026-10-02"
      canReview
      ownSaIds={[]}
      periods={[]}
      sas={[]}
      reviewers={[]}
      periodCounts={{}}
      saCounts={{}}
      lensCounts={{}}
      listsUnavailable={{ periods: false, sas: false, reviewers: false }}
      grandTotal={0}
      pendingMatching={0}
      stats={{ pending: 0, drafts: 0, overdueDrafts: 0, oldestPendingSubmittedAt: null, oldestPendingUnavailable: false }}
      provisionalTruncated={0} pendingUnavailable={false}
      exportParams={{}}
      membershipKey="{}"
      exportFilename="sa-payroll.csv"
    />,
  )
  return h.config as QueuePageConfig<never>
}

const sel: BulkSelection = { mode: 'ids', ids: ['dmc-2'] }

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  h.config = null
  h.refresh.mockClear()
  h.transition.mockReset()
  h.bulk.mockReset()
  h.resolve.mockReset()
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })

describe('SaPayrollClient: router.refresh() is the one refresh per decision', () => {
  it('a successful single transition refreshes once', async () => {
    h.transition.mockResolvedValue({ ok: true })
    const config = mount()
    expect(await config.onTransition('dmc-2', 'pending', 'approved')).toEqual({ ok: true })
    expect(h.transition).toHaveBeenCalledWith('dmc-2', 'pending', 'approved', undefined)
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('a refused single transition does not refresh', async () => {
    h.transition.mockResolvedValue({ ok: false, error: 'x' })
    const config = mount()
    expect(await config.onTransition('dmc-2', 'pending', 'approved')).toEqual({ ok: false, error: 'x' })
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('bulk Approve and Deny each refresh once on ok', async () => {
    const actions = mount().bulkActions!.actions
    expect(actions.map((a) => a.label)).toEqual(['Approve', 'Deny'])

    h.resolve.mockResolvedValue({ ok: true, ids: ['dmc-2'], skipped: [] })
    h.bulk.mockResolvedValue({ ok: true, applied: 1, skipped: [] })
    await actions[0].onBulk(sel)
    expect(h.bulk).toHaveBeenLastCalledWith(
      { mode: 'ids', ids: ['dmc-2'] }, 'approved', undefined,
      { batchIndex: 0, batchCount: 1, runId: expect.any(String), selectionMode: 'ids' },
    )
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))

    await actions[1].onBulk(sel, 'why')
    expect(h.bulk).toHaveBeenLastCalledWith(sel, 'denied', 'why')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(2))
  })

  it('a refused bulk Approve or Deny does not refresh', async () => {
    const actions = mount().bulkActions!.actions
    h.resolve.mockResolvedValue({ ok: false, error: 'nope' })
    h.bulk.mockResolvedValue({ ok: false, error: 'nope' })
    expect(await actions[0].onBulk(sel)).toEqual({ ok: false, error: 'nope' })
    expect(await actions[1].onBulk(sel, 'why')).toEqual({ ok: false, error: 'nope' })
    expect(h.refresh).not.toHaveBeenCalled()
  })
})

// The action call itself can REJECT (network drop, a deploy invalidating the action
// id, a server crash) after the write already landed. Each handler must surface a
// message through its normal failure channel and repaint once — never throw, never
// leave the list stale.
describe('SaPayrollClient: a rejected call shows a message and repaints once', () => {
  it('a rejected single transition resolves { ok:false, error } and refreshes once', async () => {
    h.transition.mockRejectedValue(new Error('network'))
    const config = mount()
    const res = await config.onTransition('dmc-2', 'pending', 'approved')
    expect(res).toEqual({ ok: false, error: expect.stringMatching(/Status change failed — check your connection and try again/) })
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected single transition with the server unreachable (h34): the message still returns, no router.refresh, the connection toast shows', async () => {
    ping.setReachable(false)
    h.transition.mockRejectedValue(new Error('network'))
    const config = mount()
    const res = await config.onTransition('dmc-2', 'pending', 'approved')
    expect(res).toEqual({ ok: false, error: expect.stringMatching(/Status change failed — check your connection and try again/) })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('a rejected bulk Approve resolves { ok:false, error } (chunks may have committed) and refreshes once', async () => {
    const actions = mount().bulkActions!.actions
    h.resolve.mockResolvedValue({ ok: true, ids: ['dmc-2'], skipped: [] })
    h.bulk.mockRejectedValue(new Error('network'))
    const res = await actions[0].onBulk(sel)
    expect(res).toEqual({ ok: false, error: expect.stringMatching(/Approve failed — check your connection and try again/) })
    expect((res as { error: string }).error).toMatch(/some DMCs may already be decided/i)
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected bulk Deny resolves { ok:false, error } and refreshes once', async () => {
    const actions = mount().bulkActions!.actions
    h.bulk.mockRejectedValue(new Error('network'))
    const res = await actions[1].onBulk(sel, 'why')
    expect(res).toEqual({ ok: false, error: expect.stringMatching(/Deny failed — check your connection and try again/) })
    expect((res as { error: string }).error).toMatch(/some DMCs may already be decided/i)
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })
})

// Through the REAL BulkActionBar: the rejection message must reach the screen (the bar
// renders the BulkResult.error it gets back) and the bar must come out of its busy
// state — a throw, or a message the bar never shows, would strand the admin on a
// disabled bar with no feedback.
describe('SaPayrollClient: a rejected bulk call, rendered through BulkActionBar', () => {
  function renderBar() {
    const actions = mount().bulkActions!.actions
    render(
      <BulkActionBar count={1} selection={sel} selectionMode="ids" kinds={[]} actions={actions} onClear={vi.fn()} />,
    )
  }
  const expectIdle = () =>
    waitFor(() => {
      expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(false)
      expect((screen.getByRole('button', { name: 'Deny' }) as HTMLButtonElement).disabled).toBe(false)
    })

  it('Approve: the message is shown, the bar is re-enabled, one refresh', async () => {
    h.resolve.mockResolvedValue({ ok: true, ids: ['dmc-2'], skipped: [] })
    h.bulk.mockRejectedValue(new Error('network'))
    renderBar()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText(/Approve failed — check your connection and try again\. Some DMCs may already be decided\./)).toBeTruthy()
    await expectIdle()
    expect(h.bulk).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('Deny: the message is shown, the bar is re-enabled, one refresh', async () => {
    h.bulk.mockRejectedValue(new Error('network'))
    renderBar()
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    fireEvent.change(screen.getByPlaceholderText(/Required/), { target: { value: 'why' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText(/Deny failed — check your connection and try again\. Some DMCs may already be decided\./)).toBeTruthy()
    await expectIdle()
    expect(h.bulk).toHaveBeenLastCalledWith(sel, 'denied', 'why')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })
})
