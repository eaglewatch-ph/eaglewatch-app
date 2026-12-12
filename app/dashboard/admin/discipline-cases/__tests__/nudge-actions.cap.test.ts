import { describe, it, expect, vi, beforeEach } from 'vitest'

const nudgeCaseCore = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { full_name: 'Admin' } }) }) }) }),
  }),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  requireDisciplineEditor: async () => ({ ok: true, access: { userId: 'u1' } }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'limited' }),
}))
vi.mock('@/lib/notifications/registry', () => ({
  getNotificationMeta: async () => ({ enabled: true, channels: [] }),
}))
vi.mock('@/lib/notifications/templates', () => ({
  buildDisciplineNudgeEmail: vi.fn(),
  buildDisciplineNudgeDigestEmail: vi.fn(),
}))
vi.mock('@/lib/discipline/nudge-core', () => ({
  nudgeCaseCore: (...a: unknown[]) => nudgeCaseCore(...a),
  emailDisciplineRecipients: vi.fn(),
  resolveDisciplineRecipients: async () => ['r1'],
  NUDGE_KIND: 'discipline_nudge',
  APP_URL: 'https://example.test',
}))

import { nudgeDisciplineCases } from '../nudge-actions'
import { NUDGE_BULK_CAP, NUDGE_OVER_CAP_REASON } from '../lib/nudge-cap'

beforeEach(() => {
  nudgeCaseCore.mockReset()
  nudgeCaseCore.mockImplementation(async (_sb: unknown, a: { iasId: string }) => ({
    ok: true, facts: { iasId: a.iasId, guardName: 'G', blotter: null },
  }))
})

describe('nudgeDisciplineCases cap', () => {
  it('reports every id past the cap as skipped, never silently drops it', async () => {
    const iasIds = Array.from({ length: NUDGE_BULK_CAP + 1 }, (_, i) => `ias-${i}`)
    const res = await nudgeDisciplineCases({ iasIds })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.nudged).toHaveLength(NUDGE_BULK_CAP)
    expect(nudgeCaseCore).toHaveBeenCalledTimes(NUDGE_BULK_CAP)
    expect(res.skipped).toEqual([{ iasId: `ias-${NUDGE_BULK_CAP}`, reason: NUDGE_OVER_CAP_REASON }])
  })

  it('at exactly the cap nothing is skipped', async () => {
    const iasIds = Array.from({ length: NUDGE_BULK_CAP }, (_, i) => `ias-${i}`)
    const res = await nudgeDisciplineCases({ iasIds })
    expect(res.ok && res.skipped).toEqual([])
  })

  it('duplicate ids do not count toward the cap', async () => {
    const iasIds = [...Array.from({ length: NUDGE_BULK_CAP }, (_, i) => `ias-${i}`), 'ias-0', 'ias-1']
    const res = await nudgeDisciplineCases({ iasIds })
    expect(res.ok && res.skipped).toEqual([])
  })
})
