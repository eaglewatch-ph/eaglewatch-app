import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ rpc: vi.fn(), range: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const duties = { in: () => duties, order: () => duties, range: m.range }
    return { rpc: m.rpc, from: () => ({ select: () => duties }) }
  },
}))

import { loadReasonsToFile } from '../reasons-to-file'

const OK = { active: true, floor: '2026-01-01', paused: false }
const day = (id: number, guard: string, start: string, site = 'own') => ({ id: `d${id}`, guard_id: guard, streak_start: start, client_kind: 'mcdonalds', detachment_id: site })

/** Each of the three reads, good unless overridden. */
function serve(over: { status?: unknown; sites?: unknown; days?: unknown[] } = {}) {
  m.rpc.mockImplementation(async (fn: string) => (fn === 'seven_day_status'
    ? over.status ?? { data: [OK], error: null }
    : over.sites ?? { data: ['own'], error: null }))
  m.range.mockResolvedValue({ data: over.days ?? [day(1, 'g1', '2026-03-01')], error: null, status: 200 })
}

beforeEach(() => vi.clearAllMocks())

describe('loadReasonsToFile', () => {
  // A coverage window lets an SA read a day they may not file for: counted, the home page asks for a reason the database would refuse.
  it('counts only days at the sites the viewer may file for', async () => {
    serve({ days: [day(1, 'g1', '2026-03-01'), day(2, 'g2', '2026-03-01', 'covered')] })
    expect(await loadReasonsToFile(null)).toEqual({ ok: true, data: [{ client: 'mcdonalds', cases: 1, days: 1 }] })
  })

  // Counted by guard or by day, the home count would not match the page's "To do".
  it('counts one case per guard and streak', async () => {
    serve({ days: [...[1, 2, 3, 4, 5].map((i) => day(i, 'g1', '2026-03-01')), day(6, 'g1', '2026-03-20')] })
    expect(await loadReasonsToFile(null)).toEqual({ ok: true, data: [{ client: 'mcdonalds', cases: 2, days: 6 }] })
  })

  // Read as zero, the home page says nothing is waiting while reasons are.
  it.each([
    ['the sites', { sites: { data: null, error: { code: 'XX000' } } }],
    ['the switch', { status: { data: null, error: { code: 'XX000' } } }],
  ])('is an error, not an empty count, when %s cannot be read', async (_n, over) => {
    serve(over)
    expect(await loadReasonsToFile(null)).toEqual({ error: expect.any(String) })
  })
})
