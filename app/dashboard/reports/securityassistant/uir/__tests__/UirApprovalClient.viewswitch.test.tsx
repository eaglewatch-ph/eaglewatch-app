// app/dashboard/reports/securityassistant/uir/__tests__/UirApprovalClient.viewswitch.test.tsx
// Codex final review P2 + recheck: switching table ↔ cards unmounts every row's provider (and its review cache).
//  - a decision still in flight at that moment must still reach the chip (the row bridge lingers while cache.inFlight > 0);
//  - but the cache is NOT shared: a remounted row starts with a FRESH cache (no stale denial / old-rev view survives).
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, waitFor, fireEvent, act } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const fetchCounts = vi.hoisted(() => vi.fn())
const fetchReview = vi.hoisted(() => vi.fn())
vi.mock('@/components/reports/ai-grammar/grammar-fetch', () => ({
  fetchGrammarPendingCounts: (...a: unknown[]) => fetchCounts(...a),
  fetchGrammarReview: (...a: unknown[]) => fetchReview(...a),
}))
const applyGrammar = vi.hoisted(() => vi.fn())
vi.mock('@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions', () => ({
  applyGrammar, rejectGrammar: vi.fn(), getGrammarHistory: vi.fn(),
}))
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
// A sheet stand-in with the real panel inside, so a decision goes through the real apply path (cache.inFlight really moves).
// Open/close buttons drive the row-owned open state, like the real sheet's trigger and close.
vi.mock('../UirViewSheet', async () => {
  const { default: AiGrammarPanel } = await import('@/components/reports/ai-grammar/AiGrammarPanel')
  function SheetStandIn({ row, open, onOpenChange }: { row: { id: string }; open?: boolean; onOpenChange?: (o: boolean) => void }) {
    if (row.id !== 'p1') return null
    return (
      <>
        <button type="button" onClick={() => onOpenChange?.(!open)}>{open ? 'close p1' : 'open p1'}</button>
        {open ? <AiGrammarPanel kind="uir" reportId={row.id} eligibilityKey="pending" compact /> : null}
      </>
    )
  }
  return { default: SheetStandIn }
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
const PENDING = [uir('p1', 'pending')]
const K1 = '11111111-1111-4111-8111-111111111111'
const K2 = '22222222-2222-4222-8222-222222222222'
const item = (checkId: string, field: string) => ({
  checkId, field, label: field.toUpperCase(), original: 'guard seen sleep', suggested: 'The guard was seen sleeping.',
  categories: ['grammar'], writerKept: false, driftFlags: [], missingNumbers: [], missingNames: [],
})
const view = (rev: number, items: unknown[]) => ({
  status: 'ready', rev, current: { what_text: 'guard seen sleep' }, checkedFields: 2, uncheckedFields: 0, paused: false, items,
})

const renderQueue = () => render(
  <UirApprovalClient
    pending={PENDING} forRevision={[]} rejected={[]} approved={[]}
    counts={{ pending: 1, for_revision: 0, rejected: 0, approved: 0, total: 1 }}
    pageSize={25} pages={{ pending: 1, for_revision: 1, rejected: 1, approved: 1 }}
    filters={{ from: '', to: '', storeId: '', saId: '', guard: '' }}
    sort={{ key: null, dir: 'asc' }} shortfalls={[]} shortfallError={false} shortWindow={{ from: '2026-10-01', to: '2026-10-05', isDefault: true, previousMonth: false, capped: false, todayExcluded: false, invalid: false, empty: false }} guardNamesById={{}} detachmentNamesById={{}}
    isAdmin isSuperAdmin canEdit sas={[]} stores={[]} storeToSaName={{}} detachmentToSaName={{}}
    liveShareIds={[]} sectionKey={'mcdonalds' as never} today="2026-10-06" aiReviewHint
  />,
)
const click = (name: string) => fireEvent.click(screen.getAllByRole('button', { name })[0])
/** switch to whichever view is NOT showing (the toggle's pressed state says which) */
const switchView = () => fireEvent.click(screen.getAllByRole('button', { pressed: false }).find((b) => /^(Cards|Table)$/.test(b.textContent ?? ''))!)

beforeEach(() => {
  fetchCounts.mockReset()
  fetchCounts.mockResolvedValue({ ok: true, data: { p1: 2 } })
  fetchReview.mockReset()
  fetchReview.mockImplementation(async () => view(3, [item(K1, 'what_text'), item(K2, 'how_text')]))
  applyGrammar.mockReset()
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})
afterEach(cleanup)

describe('UIR queue — table ↔ cards switch', () => {
  it('an apply still in flight when the sheet is closed AND the view is switched still updates the chip when its reply lands (no reload)', async () => {
    let resolveApply: (v: unknown) => void = () => {}
    applyGrammar.mockImplementationOnce(() => new Promise((r) => { resolveApply = r }))
    renderQueue()
    await waitFor(() => expect(screen.getAllByText('2 AI suggestions').length).toBeGreaterThan(0))
    click('open p1')
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    await waitFor(() => expect(applyGrammar).toHaveBeenCalledTimes(1))   // the decision is in flight on the row's cache
    click('close p1')                                                    // the panel unmounts mid-apply
    switchView()                                                         // the row's provider + bridge unmount
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'open p1' }).length).toBeGreaterThan(0))
    await act(async () => {
      resolveApply({ ok: true, data: { receipt: { newRev: 4, appliedAt: 't' }, view: view(4, [item(K2, 'how_text')]) } })
    })
    await waitFor(() => expect(screen.getAllByText('1 AI suggestion').length).toBeGreaterThan(0))
    expect(screen.queryByText('2 AI suggestions')).toBeNull()
  })
  it('a row that remounts gets a FRESH review cache — reopening its sheet asks the server again instead of reusing a cached view or denial', async () => {
    renderQueue()
    await waitFor(() => expect(screen.getAllByText('2 AI suggestions').length).toBeGreaterThan(0))
    click('open p1')
    await screen.findAllByRole('button', { name: /^Approve$/ })
    expect(fetchReview).toHaveBeenCalledTimes(1)
    click('close p1')
    switchView()
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'open p1' }).length).toBeGreaterThan(0))
    click('open p1')
    await screen.findAllByRole('button', { name: /^Approve$/ })
    expect(fetchReview).toHaveBeenCalledTimes(2)
  })
})
