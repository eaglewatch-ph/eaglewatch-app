import { beforeEach, describe, expect, it, vi } from 'vitest'

// loadTerritoryData: who may trigger the service-role homes read.

vi.mock('server-only', () => ({}))

const state = vi.hoisted(() => ({
  access: null as unknown,
  homesCalls: 0,
  homesRpcNames: [] as string[],
  ownRow: true,
}))

// Two SAs assigned to two stores, and a homes read that (worst case) hands back BOTH homes whichever function is called.
const sessionRows = [
  { detachment_id: 'd1', store_name: 'S1', store_code: null, status: 'operational', latitude: 14, longitude: 121, area: null, city: null, store_region: null,
    ds_id: 'ds1', ds_position: 'Security Assistant', sa_employee_id: 'emp1', sa_name: 'Zed', sa_employee_type: 'sa' },
  { detachment_id: 'd2', store_name: 'S2', store_code: null, status: 'operational', latitude: 14, longitude: 121, area: null, city: null, store_region: null,
    ds_id: 'ds2', ds_position: 'Security Assistant', sa_employee_id: 'emp2', sa_name: 'Other', sa_employee_type: 'sa' },
]
const bothHomes = [
  { employee_id: 'emp1', latitude: 11.1111, longitude: 122.1111, geocode_precision: 'rooftop' },
  { employee_id: 'emp2', latitude: 99.9999, longitude: 133.9999, geocode_precision: 'rooftop' },
]

vi.mock('@/lib/admin-rbac/access', async () => {
  const actual = await vi.importActual<typeof import('@/lib/admin-rbac/access')>('@/lib/admin-rbac/access')
  return { ...actual, getAdminAccess: async () => state.access }
})
vi.mock('@/lib/employees/employee-for-user', () => ({
  employeeForUser: async () => ({
    row: state.ownRow ? { id: 'emp1', user_id: 'u1', full_name: 'Zed', employee_type: 'admin' } : null,
    error: null,
  }),
}))
// Session client: the clients lookup resolves one McDonalds id; the store RPC returns no rows.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: () => ({ limit: async () => ({ data: [{ id: 'c1' }], error: null }) }) }) }),
    rpc: async () => ({ data: sessionRows, error: null }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (name: string) => {
      state.homesCalls += 1
      state.homesRpcNames.push(name)
      return { data: bothHomes, error: null }
    },
  }),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', async () => {
  class FetchAllRowsError extends Error { code = 'x' }
  return {
    FetchAllRowsError,
    fetchAllRows: async (fn: () => Promise<{ data: unknown[] }>) => (await fn()).data,
  }
})

import { loadTerritoryData } from '../load'
import type { AdminAccess } from '@/lib/admin-rbac/access'

function access(over: Partial<AdminAccess> = {}): AdminAccess {
  return {
    isActive: true, userId: 'u1',
    roles: ['admin'],
    isSuperAdmin: false,
    isDepartmentManager: false,
    isAdmin: true,
    classifications: ['operations'],
    managerClassifications: [],
    restrictions: new Set(),
    ...over,
  }
}

beforeEach(() => {
  state.access = null
  state.homesCalls = 0
  state.homesRpcNames = []
  state.ownRow = true
})

describe('loadTerritoryData home gate for admin viewers', () => {
  it('reads homes for a classified admin who may view human-resources', async () => {
    state.access = access()
    const d = await loadTerritoryData({ userId: 'u1', isAdminViewer: true })
    expect(state.homesRpcNames).toEqual(['sa_territory_homes'])
    expect(d.viewer.canSeeHomes).toBe(true)
    expect(JSON.stringify(d)).toContain('99.9999')
  })

  it('#1796: an admin restricted from human-resources reads homes only as their own (SA projection)', async () => {
    state.access = access({ restrictions: new Set(['operations:human-resources:all']) })
    const d = await loadTerritoryData({ userId: 'u1', isAdminViewer: true })
    expect(state.homesCalls).toBe(1)
    expect(state.homesRpcNames).toEqual(['sa_territory_own_home'])
    expect(d.viewer.canSeeHomes).toBe(true)
    // deny: even if the homes read returned another SA's home, it must not reach the page data (the privacy boundary, through the loader).
    expect(d.sas.find((x) => x.employeeId === 'emp1')?.home).toEqual({ lat: 11.1111, lng: 122.1111, approximate: false })
    expect(d.sas.find((x) => x.employeeId === 'emp2')?.home).toBeNull()
    expect(JSON.stringify(d)).not.toContain('99.9999')
    expect(JSON.stringify(d)).not.toContain('133.9999')
  })

  it('#1796: an admin restricted from human-resources with no employee row reads no homes', async () => {
    state.access = access({ restrictions: new Set(['operations:human-resources:all']) })
    state.ownRow = false
    const d = await loadTerritoryData({ userId: 'u1', isAdminViewer: true })
    expect(state.homesCalls).toBe(0)
    expect(d.viewer.canSeeHomes).toBe(false)
  })

  it('reads homes only as own when the access snapshot is not admin (deactivated while the session is warm)', async () => {
    state.access = access({ roles: [], isAdmin: false, classifications: [] })
    const d = await loadTerritoryData({ userId: 'u1', isAdminViewer: true })
    expect(state.homesCalls).toBe(1) // the RPC itself returns nothing for a non-active actor; shaping cuts to own
    expect(d.viewer.canSeeHomes).toBe(true)
  })

  it('reads homes only as own for a null access snapshot', async () => {
    const d = await loadTerritoryData({ userId: 'u1', isAdminViewer: true })
    expect(state.homesCalls).toBe(1) // the RPC itself returns nothing for a non-active actor; shaping cuts to own
    expect(d.viewer.canSeeHomes).toBe(true)
  })
})
