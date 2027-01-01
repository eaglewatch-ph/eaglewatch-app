import { describe, expect, it, vi } from 'vitest'

// The failures caught: a failed detachments read came back as "no sites", and a failed screening_criteria read
// (selectInChunks swallows it) left a site with no criteria, so an unfit guard showed as fit.
vi.mock('server-only', () => ({}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2027-02-01' }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => new Map() }))
vi.mock('@/lib/client-requirements/load', () => ({ loadClientRequirements: async () => new Map() }))
vi.mock('./cluster-needs', () => ({ computeClusterNeeds: async () => ({ needById: new Map(), clusterByDet: new Map() }) }))

const fail = { table: '' }
const site = { id: 'd1', name: 'Site One', client_id: 'c1', latitude: 14.5, longitude: 121, clients: { name: 'Client One' } }
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
// The detachments are read by the server client, the rest by the login's own.
const client = {
  from: (table: string) => {
    const result = () => (fail.table === table
      ? { data: null, error: { code: '57014', message: 'timeout' }, status: 500 }
      : { data: table === 'detachments' ? [site] : [], error: null, status: 200 })
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'in', 'not', 'eq']) b[m] = () => b
    b.then = (resolve: (r: unknown) => unknown) => resolve(result())
    return b
  },
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => client }))

import { loadPlacementSites } from './data'

describe('loadPlacementSites', () => {
  it('answers when every read works', async () => {
    fail.table = ''
    await expect(loadPlacementSites()).resolves.toMatchObject([{ detachmentId: 'd1' }])
  })

  it('rejects when the detachments read fails, instead of answering with no sites', async () => {
    fail.table = 'detachments'
    await expect(loadPlacementSites()).rejects.toThrow('timeout')
  })

  it('rejects when the screening criteria read fails, instead of answering with no criteria', async () => {
    fail.table = 'screening_criteria'
    await expect(loadPlacementSites()).rejects.toThrow('timeout')
  })
})
