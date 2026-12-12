import { beforeEach, describe, expect, it, vi } from 'vitest'

// A limiter that cannot reach its store fails OPEN by default (a store outage must not lock every form). A caller guarding a
// privileged read (the slot_guard_pick phone path, #2448) opts into failing CLOSED, so a counter error cannot lift the cap.

const m = vi.hoisted(() => ({ rpc: vi.fn(), rows: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: (...a: unknown[]) => m.rpc(...a), from: () => ({ select: () => ({ eq: () => ({ in: () => m.rows() }) }) }) }) }))

import { checkRateLimit, peekRateLimit } from './check'

const base = { key: 'k', limit: 5, windowSeconds: 60 }

beforeEach(() => vi.clearAllMocks())

describe('checkRateLimit store failures', () => {
  it('fails open by default on an RPC error, an empty answer and a thrown call', async () => {
    m.rpc.mockResolvedValueOnce({ data: null, error: { message: 'down' } })
    await expect(checkRateLimit(base)).resolves.toMatchObject({ allowed: true })
    m.rpc.mockResolvedValueOnce({ data: [], error: null })
    await expect(checkRateLimit(base)).resolves.toMatchObject({ allowed: true })
    m.rpc.mockRejectedValueOnce(new Error('boom'))
    await expect(checkRateLimit(base)).resolves.toMatchObject({ allowed: true })
  })

  it('refuses on the same three failures when the caller asks for failClosed', async () => {
    m.rpc.mockResolvedValueOnce({ data: null, error: { message: 'down' } })
    await expect(checkRateLimit({ ...base, failClosed: true })).resolves.toMatchObject({ allowed: false, limit: 5 })
    m.rpc.mockResolvedValueOnce({ data: [], error: null })
    await expect(checkRateLimit({ ...base, failClosed: true })).resolves.toMatchObject({ allowed: false })
    m.rpc.mockRejectedValueOnce(new Error('boom'))
    await expect(checkRateLimit({ ...base, failClosed: true })).resolves.toMatchObject({ allowed: false })
  })

  it('a healthy answer is unaffected by failClosed', async () => {
    m.rpc.mockResolvedValueOnce({ data: [{ allowed: true, current_count: 1, retry_after_seconds: 0 }], error: null })
    await expect(checkRateLimit({ ...base, failClosed: true })).resolves.toEqual({ allowed: true, remaining: 4 })
  })
})

// The look-before-upload of a filing whose token is spent later inside the database (R2-B4): it must refuse exactly where consume_rate_limit would refuse the NEXT call,
// spend nothing, and never block on a store failure.
describe('peekRateLimit', () => {
  const now = new Date('2026-12-10T10:30:30Z')   // 30 s into a 60 s window (limit 5: weighted = this + 1 + last * 0.5)
  const cur = new Date('2026-12-10T10:30:00Z').toISOString()
  const prev = new Date('2026-12-10T10:29:00Z').toISOString()
  const rows = (c: number, p: number) => m.rows.mockResolvedValueOnce({ data: [{ window_start: cur, count: c }, { window_start: prev, count: p }], error: null })

  it('refuses when one more call would pass the limit (this window plus the weighted last window), allows up to it, and never calls the spending rpc', async () => {
    rows(5, 0)
    await expect(peekRateLimit({ ...base, now })).resolves.toMatchObject({ allowed: false, limit: 5 })
    rows(4, 0)
    await expect(peekRateLimit({ ...base, now })).resolves.toMatchObject({ allowed: true })
    rows(3, 2)   // 3 + 1 + 2 * 0.5 = 5: still allowed
    await expect(peekRateLimit({ ...base, now })).resolves.toMatchObject({ allowed: true })
    rows(3, 3)   // 3 + 1 + 1.5 = 5.5: refused
    await expect(peekRateLimit({ ...base, now })).resolves.toMatchObject({ allowed: false })
    expect(m.rpc).not.toHaveBeenCalled()
  })

  it('an empty bucket allows, and a store error or a thrown read allows (fails open)', async () => {
    m.rows.mockResolvedValueOnce({ data: [], error: null })
    await expect(peekRateLimit({ ...base, now })).resolves.toMatchObject({ allowed: true })
    m.rows.mockResolvedValueOnce({ data: null, error: { message: 'down' } })
    await expect(peekRateLimit({ ...base, now })).resolves.toMatchObject({ allowed: true })
    m.rows.mockRejectedValueOnce(new Error('boom'))
    await expect(peekRateLimit({ ...base, now })).resolves.toMatchObject({ allowed: true })
  })
})
