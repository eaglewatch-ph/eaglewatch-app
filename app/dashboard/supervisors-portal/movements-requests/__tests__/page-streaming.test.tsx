// The shell must flush the header and Suspense fallbacks without awaiting getAdminAccess: the toolbar's
// canFileMovements resolves in a Suspense-wrapped server component instead.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement, ReactNode } from 'react'
import type { AdminAccess } from '@/lib/admin-rbac/access'

const getAdminAccess = vi.fn()
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/access')>()), getAdminAccess: () => getAdminAccess() }))
vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdminPage: async () => ({
    isAdmin: true, isSupervisor: false, userId: 'u1', detachmentIds: [], detachments: [{ id: 'd1', name: 'Det 1' }],
  }),
}))
vi.mock('@/lib/supervisors-portal/scope', () => ({
  resolveRosterScope: () => ({ ok: true, scopeIds: ['d1'], combinedMode: false, effectiveIsAdmin: true, supervisorName: null }),
}))
vi.mock('@/components/supervisors-portal/EmptyState', () => ({ default: () => null }))
vi.mock('../HeaderBand', () => ({ default: () => null, HeaderBandSkeleton: () => null }))
vi.mock('../MovementsSection', () => ({ default: () => null }))
vi.mock('../RequestsSection', () => ({ default: () => null }))
vi.mock('../Toolbar', () => ({ default: function Toolbar() { return null } }))

import Page from '../page'
import Toolbar from '../Toolbar'

const access = (restrictions: string[] = []) => ({
  isActive: true, userId: 'u1', roles: ['admin'], isAdmin: true, isSuperAdmin: false, isDepartmentManager: false,
  classifications: ['operations'], managerClassifications: [], restrictions: new Set(restrictions),
}) as AdminAccess

// Find the first element in a React tree whose props satisfy `match`.
function find(node: ReactNode, match: (el: ReactElement) => boolean): ReactElement | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const n of node) { const r = find(n, match); if (r) return r } return null }
  const el = node as ReactElement<{ children?: ReactNode }>
  if (match(el)) return el
  return find(el.props?.children, match)
}

const render = () => Page({ searchParams: Promise.resolve({}) })
const gated = (tree: ReactNode) => find(tree, (el) => 'realViewerIsAdmin' in ((el.props ?? {}) as object))!

beforeEach(() => { getAdminAccess.mockReset() })

describe('Movements & Requests page shell', () => {
  it('resolves without waiting for getAdminAccess', async () => {
    getAdminAccess.mockReturnValue(new Promise(() => {})) // never settles
    const tree = await render()
    expect(tree).toBeTruthy()
    expect(gated(tree)).toBeTruthy()
  })

  it('the gated toolbar hides movements for an admin without Deployment edit', async () => {
    getAdminAccess.mockResolvedValue(access(['operations:deployment:write']))
    const el = gated(await render())
    const out = await (el.type as (p: unknown) => Promise<ReactElement>)(el.props)
    expect(out.type).toBe(Toolbar)
    expect(out.props).toMatchObject({ canFileMovements: false, viewerIsAdmin: true })
  })

  it('the gated toolbar offers movements to an editor', async () => {
    getAdminAccess.mockResolvedValue(access())
    const el = gated(await render())
    const out = await (el.type as (p: unknown) => Promise<ReactElement>)(el.props)
    expect(out.props).toMatchObject({ canFileMovements: true })
  })
})
