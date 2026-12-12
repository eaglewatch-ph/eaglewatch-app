// @vitest-environment jsdom
// A filter list whose read failed shows a small note under its select, not a silently empty dropdown.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))

import SaPayrollFilters from '@/app/dashboard/reports/admin/sa-payroll/SaPayrollFilters'

afterEach(cleanup)
const show = (unavailable: { periods: boolean; sas: boolean; reviewers: boolean }) =>
  render(<SaPayrollFilters periods={[]} sas={[]} reviewers={[]} periodCounts={{}} saCounts={{}} unavailable={unavailable} />)

describe('SaPayrollFilters - list read failures', () => {
  it('no failure: no note', () => {
    show({ periods: false, sas: false, reviewers: false })
    expect(screen.queryByRole('status')).toBeNull()
  })
  it.each([
    ['periods', 'period'],
    ['sas', 'Security Assistant'],
    ['reviewers', 'reviewer'],
  ] as const)('%s list failed: exactly that note', (key, what) => {
    show({ periods: false, sas: false, reviewers: false, [key]: true })
    const notes = screen.getAllByRole('status')
    expect(notes).toHaveLength(1)
    expect(notes[0].textContent).toBe(`Couldn't load the ${what} list — reload the page.`)
  })
})
