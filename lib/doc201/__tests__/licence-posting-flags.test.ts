import { describe, expect, it, vi } from 'vitest'
import { loadLicenceFlags } from '@/lib/doc201/licence-posting-flags'

describe('loadLicenceFlags', () => {
  it('reads 1,200 ids in three RPC calls of at most 500 [the 100+ UUID / 500-id ceiling: one oversized call being refused or truncated]', async () => {
    const rpc = vi.fn(async (_fn: string, args: Record<string, unknown>) => ({
      data: (args.p_employee_ids as string[]).slice(0, 1).map((id) => ({ employee_id: id, state: 'expired', licence_expiry_date: '2026-03-05' })),
      error: null,
    }))
    const ids = Array.from({ length: 1200 }, (_, i) => `id-${i}`)
    const flags = await loadLicenceFlags({ rpc }, ids, '2026-11-17')
    expect(rpc).toHaveBeenCalledTimes(3)
    expect(rpc.mock.calls.map((c) => (c[1].p_employee_ids as string[]).length)).toEqual([500, 500, 200])
    expect(flags.size).toBe(3)
    expect(flags.get('id-0')).toEqual({ state: 'expired', date: '2026-03-05' })
  })
  it('a failed chunk throws instead of returning a roster with no chips [a read failure reading as "nobody is expired"]', async () => {
    await expect(loadLicenceFlags({ rpc: async () => ({ data: null, error: { code: '57014' } }) }, ['a'], '2026-11-17')).rejects.toThrow('code 57014')
  })
})
