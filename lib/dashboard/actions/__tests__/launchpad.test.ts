// lib/dashboard/actions/__tests__/launchpad.test.ts
//
// Tests for the Launchpad count helpers (Section D of V3 Admin Dashboard
// Phase 2). The per-entity helpers themselves hit live Supabase, so we
// only unit-test `safeCount` here — the rest is exercised manually during
// the Section H smoke walk.

import { describe, it, expect, vi } from 'vitest'

// The Pending DMCs tile counts dmc_documents. Its SELECT policy follows the manhour-dmc VIEW right (#3175), so the session client returns nothing to an
// admin barred from that section; the count has to come from the service role. The stubs answer the dmc_documents count only through the admin client.
vi.mock('@/lib/dashboard/auth', () => ({ getAdminUserId: async () => 'admin-1' }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: (t: string) => countChain(t === 'dmc_documents' ? 7 : 0) }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => countChain(0) }),
}))
function countChain(count: number) {
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'is', 'in', 'not', 'gte', 'lte', 'lt', 'gt', 'neq', 'or']) q[m] = () => q
  q.then = (res: (v: unknown) => unknown) => Promise.resolve({ count, data: [], error: null }).then(res)
  return q
}

import { safeCount, getLaunchpadCounts } from '../launchpad'

describe('safeCount', () => {
  it('returns the count when the helper resolves', async () => {
    const result = await safeCount(async () => 42)
    expect(result).toBe(42)
  })

  it('returns null when the helper throws', async () => {
    const result = await safeCount(async () => {
      throw new Error('db down')
    })
    expect(result).toBeNull()
  })

  it('returns null when the helper returns NaN or non-number', async () => {
    const result = await safeCount(async () => NaN)
    expect(result).toBeNull()
  })

  it('returns null when the helper returns Infinity', async () => {
    const result = await safeCount(async () => Infinity)
    expect(result).toBeNull()
  })

  it('returns 0 when the helper resolves to 0 (not null)', async () => {
    // Important: 0 is a valid count — it must NOT degrade to null,
    // otherwise tiles with "0 today" would silently drop the subtitle
    // and look identical to a query failure.
    const result = await safeCount(async () => 0)
    expect(result).toBe(0)
  })
})

describe('getLaunchpadCounts Pending DMCs tile', () => {
  it('counts dmc_documents with the service role, not the session client (an admin barred from manhour-dmc would read 0)', async () => {
    const result = await getLaunchpadCounts()
    expect(result).toHaveProperty('ok', true)
    if ('ok' in result && result.ok) expect(result.data.pendingDmcsThisPeriod).toBe(7)
  })
})

// Skipped to avoid live DB hits in unit-test runs. The per-entity helpers
// each call createClient() and issue real Supabase reads; running this
// outside a smoke walk would either error (no auth context) or quietly
// hit prod. Validated manually via the Section H smoke walk.
describe.skip('getLaunchpadCounts (live DB)', () => {
  it('returns ok=true and all number-or-null counts on happy path', async () => {
    const result = await getLaunchpadCounts()
    expect(result).toHaveProperty('ok', true)
    if ('ok' in result && result.ok) {
      // All 10 keys present (4 original + 4 added by OOS + 1 DMC + 1 post proposals).
      const keys: Array<keyof typeof result.data> = [
        'employees', 'detachments', 'saPayroll', 'allowanceReview',
        'dailyReportsToday', 'deviationPendingToday', 'darTotalToday', 'supervisorsActive',
        'pendingDmcsThisPeriod', 'pendingPostProposals',
      ]
      for (const k of keys) {
        const v = result.data[k]
        expect(v === null || typeof v === 'number').toBe(true)
      }
    }
  })
})
