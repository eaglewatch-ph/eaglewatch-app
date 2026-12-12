import { describe, it, expect, vi, beforeEach } from 'vitest'

// carryOverFromYesterday: invariant #8 period lock, fail-closed. Everything the action imports is mocked;
// the lock is the only thing under test, and a refusal must come BEFORE any dar_entries read.
const h = vi.hoisted(() => ({
  lock: 'open' as string,
  from: vi.fn(),
  periodLockState: vi.fn(),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: h.from }) }))
vi.mock('@/lib/auth', () => ({ getAdminContext: async () => ({}) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/dtr-scope', async (orig) => ({
  periodLockMessage: (await orig<typeof import('@/lib/dtr-scope')>()).periodLockMessage,
  periodLockState: h.periodLockState,
}))

import { carryOverFromYesterday } from '../carry-over-action'

beforeEach(() => {
  vi.clearAllMocks()
  h.periodLockState.mockImplementation(async () => h.lock)
  h.from.mockImplementation(() => { throw new Error('reached the dar_entries read') })
})

describe('carryOverFromYesterday — period lock', () => {
  it('closed → the closed wording, nothing read or written', async () => {
    h.lock = 'closed'
    expect(await carryOverFromYesterday('d1', '2026-10-06')).toEqual({ error: 'Cannot carry over into a closed payroll period.' })
    expect(h.from).not.toHaveBeenCalled()
  })
  it('unknown (lookup failed) → refused with the try-again wording, nothing read or written', async () => {
    h.lock = 'unknown'
    expect(await carryOverFromYesterday('d1', '2026-10-06')).toEqual({ error: "Couldn't check the payroll period — try again." })
    expect(h.from).not.toHaveBeenCalled()
  })
  it('open → proceeds past the lock (reaches the dar_entries read)', async () => {
    h.lock = 'open'
    const r = await carryOverFromYesterday('d1', '2026-10-06')
    expect(h.from).toHaveBeenCalled()
    expect(r).toEqual({ error: 'reached the dar_entries read' })
  })
})

describe('carryOverFromYesterday — a deadlock on the one upsert request', () => {
  const DEADLOCK = { error: { code: '40P01', message: 'deadlock detected' }, count: null }
  // Reads: today empty, yesterday has one submitted row; the write is the upsert.
  function wire(upserts: unknown[]) {
    let n = 0
    const upsert = vi.fn(() => upserts[Math.min(n++, upserts.length - 1)])
    h.lock = 'open'
    h.from.mockImplementation(() => {
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'limit']) chain[m] = () => chain
      chain.in = async () => ({ data: [{ post_id: 'p1', shift: 'DS', guard_id: 'g1', status_code: 'P', time_in: null, time_out: null, employees: { status: 'active' } }] })
      chain.then = (res: (v: unknown) => unknown) => res({ data: [] })
      chain.upsert = upsert
      return chain
    })
    return upsert
  }
  beforeEach(() => { vi.spyOn(Math, 'random').mockReturnValue(0); vi.spyOn(console, 'warn').mockImplementation(() => {}) })

  // FAILS IF a carry-over that lost a deadlock is shown the raw database text (main: no retry, error.message verbatim).
  it('first try 40P01, second succeeds -> carried over', async () => {
    const upsert = wire([DEADLOCK, { error: null, count: 1 }])
    expect(await carryOverFromYesterday('d1', '2026-10-06')).toEqual({ ok: true, count: 1 })
    expect(upsert).toHaveBeenCalledTimes(2)
  })
  it('every try 40P01 -> the fixed busy copy after 3 requests', async () => {
    const upsert = wire([DEADLOCK])
    const res = await carryOverFromYesterday('d1', '2026-10-06')
    expect(res).toEqual({ error: 'Another save was running at the same moment. Please try again.' })
    expect(upsert).toHaveBeenCalledTimes(3)
  })
})
