import { describe, expect, it, vi } from 'vitest'

// The failure caught: a failed screening_criteria read (selectInChunks swallows it) left every guard with no criteria, so the Mismatches
// page said "No mismatched deployments" instead of failing.
vi.mock('server-only', () => ({}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2027-02-01' }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => new Map(), loadOneEmployeePii: async () => null }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/placement/data', () => ({ loadPlacementSites: async () => [] }))

const fail = { table: '' }
const guard = { id: 'g1', full_name: 'Pgtap G', guard_code: 'G1', status: 'active', detachment_id: 'd1', detachments: { id: 'd1', name: 'D1', client_id: 'c1', clients: { name: 'C' } } }
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const result = () => (fail.table === table
        ? { data: null, error: { code: '57014', message: 'timeout' }, status: 500 }
        : { data: table === 'employees' ? [guard] : [], error: null, status: 200 })
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'not', 'eq', 'order']) b[m] = () => b
      b.range = async () => result()
      b.then = (resolve: (r: unknown) => unknown) => resolve(result())
      return b
    },
  }),
}))

import { loadMismatchedDeployments } from './data'

describe('loadMismatchedDeployments', () => {
  it('answers when every read works', async () => {
    fail.table = ''
    await expect(loadMismatchedDeployments()).resolves.toMatchObject({ examined: 1 })
  })

  it('rejects when the criteria read fails, instead of reporting no mismatches', async () => {
    fail.table = 'screening_criteria'
    await expect(loadMismatchedDeployments()).rejects.toThrow()
  })
})
