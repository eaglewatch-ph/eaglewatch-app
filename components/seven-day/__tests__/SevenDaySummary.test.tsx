// The monthly summary screen. Failures caught: a count that opens other cases than the ones it counted, a case link that points elsewhere, a site
// past the tenth that cannot be reached, a failed read shown as a month with no duties, a month before that could not be read shown as zero,
// a month still running compared without saying so, sites gone quiet hidden without a word, and "Borrow a guard" opening the wrong form or site, or offered for a closed one.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/x/seven-day-duty/summary' }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => vi.fn() }))
const quickFile = vi.hoisted(() => ({ open: vi.fn() }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => quickFile }))

import { SevenDaySummary } from '../SevenDaySummary'
import type { PreviousMonth, SummaryCase } from '@/lib/seven-day/summary'

afterEach(cleanup)

const caseOf = (id: string, over: Partial<SummaryCase> = {}): SummaryCase => ({
  key: `sub:${id}`, dutyId: `duty-${id}`, guardId: `g-${id}`, guardName: `Sample, Guard ${id}`, guardCode: null, dates: ['2027-01-10'],
  sites: [{ id: 's1', name: 'Store One', open: true }], sas: [{ id: 'sa1', name: 'Sample SA' }], reason: 'emergency', relieverAsked: null, outcome: 'approved', ...over,
})
const view = (cases: SummaryCase[] | null, canBorrow = false, { previous = { state: 'none' }, currentMonth = '2027-02' }: { previous?: PreviousMonth; currentMonth?: string } = {}) =>
  render(
    <SevenDaySummary
      clientKind="mcdonalds" month="2027-01" months={['2027-01', '2026-12']} cases={cases} canBorrow={canBorrow}
      previous={previous} currentMonth={currentMonth} floor="2026-12-01"
    />,
  )
const SHORT = 'Sites that keep running out of relievers'
const short = (id: string, over: Partial<SummaryCase> = {}) => caseOf(id, { reason: 'no_reliever', ...over })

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
    view(Array.from({ length: 11 }, (_, i) => caseOf(String(i), { sites: [{ id: `s${i}`, name: `Store ${String(i).padStart(2, '0')}`, open: true }] })))
    expect(screen.queryByText('Store 10')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Show all 11' }))
    expect(screen.getByText('Store 10')).toBeTruthy()
  })

  it('lists a site with two "no reliever" cases, counting same-named guards apart, and opens exactly those cases', () => {
    const storeTwo = [{ id: 's2', name: 'Store Two', open: true }]
    view([
      short('A', { guardName: 'Sample, Same' }), short('B', { guardName: 'Sample, Same' }), caseOf('C'),
      short('D', { sites: storeTwo }), caseOf('E', { sites: storeTwo }),
    ])
    const rows = within(screen.getByRole('list', { name: SHORT })).getAllByRole('listitem')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toHaveTextContent('Store One')
    expect(rows[0]).toHaveTextContent('2 guards')
    fireEvent.click(within(rows[0]).getByRole('button', { name: '2 cases, show them: Store One' }))
    expect(within(screen.getByRole('dialog')).getAllByRole('link', { name: 'Open case' }).map((a) => a.getAttribute('href')!.split('=')[1]))
      .toEqual(['duty-A', 'duty-B'])
  })

  // A card of zeros for a month with no such case; a drawer titled "No"; a site's answers lost or shown with empty parts.
  it('shows the reliever answers only when there is a "no reliever" case, as a share of those cases', () => {
    view([caseOf('A')])
    expect(screen.queryByRole('table', { name: 'Asked for a reliever?' })).toBeNull()
    cleanup()
    view([short('A', { relieverAsked: false }), short('B'), caseOf('C')])
    const row = within(screen.getByRole('table', { name: 'Asked for a reliever?' })).getByRole('row', { name: /^No 1/ })
    expect(row).toHaveTextContent('50%')
    expect(screen.getByRole('list', { name: SHORT })).toHaveTextContent('did not ask in 1, no answer in 1')
    expect(screen.getByRole('list', { name: SHORT })).not.toHaveTextContent('asked in')
    fireEvent.click(within(row).getByRole('button', { name: '1, show the cases: Asked for a reliever: No' }))
    const drawer = screen.getByRole('dialog', { name: 'Asked for a reliever: No' })
    expect(drawer).toHaveTextContent('No reliever available (did not ask for one)')
  })

  it('opens the Borrowed form for that row’s site, and offers it only to someone who may file and only for an open site', () => {
    const removed = [{ id: 's9', name: '(removed site)', open: false }]
    const closed = [{ id: 's3', name: 'Store Closed', open: false }]
    const cases = [
      short('A'), short('B'),
      short('C', { sites: removed }), short('D', { sites: removed }),
      short('E', { sites: closed }), short('F', { sites: closed }),
    ]
    view(cases)
    expect(screen.queryByRole('button', { name: /^Borrow a guard/ })).toBeNull()
    cleanup()
    view(cases, true)
    expect(within(screen.getByRole('list', { name: SHORT })).getAllByRole('listitem')).toHaveLength(3)
    expect(screen.getByRole('button', { name: '2 cases, show them: Store Closed' })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /^Borrow a guard/ })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Borrow a guard for Store One' }))
    expect(quickFile.open).toHaveBeenCalledWith({
      kind: 'movement', lockKind: true, audience: 'admin', scope: { mode: 'admin' },
      prefillType: 'on_duty_borrowed', prefillInitial: { borrowed_to_detachment_id: 's1' },
    })
  })

  it('says the month before could not be loaded, and shows no comparison in its place', () => {
    view([caseOf('A')], false, { previous: { state: 'failed', month: '2026-12' } })
    expect(screen.getByRole('alert')).toHaveTextContent(/Couldn't load .*December 2026/)
    expect(screen.queryByText(/same|December 2026: /)).toBeNull()
    expect(screen.queryByRole('columnheader', { name: 'Dec' })).toBeNull()
    expect(screen.getByText('1 case in January 2027.')).toBeTruthy()
  })

  it('says the current month is not over yet', () => {
    const previous: PreviousMonth = { state: 'loaded', month: '2026-12', cases: [caseOf('A')] }
    view([caseOf('B')], false, { previous, currentMonth: '2027-01' })
    expect(screen.getByText('January 2027 is not over yet, so it is compared with the whole of December 2026.')).toBeTruthy()
  })

  it('says while collapsed that sites had cases the month before and none now', () => {
    const at = (id: string, i: number) => caseOf(id, { sites: [{ id: `s${i}`, name: `Store ${String(i).padStart(2, '0')}`, open: true }] })
    view(Array.from({ length: 10 }, (_, i) => at(`now${i}`, i)), false, { previous: { state: 'loaded', month: '2026-12', cases: [at('a', 20), at('b', 21)] } })
    const line = '2 sites had cases in December and none in January.'
    expect(screen.getByText(line)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Show all 12' }))
    expect(screen.queryByText(line)).toBeNull()
  })

  it('a failed read is an error, not a month with no duties', () => {
    view(null)
    expect(screen.getByRole('alert').textContent).toMatch(/Couldn't load/)
    expect(screen.queryByText(/No 7th-day duties in/)).toBeNull()
  })
})
