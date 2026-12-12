// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import type { DayVisit } from '@/lib/sa-payroll/day-fingerprint'
import { AssignedStoresPanel, PeriodStoresPanel } from '@/components/reports/sa-payroll/AssignedStoresPanel'

afterEach(cleanup)
const STORES = { ok: true as const, stores: [{ detachmentId: 'd1', name: 'McDo Alpha' }, { detachmentId: 'd2', name: 'McDo Beta' }] }
const v = (id: string, store: string, arrivedAt: string | null): DayVisit => ({
  source: 'sp_mcdo', id, workDate: '2026-11-03', storeId: store === 'McDo Alpha' ? 'd1' : store === 'McDo Beta' ? 'd2' : store ? `dx-${store}` : null, storeName: store, guardName: null, arrivedAt, departedAt: null,
  travelMins: null, spentMins: null, checks: {}, ratings: {}, findings: null, label: null,
})

describe('AssignedStoresPanel', () => {
  it('states that the list is the CURRENT assignment', () => {
    render(<AssignedStoresPanel stores={STORES} visits={[]} />)
    expect(screen.getByText(/Currently assigned stores/)).toBeTruthy()
    expect(screen.getByText(/not that day.s plan/)).toBeTruthy()
  })
  it('shows visited with a time, not visited, and outside assignment', () => {
    render(<AssignedStoresPanel stores={STORES} visits={[v('1', 'McDo Alpha', '2026-11-03T01:14:00.000Z'), v('2', 'Somewhere Else', null)]} />)
    const alpha = screen.getByText('McDo Alpha').closest('li')!
    expect(alpha.textContent).toMatch(/Visited/)
    expect(screen.getByText('McDo Beta').closest('li')!.textContent).toMatch(/Not visited/)
    expect(screen.getByText('Somewhere Else').closest('li')!.textContent).toMatch(/outside assignment/i)
  })
  it('an unreadable assignment or unreadable visits is stated, never an empty comparison', () => {
    render(<AssignedStoresPanel stores={{ ok: false }} visits={[]} />)
    expect(screen.getByRole('status').textContent).toMatch(/Couldn.t load the assigned stores/)
    cleanup()
    render(<AssignedStoresPanel stores={STORES} visits={null} />)
    expect(screen.getByRole('status').textContent).toMatch(/Couldn.t load this day.s visits/)
    expect(screen.queryByText(/Not visited/)).toBeNull()
  })
  it('two inspections arriving at the same time render without a duplicate-key warning', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      render(<AssignedStoresPanel stores={STORES} visits={[v('1', 'McDo Alpha', '2026-11-03T01:14:00.000Z'), v('2', 'McDo Alpha', '2026-11-03T01:14:00.000Z')]} />)
      expect(screen.getByText('McDo Alpha').closest('li')!.textContent).toMatch(/Visited/)
      expect(err.mock.calls.filter((c) => String(c[0]).includes('same key'))).toEqual([])
    } finally { err.mockRestore() }
  })
  it('no assigned stores but a sound-off-only visit list: says no stores are assigned, lists nothing as outside', () => {
    render(<AssignedStoresPanel stores={{ ok: true, stores: [] }} visits={[{ ...v('s', 'McDo Alpha', null), source: 'soundoff' }]} />)
    expect(screen.getByText(/No stores are currently assigned/)).toBeTruthy()
    expect(screen.queryByText(/outside assignment/i)).toBeNull()
  })
  it('stores unreadable AND visits unreadable: the stores failure is the one stated', () => {
    render(<AssignedStoresPanel stores={{ ok: false }} visits={null} />)
    expect(screen.getAllByRole('status')).toHaveLength(1)
    expect(screen.getByRole('status').textContent).toMatch(/Couldn.t load the assigned stores/)
  })
  it('an SA with no assigned stores says so', () => {
    render(<AssignedStoresPanel stores={{ ok: true, stores: [] }} visits={[]} />)
    expect(screen.getByText(/No stores are currently assigned/)).toBeTruthy()
  })
})
describe('PeriodStoresPanel', () => {
  it('lists visits per assigned store over the half-month', () => {
    render(<PeriodStoresPanel stores={STORES} summary={{ rows: [{ detachmentId: 'd1', name: 'McDo Alpha', visitDays: 2, visits: 3, lastVisitDate: '2026-11-03' }, { detachmentId: 'd2', name: 'McDo Beta', visitDays: 0, visits: 0, lastVisitDate: null }], outsideVisits: 1 }} />)
    const alpha = screen.getByText('McDo Alpha').closest('tr')!
    expect(alpha.textContent).toContain('3')
    expect(alpha.textContent).toContain('Nov 3')
    expect(screen.getByText('McDo Beta').closest('tr')!.textContent).toMatch(/Never/)
    expect(screen.getByText(/1 visit outside the assignment/)).toBeTruthy()
  })
  it('an unreadable source is stated', () => {
    render(<PeriodStoresPanel stores={STORES} summary={null} />)
    expect(screen.getByRole('status').textContent).toMatch(/Couldn.t load/)
  })
})
