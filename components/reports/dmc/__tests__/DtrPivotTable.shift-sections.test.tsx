import type { ComponentProps } from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/supervisors-portal/dmc',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/dmc-add-guard', () => ({ removeAddedGuard: vi.fn() }))
vi.mock('@/lib/dtr-actions', () => ({ confirmCleanDtrEntries: vi.fn() }))
vi.mock('@/app/dashboard/supervisors-portal/dmc/actions', () => ({ previewSupervisorDmc: vi.fn() }))
vi.mock('@/components/reports/AddGuardToDmcModal', () => ({
  default: ({ existingGuardIds }: { existingGuardIds: string[] }) => <div data-testid="add-guard" data-existing={existingGuardIds.join(',')} />,
}))
vi.mock('@/components/reports/dmc/SoundoffCellCard', () => ({ default: () => null }))
vi.mock('@/components/reports/dmc/EditCellModal', () => ({
  default: ({ target }: { target: { entryId?: string; guardName: string; workDate: string; shift?: string } }) => (
    <div data-testid="edit-modal" data-entry={target.entryId} data-guard={target.guardName} data-date={target.workDate} data-shift={target.shift} />
  ),
}))
const writeParams = vi.fn()
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({
    writeParams: (mutate: (sp: URLSearchParams) => void) => { const sp = new URLSearchParams('det=det-1'); mutate(sp); writeParams(sp.toString()) },
  }),
}))
const download = vi.fn()
vi.mock('@/lib/share-or-download', () => ({ download: (...a: unknown[]) => download(...a) }))

import DtrPivotTable from '../DtrPivotTable'

const D1 = '2026-06-01'
const D2 = '2026-06-02'

const cell = (entryId: string, shift: 'DS' | 'NS') => ({
  entryId, hours: 12, isExtension: false, status: 'present', shift, confirmed: false, edited: false,
  editReasonCode: null, editReasonDetail: null, editedByName: null, editedAt: null, confirmedByName: null, confirmedAt: null,
  flagType: null, soundoffIds: { start: null, end: null, dayOff: null }, source: 'other', darConflict: null,
})
const guard = (guardId: string, guardName: string, s1: 'DS' | 'NS', s2: 'DS' | 'NS') => ({
  guardId, guardName, totalHours: 24, days: { [D1]: cell(`${guardId}-1`, s1), [D2]: cell(`${guardId}-2`, s2) },
})

const props = {
  detachmentBlocks: [{
    detachmentId: 'det-1', detachmentName: 'Branch A',
    guards: [guard('a', 'Guard A', 'DS', 'DS'), guard('b', 'Guard B', 'DS', 'NS'), guard('c', 'Guard C', 'NS', 'NS')],
    totalHours: 72, authByDate: { [D1]: { ds: 2, ns: 1 }, [D2]: { ds: 1, ns: 2 } }, primarySa: null,
  }],
  dates: [D1, D2],
  periodStart: D1, periodEnd: '2026-06-15', payrollPeriods: [],
  stats: { totalGuards: 3, totalConfirmed: 0, totalExtensions: 0, unconfirmedCount: 6, needsAttentionCount: 0, editedCount: 0 },
  confirmedDetachmentIds: [], saOptions: [], currentSaFilter: null, isAdmin: true,
  currentStatusFilter: '', currentSearch: '', revalidatePath: '/dashboard/supervisors-portal/dmc',
  viewer: { userId: 'u1', isAdmin: true, saDetachmentIds: [] },
  soundoffSurface: 'supervisor-dmc' as const,
  rosterEditableDetachmentIds: ['det-1'],
  canResolveConflicts: true,
}
const renderIt = (extra: Record<string, unknown> = {}) =>
  render(<DtrPivotTable {...({ ...props, ...extra } as unknown as ComponentProps<typeof DtrPivotTable>)} />)

const rows = () => [...document.querySelectorAll('tbody tr')]
const labels = () => rows().map((r) => r.querySelector('td')!.textContent)
/** The cells' text of the n-th grid row carrying this first-column label. */
const rowText = (label: string, n = 0) =>
  [...rows().filter((r) => r.querySelector('td')!.textContent === label)[n].querySelectorAll('td')].slice(1).map((td) => td.textContent)

afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('DtrPivotTable split by shift', () => {
  it('lists a rotating guard under both shifts, with that shift\'s hours and a marker that opens the other day', () => {
    renderIt({ splitByShift: true })
    expect(labels()).toEqual([
      'Branch A0/6 confirmed',
      'Day shift · 2 guards', 'Auth DS', 'Guard A', 'Guard B', 'DS total',
      'Night shift · 2 guards', 'Auth NS', 'Guard B', 'Guard C', 'NS total',
      'Grand Total',
    ])
    // Hours with no D / N superscript; the other shift's day is the marker (grid text + its spoken title).
    expect(rowText('Guard B', 0)).toEqual(['12', 'NSWorked the night shift this day', '12'])
    expect(rowText('Guard B', 1)).toEqual(['DSWorked the day shift this day', '12', '12'])
    expect(rowText('DS total')).toEqual(['24', '12', '36'])
    expect(rowText('NS total')).toEqual(['12', '24', '36'])

    fireEvent.click(screen.getByTitle('Worked the night shift this day'))
    const modal = screen.getByTestId('edit-modal')
    expect(modal.dataset).toMatchObject({ entry: 'b-2', guard: 'Guard B', date: D2 })
  })

  it('keeps an absent day\'s stale hours out of both shift rows, on screen and in the CSV', async () => {
    const D3 = '2026-06-03'
    const rotating = guard('b', 'Guard B', 'DS', 'NS')
    const absent = { ...cell('b-3', 'DS'), status: 'absent' } // still carries 12 hours
    renderIt({
      splitByShift: true,
      dates: [D1, D2, D3],
      detachmentBlocks: [{ ...props.detachmentBlocks[0], guards: [{ ...rotating, days: { ...rotating.days, [D3]: absent } }] }],
    })
    expect(rowText('Guard B', 0)).toEqual(['12', 'NSWorked the night shift this day', '—', '12'])
    expect(rowText('Guard B', 1)).toEqual(['DSWorked the day shift this day', '12', '—', '12'])
    expect(rowText('DS total')).toEqual(['12', '0', '0', '12'])
    expect(rowText('NS total')).toEqual(['0', '12', '0', '12'])

    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }))
    const csv = await (download.mock.calls[0][0] as Blob).text()
    expect(csv.split('\n').slice(1).map((l) => l.replaceAll('"', '').split(','))).toEqual([
      ['Branch A', 'DS', 'Guard B', '12', 'NS', 'x', '12'],
      ['Branch A', 'NS', 'Guard B', 'DS', '12', 'x', '12'],
    ])
  })

  it('starts a new entry on the shift of the section whose empty cell was clicked, and on no shift elsewhere', () => {
    // Guard B has nothing on D2; Guard E has no duty at all yet (No shift yet).
    const b = guard('b', 'Guard B', 'DS', 'NS')
    const guards = [
      { ...b, days: { [D1]: b.days[D1] } },
      { ...guard('c', 'Guard C', 'NS', 'NS'), days: { [D1]: cell('c-1', 'NS') } },
      { guardId: 'e', guardName: 'Guard E', totalHours: 0, days: {} },
    ]
    const detachmentBlocks = [{ ...props.detachmentBlocks[0], guards }]
    /** Clicks the D2 cell of the grid row carrying this label and returns the shift the modal was handed. */
    const clickD2 = (label: string) => {
      fireEvent.click(rows().find((r) => r.querySelector('td')!.textContent === label)!.querySelectorAll('td')[2])
      expect(screen.getByTestId('edit-modal').dataset).toMatchObject({ guard: label, date: D2 })
      return screen.getByTestId('edit-modal').dataset.shift
    }
    renderIt({ splitByShift: true, detachmentBlocks })
    expect(clickD2('Guard B')).toBe('DS')
    expect(clickD2('Guard C')).toBe('NS')
    expect(clickD2('Guard E')).toBeUndefined()
    cleanup()

    renderIt({ detachmentBlocks })
    expect(clickD2('Guard C')).toBeUndefined()
  })

  it('keeps an authorized shift with no guards when a search matches the site, and hides a section the search emptied', () => {
    const detachmentBlocks = [{ ...props.detachmentBlocks[0], guards: [guard('a', 'Guard A', 'DS', 'DS')] }]
    renderIt({ splitByShift: true, detachmentBlocks, currentSearch: 'branch' })
    expect(labels()).toEqual([
      'Branch A0/2 confirmed', 'Day shift · 1 guard', 'Auth DS', 'Guard A', 'DS total', 'Night shift · 0 guards', 'Auth NS', 'Grand Total',
    ])
    cleanup()

    // Guard A is filtered out by name: Day shift had rows, so its empty section goes; Night shift never had any.
    const both = [{ ...props.detachmentBlocks[0], guards: [guard('a', 'Guard A', 'DS', 'DS'), guard('c', 'Guard C', 'NS', 'NS')] }]
    renderIt({ splitByShift: true, detachmentBlocks: both, currentSearch: 'guard c' })
    expect(labels()).toEqual(['Branch A0/2 confirmed', 'Night shift · 1 guard', 'Auth NS', 'Guard C', 'NS total', 'Grand Total'])
  })

  it('without the prop keeps one list per site, both Auth rows together', () => {
    renderIt()
    expect(labels()).toEqual(['Branch A0/6 confirmed', 'Auth DS', 'Auth NS', 'Guard A', 'Guard B', 'Guard C', 'Grand Total'])
    expect(rowText('Guard B')).toEqual(['12D', '12N', '24'])
  })

  it('exports one CSV line per shift row, so the hours are not doubled', async () => {
    renderIt({ splitByShift: true })
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }))
    const csv = await (download.mock.calls[0][0] as Blob).text()
    const lines = csv.split('\n').map((l) => l.replaceAll('"', '').split(','))
    expect(lines).toEqual([
      ['Branch', 'Shift', 'Guard', '01', '02', 'Total Hrs'],
      ['Branch A', 'DS', 'Guard A', '12', '12', '24'],
      ['Branch A', 'DS', 'Guard B', '12', 'NS', '12'],
      ['Branch A', 'NS', 'Guard B', 'DS', '12', '12'],
      ['Branch A', 'NS', 'Guard C', '12', '12', '24'],
    ])
  })
})

/** The supervisors portal view (supervisorView): the props its page adds on top of the split. */
const viewProps = (over: Record<string, unknown> = {}) => ({
  splitByShift: true,
  supervisorView: true,
  detachmentBlocks: [{
    ...props.detachmentBlocks[0],
    authByDate: { [D1]: { ds: 3, ns: 0 }, [D2]: { ds: 3, ns: 1 } },
    filled: { hasAuthorization: true, finished: { [D1]: { ds: true, ns: true }, [D2]: { ds: false, ns: false } } },
    ...over,
  }],
})
/** [data-fill, visible text] per day of the row carrying this label. */
const fills = (label: string) =>
  [...rows().find((r) => r.querySelector('td')!.textContent === label)!.querySelectorAll('td[data-fill]')]
    .map((td) => [(td as HTMLElement).dataset.fill, td.querySelector('[aria-hidden]')!.textContent])

describe('DtrPivotTable supervisors view: filled rows', () => {
  it('counts every guard of the site under a search, and is short only for a shift that has finished', () => {
    renderIt({ ...viewProps(), currentSearch: 'guard b' })
    expect(labels()).not.toContain('Guard A')
    expect(fills('Filled DS')).toEqual([['short', '2/3'], ['neutral', '1/3']])
    expect(fills('Filled NS')).toEqual([['over', '1/0'], ['over', '2/1']])
    expect(screen.getByText('2 present of 3 authorized on DS, short 1')).toBeTruthy()
  })

  it('shows the present count only, never short or over, for a site with no authorization on record', () => {
    renderIt(viewProps({ authByDate: {}, filled: { hasAuthorization: false, finished: {} } }))
    expect(fills('Filled DS')).toEqual([['neutral', '2'], ['neutral', '1']])
  })

  /** A guard present on D1 with no shift chosen. */
  const noShift = (guardId: string, guardName: string) =>
    ({ guardId, guardName, totalHours: 12, days: { [D1]: { ...cell(`${guardId}-1`, 'DS'), shift: null } } })

  // Failure: a red "short" for a gap a present guard with no shift chosen fills, with nothing saying who.
  it('stays grey and names the guard when present guards with no shift chosen could fill the gap', () => {
    renderIt(viewProps({ guards: [...props.detachmentBlocks[0].guards, noShift('x', 'Sample, Guard X')] }))
    expect(fills('Filled DS')[0]).toEqual(['neutral', '2/3'])
    expect(screen.getByText('2 present of 3 authorized on DS, 1 present with no shift chosen: Sample, Guard X')).toBeTruthy()
  })

  // Failure: guards with no shift chosen hiding a shortage they cannot fill.
  it('is still short when the gap is bigger than the guards with no shift chosen', () => {
    renderIt(viewProps({
      guards: [...props.detachmentBlocks[0].guards, noShift('x', 'Sample, Guard X'), noShift('y', 'Sample, Guard Y')],
      authByDate: { [D1]: { ds: 5, ns: 0 }, [D2]: { ds: 3, ns: 1 } },
    }))
    expect(fills('Filled DS')[0]).toEqual(['short', '2/5'])
    expect(screen.getByText('2 present of 5 authorized on DS, short 3, 2 present with no shift chosen: Sample, Guard X; Sample, Guard Y')).toBeTruthy()
  })

  /** D1: DS 2 of 3 and NS 1 of 2, plus one present guard with no shift chosen (and any `more` of them). */
  const shortOnBoth = (nsFinished: boolean, ...more: ReturnType<typeof noShift>[]) => viewProps({
    guards: [...props.detachmentBlocks[0].guards, noShift('x', 'Sample, Guard X'), ...more],
    authByDate: { [D1]: { ds: 3, ns: 2 } },
    filled: { hasAuthorization: true, finished: { [D1]: { ds: true, ns: nsFinished } } },
  })

  // Failure: one guard with no shift chosen excusing the gap on BOTH shifts, so a site one guard short reads grey twice.
  it('is short on both shifts when the two gaps together are bigger than the guards with no shift chosen', () => {
    renderIt(shortOnBoth(true))
    expect(fills('Filled DS')[0]).toEqual(['short', '2/3'])
    expect(fills('Filled NS')[0]).toEqual(['short', '1/2'])
    expect(screen.getByText('2 present of 3 authorized on DS, at least 1 short across day and night, 1 present with no shift chosen: Sample, Guard X')).toBeTruthy()
    expect(screen.getByText('1 present of 2 authorized on NS, at least 1 short across day and night, 1 present with no shift chosen: Sample, Guard X')).toBeTruthy()
  })

  // Failure: both shifts reading red when the guards with no shift chosen are enough to fill both gaps.
  it('stays grey on both shifts when the guards with no shift chosen can fill both gaps', () => {
    renderIt(shortOnBoth(true, noShift('y', 'Sample, Guard Y')))
    expect(fills('Filled DS')[0]).toEqual(['neutral', '2/3'])
    expect(fills('Filled NS')[0]).toEqual(['neutral', '1/2'])
  })

  // Failure: a red day shift for a night gap that may still fill, because the night shift has not finished.
  it('does not add the gap of a shift that has not finished', () => {
    renderIt(shortOnBoth(false))
    expect(fills('Filled DS')[0]).toEqual(['neutral', '2/3'])
  })

  // Failure: a red "short" on a DAR-owned date whose duty cells do not exist yet because its DAR is not submitted.
  it('stays grey on an owned date whose DAR is not submitted, and says so', () => {
    renderIt(viewProps({
      filled: { hasAuthorization: true, finished: { [D1]: { ds: true, ns: true } }, darHold: { [D1]: 'unsubmitted' } },
    }))
    expect(fills('Filled DS')[0]).toEqual(['neutral', '2/3'])
    expect(screen.getByText('2 present of 3 authorized on DS, DAR not submitted yet')).toBeTruthy()
  })
})

describe('DtrPivotTable supervisors view: empty days and rostered guards', () => {
  const rosterOnly = { guardId: 'r', guardName: 'Guard R', totalHours: 0, rosterOnly: true, days: {}, blankDays: { [D1]: 'off', [D2]: 'elsewhere' } }
  const withRoster = () => viewProps({ guards: [...props.detachmentBlocks[0].guards, rosterOnly], clientGuardPool: [{ id: 'z' }] })

  it('reads "Off" or "x" with its reason, keeps them clickable, and says "Off" in the CSV', async () => {
    renderIt(withRoster())
    expect(rowText('Guard R')).toEqual(['Off', 'x', '0'])
    expect(screen.getByTitle('Has a record at another site this day').textContent).toBe('x')
    fireEvent.click(screen.getByTitle('Not on the submitted DAR this day'))
    expect(screen.getByTestId('edit-modal').dataset).toMatchObject({ guard: 'Guard R', date: D1 })

    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }))
    const csv = await (download.mock.calls[0][0] as Blob).text()
    expect(csv.split('\n').map((l) => l.replaceAll('"', '')).find((l) => l.includes('Guard R'))).toBe('Branch A,,Guard R,Off,x,0')
  })

  it('still offers a guard listed only from the roster to "+ Add Guard"', () => {
    renderIt(withRoster())
    fireEvent.click(screen.getByRole('button', { name: '+ Add Guard' }))
    expect(screen.getByTestId('add-guard').dataset.existing).toBe('a,b,c')
  })
})

describe('DtrPivotTable supervisors view: confirm clean', () => {
  const buttons = () => screen.queryAllByRole('button', { name: /Confirm \d+ clean/ }).map((b) => b.getAttribute('aria-label') ?? b.textContent)

  // Failure: a search or filter shrinks what "Confirm N clean" says it covers, or its count takes in a flagged entry.
  it('counts every clean entry of the site under a search, per site and per day', () => {
    const [site] = viewProps().detachmentBlocks
    const flagged = { ...guard('f', 'Guard F', 'DS', 'DS'), days: { [D1]: { ...cell('f-1', 'DS'), flagType: 'undertime' } } }
    renderIt({ ...viewProps({ guards: [...site.guards, flagged] }), today: '2026-06-10', currentSearch: 'guard b' })
    expect(labels()).not.toContain('Guard A')
    expect(buttons()).toEqual(['Confirm 6 clean', 'Confirm 3 clean entries on Jun 1', 'Confirm 3 clean entries on Jun 2'])
  })

  // Failure: the buttons reach the McDonald's / Planet Sports pages, or are offered where every write would be refused.
  it('offers nothing without the view, nor in a locked period', () => {
    renderIt({ today: '2026-06-10' })
    expect(buttons()).toEqual([])
    cleanup()
    renderIt({ ...viewProps(), today: '2026-06-10', periodLocked: true, isAdmin: false })
    expect(buttons()).toEqual([])
  })
})

describe('DtrPivotTable supervisors view: tiles and totals', () => {
  it('applies a tile filter in one click and clears it on the second, with no Apply button', () => {
    renderIt(viewProps())
    expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull()
    const tile = screen.getByRole('button', { name: /Unconfirmed/ })
    fireEvent.click(tile)
    expect(tile.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(tile)
    expect(tile.getAttribute('aria-pressed')).toBe('false')
    expect(writeParams.mock.calls.map((c) => c[0])).toEqual(['det=det-1&status=unconfirmed', 'det=det-1'])
  })

  // The view prints no other date range, so a period label on a custom range misstates what the grid shows.
  it('shows a range as custom unless both its ends are the period\'s', () => {
    const payrollPeriods = [{ id: 'p-1', start: D1, end: '2026-06-15' }]
    const selected = () =>
      [...document.querySelectorAll('select')].find((el) => el.querySelector('option[value="p-1"]'))!.selectedOptions[0]
    renderIt({ ...viewProps(), payrollPeriods })
    expect(selected().value).toBe('p-1')
    cleanup()

    renderIt({ ...viewProps(), payrollPeriods, periodEnd: '2026-06-16' })
    expect(selected().textContent).toMatch(/^Custom: /)
  })

  it('totals each day of every site in the Grand Total row, with thousands separators', () => {
    const big = (id: string, shift: 'DS' | 'NS') => ({ ...guard(id, `Guard ${id}`, shift, shift), totalHours: 1200, days: { [D1]: { ...cell(`${id}-1`, shift), hours: 1200 } } })
    const [first] = viewProps().detachmentBlocks
    renderIt({ ...viewProps(), detachmentBlocks: [first, { ...first, detachmentId: 'det-2', detachmentName: 'Branch B', guards: [big('x', 'DS'), big('y', 'NS')], totalHours: 2400 }] })
    // Branch A: 36 a day. Branch B: 2,400 on the first day.
    expect(rowText('Grand Total')).toEqual(['2,436', '36', '2,472'])
  })

  // The McDonald's and Planet Sports DTR pages mount this grid without the prop: none of the portal's view may reach them.
  it('without the view keeps the status chips with Apply, the legend strip and no day totals', () => {
    renderIt()
    expect(screen.getAllByRole('button', { name: 'Apply' })).toHaveLength(2) // the date range's and the chips'
    expect(screen.getByRole('button', { name: 'Day-off' })).toBeTruthy()
    expect(screen.getByText('Legend:')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Custom dates' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'What the colours mean' })).toBeNull()
    expect(rowText('Grand Total')).toEqual(['', '', '72'])
  })
})
