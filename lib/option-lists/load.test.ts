import { describe, it, expect, vi, beforeEach } from 'vitest'

const active = vi.fn()
const rpc = vi.fn()
const range = vi.fn()
const sessionRange = vi.fn()
const perms = vi.fn()
vi.mock('./active', () => ({ isActiveAccount: () => active() }))
vi.mock('./permissions', () => ({ optionListPermissions: (...a: unknown[]) => perms(...a) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: (...a: unknown[]) => { rpc(...a); return { range } } }) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => {
  const chain: Record<string, unknown> = {}
  chain.select = () => chain
  chain.eq = (...a: unknown[]) => { eqCalls.push(a); return chain }
  chain.order = () => chain
  chain.range = (...a: unknown[]) => sessionRange(...a)
  return { from: (t: string) => { fromCalls.push(t); return chain } }
} }))
const eqCalls: unknown[][] = []
const fromCalls: string[] = []

import { loadOptionListWithUsage, loadCityOptionsForSession, loadOptionListOrEmpty } from './load'

beforeEach(() => { perms.mockReset(); active.mockReset(); active.mockResolvedValue(true); rpc.mockReset(); range.mockReset(); sessionRange.mockReset(); eqCalls.length = 0; fromCalls.length = 0 })

describe('loadOptionListWithUsage', () => {
  it('returns [] for a pending account WITHOUT calling the RPC', async () => {
    active.mockResolvedValue(false)
    expect(await loadOptionListWithUsage('city')).toEqual([])
    expect(rpc).not.toHaveBeenCalled()
  })
  it('pages past the 1000-row cap and coerces usage to a number', async () => {
    range.mockResolvedValueOnce({ data: Array.from({ length: 1000 }, (_, i) => ({ id: `a${i}`, label: `L${i}`, usage: 1 })), error: null })
      .mockResolvedValueOnce({ data: [{ id: 'b', label: 'Last', usage: '2' }], error: null })
    const out = await loadOptionListWithUsage('offense')
    expect(out).toHaveLength(1001)
    expect(out[1000]).toEqual({ id: 'b', label: 'Last', count: 2 })
    expect(rpc).toHaveBeenCalledWith('option_list_usage', { p_list_key: 'offense' })
    expect(range).toHaveBeenNthCalledWith(2, 1000, 1999)
  })
  it('throws on an RPC error rather than returning a short list', async () => {
    range.mockResolvedValueOnce({ data: null, error: { message: 'boom' } })
    await expect(loadOptionListWithUsage('city')).rejects.toThrow('option_list_usage(city): boom')
  })
})

describe('loadCityOptionsForSession', () => {
  it('reads only the city list on the caller\'s session and pages', async () => {
    sessionRange.mockResolvedValueOnce({ data: Array.from({ length: 1000 }, (_, i) => ({ id: `c${i}`, label: `C${i}` })), error: null })
      .mockResolvedValueOnce({ data: [{ id: 'z', label: 'Zed' }], error: null })
    const out = await loadCityOptionsForSession()
    expect(out).toHaveLength(1001)
    expect(fromCalls).toEqual(['option_list_values', 'option_list_values'])
    expect(eqCalls[0]).toEqual(['list_key', 'city'])
  })
})

describe('loadOptionListOrEmpty', () => {
  const OFF = { canAdd: false, canManage: false }
  it('returns the options and perms on success', async () => {
    range.mockResolvedValueOnce({ data: [{ id: 'a', label: 'Taytay', usage: 3 }], error: null })
    perms.mockResolvedValueOnce({ canAdd: true, canManage: true })
    expect(await loadOptionListOrEmpty('city')).toEqual({
      options: [{ id: 'a', label: 'Taytay', count: 3 }],
      perms: { canAdd: true, canManage: true },
      degraded: false,
    })
    expect(perms).toHaveBeenCalledWith('city')
  })
  it('a healthy list that is simply empty is NOT degraded', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    range.mockResolvedValueOnce({ data: [], error: null })
    perms.mockResolvedValueOnce({ canAdd: true, canManage: false })
    expect(await loadOptionListOrEmpty('city')).toEqual({ options: [], perms: { canAdd: true, canManage: false }, degraded: false })
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
  it('degrades to an empty list with perms off (and logs) when the RPC errors', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    range.mockResolvedValueOnce({ data: null, error: { message: 'boom' } })
    perms.mockResolvedValueOnce({ canAdd: true, canManage: true })
    expect(await loadOptionListOrEmpty('city')).toEqual({ options: [], perms: OFF, degraded: true })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0]).not.toContain('city') // the list key is a structured arg, not part of the message
    expect(spy.mock.calls[0][1]).toMatchObject({ listKey: 'city' })
    spy.mockRestore()
  })
  it('degrades the same way when the permissions lookup throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    range.mockResolvedValueOnce({ data: [{ id: 'a', label: 'Taytay', usage: 1 }], error: null })
    perms.mockRejectedValueOnce(new Error('rbac down'))
    expect(await loadOptionListOrEmpty('uniform_type')).toEqual({ options: [], perms: OFF, degraded: true })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0]).not.toContain('uniform_type')
    expect(spy.mock.calls[0][1]).toMatchObject({ listKey: 'uniform_type' })
    spy.mockRestore()
  })
})
