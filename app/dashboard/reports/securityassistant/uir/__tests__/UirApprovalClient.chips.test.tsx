// app/dashboard/reports/securityassistant/uir/__tests__/UirApprovalClient.chips.test.tsx
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { useCallback, useRef } from 'react'
import { render, screen, cleanup, waitFor, act } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const fetchCounts = vi.hoisted(() => vi.fn())
vi.mock('@/components/reports/ai-grammar/grammar-fetch', () => ({ fetchGrammarPendingCounts: (...a: unknown[]) => fetchCounts(...a), fetchGrammarReview: vi.fn() }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteUirs: vi.fn() }))
vi.mock('../actions', () => ({
  approveUirAction: vi.fn(), reviseUirAction: vi.fn(), rejectUirAction: vi.fn(), returnToPendingUirAction: vi.fn(),
  setUirStatusBulk: vi.fn(), getUirSectionIds: vi.fn(), reassignUirs: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/uir',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/components/admin/queue-page/PullToRefresh', () => ({ default: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
// The sheet mock records, per row, whether it sits inside a ReportTextProvider and hands out that provider's review cache.
const sheets = vi.hoisted(() => ({ withProvider: new Map<string, boolean>(), caches: new Map<string, unknown>() }))
vi.mock('../UirViewSheet', async () => {
  const { useReportText } = await import('@/components/reports/ai-grammar/ReportTextProvider')
  return {
    default: function SheetMock({ row }: { row: { id: string } }) {
      const t = useReportText()
      sheets.withProvider.set(row.id, t !== null)
      if (t) sheets.caches.set(row.id, t.reviewCache)
      return null
    },
  }
})
// The real bridge, observed: which rows mount one, and every count it publishes (the wrapper's publish is stable, so the real
// bridge's effect behaves exactly as in the app).
const bridges = vi.hoisted(() => ({ mounted: new Set<string>(), published: [] as [string, number][] }))
vi.mock('@/components/reports/ai-grammar/UirRowCountBridge', async (orig) => {
  const real = await orig<typeof import('@/components/reports/ai-grammar/UirRowCountBridge')>()
  const Real = real.default
  return {
    default: function Observed({ id, publish }: { id: string; publish: import('@/components/reports/ai-grammar/UirRowCountBridge').PublishRowCount }) {
      const latest = useRef(publish); latest.current = publish
      const stable = useCallback<import('@/components/reports/ai-grammar/UirRowCountBridge').PublishRowCount>((i, n, settled, source) => { bridges.published.push([i, n]); latest.current(i, n, settled, source) }, [])
      const marked = useRef(false)
      if (!marked.current) { marked.current = true; bridges.mounted.add(id) }
      return <Real id={id} publish={stable} />
    },
  }
})
vi.mock('../UirShareLinkDialog', () => ({ UirShareLinkDialog: () => null }))
vi.mock('../UirLiveLinkChip', () => ({ UirLiveLinkChip: () => null }))

import UirApprovalClient from '../UirApprovalClient'

const uir = (id: string, status: string) => ({
  id, uir_ref: id.toUpperCase(), incident_date: '2026-10-01T02:00:00Z', created_at: '2026-10-01T03:00:00Z',
  incident_type: 'theft', risk_category: 'blue', review_status: status, store_id: 's1', store_name: 'Store 1',
  detachment_id: 'd1', detachment_name: 'Det 1', guard_id: 'g1', guard_name: 'Guard One',
  reviewed_at: null, reviewer_id: null, reviewer_name: null, reviewer_notes: null,
  approved_at: null, approved_by: null, approved_by_name: null,
  rejected_at: null, rejected_by: null, rejected_by_name: null, rejection_reason: null, revised_at: null,
})
const PENDING = [uir('p1', 'pending'), uir('p2', 'pending')]
const renderIt = (hint: boolean, pending = PENDING) => render(
  <UirApprovalClient
    pending={pending} forRevision={[]} rejected={[]} approved={[]}
    counts={{ pending: pending.length, for_revision: 0, rejected: 0, approved: 0, total: pending.length }}
    pageSize={25} pages={{ pending: 1, for_revision: 1, rejected: 1, approved: 1 }}
    filters={{ from: '', to: '', storeId: '', saId: '', guard: '' }}
    sort={{ key: null, dir: 'asc' }} shortfalls={[]} shortfallError={false} shortWindow={{ from: '2026-10-01', to: '2026-10-05', isDefault: true, previousMonth: false, capped: false, todayExcluded: false, invalid: false, empty: false }} guardNamesById={{}} detachmentNamesById={{}}
    isAdmin isSuperAdmin canEdit sas={[]} stores={[]} storeToSaName={{}} detachmentToSaName={{}}
    liveShareIds={[]} sectionKey={'mcdonalds' as never} today="2026-10-06" aiReviewHint={hint}
  />,
)
beforeEach(() => {
  sheets.withProvider.clear(); sheets.caches.clear(); bridges.mounted.clear(); bridges.published.length = 0
  fetchCounts.mockReset()
  fetchCounts.mockResolvedValue({ ok: true, data: { p1: 2 } })
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})
afterEach(cleanup)

describe('UIR queue — pending-suggestion chips', () => {
  it('hint on ⇒ one counts call for the visible pending ids, a chip on the row that has suggestions only', async () => {
    renderIt(true)
    await waitFor(() => expect(screen.getAllByText('2 AI suggestions').length).toBeGreaterThan(0))
    expect(fetchCounts).toHaveBeenCalledTimes(1)
    expect(fetchCounts).toHaveBeenCalledWith('uir', ['p1', 'p2'])
    expect(screen.queryByText('0 AI suggestions')).toBeNull()
  })
  it('hint off ⇒ no call and no chip', async () => {
    renderIt(false)
    await Promise.resolve()
    expect(fetchCounts).not.toHaveBeenCalled()
    expect(screen.queryByText(/AI suggestion/)).toBeNull()
  })
  it('only the first 50 pending rows are asked about', async () => {
    renderIt(true, Array.from({ length: 70 }, (_, i) => uir(`p${i + 1}`, 'pending')))
    await waitFor(() => expect(fetchCounts).toHaveBeenCalled())
    expect(fetchCounts.mock.calls[0][1]).toHaveLength(50)
  })
  it('a failed counts call shows no chips and no error', async () => {
    fetchCounts.mockRejectedValue(new Error('net'))
    renderIt(true)
    // wait until the (rejected) call has been made AND its rejection has been handled, then look
    await waitFor(() => expect(fetchCounts).toHaveBeenCalledTimes(1))
    await act(async () => { await fetchCounts.mock.results[0].value.catch(() => {}); await Promise.resolve() })
    expect(screen.queryByText(/^\d+ AI suggestions?$/)).toBeNull()
  })
})

describe('UIR queue — the row bridge only exists for pending rows (3d-1 Task 8, D)', () => {
  const renderRows = (opts: { pending?: ReturnType<typeof uir>[]; approved?: ReturnType<typeof uir>[]; hint?: boolean }) => {
    const pending = opts.pending ?? []; const approved = opts.approved ?? []
    const tree = (p: typeof pending, a: typeof approved) => (
      <UirApprovalClient
        pending={p} forRevision={[]} rejected={[]} approved={a}
        counts={{ pending: p.length, for_revision: 0, rejected: 0, approved: a.length, total: p.length + a.length }}
        pageSize={25} pages={{ pending: 1, for_revision: 1, rejected: 1, approved: 1 }}
        filters={{ from: '', to: '', storeId: '', saId: '', guard: '' }}
        sort={{ key: null, dir: 'asc' }} shortfalls={[]} shortfallError={false} shortWindow={{ from: '2026-10-01', to: '2026-10-05', isDefault: true, previousMonth: false, capped: false, todayExcluded: false, invalid: false, empty: false }} guardNamesById={{}} detachmentNamesById={{}}
        isAdmin isSuperAdmin canEdit sas={[]} stores={[]} storeToSaName={{}} detachmentToSaName={{}}
        liveShareIds={[]} sectionKey={'mcdonalds' as never} today="2026-10-06" aiReviewHint={opts.hint ?? true}
      />
    )
    const view = render(tree(pending, approved))
    return { ...view, again: (p: typeof pending, a: typeof approved) => view.rerender(tree(p, a)) }
  }
  // MUTATION: mount the provider + bridge for every row again (drop the pending gate in UirRowActions) -> the approved row has a bridge -> red.
  it('a pending row has a provider and a bridge; an approved row renders its sheet with neither', () => {
    renderRows({ pending: [uir('p1', 'pending')], approved: [uir('a1', 'approved')] })
    expect(sheets.withProvider.get('p1')).toBe(true)
    expect(bridges.mounted.has('p1')).toBe(true)
    expect(sheets.withProvider.get('a1')).toBe(false)
    expect(bridges.mounted.has('a1')).toBe(false)
  })
  it('hint off ⇒ no provider and no bridge on any row (unchanged)', () => {
    renderRows({ pending: [uir('p1', 'pending')], approved: [uir('a1', 'approved')], hint: false })
    expect(sheets.withProvider.get('p1')).toBe(false)
    expect(bridges.mounted.size).toBe(0)
  })
  // The 3c chip-linger guarantee must survive the gate: a pending row that leaves Pending while a decision is in flight keeps
  // carrying counts to the chip until the decision settles, then lets go. (The bridge owns the linger; the gate only decides who mounts one.)
  // MUTATION: unmount the bridge's subscription at once on leaving Pending (ignore cache.inFlight) -> the late reply is lost -> red.
  it('a pending row that flips to approved with a decision in flight keeps carrying counts until it settles', async () => {
    const { again } = renderRows({ pending: [uir('p1', 'pending')] })
    await waitFor(() => expect(sheets.caches.has('p1')).toBe(true))
    const { publishView, nextStamp, notifyReviews } = await import('@/components/reports/ai-grammar/ReportTextProvider')
    const cache = sheets.caches.get('p1') as Parameters<typeof publishView>[0]
    cache.inFlight = 1                                       // an apply/reject started and has not settled
    again([uir('p1', 'approved')], [])                       // the row is no longer pending: its bridge unmounts
    bridges.published.length = 0
    const ready = (rev: number, n: number) => ({ status: 'ready', rev, current: {}, checkedFields: 2, uncheckedFields: 0, paused: false, items: Array.from({ length: n }, (_, i) => ({ checkId: 'c' + i })) }) as never
    await act(async () => { publishView(cache, 'uir:p1:3:pending', nextStamp(cache), ready(3, 3)) })      // the late reply
    expect(bridges.published).toContainEqual(['p1', 3])
    cache.inFlight = 0
    await act(async () => { notifyReviews(cache) })
    bridges.published.length = 0
    await act(async () => { publishView(cache, 'uir:p1:4:pending', nextStamp(cache), ready(4, 9)) })
    expect(bridges.published).toEqual([])                    // settled: the bridge let go
  })
})
