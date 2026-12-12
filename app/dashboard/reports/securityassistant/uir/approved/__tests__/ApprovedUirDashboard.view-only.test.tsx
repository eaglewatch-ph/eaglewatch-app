import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// A covered-site row (view_only: readable only through a coverage window) has no select box, no Return to Pending and no copy menu,
// and says why; an own row keeps all of them. Both views.
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteUirs: vi.fn() }))
vi.mock('../../actions', () => ({ returnToPendingUirAction: vi.fn(), setUirStatusBulk: vi.fn(), reassignUirs: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/uir/approved',
  useSearchParams: () => new URLSearchParams(),
}))

import ApprovedUirDashboard from '../ApprovedUirDashboard'

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id, uir_ref: id.toUpperCase(), incident_date: '2026-10-01T02:00:00Z', created_at: '2026-10-01T03:00:00Z',
  approved_at: '2026-10-02T03:00:00Z', risk_category: 'blue', incident_type: 'theft', store_id: null,
  store_name: null, detachment_id: 'd1', detachment_name: 'Det 1', guard_id: 'g1', guard_name: 'Ana Reyes',
  guard_code: null, who_text: null, what_text: null, ...over,
})
const stubMatchMedia = (matches: boolean) => {
  window.matchMedia = ((q: string) => ({ matches, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
}
beforeEach(() => { localStorage.clear(); stubMatchMedia(false) })
afterEach(cleanup)

describe.each([['table', false], ['cards', true]] as const)('ApprovedUirDashboard covered rows — %s view', (view, phone) => {
  beforeEach(() => { localStorage.setItem('ewApprovedUirView', view); stubMatchMedia(phone) })

  it('the covered row has no select box / Return to Pending / copy menu and carries the badge; the own row keeps them', async () => {
    render(
      <ApprovedUirDashboard
        rows={[row('own1'), row('cov1', { view_only: true })]} stores={[]} isAdmin={false} isSuperAdmin={false} canEdit
        sas={[]} storeToSaName={{}} detachmentToSaName={{}} totalApproved={2} riskCounts={{ blue: 2 }} trend={[]}
        filters={{ guard: '' }} page={1} pageSize={25} today="2026-11-03"
      />,
    )
    await screen.findAllByLabelText(/Select UIR/)
    expect(screen.getAllByLabelText('Select UIR OWN1')).toHaveLength(1)
    expect(screen.queryByLabelText('Select UIR COV1')).toBeNull()
    // one Return to Pending (own row only)
    expect(screen.getAllByText(/Return to Pending/)).toHaveLength(1)
    expect(screen.getAllByText('Covering — view only')).toHaveLength(1)
  })
})
