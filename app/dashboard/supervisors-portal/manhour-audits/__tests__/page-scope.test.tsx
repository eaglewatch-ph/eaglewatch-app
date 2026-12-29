// The Manhour Audits page (and its Trends tab) follow the site picked in the portal header.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const access = {
  isAdmin: false, isSupervisor: true, userId: 'u1', employeeId: 'e1', detachmentIds: ['dA', 'dB'], supervisors: [],
  detachments: [
    { id: 'dA', name: 'A', status: 'active', clientId: null, clientName: null },
    { id: 'dB', name: 'B', status: 'active', clientId: null, clientName: null },
  ],
}
vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdminPage: async () => access,
  requireSupervisorOrAdmin: async () => access,
}))
vi.mock('@/lib/admin-rbac/require', () => ({ assertSectionView: async () => {} }))

// The site list each violations read was limited to.
const violationReads: string[][] = []
function builder(table: string) {
  const q: Record<string, unknown> = {
    then: (done: (r: unknown) => unknown) => done({ data: [], error: null }),
    maybeSingle: async () => ({ data: null, error: null }),
    in: (_column: string, ids: string[]) => {
      if (table === 'biometric_violations') violationReads.push(ids)
      return q
    },
  }
  for (const m of ['select', 'eq', 'is', 'neq', 'order', 'limit', 'gte', 'lte']) q[m] = () => q
  return q
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: builder }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: builder }) }))
vi.mock('../AuditsClient', () => ({ AuditsClient: () => null }))

const trendQuery = vi.fn(async (..._a: unknown[]) => ({ numerator: [], observed: [] }))
vi.mock('@/lib/manhour/crosscheck-trend-query', () => ({ runCrosscheckTrendQuery: (...a: unknown[]) => trendQuery(...a) }))
vi.mock('@/app/dashboard/admin/manhour/crosscheck-trends/actions', () => ({ resolveLabels: async () => ({}) }))

import Page from '../page'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { fetchSupervisorCrosscheckTrend } from '../trends/actions'

beforeEach(() => { violationReads.length = 0; trendQuery.mockClear(); access.isAdmin = false })
const open = (params: Record<string, string>) => Page({ searchParams: Promise.resolve(params) })

describe('Manhour Audits follows the header pick', () => {
  it('?det= limits the violations read to that site', async () => {
    await open({ det: 'dA' })
    expect(violationReads).toEqual([['dA']])
  })

  it('a ?det= out of reach shows the access message and reads no violations', async () => {
    const el = await open({ det: 'dX' })
    expect((el as { type: unknown }).type).toBe(EmptyState)
    expect(violationReads).toEqual([])
  })

  it('the trend refetch keeps the picked site, and a tampered pick never widens it', async () => {
    const args = { from: '2026-01-01', to: '2026-01-31', violationTypes: null, groupBy: 'detachment' as const, windowSize: 12 }
    await fetchSupervisorCrosscheckTrend({ det: 'dB' }, args)
    await fetchSupervisorCrosscheckTrend({ det: 'dX' }, args)
    const ids = trendQuery.mock.calls.map((c) => (c[1] as { detachmentIds: string[] }).detachmentIds)
    expect(ids).toEqual([['dB'], ['00000000-0000-0000-0000-000000000000']])
  })
  // Failure caught: an admin who picks only a client in the header losing every audit behind a "pick a detachment" card.
  it.each([[{ client: 'c1' }], [{ view: 'supervisor' }]] as Record<string, string>[][])(
    'an admin whose pick names no site (%o) sees what an unpicked admin sees, on both tabs',
    async (params) => {
      access.isAdmin = true
      const el = await open(params)
      expect((el as { type: unknown }).type).not.toBe(EmptyState)
      expect(violationReads).toEqual([['dA', 'dB']])
      await fetchSupervisorCrosscheckTrend(params, { from: '2026-01-01', to: '2026-01-31', violationTypes: null, groupBy: 'detachment', windowSize: 12 })
      expect((trendQuery.mock.calls[0][1] as { detachmentIds: string[] }).detachmentIds).toEqual(['dA', 'dB'])
    },
  )
})
