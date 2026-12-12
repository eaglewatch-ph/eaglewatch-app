// @vitest-environment jsdom
// Stats views: an SA whose hours could not be read (hoursUnavailable) renders "—" with a "couldn't load" title, never 0h /
// 0 duties / 0%; it is left out of the roll-up, charts and heatmap, sorts last, and exports "Unavailable" in the CSV.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { toCsvString, type ColumnDef } from '@/lib/dashboard/csv-export'

vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a> }))
// Expose the CSV the menu would download.
vi.mock('@/components/dashboard/ListExportMenu', () => ({
  ListExportMenu: ({ csv }: { csv: { columns: ColumnDef<unknown>[]; rows: unknown[] } }) => <pre data-testid="csv">{toCsvString(csv.rows, csv.columns)}</pre>,
}))
vi.mock('@/components/reports/sa-payroll/SaStatsBars', () => ({
  SaStatsBars: ({ rows }: { rows: Array<{ name: string }> }) => <div data-testid="bars">{rows.map((r) => r.name).join(',')}</div>,
}))
vi.mock('@/components/reports/sa-payroll/IdleHeatmap', () => ({
  IdleHeatmap: ({ rows, emptyText }: { rows: Array<{ name: string }>; emptyText?: string }) => <div data-testid="heat" data-empty={emptyText ?? ''}>{rows.map((r) => r.name).join(',')}</div>,
}))
vi.mock('@/app/dashboard/reports/securityassistant/payroll/stats/StatsPickerBar', () => ({ default: () => null }))

import StatsTable from '@/app/dashboard/reports/securityassistant/payroll/stats/StatsTable'
import StatsView from '@/app/dashboard/reports/securityassistant/payroll/stats/StatsView'
import SaDetailView from '@/app/dashboard/reports/securityassistant/payroll/stats/SaDetailView'
import TrendsSection from '@/app/dashboard/reports/securityassistant/payroll/stats/TrendsSection'
import type { SaStatsRowData, SaTrendRowData } from '@/app/dashboard/reports/securityassistant/payroll/stats/types'

const kpis = (w: number) => ({
  workedMins: w, regularMins: w, otMins: 0, activeMins: w, idleMins: 0, idlePct: 0, bucketMins: { mcdo: 0, operation: 0, admin: 0 },
  dutyCount: w > 0 ? 3 : 0, dayOffCount: 0, dayOffWorkMins: 0, coverupCount: 0, coverupMins: 0, openDutyCount: 0,
})
const row = (saId: string, name: string, worked: number, unavailable = false): SaStatsRowData => ({
  saId, name, hoursUnavailable: unavailable, kpis: kpis(unavailable ? 0 : worked),
  counts: { spCount: 0, detCount: 0, incidentCount: 0, otherCount: 0, offDutyCount: 0 }, reviewStatus: 'draft',
  idleGaps: [], bins: new Array(24).fill(0), streakDays: 0, coverupPay: { needs_adjustment: 0, via_guard_payroll: 0, resolved: 0 },
})
const OK = row('a', 'Ana', 600)
const BAD = row('b', 'Ben', 0, true)
const PERIOD = { id: 'p1', period_code: 'P1', start_date: '2026-05-01', end_date: '2026-05-15' }
const T = "Couldn't load hours"
afterEach(cleanup)

const tableProps = { periodId: 'p1', gridHrefBase: '/g', statsHrefBase: '/s', pdfHref: null, onIdleClick: () => {}, idleAnomalyPct: 20 }
const bodyRow = (name: string) => screen.getByText(name).closest('tr') as HTMLElement

describe('StatsTable', () => {
  it('an unreadable SA shows "—" with the title in every figure column, never 0h / 0 / 0%; a readable SA shows its numbers', () => {
    render(<StatsTable rows={[OK, BAD]} {...tableProps} />)
    const bad = bodyRow('Ben')
    const cells = within(bad).getAllByRole('cell')
    // name + 16 figure cells + status + links; every figure cell (indexes 1..16) is the unavailable dash
    for (const c of cells.slice(1, 17)) expect(c.querySelector(`[title="${T}"]`), c.textContent ?? '').not.toBeNull()
    expect(bad.textContent).not.toMatch(/0h|0m|\d+%/)
    // the screen-reader sentence is said ONCE for the row, not once per figure cell
    expect(bad.querySelectorAll('.sr-only')).toHaveLength(1)
    expect(within(bodyRow('Ana')).getAllByText('10h').length).toBeGreaterThan(0)
    // the Idle button of the unreadable row is disabled
    expect((bad.querySelector('button') as HTMLButtonElement).disabled).toBe(true)
  })

  it('the CSV carries "Unavailable" for the unreadable SA, never zeros; the readable SA exports numbers', () => {
    render(<StatsTable rows={[OK, BAD]} {...tableProps} />)
    const lines = screen.getByTestId('csv').textContent!.split('\n')
    const ben = lines.find((l) => l.startsWith('Ben'))!.split(',')
    expect(ben.slice(1, 20).every((c) => c === 'Unavailable')).toBe(true)
    expect(ben[20]).toBe('draft')
    expect(lines.find((l) => l.startsWith('Ana'))).toContain('10')
  })

  it('sorts the unreadable SA last in both directions of a numeric column (its zero is a placeholder)', () => {
    render(<StatsTable rows={[BAD, OK]} {...tableProps} />)
    const names = () => screen.getAllByRole('row').slice(1).map((r) => r.querySelector('td')!.textContent)
    fireClick(screen.getByRole('button', { name: /Worked/ }))   // numeric key: biggest first
    expect(names()).toEqual(['Ana', 'Ben'])
    fireClick(screen.getByRole('button', { name: /Worked/ }))   // direction flipped
    expect(names()).toEqual(['Ana', 'Ben'])
  })

  it('the cover-up pay filter keeps an unreadable SA visible, tagged "(unknown)" (its zero would hide it); unfiltered view has no tag', () => {
    render(<StatsTable rows={[OK, BAD]} {...tableProps} />)
    expect(screen.queryByText('(unknown)')).toBeNull()
    fireChange(screen.getByLabelText('Filter by cover-up pay status'), 'needs_adjustment')
    expect(screen.queryByText('Ana')).toBeNull()
    expect(screen.getByText('Ben')).toBeTruthy()
    expect(bodyRow('Ben').textContent).toContain('(unknown)')
  })
})

import { fireEvent } from '@testing-library/react'
const fireClick = (el: Element) => fireEvent.click(el)
const fireChange = (el: Element, value: string) => fireEvent.change(el, { target: { value } })

describe('StatsView roll-up', () => {
  const props = { mode: 'rollup' as const, period: PERIOD, periods: [PERIOD], trends: [], pdfHref: null, gridHrefBase: '/g', statsHrefBase: '/s', idleAnomalyPct: 20 }

  it('totals, charts and heatmap leave the unreadable SA out and say how many SAs the figures cover', () => {
    render(<StatsView {...props} rows={[OK, BAD]} />)
    expect(screen.getAllByText('10h').length).toBeGreaterThan(0)   // Worked tile = Ana only
    expect(screen.getByText('across 1 of 2 SAs')).toBeTruthy()
    expect(screen.getAllByTestId('bars')[0].textContent).toBe('Ana')
    expect(screen.getByTestId('heat').textContent).toBe('Ana')
    expect(screen.getByText(/1 SA left out — hours unavailable/)).toBeTruthy()
  })

  it('every SA unreadable: the tiles are "—" (not a 0h roll-up), the sentence is on ONE tile, and the charts say "Hours unavailable" instead of empty', () => {
    render(<StatsView {...props} rows={[BAD, row('c', 'Cy', 0, true)]} />)
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(6)
    expect(screen.queryByText('0h')).toBeNull()
    expect(screen.queryByText(/across \d/)).toBeNull()
    expect(screen.getAllByText("Couldn't load hours")).toHaveLength(3) // one KPI tile + once per row (2 rows), not once per cell
    expect(screen.queryByTestId('bars')).toBeNull()
    expect(screen.queryByTestId('heat')).toBeNull()
    expect(screen.getAllByText('Hours unavailable.').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText(/per duty\. Hours unavailable\./)).toBeTruthy()   // OT caption, not 'No overtime ...'
    expect(screen.queryByText(/No overtime this period/)).toBeNull()
  })

  it('some SAs unreadable and nobody else has overtime: the caption does not claim "No overtime this period"', () => {
    render(<StatsView {...props} rows={[OK, BAD]} />)
    expect(screen.getByText(/No overtime among the SAs whose hours loaded/)).toBeTruthy()
    expect(screen.queryByText(/No overtime this period/)).toBeNull()
    // the heatmap's own empty message must not claim "No idle time recorded this period" either
    expect(screen.getByTestId('heat').getAttribute('data-empty')).toBe('No idle time among the SAs whose hours loaded.')
  })

  it('all readable and no overtime: the plain caption is unchanged', () => {
    render(<StatsView {...props} rows={[OK]} />)
    expect(screen.getByText(/No overtime this period/)).toBeTruthy()
  })

  it('all readable: unchanged (across 2 SAs, no left-out note)', () => {
    render(<StatsView {...props} rows={[OK, row('c', 'Cy', 300)]} />)
    expect(screen.getByText('across 2 SAs')).toBeTruthy()
    expect(screen.queryByText(/left out/)).toBeNull()
  })
})

describe('SaDetailView', () => {
  const dprops = { mode: 'detail' as const, trend: { saId: 'b', name: 'Ben', points: [] } as SaTrendRowData, period: PERIOD, periods: [PERIOD], gridHrefBase: '/g', statsHrefBase: '/s' }
  it('unreadable: tiles "—", a plain (non-alert) line saying idle data is missing, and no idle sections claiming "No idle gaps"', () => {
    render(<SaDetailView {...dprops} row={BAD} />)
    expect(screen.queryByRole('alert')).toBeNull()   // the page raises the one red alert
    expect(screen.getByText(/idle hours and idle gaps are not shown/)).toBeTruthy()
    expect(screen.queryByText(/No idle gaps/)).toBeNull()
    expect(screen.queryByText('0h')).toBeNull()
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(7)
  })
  it('readable: unchanged (idle gaps section, real tiles, no alert)', () => {
    render(<SaDetailView {...dprops} row={OK} />)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText(/No idle gaps/)).toBeTruthy()
  })
})

describe('TrendsSection', () => {
  const pt = (id: string, w: number, unavailable: boolean) => ({ periodId: id, periodCode: id, workedMins: w, idleMins: 0, otMins: 0, openDutyCount: 0, unavailable })
  it('selected (last) period unavailable: "—" and no sparkline dot standing for an older period', () => {
    const t: SaTrendRowData = { saId: 'b', name: 'Ben', points: [pt('p0', 600, false), pt('p1', 0, true)] }
    const { container } = render(<TrendsSection trends={[t]} />)
    expect(container.querySelectorAll('svg')).toHaveLength(0)
    expect(screen.getAllByTitle(T)).toHaveLength(3)
  })
  it('an older period unavailable: the line skips it and says one period is missing; latest value is real', () => {
    const t: SaTrendRowData = { saId: 'a', name: 'Ana', points: [pt('p0', 0, true), pt('p1', 600, false), pt('p2', 300, false)] }
    const { container } = render(<TrendsSection trends={[t]} />)
    expect(container.querySelectorAll('svg')).toHaveLength(3)
    expect(screen.getAllByText('1 period missing')).toHaveLength(3)
    expect(screen.getAllByText('5h').length).toBeGreaterThan(0)
  })
  it('all available: no missing note', () => {
    const t: SaTrendRowData = { saId: 'a', name: 'Ana', points: [pt('p0', 600, false), pt('p1', 300, false)] }
    render(<TrendsSection trends={[t]} />)
    expect(screen.queryByText(/missing/)).toBeNull()
  })
})
