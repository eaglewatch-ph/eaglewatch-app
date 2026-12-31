// Catches: the service-role rollout read running for an admin who is restricted from the Manhour section.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

const { createAdminClient, getAdminAccess, canViewSection } = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  getAdminAccess: vi.fn(),
  canViewSection: vi.fn(),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient, hasAdminClient: () => true }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess, canViewSection }))
vi.mock('server-only', () => ({}))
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

describe('DarRolloutSection "Not started"', () => {
  // Catches: a site that files every day but has no deadline (so the last-filed RPC leaves it out) reading "Not started".
  it('does not call a filing site "Not started" when the RPC has no row for it', async () => {
    const tables: Record<string, object[]> = {
      // The earliest filing arrives embedded in the site's own row.
      detachments: [{ id: 's1', name: 'Site A', dar_enabled_at: null, dar_entries: [{ work_date: '2026-01-14' }] }],
      detachment_supervisors: [],
    }
    getAdminAccess.mockResolvedValue({ userId: 'u1' })
    canViewSection.mockReturnValue(true)
    createAdminClient.mockImplementation(() => ({
      rpc: async () => ({ data: [], error: null }),
      from: (table: string) => {
        const query: Record<string, unknown> = {
          then: (done: (reply: object) => unknown) => Promise.resolve({ data: tables[table], error: null }).then(done),
        }
        for (const m of ['select', 'eq', 'in', 'gte', 'order', 'limit', 'range']) query[m] = () => query
        return query
      },
    }))
    const html = renderToStaticMarkup(await DarRolloutSection({ today: '2026-01-15' }))
    expect(html).toContain('Site A')
    expect(html).not.toContain('>Not started<')
  })
})
