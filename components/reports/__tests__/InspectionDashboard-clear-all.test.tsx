// components/reports/__tests__/InspectionDashboard-clear-all.test.tsx
//
// The date range is the SERVER's (?start=&end=): the dashboard shows the range it is given and changes it by navigating. A list
// opened from a sound-off duty window has that window's days as its baseline while the server list is still filtered to the same
// window. "Clear all" must navigate back to that baseline (a URL without start/end), keeping the duty window and every other filter
// exactly as they were, and never to the 14-day default that would hide every row the server returned.
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const push = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push }),
  usePathname: () => '/dashboard/reports/securityassistant/soundoff/inspection/mcdonalds',
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteInspections: vi.fn() }))
// Expose the range the dashboard hands to the period chips as plain text, and let a test drive a change.
vi.mock('@/components/PeriodFilterChips', () => ({
  default: ({ periodStart, periodEnd, onChange, allowOpenBounds }: {
    periodStart: string; periodEnd: string; onChange: (s: string, e: string) => void; allowOpenBounds?: boolean
  }) => (
    <div>
      <div data-testid="period">{`${periodStart}..${periodEnd}`}</div>
      <div data-testid="open-bounds">{String(!!allowOpenBounds)}</div>
      <button type="button" onClick={() => onChange('2026-07-01', '2026-07-31')}>set-july</button>
      <button type="button" onClick={() => onChange('', '')}>set-all</button>
    </div>
  ),
}))
vi.mock('../InspectionTable', () => ({ default: () => null }))
vi.mock('@/lib/use-table-view', () => ({ useTableView: () => ['table', vi.fn()] }))

import InspectionDashboard from '../InspectionDashboard'

const PATH = '/dashboard/reports/securityassistant/soundoff/inspection/mcdonalds'
const DEFAULT = { start: '2026-09-22', end: '2026-10-06' }
const DUTY = { start: '2026-08-01', end: '2026-08-10' }
const FROM = '2026-08-01T01:00:00.123456Z'
const TO = '2026-08-10T09:00:00.654321+08:00'

const BASE = {
  allRecords: [],
  isElevated: true,
  stores: [],
  clients: [],
  employees: [],
  saStoreAssignments: [],
  monthlyScores: {},
  today: '2026-10-06',
}

beforeEach(() => push.mockClear())

describe('InspectionDashboard — Clear all baseline', () => {
  it('keeps the duty window baseline: Clear all navigates to the URL without start/end, duty window intact', async () => {
    render(<InspectionDashboard {...BASE} range={DUTY} baselineRange={DUTY}
      urlFilters={{ sa_id: 'sa-1', from: FROM, to: TO, store_id: 'st-1' }} />)
    expect(screen.getByTestId('period').textContent).toBe('2026-08-01..2026-08-10')
    // The baseline range alone is not "filtered": nothing for the user to clear yet.
    expect(screen.queryByRole('button', { name: 'Clear all' })).toBeNull()

    await userEvent.type(screen.getByPlaceholderText(/Search store/), 'nlex')
    await userEvent.click(screen.getByRole('button', { name: 'Clear all' }))

    expect((screen.getByPlaceholderText(/Search store/) as HTMLInputElement).value).toBe('')
    expect(push).toHaveBeenCalledTimes(1)
    const href = push.mock.calls[0][0] as string
    expect(href.startsWith(`${PATH}?`)).toBe(true)
    const qs = new URLSearchParams(href.split('?')[1])
    expect(qs.has('start')).toBe(false)
    expect(qs.has('end')).toBe(false)
    // sa_id, from, to, store_id come back byte-for-byte (microsecond timestamps included)
    expect(qs.get('sa_id')).toBe('sa-1')
    expect(qs.get('from')).toBe(FROM)
    expect(qs.get('to')).toBe(TO)
    expect(qs.get('store_id')).toBe('st-1')
  })

  it('a range that differs from the baseline makes the list "filtered"; Clear all with no other filters returns to the bare path', async () => {
    render(<InspectionDashboard {...BASE} range={{ start: '2026-07-01', end: '2026-07-31' }} baselineRange={DEFAULT} />)
    await userEvent.click(screen.getByRole('button', { name: 'Clear all' }))
    expect(push).toHaveBeenCalledWith(PATH)
  })

  it('with no URL window the baseline is the 14-day default: not filtered, no Clear all', () => {
    render(<InspectionDashboard {...BASE} range={DEFAULT} baselineRange={DEFAULT} />)
    expect(screen.getByTestId('period').textContent).toBe('2026-09-22..2026-10-06')
    expect(screen.queryByRole('button', { name: 'Clear all' })).toBeNull()
  })

  it('the chips change the range by navigating, keeping the other URL filters; they may clear a bound', async () => {
    render(<InspectionDashboard {...BASE} range={DEFAULT} baselineRange={DEFAULT} urlFilters={{ sa_id: 'sa-1', from: FROM }} />)
    expect(screen.getByTestId('open-bounds').textContent).toBe('true')
    await userEvent.click(screen.getByRole('button', { name: 'set-july' }))
    let qs = new URLSearchParams((push.mock.calls[0][0] as string).split('?')[1])
    expect([qs.get('start'), qs.get('end'), qs.get('sa_id'), qs.get('from')]).toEqual(['2026-07-01', '2026-07-31', 'sa-1', FROM])
    await userEvent.click(screen.getByRole('button', { name: 'set-all' }))
    qs = new URLSearchParams((push.mock.calls[1][0] as string).split('?')[1])
    expect(qs.has('start')).toBe(true)
    expect(qs.get('start')).toBe('')
    expect(qs.get('end')).toBe('')
  })

  // Latent hardening: no <form> wraps the dashboard today, but an untyped
  // <button> is a submit button the day one does. Pin every button it renders.
  it('renders Clear all and Export CSV as type=button (never a submit button)', async () => {
    render(<InspectionDashboard {...BASE} range={DEFAULT} baselineRange={DEFAULT} />)
    await userEvent.type(screen.getByPlaceholderText(/Search store/), 'x')
    const clear = screen.getByRole('button', { name: 'Clear all' })
    expect(clear.getAttribute('type')).toBe('button')
    expect(screen.getByRole('button', { name: /Export CSV/ }).getAttribute('type')).toBe('button')
    for (const b of screen.getAllByRole('button')) expect(b.getAttribute('type')).toBe('button')
  })
})
