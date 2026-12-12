import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import LicenseOffScreenSection from '../LicenseOffScreenSection'
import LicenseOffScreenList from '../LicenseOffScreenList'
import type { OffScreenChange } from '@/lib/doc201/license-offscreen'

// The failed-read Retry re-reads the page through useSafeRefresh, which needs a router.
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))

// Spy on what the server section hands the client list (the real list still renders).
vi.mock('../LicenseOffScreenList', async (orig) => {
  const actual = await orig<typeof import('../LicenseOffScreenList')>()
  return { default: vi.fn(actual.default) }
})

afterEach(cleanup)

const today = '2026-11-17' // Tuesday; this week starts Mon 16 Nov
const change = (over: Partial<OffScreenChange> = {}): OffScreenChange => ({
  id: '1', employeeId: 'e1', guardName: 'Test Guard', guardCode: 'G-0001', changedAt: '2026-11-17T01:00:00Z',
  oldExpiry: '2026-03-01', newExpiry: '2028-03-01', ...over,
})

describe('LicenseOffScreenSection', () => {
  it('a failed read says it could not load, with a Retry, and shows no count or zero', () => {
    render(<LicenseOffScreenSection data={{ ok: false }} today={today} />)
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load the licence changes")
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Licence changes made without the 201 screens' })).toBeTruthy()
    expect(screen.queryAllByTestId('offscreen-week')).toHaveLength(0)
    expect(screen.queryByText('0')).toBeNull()
  })

  it('no changes: eight weeks of 0, an empty-state line, no table, and the tracking note', () => {
    render(<LicenseOffScreenSection data={{ ok: true, rows: [], trackingStart: '2026-09-01T00:00:00Z' }} today={today} />)
    const weeks = screen.getAllByTestId('offscreen-week')
    expect(weeks).toHaveLength(8)
    expect(weeks.every((w) => within(w).getByText('0'))).toBe(true)
    expect(within(weeks[0]).getByText('This week')).toBeTruthy()
    expect(screen.getByText(/No licence changes were made outside the 201 screens/)).toBeTruthy()
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.getByTestId('offscreen-since').textContent).toBe('Since September 1, 2026')
  })

  it('rows: counts the right weeks, lists the guard with a link to their 201 Documents tab, when and old -> new expiry (newest first)', () => {
    render(<LicenseOffScreenSection data={{
      ok: true, trackingStart: '2026-09-01T00:00:00Z',
      rows: [
        change({ id: '1', employeeId: 'e1', changedAt: '2026-11-10T01:00:00Z' }),
        change({ id: '3', employeeId: 'e2', guardName: 'Other Guard', guardCode: null, changedAt: '2026-11-17T16:30:00Z', oldExpiry: '2028-03-01', newExpiry: null }),
        change({ id: '2', employeeId: 'e1', changedAt: '2026-11-17T01:00:00Z' }),
      ],
    }} today="2026-11-18" />)
    const weeks = screen.getAllByTestId('offscreen-week')
    expect(within(weeks[0]).getByText('2')).toBeTruthy() // this week (16 Nov): ids 2 and 3
    expect(within(weeks[1]).getByText('1')).toBeTruthy()
    const link = screen.getAllByRole('link', { name: 'Test Guard (G-0001)' })[0]
    expect(link.getAttribute('href')).toBe('/dashboard/admin/human-resources/employees/e1?tab=documents')
    expect(within(screen.getByRole('table')).getByRole('link', { name: 'Other Guard' })).toBeTruthy()
    const rows = screen.getAllByRole('row').slice(1)
    expect(rows).toHaveLength(3)
    expect(within(rows[0]).getAllByRole('cell').map((c) => c.textContent)).toEqual(['Other Guard', 'Nov 18, 2026, 12:30 AM', 'cleared']) // 16:30Z = 00:30 PHT next day
    expect(within(rows[1]).getAllByRole('cell')[2].textContent).toBe('March 1, 2026 → March 1, 2028')
  })

  it('weeks the log could not see read "Not tracked" (never 0) and the start week "partial week"', () => {
    render(<LicenseOffScreenSection data={{ ok: true, rows: [], trackingStart: '2026-11-04T02:00:00Z' }} today={today} />)
    const weeks = screen.getAllByTestId('offscreen-week')
    expect(within(weeks[0]).getByText('0')).toBeTruthy()
    expect(within(weeks[1]).getByText('0')).toBeTruthy()
    expect(within(weeks[2]).getByText('partial week')).toBeTruthy() // week of Mon 2 Nov
    expect(within(weeks[2]).getByText('0')).toBeTruthy()
    for (const w of weeks.slice(3)) {
      expect(within(w).getByText('Not tracked')).toBeTruthy()
      expect(within(w).queryByText('0')).toBeNull()
    }
  })

  it('lists at most 10 changes, and only those ten cross to the client list', () => {
    const rows = Array.from({ length: 11 }, (_, i) => change({ id: String(i + 1), guardName: `Guard ${i + 1}` }))
    vi.mocked(LicenseOffScreenList).mockClear()
    render(<LicenseOffScreenSection data={{ ok: true, rows, trackingStart: null }} today={today} />)
    const passed = vi.mocked(LicenseOffScreenList).mock.calls[0][0].rows
    expect(passed).toHaveLength(10) // the eleventh guard's record stays on the server
    expect(passed.map((r) => r.id)).not.toContain('1') // ties sort by id descending, so the lowest id is the one dropped
    expect(screen.getAllByRole('row')).toHaveLength(11)
    expect(screen.getByRole('table', { name: /Latest 10 changes/ })).toBeTruthy()
    expect(screen.queryByTestId('offscreen-since')).toBeNull()
    expect(within(screen.getAllByTestId('offscreen-week')[0]).getByText('11')).toBeTruthy()
  })
})
