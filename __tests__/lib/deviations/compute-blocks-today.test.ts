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
  { id: 'pp-oct-1', batch_id: 'b1', start_date: '2026-10-01', end_date: '2026-10-15' },
  { id: 'pp-sep-2', batch_id: 'b1', start_date: '2026-09-16', end_date: '2026-09-30' },
]

// A year of cut-offs loaded ahead: 24 per batch, 2026-11 to 2027-10.
const FUTURE_MONTHS = ['2026-11', '2026-12', ...Array.from({ length: 10 }, (_, i) => `2027-${String(i + 1).padStart(2, '0')}`)]
const yearAhead = (batch: string) => FUTURE_MONTHS.flatMap((m) => [
  { id: `${batch}-${m}-1`, batch_id: batch, start_date: `${m}-01`, end_date: `${m}-15` },
  { id: `${batch}-${m}-2`, batch_id: batch, start_date: `${m}-16`, end_date: `${m}-28` },
])

type Row = Record<string, string>

/** A thenable query builder. payroll_periods is filtered, sorted and cut like
 *  PostgREST would; every other table resolves to its registered rows. */
function fakeSupabase(tables: Record<string, unknown[]>) {
  return {
    // The SA keys come from the store_group_sa_keys RPC; this test is about the period pick only.
    rpc: async () => ({ data: [], error: null }),
    from(table: string) {
      const builder: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'eq', 'order', 'limit', 'lte', 'gte', 'or', 'range']) {
        builder[m] = () => builder
      }
      let rows = (tables[table] ?? []) as Row[]
      if (table === 'payroll_periods') {
        let max = Infinity
        builder.in = (col: string, vs: string[]) => { rows = rows.filter((r) => vs.includes(r[col])); return builder }
        builder.lte = (col: string, v: string) => { rows = rows.filter((r) => r[col] <= v); return builder }
        builder.order = (col: string, o?: { ascending?: boolean }) => {
          rows = [...rows].sort((a, b) => a[col].localeCompare(b[col]) * (o?.ascending === false ? -1 : 1))
          return builder
        }
        builder.limit = (n: number) => { max = n; return builder }
        builder.then = (resolve: (v: unknown) => unknown) => resolve({ data: rows.slice(0, max), error: null })
        return builder
      }
      builder.then = (resolve: (v: unknown) => unknown) => resolve({ data: rows, error: null })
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

  it('cut-offs loaded a year ahead do not push the current period out of the list', async () => {
    const supabase = fakeSupabase({
      detachments: ['b1', 'b2'].map((b) => ({ id: `det-${b}`, name: `Det ${b}`, status: 'operational', batch_id: b })),
      payroll_periods: ['b1', 'b2'].flatMap((b) => [
        ...yearAhead(b),
        ...PERIODS.map((p) => ({ ...p, id: `${b}-${p.id}`, batch_id: b })),
      ]),
    })
    const r = await computeDeviationBlocks(supabase, ['det-b1', 'det-b2'])
    expect([r.periodStart, r.periodEnd]).toEqual(['2026-10-01', '2026-10-15'])
    expect(r.periods.map((p) => p.start)).toEqual(['2026-10-01', '2026-09-16'])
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
