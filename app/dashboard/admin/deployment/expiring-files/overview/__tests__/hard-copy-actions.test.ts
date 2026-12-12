import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  access: null as unknown,
  allowed: true,
  list: vi.fn(async (..._a: unknown[]) => [] as unknown[] | null),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => h.access,
  canViewSection: (a: { sections: string[] }, k: string) => a.sections.includes(k),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: h.allowed }),
  rateLimitError: () => ({ message: 'Too many requests' }),
}))
vi.mock('../hard-copy-queries', () => ({ loadHardCopyList: h.list, canSeePromiseDelivery: (a: { isAdmin: boolean }) => a.isAdmin }))

import { loadHardCopyListAction } from '../hard-copy-actions'

beforeEach(() => { h.access = { userId: 'u1', isAdmin: true, sections: ['deployment'] }; h.allowed = true; h.list.mockReset(); h.list.mockResolvedValue([]) })

describe('loadHardCopyListAction', () => {
  it('rejects unknown views before touching anything', async () => {
    expect(await loadHardCopyListAction('detachments')).toEqual({ error: 'Unknown view.' })
    expect(h.list).not.toHaveBeenCalled()
  })
  it('refuses a viewer without Deployment access, and a rate-limited one', async () => {
    h.access = { userId: 'u1', isAdmin: true, sections: ['payroll'] }
    expect(await loadHardCopyListAction('overdue')).toEqual({ error: 'You do not have access to Deployment records.' })
    h.access = null
    expect(await loadHardCopyListAction('overdue')).toEqual({ error: 'You do not have access to Deployment records.' })
    h.access = { userId: 'u1', isAdmin: true, sections: ['deployment'] }; h.allowed = false
    expect(await loadHardCopyListAction('overdue')).toEqual({ error: 'Too many requests' })
    expect(h.list).not.toHaveBeenCalled()
  })
  it('returns the rows with the server-decided delivery visibility; a failed read is an error, not an empty list', async () => {
    const r = await loadHardCopyListAction('supervisors')
    expect(r).toEqual({ ok: true, rows: [], showDelivery: true })
    expect(h.list).toHaveBeenCalledWith('supervisors', expect.any(String), true)
    h.list.mockResolvedValue(null)
    expect(await loadHardCopyListAction('overdue')).toEqual({ error: 'Could not load this list. Please try again.' })
  })
})
