import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const isActive = vi.fn()
const rpc = vi.fn()
vi.mock('@/lib/option-lists/active', () => ({ isActiveAccount: () => isActive() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: (...a: unknown[]) => Promise.resolve(rpc(...a)) }) }))

import { loadStoreTypeOptions } from '../load-store-type-options'

// store_type_usage returns (id, name, usage bigint): the bigint arrives as a string over PostgREST.
const usageRows = [
  { id: 'z', name: 'Zone Office', usage: '4' },
  { id: 'a', name: 'airport', usage: 0 },
  { id: 'm', name: 'Mall', usage: 12 },
]
let errSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.clearAllMocks()
  isActive.mockReset().mockResolvedValue(true)
  rpc.mockReset().mockReturnValue({ data: usageRows, error: null })
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => errSpy.mockRestore())

describe('loadStoreTypeOptions', () => {
  it('a pending account gets no options, NO notice, and no RPC call (rev2-D)', async () => {
    isActive.mockResolvedValue(false)
    expect(await loadStoreTypeOptions()).toEqual({ options: [], degraded: false })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('maps store_type_usage to { id, label: name, count: Number(usage) }, ordered by label ignoring case', async () => {
    expect(await loadStoreTypeOptions()).toEqual({
      degraded: false,
      options: [
        { id: 'a', label: 'airport', count: 0 },
        { id: 'm', label: 'Mall', count: 12 },
        { id: 'z', label: 'Zone Office', count: 4 },
      ],
    })
    expect(rpc).toHaveBeenCalledWith('store_type_usage')
  })

  it('an RPC error degrades: empty list, degraded:true, raw error logged (rev2-D)', async () => {
    const raw = { message: 'permission denied for function store_type_usage' }
    rpc.mockReturnValue({ data: null, error: raw })
    expect(await loadStoreTypeOptions()).toEqual({ options: [], degraded: true })
    expect(errSpy).toHaveBeenCalledWith(expect.any(String), raw)
  })

  it('a throw from the client degrades the same way', async () => {
    rpc.mockImplementation(() => { throw new Error('boom') })
    expect(await loadStoreTypeOptions()).toEqual({ options: [], degraded: true })
  })
})
