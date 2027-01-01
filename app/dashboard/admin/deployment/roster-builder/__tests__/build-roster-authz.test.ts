import { describe, it, expect, vi, beforeEach } from 'vitest'

// buildRoster runs loadCandidatePool, which reads employees with the service-role client. requireAdminSection admits a
// profile with admin_classifications but no admin role, so the action must additionally require the admin tier.
const h = vi.hoisted(() => ({
  requireAdminSection: vi.fn(),
  requireAdmin: vi.fn(),
  loadRosterTarget: vi.fn(),
  loadCandidatePool: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({
  requireUser: async () => ({ id: 'user-1' }),
  requireAdmin: h.requireAdmin,
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSection: h.requireAdminSection,
  requireAdminSectionEdit: vi.fn(),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'limited' }),
}))
vi.mock('@/lib/roster/data', () => ({
  loadRosterTarget: h.loadRosterTarget,
  loadCandidatePool: h.loadCandidatePool,
  listRosterDrafts: vi.fn(),
  getRosterDraft: vi.fn(),
}))

import { buildRoster } from '../actions'

beforeEach(() => {
  vi.clearAllMocks()
  h.requireAdminSection.mockResolvedValue({ isAdmin: true })
  h.requireAdmin.mockResolvedValue(undefined)
  h.loadRosterTarget.mockResolvedValue({ id: 'det-1' })
  h.loadCandidatePool.mockResolvedValue({ marker: 'plan' })
})

describe('buildRoster', () => {
  it('builds the plan for an admin with deployment view', async () => {
    expect(await buildRoster('det-1', 'surplus')).toEqual({ ok: true, data: { marker: 'plan' } })
    expect(h.loadCandidatePool).toHaveBeenCalledTimes(1)
  })

  it('refuses a non-admin who holds deployment via classifications: the service-role pool is never loaded', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin role required'))
    expect(await buildRoster('det-1', 'surplus')).toEqual({ error: 'Forbidden: admin role required' })
    expect(h.loadRosterTarget).not.toHaveBeenCalled()
    expect(h.loadCandidatePool).not.toHaveBeenCalled()
  })

  it('refuses a caller the section gate turns away', async () => {
    h.requireAdminSection.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/dashboard' }))
    await expect(buildRoster('det-1', 'surplus')).rejects.toThrow('NEXT_REDIRECT')
    expect(h.loadCandidatePool).not.toHaveBeenCalled()
  })

  // Catches: a lost read (the site, its coverage, the saved fit weights, the pool) putting the error's own text on the screen.
  it.each(['loadRosterTarget', 'loadCandidatePool'] as const)('answers a plain sentence when %s rejects, never the error text', async (load) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    h[load].mockRejectedValue(new Error('getFitWeights: secret detail'))
    expect(await buildRoster('det-1', 'surplus')).toEqual({ error: "Couldn't load the roster \u2014 reload and try again." })
    log.mockRestore()
  })
})
