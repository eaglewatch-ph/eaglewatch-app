import { describe, expect, it, vi } from 'vitest'

// The failure caught: a failed screening_criteria read (selectInChunks swallows it) left every guard with no criteria, so the Mismatches
// page said "No mismatched deployments" instead of failing.
vi.mock('server-only', () => ({}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2027-02-01' }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => new Map(), loadOneEmployeePii: async () => null }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: [], error: null }) }) }))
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
      for (const m of ['select', 'in', 'not', 'eq', 'order', 'limit']) b[m] = () => b
      b.range = async () => result()
      b.maybeSingle = async () => {
        const r = result()
        return { ...r, data: Array.isArray(r.data) ? r.data[0] ?? null : r.data }
      }
      b.then = (resolve: (r: unknown) => unknown) => resolve(result())
      return b
    },
  }),
}))

import { loadFitSitesForGuard, loadMismatchedDeployments } from './data'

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

// The failure caught: a lost read answered "Guard not found.", or quietly ranked without the guard's start date at the
// site, their experience (so the "below the site minimum" warning went missing) or the saved weights (built-in ones scored instead).
describe('loadFitSitesForGuard', () => {
  it('answers when every read works', async () => {
    fail.table = ''
    await expect(loadFitSitesForGuard('g1')).resolves.toMatchObject({ inputs: { fullName: 'Pgtap G' } })
  })

  it.each(['employees', 'guard_movement_reports', 'v_guard_experience_days', 'app_settings'])('rejects when the %s read fails', async (table) => {
    fail.table = table
    await expect(loadFitSitesForGuard('g1')).rejects.toThrow('timeout')
  })
})
