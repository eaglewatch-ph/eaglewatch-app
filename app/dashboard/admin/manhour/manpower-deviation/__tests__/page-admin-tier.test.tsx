import type { ReactElement, ReactNode } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Admin tier: the Manpower Deviation page splits "supervisor-or-admin"
// (isAdmin) from "admin tier" (isAdminTier = isAdminRole). A department_manager-only / super_admin-only
// viewer (NO 'admin' role) must reach the admin-tier affordances on the Manhour Totals tab — drift
// panel, viewerIsAdmin, Recalculate — while a supervisor (loose isAdmin only) and an SA do not, and a
// role with neither is sent back to /dashboard.

let viewerRoles: string[] = []

vi.mock('@/lib/auth', () => ({ getAuthUser: vi.fn(async () => ({ id: 'u-viewer' })) }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
  notFound: () => { throw new Error('notFound') },
}))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-10-06T00:00:00Z'),
  getRequestTodayPHT: () => '2026-10-06',
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => {
      const result = { data: table === 'profiles' ? { status: 'active', roles: viewerRoles } : [], error: null }
      const chain: any = new Proxy({}, {
        get: (_, prop) => (prop === 'then' ? (res: (v: unknown) => unknown) => res(result) : () => chain),
      })
      return chain
    },
  })),
}))
// The REAL canEditSection runs against a realistic snapshot: super_admin / department_manager bypass classification.
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<object>()),
  getAdminAccess: vi.fn(async () => ({
    userId: 'u-viewer',
    roles: viewerRoles,
    isSuperAdmin: viewerRoles.includes('super_admin'),
    isDepartmentManager: viewerRoles.includes('department_manager'),
    isAdmin: viewerRoles.some((r) => ['admin', 'super_admin', 'department_manager'].includes(r)),
    classifications: [],
    managerClassifications: [],
    restrictions: new Set<string>(),
  })),
}))
const loadDriftingStores = vi.fn(async () => [{ id: 'd-1' }])
vi.mock('@/lib/dashboard/anomalies/rules/idof-hours-drift', () => ({
  loadDriftingStores: (...a: unknown[]) => (loadDriftingStores as any)(...a),
}))
vi.mock('@/app/dashboard/reports/securityassistant/_shared/manhour-deviation-loader', () => ({
  loadManhourDeviationData: vi.fn(async () => ({
    blocks: [], periods: [], periodStart: '2026-10-01', periodEnd: '2026-10-31', allDetachments: [], saBucketsError: null,
  })),
}))
vi.mock('@/components/reports/ManhoursDeviationView', () => ({ default: function ManhoursDeviationView() { return null } }))
vi.mock('@/app/dashboard/admin/manhour/manpower-deviation/FilterBar', () => ({ default: function FilterBar() { return null } }))
vi.mock('@/app/dashboard/admin/manhour/manpower-deviation/StreamTabs', () => ({ default: function StreamTabs() { return null } }))

import Page from '../page'

function findByName(node: ReactNode, name: string): ReactElement | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const n of node) { const f = findByName(n, name); if (f) return f }
    return null
  }
  const el = node as ReactElement<{ children?: ReactNode }>
  if (typeof el.type === 'function' && (el.type as { name?: string }).name === name) return el
  return findByName(el.props?.children, name)
}

async function manhourTab(roles: string[]) {
  viewerRoles = roles
  const tree = (await Page({ searchParams: Promise.resolve({ type: 'manhours' }) })) as ReactElement
  const view = findByName(tree, 'ManhoursDeviationView')
  const bar = findByName(tree, 'FilterBar')
  expect(view, 'view rendered').not.toBeNull()
  expect(bar, 'filter bar rendered').not.toBeNull()
  return {
    view: view!.props as { isAdmin: boolean; viewerIsAdmin: boolean; showDrift: boolean; driftingStores: unknown[] },
    bar: bar!.props as { canRecalc: boolean },
  }
}

beforeEach(() => {
  viewerRoles = []
  loadDriftingStores.mockClear()
})

describe('Manpower Deviation page (Manhour Totals tab) — admin tier is decided by isAdminRole', () => {
  it.each([['department_manager'], ['super_admin']])('%s-only (no admin role) gets the admin-tier affordances', async (role) => {
    const { view, bar } = await manhourTab([role])
    expect(view.isAdmin).toBe(true)
    expect(view.viewerIsAdmin).toBe(true)
    expect(view.showDrift).toBe(true)
    expect(view.driftingStores).toHaveLength(1)
    expect(bar.canRecalc).toBe(true)
    expect(loadDriftingStores).toHaveBeenCalled()
  })

  it('a supervisor is the loose isAdmin only — no drift panel, no admin-tier view, no Recalculate', async () => {
    const { view, bar } = await manhourTab(['supervisor'])
    expect(view.isAdmin).toBe(true)
    expect(view.viewerIsAdmin).toBe(false)
    expect(view.showDrift).toBe(false)
    expect(view.driftingStores).toHaveLength(0)
    expect(bar.canRecalc).toBe(false)
    expect(loadDriftingStores).not.toHaveBeenCalled()
  })

  it('an SA is neither', async () => {
    const { view, bar } = await manhourTab(['sa'])
    expect(view.isAdmin).toBe(false)
    expect(view.viewerIsAdmin).toBe(false)
    expect(bar.canRecalc).toBe(false)
  })

  it.each([['department_manager'], ['super_admin']])('%s-only (no admin role) is let in; a guard is sent to /dashboard', async (role) => {
    viewerRoles = [role]
    await expect(Page({ searchParams: Promise.resolve({ type: 'manhours' }) })).resolves.toBeTruthy()
    viewerRoles = ['guard']
    await expect(Page({ searchParams: Promise.resolve({ type: 'manhours' }) })).rejects.toThrow('redirect /dashboard')
  })
})
