// The monthly summary screen. Failures caught: a count that opens other cases than the ones it counted, a case link that points elsewhere, a site
// past the tenth that cannot be reached, and a failed read shown as a month with no duties.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/x/seven-day-duty/summary' }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => vi.fn() }))

import { SevenDaySummary } from '../SevenDaySummary'
import type { SummaryCase } from '@/lib/seven-day/summary'

afterEach(cleanup)

const caseOf = (id: string, over: Partial<SummaryCase> = {}): SummaryCase => ({
  key: `sub:${id}`, dutyId: `duty-${id}`, guardName: `Sample, Guard ${id}`, guardCode: null, dates: ['2027-01-10'],
  sites: [{ id: 's1', name: 'Store One' }], sas: [{ id: 'sa1', name: 'Sample SA' }], reason: 'emergency', outcome: 'approved', ...over,
})
const view = (cases: SummaryCase[] | null) =>
  render(<SevenDaySummary clientKind="mcdonalds" month="2027-01" months={['2027-01', '2026-12']} cases={cases} />)

describe('SevenDaySummary', () => {
  it('a count opens exactly the cases it counted, each linking to its case', () => {
    view([caseOf('A'), caseOf('B', { reason: null, outcome: 'pending_sa' }), caseOf('C', { reason: null, outcome: 'pending_sa' })])
    const row = within(screen.getByRole('table', { name: 'Reason' })).getByRole('row', { name: /No reason yet/ })
    fireEvent.click(within(row).getByRole('button'))
    const drawer = screen.getByRole('dialog')
    expect(within(drawer).getAllByRole('listitem')).toHaveLength(2)
    expect(within(drawer).queryByText('Sample, Guard A')).toBeNull()
    expect(within(drawer).getAllByRole('link', { name: 'Open case' }).map((a) => a.getAttribute('href'))).toEqual([
      '/dashboard/reports/securityassistant/mcdonalds/seven-day-duty?case=duty-B',
      '/dashboard/reports/securityassistant/mcdonalds/seven-day-duty?case=duty-C',
    ])
  })

  it('lists ten sites until "Show all" is pressed', () => {
    view(Array.from({ length: 11 }, (_, i) => caseOf(String(i), { sites: [{ id: `s${i}`, name: `Store ${String(i).padStart(2, '0')}` }] })))
    expect(screen.queryByText('Store 10')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Show all 11' }))
    expect(screen.getByText('Store 10')).toBeTruthy()
  })

  it('a failed read is an error, not a month with no duties', () => {
    view(null)
    expect(screen.getByRole('alert').textContent).toMatch(/Couldn't load/)
    expect(screen.queryByText(/No 7th-day duties in/)).toBeNull()
  })
})
