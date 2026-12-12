// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

const h = vi.hoisted(() => ({
  hasAdmin: true,
  stores: { ok: true, stores: [{ detachmentId: 'd1', name: 'McDo Alpha' }] } as unknown,
  visits: { ok: true, byDay: new Map() } as unknown,
  calls: [] as unknown[][],
}))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => h.hasAdmin, createAdminClient: () => ({ admin: true }) }))
vi.mock('@/lib/sa-payroll/assigned-stores', () => ({ loadAssignedStores: async (...a: unknown[]) => { h.calls.push(['stores', ...a]); return h.stores } }))
vi.mock('@/lib/sa-payroll/day-data', () => ({ loadDayVisits: async (...a: unknown[]) => { h.calls.push(['visits', ...a]); return h.visits } }))

import PeriodStoresSection from '@/app/dashboard/reports/admin/sa-payroll/[id]/PeriodStoresSection'

const PROPS = { saId: 'sa-1', periodStart: '2026-11-01', periodEnd: '2026-11-15' }
const visit = { source: 'sp_mcdo', id: 'v1', workDate: '2026-11-03', storeId: 'd1', storeName: 'McDo Alpha', arrivedAt: null }
beforeEach(() => {
  h.hasAdmin = true
  h.stores = { ok: true, stores: [{ detachmentId: 'd1', name: 'McDo Alpha' }] }
  h.visits = { ok: true, byDay: new Map([['2026-11-03', [visit]]]) }
  h.calls = []
})
afterEach(cleanup)

describe('PeriodStoresSection', () => {
  it('takes the stores as of the period START and counts the period\'s visits by store id', async () => {
    render(await PeriodStoresSection(PROPS))
    expect(h.calls).toContainEqual(['stores', { admin: true }, 'sa-1', '2026-11-01'])
    expect(h.calls).toContainEqual(['visits', { admin: true }, { saId: 'sa-1', periodStart: '2026-11-01', periodEnd: '2026-11-15' }])
    expect(screen.getByText('McDo Alpha').closest('tr')!.textContent).toContain('Nov 3')
  })
  it('a failed stores or visits read is stated, never an all-zero table', async () => {
    h.visits = { ok: false }
    render(await PeriodStoresSection(PROPS))
    expect(screen.getByRole('status').textContent).toMatch(/Couldn.t load/)
    expect(screen.queryByText('McDo Alpha')).toBeNull()
  })
  it('a visits map handed down by the page is used as is: loadDayVisits is NOT called a second time', async () => {
    render(await PeriodStoresSection({ ...PROPS, visitsByDay: new Map([['2026-11-03', [visit]]]) } as never))
    expect(h.calls.filter((c) => c[0] === 'visits')).toEqual([])
    expect(h.calls).toContainEqual(['stores', { admin: true }, 'sa-1', '2026-11-01'])
    expect(screen.getByText('McDo Alpha').closest('tr')!.textContent).toContain('Nov 3')
  })
  it('visitsByDay undefined: the section loads the visits itself', async () => {
    render(await PeriodStoresSection({ ...PROPS, visitsByDay: undefined }))
    expect(h.calls.filter((c) => c[0] === 'visits')).toHaveLength(1)
  })
  it('visitsByDay null (the page load failed): states the failure, reads no visits, never an all-zero table', async () => {
    render(await PeriodStoresSection({ ...PROPS, visitsByDay: null } as never))
    expect(h.calls.filter((c) => c[0] === 'visits')).toEqual([])
    expect(screen.getByRole('status').textContent).toMatch(/Couldn.t load/)
    expect(screen.queryByText('McDo Alpha')).toBeNull()
  })
  it('without the service role it states it cannot load and reads nothing', async () => {
    h.hasAdmin = false
    render(await PeriodStoresSection(PROPS))
    expect(screen.getByRole('status').textContent).toMatch(/Couldn.t load/)
    expect(h.calls).toEqual([])
  })
})
