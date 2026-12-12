// @vitest-environment jsdom
// Bulk Approve is a client-driven loop: resolve the full id list once, then
// approve it in batches of <= 60 (one rate-gate token + one audit per call, the
// server refuses anything bigger), with a progress readout. A stopped run reports
// the partial count and the list refreshes exactly once, at the end.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, waitFor } from '@testing-library/react'
import type { QueuePageConfig } from '@/components/admin/queue-page/types'
import type { BulkSelection } from '@/components/admin/queue-page/bulk-selection'

const h = vi.hoisted(() => ({
  config: null as unknown,
  refresh: vi.fn(),
  resolve: vi.fn(),
  bulk: vi.fn(),
  crumb: vi.fn(),
}))

vi.mock('@/components/admin/queue-page/QueuePageShell', () => ({
  default: (p: { config: unknown }) => {
    h.config = p.config
    return null
  },
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: h.refresh, push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/admin/sa-payroll',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-actions', () => ({
  transitionSaPayrollDmc: vi.fn(),
  bulkReviewSaPayrollDmcs: (...a: unknown[]) => h.bulk(...a),
  resolveSaPayrollApproveIds: (...a: unknown[]) => h.resolve(...a),
  recountSaPayrollSelection: vi.fn(async () => 0),
}))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/export-actions', () => ({ exportSaPayrollRows: vi.fn(async () => []) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => h.crumb(...a) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/SaPayrollFilters', () => ({ default: () => null }))

import { toast } from 'sonner'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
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
  const config = h.config as QueuePageConfig<never>
  const [approve, deny] = config.bulkActions!.actions
  return { approve, deny }
}

const idsOf = (n: number) => Array.from({ length: n }, (_, i) => `d${i + 1}`)
// The bar's BulkProgress reporter: a counting function with a preparing() phase signal.
const reporter = () => Object.assign(vi.fn(), { preparing: vi.fn() })

const filterSel: BulkSelection = { mode: 'filter', filter: {}, excludedIds: [] }

beforeEach(() => {
  stubPing()
  h.config = null
  h.refresh.mockClear()
  h.resolve.mockReset()
  h.bulk.mockReset()
  h.crumb.mockReset()
  vi.mocked(toast.error).mockClear()
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })

describe('SaPayrollClient: chunked bulk Approve', () => {
  it('resolves once, then approves 130 ids in 3 ids-mode calls of 60/60/10 with one runId and rising batch indices', async () => {
    h.resolve.mockResolvedValue({ ok: true, ids: idsOf(130), skipped: [] })
    h.bulk.mockImplementation(async (sel: { ids: string[] }) => ({ ok: true, applied: sel.ids.length, skipped: [] }))
    const progress = reporter()
    const { approve } = mount()

    const r = await approve.onBulk(filterSel, undefined, progress)

    expect(h.resolve).toHaveBeenCalledTimes(1)
    expect(h.resolve).toHaveBeenCalledWith(filterSel)
    expect(h.bulk).toHaveBeenCalledTimes(3)
    const sizes = h.bulk.mock.calls.map((c) => (c[0] as { ids: string[] }).ids.length)
    expect(sizes).toEqual([60, 60, 10])
    for (const c of h.bulk.mock.calls) {
      expect((c[0] as { mode: string }).mode).toBe('ids')
      expect(c[1]).toBe('approved')
    }
    // Every id sent exactly once, in order.
    expect(h.bulk.mock.calls.flatMap((c) => (c[0] as { ids: string[] }).ids)).toEqual(idsOf(130))
    const runs = h.bulk.mock.calls.map((c) => c[3] as { batchIndex: number; batchCount: number; runId: string; selectionMode: string })
    expect(runs.map((x) => x.batchIndex)).toEqual([0, 1, 2])
    expect(runs.every((x) => x.batchCount === 3)).toBe(true)
    expect(new Set(runs.map((x) => x.runId)).size).toBe(1)
    expect(runs[0].runId).toMatch(/\S/)

    // preparing() first (the bar's "Preparing…" while the ids resolve), then the run itself — never a (0, 0) sentinel.
    expect(progress.preparing).toHaveBeenCalledTimes(1)
    expect(progress.mock.calls).toEqual([[0, 130], [60, 130], [120, 130], [130, 130]])
    // Every batch records how the run started (filter = "select all matching").
    expect(runs.every((x) => x.selectionMode === 'filter')).toBe(true)
    expect(r).toMatchObject({ ok: true, applied: 130 })
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('aggregates applied and skipped across batches, and adds resolve-time skips (own / not pending)', async () => {
    h.resolve.mockResolvedValue({ ok: true, ids: idsOf(70), skipped: [{ id: 'own-1', reason: 'Your own DMC' }] })
    h.bulk
      .mockResolvedValueOnce({ ok: true, applied: 59, skipped: [{ id: 'd3', reason: 'Inputs changed after submit — send it back' }] })
      .mockResolvedValueOnce({ ok: true, applied: 10, skipped: [] })
    const { approve } = mount()
    const r = await approve.onBulk({ mode: 'ids', ids: idsOf(70) })
    expect(r).toEqual({
      ok: true,
      applied: 69,
      skipped: [
        { id: 'own-1', reason: 'Your own DMC' },
        { id: 'd3', reason: 'Inputs changed after submit — send it back' },
      ],
    })
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('a mid-run ok:false stops the loop, reports the partial count, and still refreshes exactly once', async () => {
    h.resolve.mockResolvedValue({ ok: true, ids: idsOf(130), skipped: [] })
    h.bulk
      .mockResolvedValueOnce({ ok: true, applied: 60, skipped: [] })
      .mockResolvedValueOnce({ ok: false, error: 'Too many decisions this hour' })
    const progress = reporter()
    const { approve } = mount()
    const r = await approve.onBulk(filterSel, undefined, progress)
    expect(h.bulk).toHaveBeenCalledTimes(2) // third batch never sent
    expect(r).toEqual({ ok: false, error: 'Approved 60 of 130 before: Too many decisions this hour' })
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('a stopped run counts the rows earlier batches skipped (not resolve-time skips): "Approved X of N (S skipped) before: …"', async () => {
    h.resolve.mockResolvedValue({ ok: true, ids: idsOf(130), skipped: [{ id: 'own-1', reason: 'Your own DMC' }] })
    h.bulk
      .mockResolvedValueOnce({ ok: true, applied: 57, skipped: [{ id: 'd1', reason: 'x' }, { id: 'd2', reason: 'x' }, { id: 'd3', reason: 'x' }] })
      .mockResolvedValueOnce({ ok: false, error: 'boom' })
    const { approve } = mount()
    expect(await approve.onBulk(filterSel)).toEqual({ ok: false, error: 'Approved 57 of 130 (3 skipped) before: boom' })
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('signals preparing() before the resolve, even when the resolve then fails, and never reports a (0, 0) count', async () => {
    const order: string[] = []
    h.resolve.mockImplementation(async () => { order.push('resolve'); return { ok: false, error: 'no' } })
    const progress = Object.assign(vi.fn(), { preparing: vi.fn(() => { order.push('preparing') }) })
    const { approve } = mount()
    await approve.onBulk(filterSel, undefined, progress)
    expect(order).toEqual(['preparing', 'resolve'])
    expect(progress).not.toHaveBeenCalled()
  })

  it('a thrown batch (network drop) stops the same way and refreshes once', async () => {
    h.resolve.mockResolvedValue({ ok: true, ids: idsOf(130), skipped: [] })
    h.bulk
      .mockResolvedValueOnce({ ok: true, applied: 58, skipped: [{ id: 'd1', reason: 'x' }, { id: 'd2', reason: 'x' }] })
      .mockRejectedValueOnce(new Error('fetch failed'))
    const { approve } = mount()
    const r = await approve.onBulk(filterSel)
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/^Approved 58 of 130 \(2 skipped\) before: /) })
    expect(h.bulk).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('a batch that REJECTS mid-run (batch 2 of 3) stops the loop, says how many were approved and that some may already be decided, breadcrumbs, refreshes once', async () => {
    h.resolve.mockResolvedValue({ ok: true, ids: idsOf(130), skipped: [] })
    h.bulk
      .mockResolvedValueOnce({ ok: true, applied: 60, skipped: [] })
      .mockRejectedValueOnce(new Error('fetch failed'))
    const { approve } = mount()
    const r = await approve.onBulk(filterSel)
    expect(r).toEqual({
      ok: false,
      error: 'Approved 60 of 130 before: Approve failed — check your connection and try again. Some DMCs may already be decided.',
    })
    expect(h.bulk).toHaveBeenCalledTimes(2) // batch 3 never sent
    expect(h.crumb).toHaveBeenCalledTimes(1)
    expect(h.crumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:bulk-approve')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('a REJECTED first batch (nothing confirmed yet) reports the plain rejection message, one refresh', async () => {
    h.resolve.mockResolvedValue({ ok: true, ids: idsOf(130), skipped: [] })
    h.bulk.mockRejectedValue(new Error('fetch failed'))
    const { approve } = mount()
    expect(await approve.onBulk(filterSel)).toEqual({
      ok: false,
      error: 'Approve failed — check your connection and try again. Some DMCs may already be decided.',
    })
    expect(h.bulk).toHaveBeenCalledTimes(1)
    expect(h.crumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:bulk-approve')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('a REJECTED resolve call sends no batch, reports the rejection message, breadcrumbs, refreshes once', async () => {
    h.resolve.mockRejectedValue(new Error('fetch failed'))
    const { approve } = mount()
    expect(await approve.onBulk(filterSel)).toEqual({
      ok: false,
      error: 'Approve failed — check your connection and try again. Some DMCs may already be decided.',
    })
    expect(h.bulk).not.toHaveBeenCalled()
    expect(h.crumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:bulk-approve')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected batch after skips counts them: "Approved X of N (S skipped) before: …"', async () => {
    h.resolve.mockResolvedValue({ ok: true, ids: idsOf(130), skipped: [] })
    h.bulk
      .mockResolvedValueOnce({ ok: true, applied: 58, skipped: [{ id: 'd1', reason: 'x' }, { id: 'd2', reason: 'x' }] })
      .mockRejectedValueOnce(new Error('fetch failed'))
    const { approve } = mount()
    expect(await approve.onBulk(filterSel)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^Approved 58 of 130 \(2 skipped\) before: Approve failed — .*Some DMCs may already be decided\.$/),
    })
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('first batch refused → "Approved 0 of N", one refresh', async () => {
    h.resolve.mockResolvedValue({ ok: true, ids: idsOf(5), skipped: [] })
    h.bulk.mockResolvedValue({ ok: false, error: 'nope' })
    const { approve } = mount()
    expect(await approve.onBulk({ mode: 'ids', ids: idsOf(5) })).toEqual({ ok: false, error: 'Approved 0 of 5 before: nope' })
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('a refused resolve returns its error with no approve call and no refresh', async () => {
    h.resolve.mockResolvedValue({ ok: false, error: 'Only admins can review SA payroll.' })
    const { approve } = mount()
    expect(await approve.onBulk(filterSel)).toEqual({ ok: false, error: 'Only admins can review SA payroll.' })
    expect(h.bulk).not.toHaveBeenCalled()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('nothing approvable → reports the skips, no approve call, no refresh', async () => {
    h.resolve.mockResolvedValue({ ok: true, ids: [], skipped: [{ id: 'x', reason: 'Not awaiting review' }] })
    const { approve } = mount()
    const r = await approve.onBulk({ mode: 'ids', ids: ['x'] })
    expect(r).toEqual({ ok: true, applied: 0, skipped: [{ id: 'x', reason: 'Not awaiting review' }] })
    expect(h.bulk).not.toHaveBeenCalled()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  // The resolve call revalidates nothing: a retry after an approval that committed with its response lost resolves to zero ids (or is refused), and
  // clears the connection-lost toast + online retry, so the owed repaint must still happen (h34).
  async function oweRecovery(approve: ReturnType<typeof mount>['approve'], ping: ReturnType<typeof stubPing>) {
    ping.setReachable(false)
    h.resolve.mockRejectedValueOnce(new Error('fetch failed'))
    await approve.onBulk(filterSel)
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    ping.setReachable(true)
  }

  it('an owed recovery refresh still runs when the retry resolves to zero ids', async () => {
    const ping = stubPing()
    const { approve } = mount()
    await oweRecovery(approve, ping)
    expect(h.refresh).not.toHaveBeenCalled()
    h.resolve.mockResolvedValue({ ok: true, ids: [], skipped: [] })
    await approve.onBulk(filterSel)
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('an owed recovery refresh still runs when the retry resolve is refused', async () => {
    const ping = stubPing()
    const { approve } = mount()
    await oweRecovery(approve, ping)
    expect(h.refresh).not.toHaveBeenCalled()
    h.resolve.mockResolvedValue({ ok: false, error: 'Only admins can review SA payroll.' })
    expect(await approve.onBulk(filterSel)).toEqual({ ok: false, error: 'Only admins can review SA payroll.' })
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('Deny stays ONE call with the original selection (no resolve, no batching)', async () => {
    h.bulk.mockResolvedValue({ ok: true, applied: 130, skipped: [] })
    const { deny } = mount()
    await deny.onBulk(filterSel, 'because')
    expect(h.resolve).not.toHaveBeenCalled()
    expect(h.bulk).toHaveBeenCalledTimes(1)
    expect(h.bulk).toHaveBeenCalledWith(filterSel, 'denied', 'because')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('the Approve action labels its progress readout', () => {
    const { approve } = mount()
    expect(approve.progressLabel).toBe('Approving')
  })
})
