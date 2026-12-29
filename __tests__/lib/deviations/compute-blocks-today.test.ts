// "Current payroll period" must be picked by the PHT calendar day, not UTC.
//
// The same `new Date().toISOString().slice(0, 10)` pick was copied into six
// places (this helper, the supervisors DMC, both SA DTR pages, SA payroll and
// its stats); from 00:00 to 08:00 PHT it returned YESTERDAY, so on the first
// morning of a period every one of them opened the period that had just
// closed. 2026-10-01 04:30 PHT is 2026-09-30 20:30 UTC — the pinned instant
// below sits squarely inside that window.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => [] }))

import { computeDeviationBlocks } from '@/lib/deviations/compute-blocks'

const PERIODS = [
  { id: 'pp-oct-1', start_date: '2026-10-01', end_date: '2026-10-15' },
  { id: 'pp-sep-2', start_date: '2026-09-16', end_date: '2026-09-30' },
]

/** A thenable query builder: every chained call returns itself, and awaiting
 *  it resolves to the rows registered for its table. */
function fakeSupabase(tables: Record<string, unknown[]>) {
  return {
    // The SA keys come from the store_group_sa_keys RPC; this test is about the period pick only.
    rpc: async () => ({ data: [], error: null }),
    from(table: string) {
      const builder: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'eq', 'order', 'limit', 'lte', 'gte', 'or', 'range']) {
        builder[m] = () => builder
      }
      builder.then = (resolve: (v: unknown) => unknown) => resolve({ data: tables[table] ?? [], error: null })
      return builder
    },
  }
}

describe('computeDeviationBlocks — current period at 04:30 PHT', () => {
  // Run as a Vercel function does (host zone UTC), whatever this machine is set
  // to — a host-zone date read would otherwise pass by accident on a PHT laptop.
  const originalTz = process.env.TZ
  beforeEach(() => {
    process.env.TZ = 'UTC'
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-30T20:30:00Z')) // = 2026-10-01 04:30 PHT
  })
  afterEach(() => {
    vi.useRealTimers()
    if (originalTz === undefined) delete process.env.TZ
    else process.env.TZ = originalTz
  })

  it('picks the seeded period containing the PHT day, not the UTC day', async () => {
    const supabase = fakeSupabase({
      detachments: [{ id: 'det-1', name: 'Det 1', status: 'operational', batch_id: 'b1' }],
      payroll_periods: PERIODS,
    })
    const r = await computeDeviationBlocks(supabase, ['det-1'])
    expect(r.periodStart).toBe('2026-10-01')
    expect(r.periodEnd).toBe('2026-10-15')
  })

  it('falls back to half-month periods anchored on the PHT day when none are seeded', async () => {
    const supabase = fakeSupabase({ detachments: [{ id: 'det-1', name: 'Det 1', status: 'operational', batch_id: null }] })
    const r = await computeDeviationBlocks(supabase, ['det-1'])
    expect(r.periodStart).toBe('2026-10-01')
    expect(r.periodEnd).toBe('2026-10-15')
    expect(r.periods[0]).toEqual({ id: '2026-10-1', start: '2026-10-01', end: '2026-10-15' })
    expect(r.periods[1]).toEqual({ id: '2026-09-2', start: '2026-09-16', end: '2026-09-30' })
  })
})
