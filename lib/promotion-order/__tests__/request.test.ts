import { describe, it, expect, vi, beforeEach } from 'vitest'

const loader = vi.hoisted(() => vi.fn())
const tables = vi.hoisted(() => ({ current: {} as Record<string, { data: unknown; error: unknown }> }))
vi.mock('../format', () => ({ loadPromotionOrderData: loader }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (t: string) => {
      const res = tables.current[t] ?? { data: null, error: null }
      const chain: any = new Proxy({}, { get: (_x, k) => (k === 'then' ? (ok: (v: unknown) => void) => ok(res) : () => chain) })
      return chain
    },
  }),
}))

import { loadPromotionOrderCached, loadEmployeePromotionOrderCached, parseDetsParam } from '../request'

const DATA = { siteNames: ['S'] }
beforeEach(() => {
  loader.mockReset()
  tables.current = {}
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('loadPromotionOrderCached', () => {
  it('maps a thrown load error to { kind: "failed" } and logs it', async () => {
    loader.mockRejectedValue(new Error('boom'))
    expect(await loadPromotionOrderCached('a1', null, true)).toEqual({ kind: 'failed' })
    expect(console.error).toHaveBeenCalled()
  })
  it('maps null to not-found and data to ok', async () => {
    loader.mockResolvedValueOnce(null)
    expect(await loadPromotionOrderCached('a2', null, true)).toEqual({ kind: 'not-found', reason: 'detachment' })
    loader.mockResolvedValueOnce(DATA)
    expect(await loadPromotionOrderCached('a3', null, true)).toEqual({ kind: 'ok', data: DATA })
  })
  it('splits the key into ids and forwards date + fallback flag', async () => {
    loader.mockResolvedValue(DATA)
    await loadPromotionOrderCached('x,y', '2026-01-02', false)
    expect(loader).toHaveBeenCalledWith(['x', 'y'], '2026-01-02', { fallbackToStoredDate: false })
  })
  it('lets Next control-flow errors through', async () => {
    loader.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login' }))
    await expect(loadPromotionOrderCached('a4', null, true)).rejects.toThrow('NEXT_REDIRECT')
  })
})

describe('loadEmployeePromotionOrderCached', () => {
  it('a failed profile or assignment query is a load failure, not "unassigned"', async () => {
    tables.current = { supervisor_profiles: { data: null, error: { message: 'x' } } }
    expect(await loadEmployeePromotionOrderCached('emp1', '')).toEqual({ kind: 'failed' })
    tables.current = { supervisor_profiles: { data: null, error: null }, detachment_supervisors: { data: null, error: { message: 'x' } } }
    expect(await loadEmployeePromotionOrderCached('emp2', '')).toEqual({ kind: 'failed' })
  })
  it('no assignment is not-found/unassigned', async () => {
    tables.current = { supervisor_profiles: { data: null, error: null }, detachment_supervisors: { data: null, error: null } }
    expect(await loadEmployeePromotionOrderCached('emp3', '')).toEqual({ kind: 'not-found', reason: 'unassigned' })
  })
  it('dates the order by the employee\'s own promotion_order_date and loads their assignment', async () => {
    tables.current = {
      supervisor_profiles: { data: { promotion_order_date: '2026-05-05' }, error: null },
      detachment_supervisors: { data: { detachment_id: 'det9' }, error: null },
    }
    loader.mockResolvedValue(DATA)
    expect(await loadEmployeePromotionOrderCached('emp4', '')).toEqual({ kind: 'ok', data: DATA })
    expect(loader).toHaveBeenCalledWith(['det9'], '2026-05-05', { fallbackToStoredDate: false })
  })
})

describe('parseDetsParam', () => {
  it('keeps UUIDs only', () => {
    const u = '11111111-1111-4111-8111-111111111111'
    expect(parseDetsParam(` ${u}, nope ,`)).toEqual([u])
    expect(parseDetsParam(null)).toEqual([])
  })
})
