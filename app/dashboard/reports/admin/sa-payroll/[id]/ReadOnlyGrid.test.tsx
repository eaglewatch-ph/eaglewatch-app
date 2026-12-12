import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import type { PayrollGrid, Cell } from '@/lib/sa-payroll/grid-builder'

vi.mock('@/app/dashboard/reports/securityassistant/payroll/actions', () => ({
  setCoverupReview: vi.fn(),
}))

import ReadOnlyGrid from './ReadOnlyGrid'

const D = '2026-05-04'
const URL_SO = '/dashboard/reports/securityassistant/soundoff/so-1'
const URL_SP = '/dashboard/reports/securityassistant/mcdonalds/inspection/sp-1'
const URL_SP2 = '/dashboard/reports/securityassistant/mcdonalds/inspection/sp-2'
const URL_OA = '/dashboard/reports/securityassistant/inspection/other/oa-1'

function makeGrid(cells: Record<string, Cell>, shading: Record<string, 'duty' | null> = {}): PayrollGrid {
  const hours = ['08:00', '09:00', '10:00', '11:00']
  return {
    startDate: D, endDate: D, dates: [D], hours,
    cells: { [D]: Object.fromEntries(hours.map((h) => [h, cells[h] ?? null])) },
    shading: { [D]: Object.fromEntries(hours.map((h) => [h, shading[h] ?? null])) },
    dailyLedger: { [D]: { workedMins: 0, mcdo: 0, operation: 0, admin: 0 } },
    ledger: { duties: [], openDuties: [], dayOffs: [], coverUps: [], activities: [], totals: {} } as any,
  }
}

const baseProps = { payrollDmcId: 'dmc-1', coverupReviews: {}, canReviewCoverups: false }

describe('ReadOnlyGrid — event links', () => {
  it('renders an event cell as a new-tab link to its record', () => {
    const grid = makeGrid({
      '08:00': { label: 'Sound-off-Start', source: 'soundoff', bucket: 'admin', sourceUrl: URL_SO, tooltip: 'Sound-off start\nAt: 08:12' },
    })
    render(<ReadOnlyGrid grid={grid} {...baseProps} />)
    const a = screen.getByRole('link', { name: /open sound-off/i })
    expect(a).toHaveAttribute('href', URL_SO)
    expect(a).toHaveAttribute('target', '_blank')
    expect(a.getAttribute('rel')).toContain('noopener')
    expect(a.getAttribute('rel')).toContain('noreferrer')
    expect(a.getAttribute('aria-label')).toMatch(/opens in new tab/i)
    expect(a).toHaveTextContent('Sound-off-Start')
    expect(a.className).toMatch(/focus-visible:ring/)
  })

  it('an empty on-duty cell and an off-duty cell render no link', () => {
    const grid = makeGrid({}, { '09:00': 'duty' })
    render(<ReadOnlyGrid grid={grid} {...baseProps} />)
    expect(screen.queryAllByRole('link')).toHaveLength(0)
  })

  it('a cell with no source URL (an override) is plain text, not a link', () => {
    const grid = makeGrid({ '08:00': { label: 'CCTV REVIEW', source: 'override', bucket: 'admin' } })
    render(<ReadOnlyGrid grid={grid} {...baseProps} />)
    expect(screen.queryAllByRole('link')).toHaveLength(0)
    expect(screen.getByText('CCTV REVIEW')).toBeInTheDocument()
  })

  it('the stacked extra event is a link to its own record', () => {
    const grid = makeGrid({
      '08:00': {
        label: 'MCDO ALPHA', source: 'inspection_sp', bucket: 'mcdo', sourceUrl: URL_SP,
        extra: { label: 'Sound-off-End', source: 'soundoff', bucket: 'admin', sourceUrl: URL_SO },
      },
    })
    render(<ReadOnlyGrid grid={grid} {...baseProps} />)
    const links = screen.getAllByRole('link')
    expect(links.map((l) => l.getAttribute('href'))).toEqual([URL_SP, URL_SO])
    expect(links[1].getAttribute('target')).toBe('_blank')
    expect(links[1]).toHaveTextContent('Sound-off-End')
  })

  it('adjacent hours of ONE record merge into a single linked block', () => {
    const c = { label: 'MCDO ALPHA', source: 'inspection_sp' as const, bucket: 'mcdo' as const, sourceUrl: URL_SP }
    const grid = makeGrid({ '08:00': c, '09:00': { ...c } })
    const { container } = render(<ReadOnlyGrid grid={grid} {...baseProps} />)
    expect(screen.getAllByRole('link')).toHaveLength(1)
    expect(container.querySelector('td[rowspan="2"]')).not.toBeNull()
  })

  it('adjacent hours of DIFFERENT records with the same label stay separate, each with its own link', () => {
    const base = { label: 'MCDO ALPHA', source: 'inspection_sp' as const, bucket: 'mcdo' as const }
    const grid = makeGrid({
      '08:00': { ...base, sourceUrl: URL_SP },
      '09:00': { ...base, sourceUrl: URL_SP2 },
    })
    const { container } = render(<ReadOnlyGrid grid={grid} {...baseProps} />)
    expect(screen.getAllByRole('link').map((l) => l.getAttribute('href'))).toEqual([URL_SP, URL_SP2])
    expect(container.querySelector('td[rowspan="2"]')).toBeNull()
  })

  it('cover-up cells keep their pay-status chip alongside the link', () => {
    const grid = makeGrid({
      '08:00': {
        label: 'COVER-UP — X', source: 'coverup', bucket: 'admin',
        sourceUrl: '/dashboard/reports/securityassistant/mcdonalds/dtr?q=X', coverupDtrEntryId: 'dtr-1',
      },
    })
    render(<ReadOnlyGrid grid={grid} {...baseProps} canReviewCoverups />)
    expect(screen.getByRole('link', { name: /open cover-up/i })).toHaveAttribute('target', '_blank')
    expect(screen.getByRole('button', { name: /via guard payroll/i })).toBeEnabled()
  })

  it('keeps the hover tooltip text on the cell', () => {
    const grid = makeGrid({
      '10:00': { label: 'CCTV', source: 'other_activity', bucket: 'admin', sourceUrl: URL_OA, tooltip: 'CCTV\nStart: 10:00' },
    })
    const { container } = render(<ReadOnlyGrid grid={grid} {...baseProps} />)
    const td = within(container).getByRole('link').closest('td')!
    expect(td.getAttribute('title')).toContain('CCTV')
  })
})

describe('ReadOnlyGrid — legend', () => {
  it('renders the colour legend above the grid', () => {
    const { container } = render(<ReadOnlyGrid grid={makeGrid({})} {...baseProps} />)
    const legend = screen.getByTestId('sa-grid-legend')
    expect(legend).toHaveTextContent('On duty, nothing logged')
    expect(legend).toHaveTextContent('Off duty')
    expect(legend).toHaveTextContent(/click an event to open the record in a new tab/i)
    expect(legend.compareDocumentPosition(container.querySelector('table')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('ReadOnlyGrid — day reviews', () => {
  it('without the new props: no day links and no review row (unchanged behaviour)', () => {
    render(<ReadOnlyGrid grid={makeGrid({})} {...baseProps} />)
    expect(screen.queryByRole('link', { name: /May 4|5\/4|day/i })).toBeNull()
    expect(screen.queryByText('Reviewed by me')).toBeNull()
  })
  it('day header links to the day page', () => {
    render(<ReadOnlyGrid grid={makeGrid({})} {...baseProps} dayHrefBase="/dashboard/reports/admin/sa-payroll/dmc-1/day" />)
    const head = within(screen.getAllByRole('columnheader')[1]).getByRole('link')
    expect(head).toHaveAttribute('href', `/dashboard/reports/admin/sa-payroll/dmc-1/day/${D}`)
  })
  it('"Reviewed by me" row: stale -> warning link, current -> check link, none -> blank link; each links to its day', () => {
    for (const [state, label] of [['stale', 'Changed since you ticked'], ['current', 'Reviewed by you'], ['none', 'Not reviewed']] as const) {
      const { unmount } = render(<ReadOnlyGrid grid={makeGrid({})} {...baseProps} dayHrefBase="/x/day" dayReviewStates={{ [D]: state }} />)
      const row = screen.getByText('Reviewed by me').closest('tr')!
      const a = within(row).getByRole('link')
      expect(a).toHaveAttribute('href', `/x/day/${D}`)
      expect(within(row).getByText(label, { exact: false })).toBeInTheDocument()
      unmount()
    }
  })
  it('every state of the review row is a real click target (not a zero-height link), and the header link is visibly a link', () => {
    for (const state of ['current', 'stale', 'none'] as const) {
      const { unmount } = render(<ReadOnlyGrid grid={makeGrid({})} {...baseProps} dayHrefBase="/x/day" dayReviewStates={{ [D]: state }} />)
      const a = within(screen.getByText('Reviewed by me').closest('tr')!).getByRole('link')
      expect(a.className).toMatch(/min-h-\[1\.25rem\]/)
      expect(a.className).toMatch(/py-0\.5/)
      unmount()
    }
    render(<ReadOnlyGrid grid={makeGrid({})} {...baseProps} dayHrefBase="/x/day" />)
    expect(within(screen.getAllByRole('columnheader')[1]).getByRole('link').className).toMatch(/underline/)
  })
  it('a null states object shows no row', () => {
    render(<ReadOnlyGrid grid={makeGrid({})} {...baseProps} dayHrefBase="/x/day" dayReviewStates={null} />)
    expect(screen.queryByText('Reviewed by me')).toBeNull()
  })
})

describe('ReadOnlyGrid — admin day flags', () => {
  it('a flagged day header shows the rose dot with the note in its name', () => {
    render(<ReadOnlyGrid grid={makeGrid({})} {...baseProps} flaggedDates={{ [D]: 'check the End' }} />)
    const dot = within(screen.getAllByRole('columnheader')[1]).getByRole('img', { name: 'Flagged by an admin: check the End' })
    expect(dot).toBeInTheDocument()
  })
  it('without flaggedDates (or for another date) there is no dot', () => {
    const { unmount } = render(<ReadOnlyGrid grid={makeGrid({})} {...baseProps} />)
    expect(screen.queryByRole('img', { name: /Flagged by an admin/ })).toBeNull()
    unmount()
    render(<ReadOnlyGrid grid={makeGrid({})} {...baseProps} flaggedDates={{ '2026-05-09': 'x' }} />)
    expect(screen.queryByRole('img', { name: /Flagged by an admin/ })).toBeNull()
  })
})
