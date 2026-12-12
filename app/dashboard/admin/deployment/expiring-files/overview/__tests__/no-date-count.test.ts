import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  access: vi.fn(async (): Promise<{ isAdmin: boolean; sections: string[] } | null> => null),
  admin: vi.fn(() => ({ tag: 'admin-client' })),
  count: vi.fn(async (..._a: unknown[]): Promise<number | null> => 0),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: h.admin }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: h.access,
  canViewSection: (a: { sections: string[] }, k: string) => a.sections.includes(k),
}))
vi.mock('@/lib/doc201/licence-list', async () => {
  const actual = await vi.importActual<typeof import('@/lib/doc201/licence-list')>('@/lib/doc201/licence-list')
  return { ...actual, loadNoDateCount: h.count }
})

import { loadOverviewNoDateCount } from '../no-date-count'

beforeEach(() => { h.access.mockReset(); h.admin.mockClear(); h.count.mockReset(); h.count.mockResolvedValue(36) })

describe('loadOverviewNoDateCount (the Overview "no licence date" figure)', () => {
  it.each([
    ['no access at all', null],
    ['a non-admin with the Deployment section', { isAdmin: false, sections: ['deployment'] }],
    ['an admin without the Deployment section', { isAdmin: true, sections: ['payroll'] }],
  ])('%s: null, no admin client created, no count read', async (_n, access) => {
    h.access.mockResolvedValue(access)
    expect(await loadOverviewNoDateCount('2026-11-16')).toBeNull()
    expect(h.admin).not.toHaveBeenCalled()
    expect(h.count).not.toHaveBeenCalled()
  })

  it('an admin with the Deployment section reads the count for ALL guards under the link\'s own filter (no-date, pending suppressed)', async () => {
    h.access.mockResolvedValue({ isAdmin: true, sections: ['deployment'] })
    expect(await loadOverviewNoDateCount('2026-11-16')).toBe(36)
    expect(h.admin).toHaveBeenCalledTimes(1)
    const [client, today, params, scope] = h.count.mock.calls[0] as [unknown, string, { noDate: boolean; includePending: boolean }, unknown]
    expect(client).toEqual({ tag: 'admin-client' })
    expect(today).toBe('2026-11-16')
    expect(params.noDate).toBe(true)
    expect(params.includePending).toBe(false)
    expect(scope).toEqual({ all: true })
  })

  it('a failed read (null) or a throw is null, never 0, and never fails the caller', async () => {
    h.access.mockResolvedValue({ isAdmin: true, sections: ['deployment'] })
    h.count.mockResolvedValue(null)
    expect(await loadOverviewNoDateCount('2026-11-16')).toBeNull()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.count.mockRejectedValue(new Error('down'))
    expect(await loadOverviewNoDateCount('2026-11-16')).toBeNull()
    err.mockRestore()
  })
})
