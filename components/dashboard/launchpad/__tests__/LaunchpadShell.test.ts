// LaunchpadShell is an async Server Component: call it directly and read the
// props it hands to <Launchpad>. getPinnedDetachments() now THROWS on a read
// failure; the shell must degrade to [] without failing the other reads.

import { describe, it, expect, vi } from 'vitest'

let pinned: () => Promise<unknown> = async () => []

vi.mock('../Launchpad', () => ({ default: () => null }))
vi.mock('@/lib/dashboard/actions/launchpad', () => ({
  getLaunchpadCounts: async () => ({ ok: true, data: { employees: 7 } }),
}))
vi.mock('@/lib/dashboard/actions/my-sites', () => ({
  getPinnedDetachments: () => pinned(),
}))
vi.mock('@/lib/admin-rbac/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: async () => ({ roles: ['admin'], isSuperAdmin: true, classifications: [] }),
}))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => null }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))

import LaunchpadShell from '../LaunchpadShell'

type ShellElement = { props: { pinnedSites: unknown; initialCounts: unknown; access: { viewableSections: string[] } } } | null

describe('LaunchpadShell section links', () => {
  it('lists reports-sa as viewable for an admin whose page would open (super admin here)', async () => {
    const el = (await LaunchpadShell()) as unknown as ShellElement
    expect(el?.props.access.viewableSections).toEqual(['reports-sa'])
  })
})

describe('LaunchpadShell pinned sites', () => {
  it('passes the pinned sites (with the extra fields) through', async () => {
    const sites = [{ id: 'a', name: 'Alpha', city: 'Makati', area: 'NCR', client_name: 'ACME' }]
    pinned = async () => sites
    const el = (await LaunchpadShell()) as unknown as ShellElement
    expect(el?.props.pinnedSites).toEqual(sites)
  })

  it('degrades to [] when getPinnedDetachments throws, keeping the other data', async () => {
    pinned = () => Promise.reject(new Error('Failed to read pinned sites.'))
    const el = (await LaunchpadShell()) as unknown as ShellElement
    expect(el?.props.pinnedSites).toEqual([])
    expect(el?.props.initialCounts).toEqual({ employees: 7 })
  })
})
