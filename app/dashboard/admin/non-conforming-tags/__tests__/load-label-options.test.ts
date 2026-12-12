import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const isActive = vi.fn()
const rpc = vi.fn()
const tableRead = vi.fn()
const from = vi.fn()
vi.mock('@/lib/option-lists/active', () => ({ isActiveAccount: () => isActive() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: (...a: unknown[]) => Promise.resolve(rpc(...a)),
    from: (...a: unknown[]) => { from(...a); return { select: () => Promise.resolve(tableRead()) } },
  }),
}))

import { loadNctLabelOptions, loadNctTagCounts } from '../load-label-options'

// nct_label_usage returns NO sort_order (rev2-O): these rows are what the RPC really returns.
const usageRows = [
  { id: 'z', label: 'Zeta', active: true, system_key: null, usage: '4' },        // bigint arrives as a string
  { id: 'a', label: 'Alpha', active: true, system_key: 'demand_incomplete', usage: 0 },
  { id: 'i', label: 'Off', active: false, system_key: null, usage: 2 },
  { id: 'm', label: 'Mid', active: true, system_key: null, usage: 1 },
]
let errSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.clearAllMocks()
  isActive.mockReset().mockResolvedValue(true)
  rpc.mockReset().mockReturnValue({ data: usageRows, error: null })
  tableRead.mockReset().mockReturnValue({ data: [{ id: 'z', sort_order: 1 }, { id: 'a', sort_order: 5 }, { id: 'i', sort_order: 0 }, { id: 'm', sort_order: 5 }], error: null })
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => errSpy.mockRestore())

describe('loadNctLabelOptions', () => {
  it('a pending account gets no options, NO notice, and no RPC or table read (rev2-D)', async () => {
    isActive.mockResolvedValue(false)
    expect(await loadNctLabelOptions()).toEqual({ options: [], degraded: false })
    expect(rpc).not.toHaveBeenCalled()
    expect(from).not.toHaveBeenCalled()
  })

  it('merges sortOrder in from the table read, keeps active labels only, and orders by sortOrder then label (rev2-O)', async () => {
    const r = await loadNctLabelOptions()
    expect(rpc).toHaveBeenCalledWith('nct_label_usage')
    expect(from).toHaveBeenCalledWith('non_conforming_tag_labels')
    expect(r).toEqual({
      degraded: false,
      options: [
        { id: 'z', label: 'Zeta', count: 4, locked: false, sortOrder: 1 },
        { id: 'a', label: 'Alpha', count: 0, locked: true, sortOrder: 5 },   // tie on 5: label breaks it
        { id: 'm', label: 'Mid', count: 1, locked: false, sortOrder: 5 },
      ],
    })
  })

  it('a label the sort-order read does not know sorts as 0', async () => {
    tableRead.mockReturnValue({ data: [], error: null })
    const r = await loadNctLabelOptions()
    expect(r.options.every((o) => o.sortOrder === 0)).toBe(true)
  })

  it('an RPC error degrades: empty list, degraded:true, only the error code logged (rev2-D)', async () => {
    const raw = { code: '42501', message: 'permission denied for function nct_label_usage' }
    rpc.mockReturnValue({ data: null, error: raw })
    expect(await loadNctLabelOptions()).toEqual({ options: [], degraded: true })
    expect(errSpy).toHaveBeenCalledWith(expect.any(String), { code: '42501' })
  })

  it('a failed second read (sort_order) degrades the same way', async () => {
    const raw = { code: '57014', message: 'boom' }
    tableRead.mockReturnValue({ data: null, error: raw })
    expect(await loadNctLabelOptions()).toEqual({ options: [], degraded: true })
    expect(errSpy).toHaveBeenCalledWith(expect.any(String), { code: '57014' })
  })
})

describe('loadNctTagCounts (the Labels page "Tags Using" column)', () => {
  it('returns every label id -> count from the RPC, inactive labels included, bigint strings coerced', async () => {
    const r = await loadNctTagCounts()
    expect(rpc).toHaveBeenCalledWith('nct_label_usage')
    expect(r).toEqual(new Map([['z', 4], ['a', 0], ['i', 2], ['m', 1]]))
  })

  it('reads no table (no unpaged non_conforming_tags read)', async () => {
    await loadNctTagCounts()
    expect(from).not.toHaveBeenCalled()
  })

  it('a pending account gets an empty map and no RPC', async () => {
    isActive.mockResolvedValue(false)
    expect(await loadNctTagCounts()).toEqual(new Map())
    expect(rpc).not.toHaveBeenCalled()
  })

  it('an RPC error returns null (unknown, not zero) and logs only the error code', async () => {
    const raw = { code: '42501', message: 'permission denied for function nct_label_usage' }
    rpc.mockReturnValue({ data: null, error: raw })
    expect(await loadNctTagCounts()).toBeNull()
    expect(errSpy).toHaveBeenCalledWith(expect.any(String), { code: '42501' })
  })
})
