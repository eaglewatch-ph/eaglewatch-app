// The frozen first column was ~315 of 390px on a phone, leaving almost no room for
// the data columns. It must be capped on a phone (40vw) and wrap its text, and
// keep its roomy 240-320px size from `sm` (real geometry: e2e/phone-layout-1509.spec.ts).

import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
vi.mock('@/components/PeriodFilterChips', () => ({ default: () => null }))
vi.mock('@/app/dashboard/admin/master-lists/stores/BulkResolveDrift', () => ({ ResolveDriftRowButton: () => null }))
vi.mock('@/app/dashboard/admin/master-lists/stores/duty-actions', () => ({ saveDutyShift: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

import ManhoursDeviationView, { type DetDevBlock } from '../ManhoursDeviationView'

const NAME = 'Planet Sports Store 172 Upper Ground Atrium Kiosk'
const BLOCK: DetDevBlock = {
  id: 'det-1', name: NAME, dsAuthHrs: 24, dsActualHrs: 24, nsAuthHrs: 0, nsActualHrs: 0,
  dutyDsStart: '08:00:00', dutyDsEnd: '20:00:00', dutyNsStart: null, dutyNsEnd: null,
}

describe('<ManhoursDeviationView> phone layout', () => {
  it('caps every frozen first-column cell at 40vw on a phone and lets the name wrap', () => {
    const { container } = render(
      <ManhoursDeviationView
        blocks={[BLOCK]} periods={[]} periodStart="2026-10-01" periodEnd="2026-10-15" detFilter="" shiftFilter="DS"
        allDetachments={[{ id: 'det-1', name: NAME }]} isAdmin viewerIsAdmin userId="u1" today="2026-10-07"
      />,
    )
    const sticky = container.querySelectorAll('th.sticky, td.sticky')
    expect(sticky.length).toBeGreaterThan(3)   // 2 header cells, SA row, detachment row, grand total
    for (const cell of sticky) {
      expect(cell.className).toContain('max-w-[40vw]')
      expect(cell.className).toContain('sm:min-w-[240px]')
      expect(cell.className).not.toMatch(/(^|\s)min-w-\[240px\]/)
    }
    const link = screen.getByRole('link', { name: NAME })
    expect(link.className).toContain('break-words')
    expect(link.className.split(/\s+/)).not.toContain('truncate')   // only `sm:truncate`
  })
})
