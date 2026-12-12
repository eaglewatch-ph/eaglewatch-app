import { describe, it, expect, vi } from 'vitest'
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
import { hasClosedPeriodsInRange, periodLockStateInRange } from '@/lib/dtr-scope'

const ids = (n: number) => Array.from({ length: n }, (_, i) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`)

function fake(opts: {
  failDetChunk?: number
  closed?: boolean
  periodsError?: boolean
  dropOne?: boolean
  empty?: boolean
  nullBatch?: boolean
}) {
  const detCalls: string[][] = []
  const periodCalls: number[] = []
  const client = {
    detCalls,
    periodCalls,
    from: (table: string) => {
      if (table === 'detachments') return {
        select: () => ({ in: (_c: string, vals: string[]) => {
          detCalls.push(vals)
          const idx = detCalls.length - 1
          if (opts.failDetChunk === idx) return Promise.resolve({ data: null, error: { message: 'chunk failed' } })
          if (opts.empty) return Promise.resolve({ data: [], error: null })
          let rows = vals.map((id) => ({ id, batch_id: opts.nullBatch ? null : 'b1' }))
          if (opts.dropOne && idx === 0) rows = rows.slice(0, -1)
          return Promise.resolve({ data: rows, error: null })
        } }),
      }
      // payroll_periods
      periodCalls.push(1)
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'eq', 'lte', 'gte']) q[m] = () => q
      q.limit = () => Promise.resolve(opts.periodsError
        ? { data: null, error: { message: 'pp failed' } }
        : { data: opts.closed ? [{ id: 'p' }] : [], error: null })
      return q
    },
  }
  return client
}

describe('hasClosedPeriodsInRange', () => {
  it('223 ids are read in chunks of ≤ 50, never one .in()', async () => {
    const sb = fake({})
    await hasClosedPeriodsInRange(sb as never, ids(223), '2026-10-01', '2026-10-15')
    expect(sb.detCalls.length).toBeGreaterThan(1)
    expect(Math.max(...sb.detCalls.map((c) => c.length))).toBeLessThanOrEqual(50)
  })
  it('a closed period → true', async () => {
    expect(await hasClosedPeriodsInRange(fake({ closed: true }) as never, ids(3), 'a', 'b')).toBe(true)
  })
  it('open → false', async () => {
    expect(await hasClosedPeriodsInRange(fake({}) as never, ids(3), 'a', 'b')).toBe(false)
  })
  it('a failed detachment chunk → true (fail closed)', async () => {
    expect(await hasClosedPeriodsInRange(fake({ failDetChunk: 2 }) as never, ids(223), 'a', 'b')).toBe(true)
  })
  it('a failed payroll_periods read → true (fail closed)', async () => {
    expect(await hasClosedPeriodsInRange(fake({ periodsError: true }) as never, ids(3), 'a', 'b')).toBe(true)
  })
  it('a successful but SHORT detachment response (a requested id missing) → true', async () => {
    expect(await hasClosedPeriodsInRange(fake({ dropOne: true }) as never, ids(3), 'a', 'b')).toBe(true)
  })
  it('a successful EMPTY detachment response for a non-empty request → true', async () => {
    expect(await hasClosedPeriodsInRange(fake({ empty: true }) as never, ids(3), 'a', 'b')).toBe(true)
  })
  it('a detachment with batch_id NULL is "no payroll batch" → open (same as periodLockState)', async () => {
    const sb = fake({ nullBatch: true })
    expect(await hasClosedPeriodsInRange(sb as never, ids(3), 'a', 'b')).toBe(false)
    expect(sb.periodCalls.length).toBe(0)
  })
})

describe('periodLockStateInRange (tri-state behind hasClosedPeriodsInRange)', () => {
  it('open / closed are told apart from unknown', async () => {
    expect(await periodLockStateInRange(fake({}) as never, ids(3), 'a', 'b')).toBe('open')
    expect(await periodLockStateInRange(fake({ closed: true }) as never, ids(3), 'a', 'b')).toBe('closed')
    expect(await periodLockStateInRange(fake({}) as never, [], 'a', 'b')).toBe('open')
  })
  it('a failed or partial lookup is unknown (not closed)', async () => {
    expect(await periodLockStateInRange(fake({ failDetChunk: 2 }) as never, ids(223), 'a', 'b')).toBe('unknown')
    expect(await periodLockStateInRange(fake({ periodsError: true }) as never, ids(3), 'a', 'b')).toBe('unknown')
    expect(await periodLockStateInRange(fake({ dropOne: true }) as never, ids(3), 'a', 'b')).toBe('unknown')
  })
})
