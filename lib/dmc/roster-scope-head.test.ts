import { describe, expect, it, vi } from 'vitest'
vi.mock('@/lib/dtr-scope', () => ({
  getSaActionableDetachmentIds: vi.fn(async () => ['d-peer']),
}))
import { rosterScope } from '@/lib/dmc/roster-scope'

// Task 4: the roster rule reads the actionable scope (own + head clients) for an SA.
describe('rosterScope: SA with head scope', () => {
  it("an SA's roster scope contains the actionable (head) detachments", async () => {
    const sb = { from: () => { const c: Record<string, unknown> = {}; for (const m of ['select', 'eq', 'or', 'in']) c[m] = () => c; c.maybeSingle = async () => ({ data: null }); c.then = (r: (v: unknown) => unknown) => Promise.resolve({ data: [] }).then(r); return c } }
    const got = await rosterScope(sb as never, 'u1', ['guard', 'supervisor', 'sa'])
    expect(got).toBeInstanceOf(Set)
    expect((got as Set<string>).has('d-peer')).toBe(true)
  })
  it('an SA who is not a supervisor also gets it', async () => {
    const sb = { from: () => { const c: Record<string, unknown> = {}; for (const m of ['select', 'eq', 'or', 'in']) c[m] = () => c; c.maybeSingle = async () => ({ data: null }); c.then = (r: (v: unknown) => unknown) => Promise.resolve({ data: [] }).then(r); return c } }
    const got = await rosterScope(sb as never, 'u1', ['sa'])
    expect((got as Set<string>).has('d-peer')).toBe(true)
  })
})
