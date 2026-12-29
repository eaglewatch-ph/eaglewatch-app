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
        allDetachments={[{ id: 'det-1', name: NAME }]} isAdmin viewerIsAdmin userId="u1" today="2026-10-07" countedThrough="2026-10-06" shiftsStillOpen={0}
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

describe('<ManhoursDeviationView> breakdown', () => {
  const gap = (noRecordHrs: number, shortHrs: number, noEndReportHrs: number, extraHrs: number) =>
    ({ noRecordHrs, shortHrs, noEndReportHrs, extraHrs })
  const BLOCKS: DetDevBlock[] = [
    { ...BLOCK, id: 'a', name: 'Alpha', dsAuthHrs: 48, dsActualHrs: 8, nsAuthHrs: 24, nsActualHrs: 0, dsGap: gap(36, 4, 4, 0), nsGap: gap(24, 0, 0, 0) },
    { ...BLOCK, id: 'b', name: 'Bravo', dsAuthHrs: 24, dsActualHrs: 32, dsGap: gap(0, 0, 0, 8) },
  ]
  const view = (countedThrough: string | null) => render(
    <ManhoursDeviationView
      blocks={BLOCKS} periods={[]} periodStart="2026-10-01" periodEnd="2026-10-15" detFilter="" shiftFilter=""
      allDetachments={[]} isAdmin userId="u1" today="2026-10-07" countedThrough={countedThrough} shiftsStillOpen={0}
    />,
  )

  it('sums no record / short / extra over stores and shifts into the cards and the grand total', () => {
    view('2026-10-06')
    const card = (label: string) => screen.getByText(label).parentElement!
    expect(card('No duty record')).toHaveTextContent('60.0')
    expect(card('Short hours')).toHaveTextContent('4.0')
    expect(card('Short hours')).toHaveTextContent('incl. 4.0 hrs on shifts missing an end report')
    expect(card('Extra hours')).toHaveTextContent('8.0')
    const total = screen.getByRole('rowheader', { name: /Grand Total/ }).closest('tr')!
    expect([...total.querySelectorAll('td')].slice(-3).map((c) => c.textContent)).toEqual(['60.0', '4.0', '8.0'])
  })

  it('links a closed store only for a viewer who can open Clients; anyone else, admins too, is told to ask the office', () => {
    const note = (canOpenClients: boolean) => {
      const r = render(
        <ManhoursDeviationView
          blocks={BLOCKS} periods={[]} periodStart="2026-10-01" periodEnd="2026-10-15" detFilter="" shiftFilter=""
          allDetachments={[]} isAdmin viewerIsAdmin canOpenClients={canOpenClients} userId="u1" today="2026-10-07" countedThrough="2026-10-06" shiftsStillOpen={0}
          closedStoresWithIdofHours={[{ id: 'x', name: 'Xray' }]}
        />,
      )
      const banner = screen.getByRole('status')
      const out = { text: banner.textContent, links: banner.querySelectorAll('a').length }
      r.unmount()
      return out
    }
    const lead = '1 closed store has IDOF hours on days the store was closed, so those hours are left out: Xray. '
    expect(note(true)).toEqual({ text: lead + 'Correct the IDOF dates, or reopen the store if it is running again.', links: 1 })
    expect(note(false)).toEqual({ text: lead + 'Ask the office to correct the IDOF dates, or to reopen the store if it is running again.', links: 0 })
  })

  it('with no finished day yet shows the notice instead of the cards and tables', () => {
    view(null)
    expect(screen.getByText(/No finished shifts in this period yet/)).toBeInTheDocument()
    expect(screen.queryByText('Authorized Hours')).toBeNull()
    expect(screen.queryByRole('table')).toBeNull()
  })
})
