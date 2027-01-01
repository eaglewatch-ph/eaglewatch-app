import { beforeEach, describe, expect, it, vi } from 'vitest'

// loadTerritoriesPage: the one gate both Territories pages share. Failure caught: one page's gate drifting from the other
// (proposal data or free SAs' home coordinates reaching a viewer who may not edit the SA reports section).

vi.mock('server-only', () => ({}))

const h = vi.hoisted(() => ({
  viewer: { isSa: false, isAdminViewer: true },
  access: null as unknown,
  resolveClient: vi.fn(async (_s: unknown, _key: string) => 'client-id'),
  loadProposalData: vi.fn(async () => ({ proposals: [{ id: 'p1' }], selected: null })),
  loadPickableSas: vi.fn(async () => [{ employeeId: 'sa1' }, { employeeId: 'sa2' }]),
  loadTerritoryData: vi.fn(async (..._a: unknown[]) => ({ stores: [], viewer: { isAdmin: true } })),
  loadStoreFacts: vi.fn(async (..._a: unknown[]) => 'facts'),
  loadRollup: vi.fn(async (_key: string) => ({ ok: false as const })),
}))
vi.mock('@/lib/sa-territories/store-facts', () => ({ loadStoreFacts: (...a: unknown[]) => h.loadStoreFacts(...a) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2027-01-02' }))
vi.mock('@/lib/sa-territories/rollup', () => ({ loadTerritoryRollup: (k: string) => h.loadRollup(k) }))

vi.mock('@/lib/admin-rbac/access', async () => {
  const actual = await vi.importActual<typeof import('@/lib/admin-rbac/access')>('@/lib/admin-rbac/access')
  return { ...actual, getAdminAccess: async () => h.access }
})
vi.mock('@/lib/auth', () => ({ requireSaOrAdminPage: async () => ({ userId: 'u1', isSa: h.viewer.isSa, isAdmin: h.viewer.isAdminViewer }) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect:${to}`) } }))
vi.mock('@/lib/sa-territories/load', () => ({
  resolveTerritoryClientId: (s: unknown, k: string) => h.resolveClient(s, k),
  loadTerritoryData: (...a: unknown[]) => h.loadTerritoryData(...a),
}))
vi.mock('@/lib/sa-territories/load-proposals', () => ({
  loadProposalData: () => h.loadProposalData(),
  loadPickableSas: () => h.loadPickableSas(),
}))

import { loadTerritoriesPage } from '../page-data'
import { TERRITORY_CLIENTS } from '../clients'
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
  vi.clearAllMocks()
  h.viewer = { isSa: false, isAdminViewer: true }
  h.access = access()
})

describe.each(Object.values(TERRITORY_CLIENTS))('loadTerritoriesPage for $key', (client) => {
  const params = Promise.resolve({})

  it('gives a non-admin viewer no proposal data and no home-targets read', async () => {
    h.viewer = { isSa: true, isAdminViewer: false }
    const res = await loadTerritoriesPage(client, params)
    expect(res.proposalEditor).toBeNull()
    expect(h.loadProposalData).not.toHaveBeenCalled()
    expect(h.loadPickableSas).not.toHaveBeenCalled()
    expect(h.loadTerritoryData.mock.calls[0][1]).toBeNull()
    expect(h.loadTerritoryData.mock.calls[0][2]).toBe(client.key)
  })

  it('gives an admin restricted from editing reports-sa no proposal data and no home-targets read', async () => {
    h.access = access({ restrictions: new Set(['operations:reports-sa:write']) })
    const res = await loadTerritoriesPage(client, params)
    expect(res.proposalEditor).toBeNull()
    expect(h.loadProposalData).not.toHaveBeenCalled()
    expect(h.loadTerritoryData.mock.calls[0][1]).toBeNull()
  })

  it('gives an admin with reports-sa edit the proposal data and the free SAs as home targets', async () => {
    const res = await loadTerritoriesPage(client, params)
    expect(h.resolveClient).toHaveBeenCalledWith(expect.anything(), client.key)
    expect(res.proposalEditor?.proposals).toEqual([{ id: 'p1' }])
    expect([...(h.loadTerritoryData.mock.calls[0][1] as Set<string>)]).toEqual(['sa1', 'sa2'])
    expect(h.loadTerritoryData.mock.calls[0][2]).toBe(client.key)
  })

  it('reads the store facts for the loaded stores and viewer, and hands them to the page', async () => {
    const res = await loadTerritoriesPage(client, params)
    expect(h.loadStoreFacts).toHaveBeenCalledWith(client, { isAdmin: true }, [], '2027-01-02')
    await expect(res.storeFacts).resolves.toBe('facts')
  })

  // The store list links to SA profiles and detachment pages only for someone who can open them.
  it('offers the profile and detachment links only by section, and never to a non-admin', async () => {
    h.access = access({ restrictions: new Set(['operations:clients:read']) })
    const admin = await loadTerritoriesPage(client, params)
    expect([admin.canViewEmployees, admin.canViewDetachments]).toEqual([true, false])
    expect(h.loadRollup).toHaveBeenCalledWith(client.key)

    h.viewer = { isSa: true, isAdminViewer: false }
    h.access = access()
    const sa = await loadTerritoriesPage(client, params)
    expect([sa.canViewEmployees, sa.canViewDetachments]).toEqual([false, false])
  })
})
