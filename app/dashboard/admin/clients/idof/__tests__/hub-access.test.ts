import { beforeEach, describe, expect, it, vi } from 'vitest'

const can = { clients: true, 'reports-admin': true }
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({}),
  canViewSection: (_access: unknown, key: 'clients' | 'reports-admin') => can[key],
}))
const redirect = vi.fn((href: string) => { throw new Error(`REDIRECT ${href}`) })
vi.mock('next/navigation', () => ({ redirect: (href: string) => redirect(href) }))

import { redirectToVisibleTabIfDenied, visibleHubTabs } from '../hub-access'

beforeEach(() => { redirect.mockClear(); can.clients = true; can['reports-admin'] = true })

describe('IDOF hub tab access', () => {
  it('reports-admin only: a clients tab (e.g. the bare hub URL) sends them to Augmentation, not /dashboard', async () => {
    can.clients = false
    await expect(redirectToVisibleTabIfDenied('clients')).rejects.toThrow('REDIRECT /dashboard/admin/clients/idof/augmentation')
    await expect(redirectToVisibleTabIfDenied('reports-admin')).resolves.toBeUndefined()
  })
  it('clients only: the Augmentation tab sends them to History', async () => {
    can['reports-admin'] = false
    await expect(redirectToVisibleTabIfDenied('reports-admin')).rejects.toThrow('REDIRECT /dashboard/admin/clients/idof')
    await expect(redirectToVisibleTabIfDenied('clients')).resolves.toBeUndefined()
  })
  it('both allowed: never redirects', async () => {
    await expect(redirectToVisibleTabIfDenied('clients')).resolves.toBeUndefined()
    await expect(redirectToVisibleTabIfDenied('reports-admin')).resolves.toBeUndefined()
    expect((await visibleHubTabs()).length).toBe(8)
  })
  it('both denied: leaves the decision to the layout gate (no tab to steer to)', async () => {
    can.clients = false; can['reports-admin'] = false
    await expect(redirectToVisibleTabIfDenied('clients')).resolves.toBeUndefined()
    expect(redirect).not.toHaveBeenCalled()
  })
})
