// Catches: the service-role rollout read running for an admin who is restricted from the Manhour section.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { createAdminClient, getAdminAccess, canViewSection } = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  getAdminAccess: vi.fn(),
  canViewSection: vi.fn(),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient, hasAdminClient: () => true }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess, canViewSection }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-01-15T04:00:00Z') }))

import { DarRolloutSection } from '../DarRolloutSection'

describe('DarRolloutSection access', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getAdminAccess.mockResolvedValue({ userId: 'u1' })
    createAdminClient.mockImplementation(() => { throw new Error('stop at the read') })
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('reads nothing without the Manhour section', async () => {
    canViewSection.mockReturnValue(false)
    expect(await DarRolloutSection({ today: '2026-01-15' })).toBeNull()
    expect(createAdminClient).not.toHaveBeenCalled()
  })

  it('reads with the Manhour section', async () => {
    canViewSection.mockReturnValue(true)
    await DarRolloutSection({ today: '2026-01-15' })
    expect(canViewSection).toHaveBeenCalledWith({ userId: 'u1' }, 'manhour')
    expect(createAdminClient).toHaveBeenCalledTimes(1)
  })
})
