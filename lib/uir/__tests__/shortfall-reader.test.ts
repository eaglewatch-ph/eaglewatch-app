import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ service: [] as unknown[], session: [] as unknown[], calls: [] as string[] }))
const stub = vi.hoisted(() => (via: 'service' | 'session') => ({
  rpc: () => {
    h.calls.push(via)
    const res = () => ({ data: h[via], error: null, status: 200 })
    const chain = {
      order: () => chain,
      range: () => Promise.resolve(res()),
      then: (ok: (v: unknown) => unknown) => Promise.resolve(res()).then(ok),
    }
    return chain
  },
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => stub('service') }))

import { readShortfallByGuard, readShortfallByDay } from '../shortfall-reader'

const sa = { isAdmin: false }
const guard = (guard_id: string, zero_days: number, one_days: number, home_detachment_id: string | null = null) => ({
  guard_id, zero_days, one_days, last_missed_date: '2026-11-10', last_store_id: null, last_detachment_id: null, home_detachment_id,
})
const day = (report_date: string, duty_guards: number, zero_guards: number, one_guards: number) => ({ report_date, duty_guards, zero_guards, one_guards })

beforeEach(() => { h.calls.length = 0; h.service = []; h.session = [] })

describe('shortfall reads: the session decides what is shown, the service role only corrects counts (#405)', () => {
  it('a guard or day the service read returns and the session read does not is not shown (coverage revoked in between)', async () => {
    h.service = [guard('g-own', 1, 0), guard('g-revoked', 2, 0)]
    h.session = [guard('g-own', 1, 0)]
    expect((await readShortfallByGuard(stub('session'), sa, {})).map((r) => r.guard_id)).toEqual(['g-own'])
    // The session read is the gate, so it must be the LATER of the two.
    expect(h.calls).toEqual(['service', 'session'])
    h.service = [day('2026-11-01', 1, 1, 0), day('2026-11-02', 1, 1, 0)]
    h.session = [day('2026-11-01', 1, 1, 0)]
    expect(await readShortfallByDay(stub('session'), sa, {})).toEqual([day('2026-11-01', 1, 1, 0)])
  })

  it('#405: a day the session reads one short and every site reads complete is complete, and its guard is not listed', async () => {
    h.session = [guard('g1', 0, 1)]
    expect(await readShortfallByGuard(stub('session'), sa, {})).toEqual([])
    h.session = [day('2026-11-02', 1, 0, 1)]
    h.service = [day('2026-11-02', 1, 0, 0)]
    expect(await readShortfallByDay(stub('session'), sa, {})).toEqual([day('2026-11-02', 1, 0, 0)])
  })

  it('a corrected guard row keeps the home detachment the session saw (the Deviations link gate reads it)', async () => {
    h.service = [guard('g1', 0, 1, 'det-any-site')]
    h.session = [guard('g1', 0, 3, 'det-session')]
    expect(await readShortfallByGuard(stub('session'), sa, {})).toEqual([guard('g1', 0, 1, 'det-session')])
  })

  it('a service count over the session count, or a different number on duty, means the scope moved: the session row stands', async () => {
    h.service = [guard('g1', 3, 0)]
    h.session = [guard('g1', 1, 0)]
    expect(await readShortfallByGuard(stub('session'), sa, {})).toEqual([guard('g1', 1, 0)])
    h.service = [day('2026-11-01', 1, 1, 1), day('2026-11-02', 3, 0, 0)]
    h.session = [day('2026-11-01', 1, 0, 1), day('2026-11-02', 2, 1, 0)]
    expect(await readShortfallByDay(stub('session'), sa, {})).toEqual(h.session)
  })
})
