import fs from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Shift-Time Changes moved into the IDOF hub: the old URLs redirect with every param, and the moved route needs exactly
// the permission the old page did (the 'clients' section view; hub-access steers other viewers away).
const NEW = '/dashboard/admin/clients/idof/shift-changes'
const redirect = vi.fn((href: string) => { throw new Error(`REDIRECT ${href}`) })
vi.mock('next/navigation', () => ({ redirect: (href: string) => redirect(href) }))
const requireSection = vi.fn(async (_k: string) => ({ isAdmin: true }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: (k: string) => requireSection(k) }))
const can = { clients: true, 'reports-admin': true }
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({}),
  canViewSection: (_a: unknown, key: 'clients' | 'reports-admin') => can[key],
}))

import LegacyPage from '../../detachments/shift-changes/page'
import { GET as legacyExport } from '../../detachments/shift-changes/export/route'
import { parseShiftFeedFilters } from '@/lib/shift-audit/shift-change-feed'
import ShiftChangesLayout from '../(hub)/shift-changes/layout'
import { visibleHubTabs } from '../hub-access'

beforeEach(() => { redirect.mockClear(); requireSection.mockClear(); can.clients = true; can['reports-admin'] = true })

describe('legacy /clients/detachments/shift-changes URLs', () => {
  it('the page redirects to the hub tab, keeping every query param (repeated keys too)', async () => {
    await expect(LegacyPage({ searchParams: Promise.resolve({ review: 'all', client: ['a', 'b'], from: '2026-10-01' }) })).rejects.toThrow(/^REDIRECT /)
    const u = new URL(redirect.mock.calls[0][0], 'http://x')
    expect(u.pathname).toBe(NEW)
    expect(u.searchParams.get('review')).toBe('all')
    expect(u.searchParams.getAll('client')).toEqual(['a', 'b'])
    expect(u.searchParams.get('from')).toBe('2026-10-01')
  })
  it('an old filtered URL lands on the SAME filtered view (page and CSV parse to identical filters)', async () => {
    const old = { review: 'all', by: 'any', q: 'Alpha', from: '2026-10-01', to: '2026-10-31', client: 'c1', page: '2' }
    await expect(LegacyPage({ searchParams: Promise.resolve(old) })).rejects.toThrow(/^REDIRECT /)
    const u = new URL(redirect.mock.calls[0][0], 'http://x')
    expect(parseShiftFeedFilters(Object.fromEntries(u.searchParams), '2026-11-10')).toEqual(parseShiftFeedFilters(old, '2026-11-10'))
    redirect.mockClear()
    const req = { nextUrl: new URL(`http://x/old/export?${new URLSearchParams(old)}`) } as never
    await expect(legacyExport(req)).rejects.toThrow(/^REDIRECT /)
    const e = new URL(redirect.mock.calls[0][0], 'http://x')
    expect(parseShiftFeedFilters(Object.fromEntries(e.searchParams), '2026-11-10')).toEqual(parseShiftFeedFilters(old, '2026-11-10'))
  })

  it('a bare old URL redirects to the bare tab', async () => {
    await expect(LegacyPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(`REDIRECT ${NEW}`)
  })
  it('the old CSV link redirects to the new export with its params, after the clients gate', async () => {
    const req = { nextUrl: new URL('http://x/dashboard/admin/clients/detachments/shift-changes/export?review=needs&by=any') } as never
    await expect(legacyExport(req)).rejects.toThrow(/^REDIRECT /)
    expect(requireSection).toHaveBeenCalledWith('clients')
    const u = new URL(redirect.mock.calls[0][0], 'http://x')
    expect(u.pathname).toBe(`${NEW}/export`)
    expect(u.searchParams.get('review')).toBe('needs')
    expect(u.searchParams.get('by')).toBe('any')
  })
  it('a viewer the old gate rejects gets no redirect from the old CSV link', async () => {
    requireSection.mockRejectedValueOnce(new Error('FORBIDDEN'))
    const req = { nextUrl: new URL('http://x/e?review=needs') } as never
    await expect(legacyExport(req)).rejects.toThrow('FORBIDDEN')
    expect(redirect).not.toHaveBeenCalled()
  })
})

describe('route precedence under /clients/detachments', () => {
  it('the static shift-changes segment exists next to [id], so Next never renders the detachment page with id "shift-changes"', () => {
    const base = 'app/dashboard/admin/clients/detachments'
    expect(fs.existsSync(`${base}/shift-changes/page.tsx`)).toBe(true)
    expect(fs.existsSync(`${base}/[id]`)).toBe(true)
    // the redirect page is the only thing under the old path (no stray dynamic or old-page code left behind)
    expect(fs.readdirSync(`${base}/shift-changes`).sort()).toEqual(['export', 'page.tsx'])
  })
})

describe('Shift-Time Changes access (same permission as the old page)', () => {
  it('a clients viewer sees the tab and the layout lets them through on the clients gate', async () => {
    expect((await visibleHubTabs()).map((t) => t.id)).toContain('shift-changes')
    await ShiftChangesLayout({ children: null })
    expect(requireSection).toHaveBeenCalledWith('clients')
    expect(redirect).not.toHaveBeenCalled()
  })
  it('a viewer WITHOUT clients cannot see the tab; the layout steers them away and never reaches the page', async () => {
    can.clients = false
    expect((await visibleHubTabs()).map((t) => t.id)).not.toContain('shift-changes')
    await expect(ShiftChangesLayout({ children: null })).rejects.toThrow('REDIRECT /dashboard/admin/clients/idof/augmentation')
  })
  it('a viewer with no hub access at all falls through to the clients gate (which rejects them, as the old page did)', async () => {
    can.clients = false; can['reports-admin'] = false
    requireSection.mockRejectedValueOnce(new Error('FORBIDDEN'))
    await expect(ShiftChangesLayout({ children: null })).rejects.toThrow('FORBIDDEN')
  })
})
