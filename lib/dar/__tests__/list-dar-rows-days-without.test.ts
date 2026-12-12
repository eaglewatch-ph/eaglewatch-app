// listDarRows fills the days-without fields only when the caller opts in (withDaysWithout),
// through the SESSION client (the RPC's admin-tier gate needs auth.uid()), chunked at 50 ids.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  adminRpc: vi.fn(),
  sessionRpc: vi.fn(),
  breadcrumb: vi.fn(),
  dets: [] as unknown[],
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: h.adminRpc }) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-20' }))
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: h.breadcrumb }))

function det(id: string, parent: string | null = null) {
  return { id, name: `Store ${id}`, batch_id: null, is_dar_enabled: true, dar_owns_hours_from: null, client_id: null, duty_ds_start: null, duty_ns_start: null, store_group: null, parent_detachment_id: parent, clients: null }
}
function chain(table: string): unknown {
  const result = { data: table === 'detachments' ? h.dets : [], error: null }
  const q: unknown = new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(result)
      return () => q
    },
  })
  return q
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: (t: string) => chain(t), rpc: h.sessionRpc }),
}))

import { listDarRows } from '@/lib/dar/list-dar-rows'

type Res = { detachment_id: string; day_state: string; days_without: number | null; never_filed: boolean }
const res = (detachment_id: string, day_state: string, days_without: number | null, never_filed = false): Res =>
  ({ detachment_id, day_state, days_without, never_filed })

let rpcRows: Res[] = []
beforeEach(() => {
  h.adminRpc.mockReset()
  h.sessionRpc.mockReset()
  h.breadcrumb.mockReset()
  h.dets = [det('d1')]
  rpcRows = []
  h.sessionRpc.mockImplementation(async (fn: string, args: { p_detachment_ids?: string[] }) => {
    if (fn === 'dar_days_without') return { data: rpcRows.filter((r) => args.p_detachment_ids?.includes(r.detachment_id)), error: null }
    return { data: [], error: null }
  })
})

const daysWithoutCalls = () => h.sessionRpc.mock.calls.filter((c) => c[0] === 'dar_days_without')

describe('listDarRows — days without DAR', () => {
  it('without the flag: no RPC call, fields are null / not_counted / false', async () => {
    const rows = await listDarRows({ date: '2026-10-20', today: '2026-10-20', enrollmentFilter: 'enrolled-only' })
    expect(daysWithoutCalls()).toHaveLength(0)
    expect(h.adminRpc).not.toHaveBeenCalled()
    expect(rows[0]).toMatchObject({ days_without: null, days_without_state: 'not_counted', never_filed: false, parent_detachment_id: null })
  })

  it('with the flag: ONE session-client call for the listed ids, never the admin client; counted state + number', async () => {
    rpcRows = [res('d1', 'missed', 4)]
    const rows = await listDarRows({ date: '2026-10-20', today: '2026-10-20', enrollmentFilter: 'enrolled-only', withDaysWithout: true })
    expect(daysWithoutCalls()).toEqual([['dar_days_without', { p_date: '2026-10-20', p_detachment_ids: ['d1'] }]])
    expect(h.adminRpc).not.toHaveBeenCalled()
    expect(rows[0]).toMatchObject({ days_without: 4, days_without_state: 'counted', never_filed: false })
  })

  it('maps day_state: filed -> counted 0, not_yet_due -> counted, cannot_file, not_counted; carries never_filed', async () => {
    h.dets = [det('a'), det('b'), det('c'), det('d'), det('e')]
    rpcRows = [res('a', 'filed', 0), res('b', 'not_yet_due', 2), res('c', 'cannot_file', null), res('d', 'not_counted', null), res('e', 'missed', null, true)]
    const rows = await listDarRows({ date: '2026-10-20', today: '2026-10-20', withDaysWithout: true })
    const by = Object.fromEntries(rows.map((r) => [r.detachment_id, r]))
    expect(by.a).toMatchObject({ days_without_state: 'counted', days_without: 0 })
    expect(by.b).toMatchObject({ days_without_state: 'counted', days_without: 2 })
    expect(by.c).toMatchObject({ days_without_state: 'cannot_file', days_without: null })
    expect(by.d).toMatchObject({ days_without_state: 'not_counted', days_without: null })
    expect(by.e).toMatchObject({ days_without_state: 'counted', days_without: null, never_filed: true })
  })

  it('chunks the ids at 50 per call and merges by detachment_id', async () => {
    h.dets = Array.from({ length: 120 }, (_, i) => det(`d${i}`))
    rpcRows = h.dets.map((d, i) => res((d as { id: string }).id, 'missed', i))
    const rows = await listDarRows({ date: '2026-10-20', today: '2026-10-20', withDaysWithout: true })
    const calls = daysWithoutCalls()
    expect(calls.map((c) => c[1].p_detachment_ids.length)).toEqual([50, 50, 20])
    expect(rows).toHaveLength(120)
    expect(rows.find((r) => r.detachment_id === 'd119')?.days_without).toBe(119)
  })

  it('a sub-detachment row comes out not_counted even when the RPC says red', async () => {
    h.dets = [det('main'), det('sub', 'main')]
    rpcRows = [res('main', 'missed', 5), res('sub', 'missed', 5)]
    const rows = await listDarRows({ date: '2026-10-20', today: '2026-10-20', withDaysWithout: true })
    const sub = rows.find((r) => r.detachment_id === 'sub')!
    expect(sub).toMatchObject({ days_without_state: 'not_counted', days_without: null, parent_detachment_id: 'main' })
    expect(rows.find((r) => r.detachment_id === 'main')).toMatchObject({ days_without_state: 'counted', days_without: 5 })
  })

  it('never sends a sub-detachment id to the RPC; an all-sub-detachment list makes no call', async () => {
    h.dets = [det('main'), det('sub1', 'main'), det('sub2', 'main')]
    rpcRows = [res('main', 'missed', 1)]
    await listDarRows({ date: '2026-10-20', today: '2026-10-20', withDaysWithout: true })
    expect(daysWithoutCalls().map((c) => c[1].p_detachment_ids)).toEqual([['main']])

    h.sessionRpc.mockClear()
    h.dets = [det('sub1', 'main'), det('sub2', 'main')]
    const rows = await listDarRows({ date: '2026-10-20', today: '2026-10-20', withDaysWithout: true })
    expect(daysWithoutCalls()).toHaveLength(0)
    expect(rows.map((r) => r.days_without_state)).toEqual(['not_counted', 'not_counted'])
  })

  it('an unknown day_state from the wire is unavailable with no number, never counted', async () => {
    h.dets = [det('a'), det('b')]
    rpcRows = [res('a', 'bogus', 7), { ...res('b', 'missed', 2), day_state: undefined as unknown as string }]
    const rows = await listDarRows({ date: '2026-10-20', today: '2026-10-20', withDaysWithout: true })
    expect(rows.map((r) => [r.days_without_state, r.days_without])).toEqual([['unavailable', null], ['unavailable', null]])
  })

  it('an RPC error marks every row unavailable, logs a constant message and adds a breadcrumb', async () => {
    h.dets = [det('a'), det('b')]
    h.sessionRpc.mockImplementation(async (fn: string) =>
      fn === 'dar_days_without' ? { data: null, error: { code: '42501', message: 'free text must not be logged' } } : { data: [], error: null })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const rows = await listDarRows({ date: '2026-10-20', today: '2026-10-20', withDaysWithout: true })
    expect(rows.map((r) => r.days_without_state)).toEqual(['unavailable', 'unavailable'])
    expect(rows.every((r) => r.days_without === null)).toBe(true)
    const [msg, ctx] = spy.mock.calls.find((c) => c[0] === 'dar.days_without.load_failed') ?? []
    expect(msg).toBe('dar.days_without.load_failed')
    expect(JSON.stringify(ctx)).not.toContain('free text')
    expect(h.breadcrumb).toHaveBeenCalledWith(expect.objectContaining({ category: 'dar.days_without', message: 'load_failed' }))
    spy.mockRestore()
  })

  it('a rejected RPC (thrown) is also unavailable, and a row missing from the result is unavailable (never a silent 0)', async () => {
    h.dets = [det('a')]
    h.sessionRpc.mockImplementation(async (fn: string) => {
      if (fn === 'dar_days_without') throw new Error('network')
      return { data: [], error: null }
    })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const thrown = await listDarRows({ date: '2026-10-20', today: '2026-10-20', withDaysWithout: true })
    expect(thrown[0].days_without_state).toBe('unavailable')

    h.sessionRpc.mockImplementation(async () => ({ data: [], error: null }))
    const missing = await listDarRows({ date: '2026-10-20', today: '2026-10-20', withDaysWithout: true })
    expect(missing[0]).toMatchObject({ days_without_state: 'unavailable', days_without: null })
    spy.mockRestore()
  })
})
