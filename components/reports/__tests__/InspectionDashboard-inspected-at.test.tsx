// The list pages read the rows for the selected range on the server (inspected_at = the visit instant; legacy/DET-style rows fall
// back to submitted_at), so the dashboard derives every figure from `allRecords` with no date test of its own. These tests pin that:
// Overdue Stores, the stat cards, SA Activity, the heatmap, the trend and the CSV agree on the one row set, the range labels describe
// the real range, and a store / SA selection survives a range change.
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => '/list' }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteInspections: vi.fn() }))
vi.mock('@/components/PeriodFilterChips', () => ({ default: () => null }))
vi.mock('../InspectionTable', () => ({ default: () => null }))
vi.mock('@/lib/use-table-view', () => ({ useTableView: () => ['table', vi.fn()] }))

import InspectionDashboard, { type FullInspectionRow } from '../InspectionDashboard'

const stores = ['s1', 's2', 's3'].map((id) => ({ id, name: `Store ${id}`, ds_count: 1, ns_count: 0, augment_count: 0, client_id: 'c1' }))

function row(id: string, store_id: string, submitted_at: string, inspected_at?: string, sa_id = 'sa1', saName: string | null = 'SA'): FullInspectionRow {
  return {
    id, sa_id, store_id, inspection_ref: null, submitted_at, inspected_at, overall_score: 8, guard_name: null,
    travel_time_mins: null, time_spent_mins: null, submitted_by: 'u1', stores: { name: `Store ${store_id}` },
    security_assistants: saName === null ? null : { full_name: saName },
  } as unknown as FullInspectionRow
}

// today 2026-10-06 -> the default range 2026-09-22..2026-10-06
const DEFAULT = { start: '2026-09-22', end: '2026-10-06' }
const BASE = {
  isElevated: false, stores, clients: [], employees: [], saStoreAssignments: [], monthlyScores: {},
  today: '2026-10-06', range: DEFAULT, baselineRange: DEFAULT,
}
const overdue = () => screen.getByText('Overdue Stores').previousElementSibling!.textContent
const total = () => screen.getByText('Total Inspections').previousElementSibling!.textContent

describe('InspectionDashboard — Overdue Stores = no row in the selected range', () => {
  it('a store with a row in the range is fine, a store without one is overdue', () => {
    const allRecords = [
      row('r1', 's1', '2026-10-05T01:00:00Z', '2026-10-04T02:00:00Z'),
      row('r3', 's3', '2026-10-05T01:00:00Z'), // no inspected_at (DET-style) -> still a row in the range
    ]
    render(<InspectionDashboard {...BASE} allRecords={allRecords} />)
    expect(overdue()).toBe('1') // s2
  })

  it('every store is overdue when the range has no rows', () => {
    render(<InspectionDashboard {...BASE} allRecords={[]} />)
    expect(overdue()).toBe('3')
  })

  it('the Store select narrows the universe to that store', () => {
    const allRecords = [row('r1', 's1', '2026-10-05T01:00:00Z', '2026-10-04T02:00:00Z', 'sa1')]
    render(<InspectionDashboard {...BASE} allRecords={allRecords} employees={[{ id: 'sa1', full_name: 'SA' }]} />)
    expect(overdue()).toBe('2')
    fireEvent.change(screen.getByDisplayValue('All Stores / Detachments'), { target: { value: 'Store s2' } })
    expect(overdue()).toBe('1')
  })

  it('search narrows the rows the card reads (a store whose rows the search hides counts as overdue); the SA select narrows to that SA\'s assignments', () => {
    const allRecords = [row('r1', 's1', '2026-10-05T01:00:00Z', '2026-10-04T02:00:00Z', 'sa1'), row('r2', 's2', '2026-10-05T01:00:00Z', '2026-10-04T02:00:00Z', 'sa2')]
    const saStoreAssignments = [{ sa_id: 'sa1', store_id: 's1' }, { sa_id: 'sa1', store_id: 's3' }]
    render(<InspectionDashboard {...BASE} allRecords={allRecords} saStoreAssignments={saStoreAssignments}
      employees={[{ id: 'sa1', full_name: 'SA' }, { id: 'sa2', full_name: 'SB' }]} />)
    expect(overdue()).toBe('1') // s3
    fireEvent.change(screen.getByPlaceholderText(/Search store/), { target: { value: 'store s1' } })
    expect(overdue()).toBe('2') // s2 and s3: the search hid their rows
    fireEvent.change(screen.getByPlaceholderText(/Search store/), { target: { value: '' } })
    fireEvent.change(screen.getByDisplayValue('All Security Assistants'), { target: { value: 'sa1' } })
    expect(overdue()).toBe('1') // sa1 is assigned s1 (visited) and s3 (not)
  })

  it('with a store_id in the URL only that store is in the universe (no other store has loaded rows)', () => {
    const none = [] as FullInspectionRow[]
    const { unmount } = render(<InspectionDashboard {...BASE} allRecords={none} scopeStoreId="s2" />)
    expect(overdue()).toBe('1')
    unmount()
    render(<InspectionDashboard {...BASE} allRecords={[row('r2', 's2', '2026-10-05T01:00:00Z', '2026-10-04T02:00:00Z')]} scopeStoreId="s2" />)
    expect(overdue()).toBe('0')
  })

  it('a past range reads the same rule (no visit in that range), not "latest visit ever"', () => {
    const AUG = { start: '2026-08-01', end: '2026-08-31' }
    render(<InspectionDashboard {...BASE} range={AUG} baselineRange={DEFAULT} allRecords={[row('r1', 's1', '2026-08-20T02:00:00Z', '2026-08-19T02:00:00Z')]} />)
    expect(overdue()).toBe('2')
  })
})

describe('InspectionDashboard — the dates belong to the server', () => {
  it('shows every row it is given (it applies no date filter of its own)', () => {
    const allRecords = [
      row('a', 's1', '2026-10-05T01:00:00Z', '2026-10-04T02:00:00Z'),
      row('b', 's2', '2024-01-05T01:00:00Z', '2024-01-04T02:00:00Z'), // far outside the displayed range: the server's call
    ]
    render(<InspectionDashboard {...BASE} allRecords={allRecords} />)
    expect(total()).toBe('2')
  })

  it('search and the Store select still filter client-side over the loaded rows', () => {
    const allRecords = [row('a', 's1', '2026-10-05T01:00:00Z'), row('b', 's2', '2026-10-05T01:00:00Z')]
    render(<InspectionDashboard {...BASE} allRecords={allRecords} />)
    fireEvent.change(screen.getByDisplayValue('All Stores / Detachments'), { target: { value: 'Store s2' } })
    expect(total()).toBe('1')
  })

  it('keeps the search / store / SA selections when the range prop changes (same mounted dashboard)', () => {
    const { rerender } = render(<InspectionDashboard {...BASE} allRecords={[row('a', 's2', '2026-10-05T01:00:00Z')]} employees={[{ id: 'sa1', full_name: 'SA' }]} />)
    fireEvent.change(screen.getByPlaceholderText(/Search store/), { target: { value: 'store' } })
    fireEvent.change(screen.getByDisplayValue('All Stores / Detachments'), { target: { value: 'Store s2' } })
    fireEvent.change(screen.getByDisplayValue('All Security Assistants'), { target: { value: 'sa1' } })
    rerender(<InspectionDashboard {...BASE} range={{ start: '2026-07-01', end: '2026-07-31' }} allRecords={[row('b', 's2', '2026-07-05T01:00:00Z')]} employees={[{ id: 'sa1', full_name: 'SA' }]} />)
    expect((screen.getByPlaceholderText(/Search store/) as HTMLInputElement).value).toBe('store')
    expect((screen.getByDisplayValue('Store s2') as HTMLSelectElement).value).toBe('Store s2')
    expect(total()).toBe('1')
  })
})

const sam = { id: 'sa1', full_name: 'Sam SA' }
const SA_BASE = { ...BASE, isElevated: true, employees: [sam], saStoreAssignments: [{ sa_id: 'sa1', store_id: 's1' }] }
const AUG = { start: '2026-08-01', end: '2026-08-31' }
const inAug = [row('r1', 's1', '2026-08-20T02:00:00Z', '2026-08-19T02:00:00Z')]

describe('InspectionDashboard — range labels describe the real range', () => {
  it('a past range: "selected period", never "last Nd"', () => {
    render(<InspectionDashboard {...SA_BASE} allRecords={inAug} range={AUG} />)
    expect(screen.getByTitle('View the 1 store inspected')).toBeTruthy()
    expect(screen.getByText('Compliance Heatmap (selected period)')).toBeTruthy()
    expect(screen.queryByText(/last \d+d/)).toBeNull()
  })

  it('past range with no rows: the empty state names the range', () => {
    render(<InspectionDashboard {...SA_BASE} allRecords={[]} range={AUG} />)
    expect(screen.getByText('No inspections in this range (selected period).')).toBeTruthy()
  })

  it('the inspected-stores popover title uses the same label', () => {
    render(<InspectionDashboard {...SA_BASE} allRecords={inAug} range={AUG} />)
    fireEvent.click(screen.getByTitle('View the 1 store inspected'))
    expect(screen.getByText('Sam SA — Stores Inspected (selected period)')).toBeTruthy()
  })

  it('a range ending today keeps "last Nd"', () => {
    render(<InspectionDashboard {...SA_BASE} allRecords={inAug} />)
    expect(screen.getByText('Compliance Heatmap (last 14d)')).toBeTruthy()
  })

  it('a start-only range: "since <date>"; an end-only range: "until <date>"; neither: "all dates"', () => {
    const { unmount: u1 } = render(<InspectionDashboard {...SA_BASE} allRecords={inAug} range={{ start: '2026-08-01', end: '' }} />)
    expect(screen.getByText('Compliance Heatmap (since Aug 1, 2026)')).toBeTruthy()
    u1()
    const { unmount: u2 } = render(<InspectionDashboard {...SA_BASE} allRecords={inAug} range={{ start: '', end: '2026-08-31' }} />)
    expect(screen.getByText('Compliance Heatmap (until Aug 31, 2026)')).toBeTruthy()
    u2()
    render(<InspectionDashboard {...SA_BASE} allRecords={inAug} range={{ start: '', end: '' }} />)
    expect(screen.getByText('Compliance Heatmap (all dates)')).toBeTruthy()
  })
})

describe('InspectionDashboard — SA Activity counts the same rows as the list', () => {
  it('counts a report older than 365 days (the old cut-off is gone), so SA Activity and the list agree on an open-start range', () => {
    const old = [row('old', 's1', '2024-01-05T02:00:00Z', '2024-01-04T02:00:00Z')]
    render(<InspectionDashboard {...SA_BASE} allRecords={old} range={{ start: '', end: '2024-12-31' }} />)
    expect(total()).toBe('1')
    expect(screen.getByTitle('View the 1 store inspected')).toBeTruthy()
  })

  it('a report by an SA who is no longer on the roster still appears in SA Activity, named from the row', () => {
    const rows = [row('r1', 's1', '2026-10-05T02:00:00Z', '2026-10-04T02:00:00Z', 'gone', 'Gil Gone'), row('r2', 's1', '2026-10-05T03:00:00Z', undefined, 'gone', 'Gil Gone')]
    render(<InspectionDashboard {...SA_BASE} allRecords={rows} />)
    expect(screen.getAllByText('Gil Gone').length).toBeGreaterThan(0)
    const rowEl = screen.getAllByText('Gil Gone').map((e) => e.closest('tr')).find(Boolean)!
    expect(within(rowEl as HTMLElement).getByTitle('View the 1 store inspected').textContent).toBe('2')
  })

  it('an SA with no name on the row is "Unknown SA"', () => {
    render(<InspectionDashboard {...SA_BASE} allRecords={[row('r1', 's1', '2026-10-05T02:00:00Z', undefined, 'gone', null)]} />)
    expect(screen.getAllByText('Unknown SA').length).toBeGreaterThan(0)
  })
})

describe('InspectionDashboard — SA select keeps an active selection visible', () => {
  const ben = { id: 'sa2', full_name: 'Ben SA' }
  const withBoth = [row('r1', 's1', '2026-10-05T02:00:00Z', undefined, 'sa1', 'Sam SA'), row('r2', 's2', '2026-10-05T02:00:00Z', undefined, 'sa2', 'Ben SA')]
  const saSelect = () => screen.getByDisplayValue(/Security Assistants|SA/) as HTMLSelectElement

  it('a picked SA who has no reports (and is off the roster) after a range change stays selectable, with a suffix; back restores the plain name', () => {
    const { rerender } = render(<InspectionDashboard {...BASE} isElevated allRecords={withBoth} employees={[sam, ben]} />)
    fireEvent.change(screen.getByDisplayValue('All Security Assistants'), { target: { value: 'sa1' } })
    expect(total()).toBe('1')
    // forward: the new range has only Ben's reports and the page's roster no longer lists Sam
    rerender(<InspectionDashboard {...BASE} isElevated range={AUG} allRecords={[withBoth[1]]} employees={[ben]} />)
    const sel = saSelect()
    expect(sel.value).toBe('sa1')
    expect(within(sel).getByText('Sam SA (no reports in this period)')).toBeTruthy()
    expect(total()).toBe('0') // the active filter still applies; it is no longer invisible
    // back: Sam is on the roster again
    rerender(<InspectionDashboard {...BASE} isElevated allRecords={withBoth} employees={[sam, ben]} />)
    expect(saSelect().value).toBe('sa1')
    expect(within(saSelect()).getByText('Sam SA')).toBeTruthy()
    expect(within(saSelect()).queryByText(/no reports in this period/)).toBeNull()
    expect(total()).toBe('1')
  })
})

describe('InspectionDashboard — score trend', () => {
  // today 2026-10-06 -> the six bars are May..Oct 2026 (indexes 0..5)
  const barColumns = () => screen.getByText('Average Score Trend (Last 6 Months)').nextElementSibling!.children

  it('reads the server monthly value for each bar, avg rounded to one decimal; a missing month is an empty bar', () => {
    const allRecords = [row('r1', 's1', '2026-10-02T02:00:00Z', '2026-10-01T02:00:00Z')] // its own score (8) must not be used
    render(<InspectionDashboard {...BASE} allRecords={allRecords} monthlyScores={{ '2026-10': { avg: 6.54, count: 12 }, '2026-07': { avg: 9, count: 2 } }} />)
    expect(barColumns()[5].textContent).toBe('6.5')
    expect(barColumns()[2].textContent).toBe('9.0')
    expect(barColumns()[4].textContent).toBe('') // Sep: no key
    expect(screen.getByTitle('Avg 6.5 (12 inspections)')).toBeTruthy()
  })

  it('a failed monthly read says so, and never averages the (range-limited) loaded rows under a "Last 6 Months" title', () => {
    const allRecords = [row('late', 's1', '2026-10-02T02:00:00Z', '2026-09-28T02:00:00Z')]
    render(<InspectionDashboard {...BASE} allRecords={allRecords} monthlyScores={undefined} />)
    expect(screen.getByText('Trend unavailable. Please refresh.')).toBeTruthy()
    expect(screen.getByText('Average Score Trend (Last 6 Months)').parentElement!.textContent).not.toContain('8.0')
  })
})

describe('InspectionDashboard — CSV export', () => {
  async function exportCsv(allRecords: FullInspectionRow[], range = DEFAULT) {
    let blob: Blob | undefined
    URL.createObjectURL = vi.fn((b: Blob) => { blob = b; return 'blob:x' })
    URL.revokeObjectURL = vi.fn()
    let download = ''
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { download = this.download })
    const { unmount } = render(<InspectionDashboard {...BASE} range={range} allRecords={allRecords} />)
    fireEvent.click(screen.getByText(/Export CSV/))
    unmount()
    expect(click).toHaveBeenCalled()
    const text = await new Promise<string>((resolve) => { const fr = new FileReader(); fr.onload = () => resolve(String(fr.result)); fr.readAsText(blob!) })
    click.mockRestore()
    return { text, download }
  }

  it('has both a Visit date and a Filed column', async () => {
    const { text } = await exportCsv([row('r1', 's1', '2026-10-02T02:00:00Z', '2026-09-28T02:00:00Z')])
    const [header, line] = text.split('\n')
    expect(header).toBe('Ref,Visit date,Filed,Store,Guard,SA,Score')
    expect(line).toContain(new Date('2026-09-28T02:00:00Z').toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' }))
    expect(line).toContain(new Date('2026-10-02T02:00:00Z').toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' }))
  })

  it('exports exactly the rows the list shows (one row per loaded record) and names the file after the range', async () => {
    const rows = Array.from({ length: 1200 }, (_, i) => row(`r${i}`, 's1', '2026-10-02T02:00:00Z', '2026-10-01T02:00:00Z'))
    const { text, download } = await exportCsv(rows)
    expect(text.split('\n').length).toBe(1201)
    expect(download).toBe('inspections-2026-09-22_to_2026-10-06.csv')
  })

  it('open-ended ranges get from_/until_ names; no range at all uses the server today', async () => {
    expect((await exportCsv([], { start: '2026-08-01', end: '' })).download).toBe('inspections-from_2026-08-01.csv')
    expect((await exportCsv([], { start: '', end: '2026-08-01' })).download).toBe('inspections-until_2026-08-01.csv')
    expect((await exportCsv([], { start: '', end: '' })).download).toBe('inspections-2026-10-06.csv')
  })
})
