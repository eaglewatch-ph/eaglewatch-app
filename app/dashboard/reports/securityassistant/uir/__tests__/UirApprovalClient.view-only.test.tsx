// app/dashboard/reports/securityassistant/uir/__tests__/UirApprovalClient.view-only.test.tsx
// A row a covering SA can read only through a coverage window (view_only) carries no select box and no Edit link, and says why.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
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
// The sheet's own "View" trigger renders unless the row says it would duplicate the link's label (showTrigger={false}).
vi.mock('../UirViewSheet', () => ({ default: ({ showTrigger = true }: { showTrigger?: boolean }) => (showTrigger ? <button type="button">View</button> : null) }))
vi.mock('../UirShareLinkDialog', () => ({ UirShareLinkDialog: () => null }))
vi.mock('../UirLiveLinkChip', () => ({ UirLiveLinkChip: () => null }))

import UirApprovalClient from '../UirApprovalClient'

const uir = (id: string, over: Record<string, unknown> = {}) => ({
  id, uir_ref: id.toUpperCase(), incident_date: '2026-10-01T02:00:00Z', created_at: '2026-10-01T03:00:00Z',
  incident_type: 'theft', risk_category: 'blue', review_status: 'pending', store_id: null, store_name: null,
  detachment_id: 'd1', detachment_name: 'Det 1', guard_id: 'g1', guard_name: 'Guard One',
  reviewed_at: null, reviewer_id: null, reviewer_name: null, reviewer_notes: null,
  approved_at: null, approved_by: null, approved_by_name: null,
  rejected_at: null, rejected_by: null, rejected_by_name: null, rejection_reason: null, revised_at: null, ...over,
})
const ROWS = [uir('own1'), uir('cov1', { view_only: true })]

const renderQueue = (over: Record<string, unknown> = {}) => render(
  <UirApprovalClient
    pending={ROWS} forRevision={[]} rejected={[]} approved={[]}
    counts={{ pending: 5, for_revision: 0, rejected: 0, approved: 0, total: 5 }}
    pageSize={25} pages={{ pending: 1, for_revision: 1, rejected: 1, approved: 1 }}
    filters={{ from: '', to: '', storeId: '', saId: '', guard: '' }}
    sort={{ key: null, dir: 'asc' }} shortfalls={[]} shortfallError={false}
    shortWindow={{ from: '2026-10-01', to: '2026-10-05', isDefault: true, previousMonth: false, capped: false, todayExcluded: false, invalid: false, empty: false }}
    guardNamesById={{}} detachmentNamesById={{}}
    isAdmin={false} isSuperAdmin={false} canEdit sas={[]} stores={[]} storeToSaName={{}} detachmentToSaName={{}}
    liveShareIds={[]} sectionKey={'mcdonalds' as never} today="2026-10-06"
    {...over}
  />,
)

beforeEach(() => {
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})
afterEach(cleanup)

describe('UIR queue — view-only (covering) rows', () => {
  it('no select box, a "Covering — view only" badge and a View (not Edit) link on the covered row only', () => {
    render(
      <UirApprovalClient
        pending={ROWS} forRevision={[]} rejected={[]} approved={[]}
        counts={{ pending: 2, for_revision: 0, rejected: 0, approved: 0, total: 2 }}
        pageSize={25} pages={{ pending: 1, for_revision: 1, rejected: 1, approved: 1 }}
        filters={{ from: '', to: '', storeId: '', saId: '', guard: '' }}
        sort={{ key: null, dir: 'asc' }} shortfalls={[]} shortfallError={false}
        shortWindow={{ from: '2026-10-01', to: '2026-10-05', isDefault: true, previousMonth: false, capped: false, todayExcluded: false, invalid: false, empty: false }}
        guardNamesById={{}} detachmentNamesById={{}}
        isAdmin={false} isSuperAdmin={false} canEdit sas={[]} stores={[]} storeToSaName={{}} detachmentToSaName={{}}
        liveShareIds={[]} sectionKey={'mcdonalds' as never} today="2026-10-06"
      />,
    )
    expect(screen.getAllByLabelText('Select UIR OWN1').length).toBeGreaterThan(0)
    expect(screen.queryByLabelText('Select UIR COV1')).toBeNull()
    expect(screen.getAllByText('Covering — view only').length).toBeGreaterThan(0)
    // one Edit link (own row) and one View link (covered row), per rendered view
    const links = screen.getAllByRole('link').map((a) => [a.getAttribute('href'), a.textContent])
    expect(links).toContainEqual(['/dashboard/reports/securityassistant/uir/own1', 'Edit'])
    expect(links).toContainEqual(['/dashboard/reports/securityassistant/uir/cov1', 'View'])
    expect(links).not.toContainEqual(['/dashboard/reports/securityassistant/uir/cov1', 'Edit'])
  })

  it('a covered row shows ONE "View" (the link), not the link plus the quick-view button; an own row keeps Edit + quick View', () => {
    render(
      <UirApprovalClient
        pending={ROWS} forRevision={[]} rejected={[]} approved={[]}
        counts={{ pending: 2, for_revision: 0, rejected: 0, approved: 0, total: 2 }}
        pageSize={25} pages={{ pending: 1, for_revision: 1, rejected: 1, approved: 1 }}
        filters={{ from: '', to: '', storeId: '', saId: '', guard: '' }}
        sort={{ key: null, dir: 'asc' }} shortfalls={[]} shortfallError={false}
        shortWindow={{ from: '2026-10-01', to: '2026-10-05', isDefault: true, previousMonth: false, capped: false, todayExcluded: false, invalid: false, empty: false }}
        guardNamesById={{}} detachmentNamesById={{}}
        isAdmin={false} isSuperAdmin={false} canEdit sas={[]} stores={[]} storeToSaName={{}} detachmentToSaName={{}}
        liveShareIds={[]} sectionKey={'mcdonalds' as never} today="2026-10-06"
      />,
    )
    const editLinks = screen.getAllByRole('link', { name: 'Edit' }).length
    const viewLinks = screen.getAllByRole('link', { name: 'View' }).length
    const viewButtons = screen.getAllByRole('button', { name: 'View' }).length
    // quick-view buttons: one per OWN row cluster only (never beside a "View" link)
    expect(viewButtons).toBe(editLinks)
    expect(viewLinks).toBeGreaterThan(0)
  })

  // #2171: the section total (5) also counts covered, view-only rows. Ticking the page selects the one own row; "Select all N matching"
  // offers only what the viewer can actually select.
  describe('"Select all N matching"', () => {
    const tickPage = () => fireEvent.click(screen.getAllByLabelText('Select all Pending on this page')[0])

    it('counts own-scope rows (ownCounts), not the list total that includes covered rows', () => {
      renderQueue({ ownCounts: { pending: 3 } })
      tickPage()
      expect(screen.getByRole('button', { name: 'Select all 3 matching' })).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Select all 5 matching' })).toBeNull()
    })

    it('no offer when every own row is already on the page (only covered rows are left)', () => {
      renderQueue({ ownCounts: { pending: 1 } })
      tickPage()
      expect(screen.queryByRole('button', { name: /Select all \d+ matching/ })).toBeNull()
    })
  })
})
