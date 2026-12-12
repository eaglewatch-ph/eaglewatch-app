import { beforeEach, describe, expect, it, vi } from 'vitest'

const rpc = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({ rpc }),
}))

import {
  LIKELY_DUPLICATE_MAX_GAP_SECONDS,
  countDuplicateGroups,
  countLikelySoundoffDuplicates,
  loadDuplicateGroups,
} from '../duplicates'

beforeEach(() => rpc.mockReset())

describe('sound-off duplicate readers', () => {
  it('the badge counts only pairs under 6 hours apart', async () => {
    rpc.mockResolvedValue({ data: 10, error: null })
    expect(await countLikelySoundoffDuplicates()).toBe(10)
    expect(LIKELY_DUPLICATE_MAX_GAP_SECONDS).toBe(21600)
    expect(rpc).toHaveBeenCalledWith('soundoff_duplicate_count', { p_max_gap_seconds: 21600 })
  })

  it('the badge fails safe to 0 on an error or a rejected call', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'boom' } })
    expect(await countLikelySoundoffDuplicates()).toBe(0)
    rpc.mockRejectedValueOnce(new Error('network'))
    expect(await countLikelySoundoffDuplicates()).toBe(0)
  })

  it('the page defaults to likely duplicates, pages past 1,000 groups, and orders by a unique key', async () => {
    const calls: Array<[string, unknown]> = []
    const orders: string[] = []
    const total = 2300
    rpc.mockImplementation((fn: string, args: unknown) => {
      calls.push([fn, args])
      const q = {
        order: (col: string) => { orders.push(col); return q },
        range: async (from: number, to: number) => ({
          data: Array.from({ length: Math.max(0, Math.min(to, total - 1, from + 999) - from + 1) }, (_, i) => ({ group_id: String(from + i) })),
          error: null,
        }),
      }
      return q
    })
    const likely = await loadDuplicateGroups({ likelyOnly: true })
    expect(likely).toHaveLength(2300)
    expect(new Set(likely.map((g) => g.group_id)).size).toBe(2300)
    expect(calls[0]).toEqual(['soundoff_duplicate_groups', { p_max_gap_seconds: 21600 }])
    expect(orders.slice(0, 2)).toEqual(['gap_seconds', 'group_id'])
    calls.length = 0
    await loadDuplicateGroups({ likelyOnly: false })
    expect(calls[0]).toEqual(['soundoff_duplicate_groups', { p_max_gap_seconds: null }])
  })

  it('the page surfaces a DB error instead of showing an empty all-clear', async () => {
    rpc.mockImplementation(() => {
      const q = { order: () => q, range: async () => ({ data: null, error: { message: 'permission denied' } }) }
      return q
    })
    await expect(loadDuplicateGroups({ likelyOnly: true })).rejects.toThrow(/permission denied/)
    rpc.mockReset()
    rpc.mockResolvedValue({ data: null, error: { message: 'x' } })
    await expect(countDuplicateGroups()).rejects.toThrow()
  })

  it('counts both views for the toggle', async () => {
    rpc.mockImplementation((_fn: string, args?: { p_max_gap_seconds: number | null }) =>
      Promise.resolve({ data: args?.p_max_gap_seconds === null ? 436 : 10, error: null }))
    expect(await countDuplicateGroups()).toEqual({ likely: 10, all: 436 })
  })
})
