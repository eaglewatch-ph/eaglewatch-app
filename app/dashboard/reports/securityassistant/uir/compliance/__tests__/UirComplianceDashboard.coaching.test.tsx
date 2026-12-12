import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/uir/compliance',
  useSearchParams: () => new URLSearchParams(),
}))

import UirComplianceDashboard from '../UirComplianceDashboard'
import { TAP_MD } from '@/lib/ui/tap-target'

afterEach(cleanup)

const BASE = '/dashboard/reports/securityassistant/uir'

const row = (id: string, name: string) => ({
  guard_id: id, full_name: name, guard_code: `C-${id}`, store_id: 's1', store_name: 'Store 1',
  detachment_id: null, detachment_name: null, report_date: '2026-11-03', uir_count: 1,
})
const ROWS = [row('g1', 'Ana Reyes'), row('g2', 'Ben Cruz')]

const renderIt = (extra: { showCoaching?: boolean } = {}) => render(
  <UirComplianceDashboard rows={ROWS} stores={[]} isAdmin defaultDate="2026-11-03" sas={[]} storeToSaName={{}} detachmentToSaName={{}} basePath={BASE} {...extra} />,
)

// MUTATION: ignore the showCoaching prop (always render / never render the link) -> the on/off pair below goes red.
describe('UirComplianceDashboard coaching links', () => {
  it('fails closed: no prop and showCoaching=false ⇒ no "Coaching →" anywhere, "View →" stays', () => {
    renderIt()
    expect(screen.queryAllByRole('link', { name: /Coaching/ })).toHaveLength(0)
    cleanup()
    renderIt({ showCoaching: false })
    expect(screen.queryAllByRole('link', { name: /Coaching/ })).toHaveLength(0)
    expect(screen.getAllByRole('link', { name: 'View →' })).toHaveLength(2)
  })

  it('showCoaching=true ⇒ one Coaching → link per row, to the guard history coaching card, named for the guard', () => {
    renderIt({ showCoaching: true })
    const links = screen.getAllByRole('link', { name: /Coaching/ })
    expect(links).toHaveLength(2)
    expect(links[0]).toHaveAttribute('href', '/dashboard/reports/securityassistant/uir/guards/g1/history#ai-coaching')
    expect(links[1]).toHaveAttribute('href', '/dashboard/reports/securityassistant/uir/guards/g2/history#ai-coaching')
    expect(links[0]).toHaveAccessibleName('Coaching → for Ana Reyes')
    expect(within(links[0]).getByText('for Ana Reyes')).toHaveClass('sr-only')
    for (const l of links) expect(l.className).toContain(TAP_MD)
    // View → is untouched
    expect(screen.getAllByRole('link', { name: 'View →' })).toHaveLength(2)
  })

  it('a guard with no name falls back to the guard code, then a neutral word', () => {
    render(
      <UirComplianceDashboard rows={[{ ...row('g3', ''), full_name: null }, { ...row('g4', ''), full_name: null, guard_code: null }]}
        stores={[]} isAdmin defaultDate="2026-11-03" sas={[]} storeToSaName={{}} detachmentToSaName={{}} basePath={BASE} showCoaching />,
    )
    expect(screen.getByRole('link', { name: 'Coaching → for C-g3' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Coaching → for Guard' })).toBeInTheDocument()
  })
})
