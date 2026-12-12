import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'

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
import { TAP_MD } from '@/lib/ui/tap-target'

const row = (id: string, guard: string, name: string | null, code: string | null = `C-${guard}`) => ({
  id, uir_ref: id.toUpperCase(), incident_date: '2026-10-01T02:00:00Z', created_at: '2026-10-01T03:00:00Z',
  approved_at: '2026-10-02T03:00:00Z', risk_category: 'blue', incident_type: 'theft', store_id: 's1',
  store_name: 'Store 1', detachment_id: 'd1', detachment_name: 'Det 1', guard_id: guard, guard_name: name,
  guard_code: code, who_text: null, what_text: null,
})
const ROWS = [row('a1', 'g1', 'Ana Reyes'), row('a2', 'g2', 'Ben Cruz')]

const renderIt = (extra: { showCoaching?: boolean; rows?: ReturnType<typeof row>[] } = {}) => render(
  <ApprovedUirDashboard
    rows={extra.rows ?? ROWS} stores={[]} isAdmin isSuperAdmin canEdit sas={[]} storeToSaName={{}} detachmentToSaName={{}}
    totalApproved={2} riskCounts={{ blue: 2 }} trend={[]} filters={{ guard: '' }} page={1} pageSize={25} today="2026-11-03"
    {...(extra.showCoaching === undefined ? {} : { showCoaching: extra.showCoaching })}
  />,
)

const stubMatchMedia = (matches: boolean) => {
  window.matchMedia = ((q: string) => ({ matches, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
}
beforeEach(() => { localStorage.clear(); stubMatchMedia(false) })
afterEach(cleanup)

const HIST = (g: string) => `/dashboard/reports/securityassistant/uir/guards/${g}/history#ai-coaching`

// MUTATION: ignore showCoaching (always render / never render the link, in either view) -> the on/off pairs below go red.
describe.each([['table', false], ['cards', true]] as const)('ApprovedUirDashboard coaching links — %s view', (view, phone) => {
  beforeEach(() => { localStorage.setItem('ewApprovedUirView', view); stubMatchMedia(phone) })

  it('fails closed: no prop and showCoaching=false ⇒ no "Coaching →" anywhere', async () => {
    renderIt()
    await screen.findAllByLabelText(/Select UIR/)
    expect(screen.queryAllByRole('link', { name: /Coaching/ })).toHaveLength(0)
    cleanup()
    renderIt({ showCoaching: false })
    await screen.findAllByLabelText(/Select UIR/)
    expect(screen.queryAllByRole('link', { name: /Coaching/ })).toHaveLength(0)
  })

  // MUTATION: point the href at the UIR (r.id) or drop #ai-coaching -> red.
  it('showCoaching=true ⇒ one link per row to THAT guard\'s history coaching card, named for the guard', async () => {
    renderIt({ showCoaching: true })
    await screen.findAllByLabelText(/Select UIR/)
    const links = screen.getAllByRole('link', { name: /Coaching/ })
    expect(links).toHaveLength(2)
    expect(links[0]).toHaveAttribute('href', HIST('g1'))
    expect(links[1]).toHaveAttribute('href', HIST('g2'))
    expect(links[0]).toHaveAccessibleName('Coaching → for Ana Reyes')
    expect(within(links[0]).getByText('for Ana Reyes')).toHaveClass('sr-only')
    for (const l of links) expect(l.className).toContain(TAP_MD)
  })

  // MUTATION: drop the `?? r.guard_code ?? 'Guard'` fallback -> red.
  it('a guard with no name falls back to the guard code, then a neutral word', async () => {
    renderIt({ showCoaching: true, rows: [row('a3', 'g3', null), row('a4', 'g4', null, null)] })
    await screen.findAllByLabelText(/Select UIR/)
    expect(screen.getByRole('link', { name: 'Coaching → for C-g3' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Coaching → for Guard' })).toBeInTheDocument()
  })
})
