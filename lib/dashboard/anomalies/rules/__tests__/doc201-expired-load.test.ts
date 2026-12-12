import { describe, it, expect } from 'vitest'
import { doc201ExpiredLoadRule, SEVERE_SHARE_DANGER } from '../doc201-expired-load'

// Rows come back from the doc201_expired_by_detachment RPC in snake_case, with
// bigint columns arriving as strings over PostgREST.
const rpcRow = (over: Record<string, unknown> = {}) => ({
  detachment_id: 'd1',
  detachment_name: 'UP-Ayala TechnoHub',
  expired_docs: 100,
  guards_affected: 40,
  worst_days_overdue: 900,
  severe_docs: 60,
  per_type: {},
  ...over,
})

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fakeSupabase = (data: unknown, error: unknown = null): any => ({
  rpc: async () => ({ data, error }),
})

const compute = (rows: unknown[]) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  doc201ExpiredLoadRule.compute({ supabase: fakeSupabase(rows) as any, today: '2026-07-26' })

describe('doc201ExpiredLoadRule severity escalation', () => {
  it('marks an item danger at exactly the severe-share threshold', async () => {
    // 50 / 100 == 0.5 == SEVERE_SHARE_DANGER
    const res = await compute([rpcRow({ expired_docs: 100, severe_docs: 50 })])
    expect(SEVERE_SHARE_DANGER).toBe(0.5)
    expect(res.items[0].severity).toBe('danger')
    expect(res.severity).toBe('danger')
  })

  it('leaves an item at warn just below the threshold', async () => {
    const res = await compute([rpcRow({ expired_docs: 100, severe_docs: 49 })])
    expect(res.items[0].severity).toBe('warn')
    expect(res.severity).toBe('warn')
  })

  it('escalates the whole result when any single item is danger', async () => {
    const res = await compute([
      rpcRow({ detachment_id: 'd1', expired_docs: 100, severe_docs: 10 }),
      rpcRow({ detachment_id: 'd2', detachment_name: 'HTI Panel', expired_docs: 100, severe_docs: 80 }),
    ])
    expect(res.items.map((i) => i.severity)).toEqual(['warn', 'danger'])
    expect(res.severity).toBe('danger')
  })

  it('reports the year-plus count in subText', async () => {
    const res = await compute([rpcRow({ expired_docs: 100, severe_docs: 60, guards_affected: 40, worst_days_overdue: 900 })])
    expect(res.items[0].subText).toBe('100 expired docs · 60 lapsed 1y+ · 40 guards · worst 900d overdue')
  })

  it('coerces bigint-as-string severe_docs', async () => {
    const res = await compute([rpcRow({ expired_docs: '100', severe_docs: '80' })])
    expect(res.items[0].severity).toBe('danger')
  })

  it('treats a missing severe_docs as zero rather than NaN', async () => {
    const res = await compute([rpcRow({ severe_docs: undefined })])
    expect(res.items[0].severity).toBe('warn')
    expect(res.items[0].subText).toContain('0 lapsed 1y+')
  })

  it('is ok with no rows above the load threshold', async () => {
    const res = await compute([rpcRow({ expired_docs: 1, severe_docs: 1 })])
    expect(res.count).toBe(0)
    expect(res.severity).toBe('ok')
  })

  it('marks itself unavailable when the RPC errors', async () => {
    const res = await doc201ExpiredLoadRule.compute({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      supabase: fakeSupabase(null, { message: 'boom' }) as any,
      today: '2026-07-26',
    })
    expect(res.unavailable).toBe(true)
    expect(res.severity).toBe('ok')
  })

  it('ignores detachments below the recalibrated 75-doc load threshold', async () => {
    // 2026-08-06 measurement: >=25 flagged 54 of 242 detachments (too chatty
    // after the APE/Chest PA import); >=75 flags 20, p90 ~= 64.
    const res = await compute([
      rpcRow({ detachment_id: 'd1', expired_docs: 74, severe_docs: 10 }),
      rpcRow({ detachment_id: 'd2', detachment_name: 'HTI Panel', expired_docs: 75, severe_docs: 10 }),
    ])
    expect(res.items.map((i) => i.name)).toEqual(['HTI Panel'])
    expect(res.count).toBe(1)
  })

  it('states the recalibrated threshold in the subtitle', async () => {
    const res = await compute([rpcRow({ expired_docs: 100, severe_docs: 10 })])
    expect(res.subtitle).toBe('≥75 expired 201 docs — chase renewals via the detachment page')
  })
})
