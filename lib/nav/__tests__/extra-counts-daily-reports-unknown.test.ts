import { beforeEach, describe, expect, it, vi } from 'vitest'

// countPendingDailyReports: a lost read is null (UNKNOWN), never 0.
let result: () => Promise<{ count?: number | null; error: unknown; status?: number }> = async () => ({ count: 5, error: null, status: 200 })

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => ({ select: () => ({ or: () => result() }) }) }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(), hasAdminClient: () => false }))
vi.mock('@/lib/accessibility/resolve', () => ({ fetchMultiAccountLinks: async () => new Map() }))
vi.mock('@/lib/post-proposals/read', () => ({ countSubmittedProposals: vi.fn() }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-11' }))

import { countPendingDailyReports } from '../extra-counts'

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('countPendingDailyReports', () => {
  it('returns the count when the read succeeds (including a real 0)', async () => {
    result = async () => ({ count: 5, error: null, status: 200 })
    expect(await countPendingDailyReports()).toBe(5)
    result = async () => ({ count: 0, error: null, status: 200 })
    expect(await countPendingDailyReports()).toBe(0)
  })
  it('returns null when the query resolves with an error', async () => {
    result = async () => ({ count: null, error: { code: '42501' }, status: 403 })
    expect(await countPendingDailyReports()).toBeNull()
  })
  it('returns null when the query throws', async () => {
    result = async () => { throw new Error('boom') }
    expect(await countPendingDailyReports()).toBeNull()
  })
})
