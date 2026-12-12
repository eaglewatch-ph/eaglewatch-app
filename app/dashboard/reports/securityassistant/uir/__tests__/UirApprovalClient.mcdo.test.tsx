// app/dashboard/reports/securityassistant/uir/__tests__/UirApprovalClient.mcdo.test.tsx
//
// McDonald's queue: the "Sent to McDo" card (plan Task 12) and the bulk approve's McDo status (Task 10). Synthetic data only.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/components/reports/ai-grammar/grammar-fetch', () => ({ fetchGrammarPendingCounts: vi.fn(), fetchGrammarReview: vi.fn() }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteUirs: vi.fn() }))
const bulk = vi.hoisted(() => vi.fn())
vi.mock('../actions', () => ({
  approveUirAction: vi.fn(), reviseUirAction: vi.fn(), rejectUirAction: vi.fn(), returnToPendingUirAction: vi.fn(),
  setUirStatusBulk: (...a: unknown[]) => bulk(...a), getUirSectionIds: vi.fn(), reassignUirs: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/uir',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/components/admin/queue-page/PullToRefresh', () => ({ default: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
vi.mock('../UirViewSheet', () => ({ default: () => null }))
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
const renderIt = (extra: Record<string, unknown> = {}, sectionKey = 'mcdonalds') => render(
  <UirApprovalClient
    pending={PENDING} forRevision={[]} rejected={[]} approved={[]}
    counts={{ pending: 2, for_revision: 0, rejected: 0, approved: 0, total: 2 }}
    pageSize={25} pages={{ pending: 1, for_revision: 1, rejected: 1, approved: 1 }}
    filters={{ from: '', to: '', storeId: '', saId: '', guard: '' }}
    sort={{ key: null, dir: 'asc' }} shortfalls={[]} shortfallError={false} shortWindow={{ from: '2026-10-01', to: '2026-10-05', isDefault: true, previousMonth: false, capped: false, todayExcluded: false, invalid: false, empty: false }} guardNamesById={{}} detachmentNamesById={{}}
    isAdmin isSuperAdmin canEdit sas={[]} stores={[]} storeToSaName={{}} detachmentToSaName={{}}
    liveShareIds={[]} sectionKey={sectionKey as never} today="2026-10-06"
    {...extra}
  />,
)
beforeEach(() => {
  bulk.mockReset()
  bulk.mockResolvedValue({ updated: 1, skipped: 0, updatedIds: ['p1'] })
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})
afterEach(cleanup)

describe('"Sent to McDo" card', () => {
  it('shows the not-yet-sent count with the held sub-line and links to the progress page', () => {
    renderIt({ mcdoCard: { notYetSent: 75, held: 7 } })
    const card = screen.getByTestId('mcdo-card')
    expect(card.getAttribute('href')).toBe('/dashboard/reports/securityassistant/uir/mcdo')
    expect(card.textContent).toContain('Sent to McDo')
    expect(card.textContent).toContain('75')
    expect(card.textContent).toContain('7 held')
  })

  it('is absent without numbers (other clients, or a failed read)', () => {
    renderIt({ mcdoCard: null })
    expect(screen.queryByTestId('mcdo-card')).toBeNull()
    cleanup()
    renderIt()
    expect(screen.queryByTestId('mcdo-card')).toBeNull()
  })

  it('leaves the Approved card as it was', () => {
    renderIt({ mcdoCard: { notYetSent: 1, held: 0 } })
    expect(screen.getByText('Analytics & trends →')).toBeTruthy()
  })
})

describe('bulk approve McDo status', () => {
  function selectFirstRow() {
    const boxes = screen.getAllByRole('checkbox')
    fireEvent.click(boxes[1] ?? boxes[0])
  }

  it('offers one status for all selected rows in the McDonald\'s section and hands it to the bulk action', async () => {
    renderIt()
    selectFirstRow()
    fireEvent.change(await screen.findByLabelText('McDo status for all selected'), { target: { value: 'CASE CLOSED' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(bulk).toHaveBeenCalled())
    expect(bulk.mock.calls[0][1]).toBe('approved')
    expect(bulk.mock.calls[0][2]).toEqual({ mcdoStatus: 'CASE CLOSED' })
  })

  it('left on "per the rules" it passes no status', async () => {
    renderIt()
    selectFirstRow()
    await screen.findByLabelText('McDo status for all selected')
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(bulk).toHaveBeenCalled())
    expect(bulk.mock.calls[0][2]).toEqual({ mcdoStatus: null })
  })

  it('is not offered for another client\'s queue', () => {
    renderIt({}, 'planet-sports')
    selectFirstRow()
    expect(screen.queryByLabelText('McDo status for all selected')).toBeNull()
  })
})
