import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('server-only', () => ({}))
const getMyActiveRoles = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth', () => ({ getMyActiveRoles }))
vi.mock('next/navigation', () => ({ redirect: vi.fn((to: string) => { throw new Error(`REDIRECT:${to}`) }) }))

import { isSupervisorOnly, redirectSupervisorOnly } from './supervisor-only-redirect'

beforeEach(() => getMyActiveRoles.mockReset())

describe('supervisor-only accounts on the SA UIR pages', () => {
  it('isSupervisorOnly: supervisor alone, not with sa or an admin-tier role', () => {
    expect(isSupervisorOnly(['supervisor'])).toBe(true)
    expect(isSupervisorOnly(['supervisor', 'sa'])).toBe(false)
    expect(isSupervisorOnly(['supervisor', 'admin'])).toBe(false)
    expect(isSupervisorOnly(['sa'])).toBe(false)
    expect(isSupervisorOnly([])).toBe(false)
  })
  it('redirects a supervisor-only account to the supervisor portal instead of letting requireSaOrAdmin throw', async () => {
    getMyActiveRoles.mockResolvedValue(['supervisor'])
    await expect(redirectSupervisorOnly()).rejects.toThrow('REDIRECT:/dashboard/supervisors-portal')
  })
  it('leaves SA / admin / dual-role accounts alone', async () => {
    for (const roles of [['sa'], ['admin'], ['supervisor', 'sa']]) {
      getMyActiveRoles.mockResolvedValue(roles)
      await expect(redirectSupervisorOnly()).resolves.toBeUndefined()
    }
  })
})
