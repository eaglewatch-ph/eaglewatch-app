import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<typeof import('@/lib/datetime/pht')>()), todayPHT: () => '2026-10-20' }))

import { runManhourPeriodSnapshot } from '../period-snapshot'
import { servedOrFilter } from '@/lib/detachments/served-on'

// An auto-closed store keeps its totals for every half-month bucket that starts on or before its last day (end_date); the writer only
// upserts. The fake ignores filters, so what the code itself selects is what these tests pin.
function fakeAdmin() {
  const rows: Record<string, unknown[]> = {
    detachments: [
      { id: 'open', status: 'operational', end_date: null },
      { id: 'closed', status: 'terminated', end_date: '2026-09-20' },
      { id: 'ancient', status: 'terminated', end_date: '2026-01-31' }, // closed before the 8-bucket window
    ],
    idof_entries: [],
    manhour_period_totals: [],
  }
  const rpcs: Array<{ start: string; ids: string[] }> = []
  const upserts: Array<{ detachment_id: string; period_start: string }> = []
  const ors: string[] = []
  const writes: string[] = []
  const admin = {
    from: (table: string) => {
      const b: Record<string, unknown> = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') return (res: (v: unknown) => unknown) => res({ data: rows[table] ?? [], error: null })
          return (...args: unknown[]) => {
            if (prop === 'or' && table === 'detachments') ors.push(String(args[0]))
            if (prop === 'upsert') { upserts.push(...(args[0] as typeof upserts)); return Promise.resolve({ error: null }) }
            if (prop === 'update' || prop === 'delete') writes.push(prop)
            if (prop === 'range') return Promise.resolve({ data: rows[table] ?? [], error: null })
            return b
          }
        },
      })
      return b
    },
    rpc: async (_fn: string, args: { p_detachment_ids: string[]; p_period_start: string }) => {
      rpcs.push({ start: args.p_period_start, ids: args.p_detachment_ids })
      return { data: [], error: null }
    },
  }
  return { admin, rpcs, upserts, ors, writes }
}

describe('runManhourPeriodSnapshot — auto-closed stores', () => {
  it('asks for active stores plus stores closed on/after the window start', async () => {
    const f = fakeAdmin()
    await runManhourPeriodSnapshot(f.admin)
    // window = 8 half-months back from 2026-10-16..31: starts 2026-07-01
    expect(f.ors).toEqual([servedOrFilter('2026-07-01')])
  })

  it('includes the closed store for buckets starting on or before its last day, never after; never deletes', async () => {
    const f = fakeAdmin()
    const res = await runManhourPeriodSnapshot(f.admin)
    const periodsOf = (id: string) => f.upserts.filter(u => u.detachment_id === id).map(u => u.period_start).sort()
    expect(periodsOf('closed')).toEqual(['2026-07-01', '2026-07-16', '2026-08-01', '2026-08-16', '2026-09-01', '2026-09-16'])
    expect(periodsOf('open')).toHaveLength(res.buckets.length)
    expect(f.rpcs.find(r => r.start === '2026-09-16')!.ids).toEqual(['open', 'closed'])
    expect(f.rpcs.find(r => r.start === '2026-10-01')!.ids).toEqual(['open'])
    expect(f.writes).not.toContain('delete')
  })
})
