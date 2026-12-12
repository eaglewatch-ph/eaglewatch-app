// listDarRows on a PAST date also lists the stores that were served on it and are closed now (servedOrFilter + the
// closure post-filter); today and later keep the active filter, so a store closed today leaves the live view at once.
// The terminated id must reach the dashboard-metrics RPC (p_det_ids) and the days-without RPC (p_detachment_ids), whose SQL is
// date-aware (supabase/tests/historical_served_stores.test.sql).
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  dets: [] as Array<Record<string, unknown>>,
  closures: [] as Array<Record<string, unknown>>,
  detQueryCalls: [] as Array<[string, unknown[]]>,
  closureReads: 0,
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: vi.fn() }) }))

function det(id: string, status: string, end_date: string | null) {
  return { id, status, end_date, name: `Store ${id}`, batch_id: null, is_dar_enabled: true, dar_owns_hours_from: null, client_id: null, duty_ds_start: null, duty_ns_start: null, store_group: null, parent_detachment_id: null, clients: null }
}

// Tiny PostgREST stand-in for the detachments list: `.in('status', [...])` filters the rows; `.or(...)` is the coarse
// served-or filter, which the fake does not evaluate (the loader must make it exact itself).
function chain(table: string): unknown {
  let statuses: string[] | null = null
  const q: unknown = new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === 'then') {
        return (resolve: (v: unknown) => void) => {
          if (table === 'detachment_closures') return resolve({ data: h.closures, error: null })
          if (table === 'detachments') return resolve({ data: h.dets.filter((d) => !statuses || statuses.includes(d.status as string)), error: null })
          return resolve({ data: [], error: null })
        }
      }
      return (...args: unknown[]) => {
        if (table === 'detachments') h.detQueryCalls.push([String(prop), args])
        if (table === 'detachment_closures') h.closureReads += 1
        if (table === 'detachments' && prop === 'in' && args[0] === 'status') statuses = args[1] as string[]
        return q
      }
    },
  })
  return q
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: (t: string) => chain(t), rpc: h.rpc }),
}))

import { listDarRows } from '@/lib/dar/list-dar-rows'

const TODAY = '2026-11-12'
const rpcCall = (fn: string) => h.rpc.mock.calls.find((c) => c[0] === fn)

beforeEach(() => {
  h.rpc.mockReset()
  h.rpc.mockResolvedValue({ data: [], error: null })
  h.dets = [det('active', 'operational', null), det('closed', 'terminated', '2026-11-10')]
  h.closures = []
  h.detQueryCalls = []
  h.closureReads = 0
})

describe('listDarRows — historical dates', () => {
  it('a past date uses the served-or filter, keeps a store closed since, and sends its id to both RPCs', async () => {
    const rows = await listDarRows({ date: '2026-11-09', today: TODAY, withDaysWithout: true })
    expect(rows.map((r) => r.detachment_id).sort()).toEqual(['active', 'closed'])
    expect(h.detQueryCalls.some(([m, a]) => m === 'or' && String(a[0]).includes('end_date.gte.2026-11-09'))).toBe(true)
    expect(h.detQueryCalls.some(([m, a]) => m === 'in' && a[0] === 'status')).toBe(false)
    expect((rpcCall('dar_dashboard_metrics')![1] as { p_det_ids: string[] }).p_det_ids.sort()).toEqual(['active', 'closed'])
    expect((rpcCall('dar_days_without')![1] as { p_detachment_ids: string[] }).p_detachment_ids.sort()).toEqual(['active', 'closed'])
    expect(h.closureReads).toBeGreaterThan(0)
  })

  it('the last served day itself still lists the store; the day after does not', async () => {
    expect((await listDarRows({ date: '2026-11-10', today: TODAY })).map((r) => r.detachment_id).sort()).toEqual(['active', 'closed'])
    expect((await listDarRows({ date: '2026-11-11', today: TODAY })).map((r) => r.detachment_id)).toEqual(['active'])
  })

  it('a closure interval of a reopened store hides it on those days only', async () => {
    h.closures = [{ detachment_id: 'closed', closed_from: '2026-11-05', closed_to: '2026-11-06' }]
    expect((await listDarRows({ date: '2026-11-05', today: TODAY })).map((r) => r.detachment_id)).toEqual(['active'])
    expect((await listDarRows({ date: '2026-11-07', today: TODAY })).map((r) => r.detachment_id).sort()).toEqual(['active', 'closed'])
  })

  it('a terminated store with no end_date (legacy) is never listed', async () => {
    h.dets = [det('active', 'operational', null), det('legacy', 'terminated', null)]
    expect((await listDarRows({ date: '2026-11-01', today: TODAY })).map((r) => r.detachment_id)).toEqual(['active'])
  })

  it('reads closures for the terminated candidates only (none when every store is active)', async () => {
    h.dets = [det('active', 'operational', null)]
    await listDarRows({ date: '2026-11-01', today: TODAY })
    expect(h.closureReads).toBe(0)
  })
})

describe('listDarRows — today and later keep the active filter', () => {
  it('today: active statuses only, no served-or filter, no closure read; a store closed today is gone', async () => {
    h.dets = [det('active', 'operational', null), det('closedToday', 'terminated', TODAY)]
    const rows = await listDarRows({ date: TODAY, today: TODAY })
    expect(rows.map((r) => r.detachment_id)).toEqual(['active'])
    expect(h.detQueryCalls.some(([m, a]) => m === 'in' && a[0] === 'status' && JSON.stringify(a[1]) === JSON.stringify(['operational', 'single_post']))).toBe(true)
    expect(h.detQueryCalls.some(([m]) => m === 'or')).toBe(false)
    expect(h.closureReads).toBe(0)
    expect((rpcCall('dar_dashboard_metrics')![1] as { p_det_ids: string[] }).p_det_ids).toEqual(['active'])
  })

  it('yesterday still lists the store that closed today (it was served yesterday)', async () => {
    h.dets = [det('active', 'operational', null), det('closedToday', 'terminated', TODAY)]
    const rows = await listDarRows({ date: '2026-11-11', today: TODAY })
    expect(rows.map((r) => r.detachment_id).sort()).toEqual(['active', 'closedToday'])
  })

  it('a future date keeps the active filter', async () => {
    await listDarRows({ date: '2026-11-13', today: TODAY })
    expect(h.detQueryCalls.some(([m]) => m === 'or')).toBe(false)
    expect(h.closureReads).toBe(0)
  })
})
