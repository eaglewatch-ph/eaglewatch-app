import { describe, it, expect, vi, beforeEach } from 'vitest'

type Res = { count: number | null; error: unknown; status?: number }
let result: Res | 'throw' = { count: 4, error: null, status: 200 }
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: () => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'not']) q[m] = () => q
      q.then = (resolve: (r: Res) => unknown, reject: (e: unknown) => unknown) => (result === 'throw' ? reject(new Error('boom')) : resolve(result))
      return q
    },
  })),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(), hasAdminClient: vi.fn(() => false) }))

import { countPendingSaPayroll } from '../extra-counts'

const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
beforeEach(() => { errorLog.mockClear(); result = { count: 4, error: null, status: 200 } })

describe('countPendingSaPayroll', () => {
  it('a readable count is returned, nothing logged', async () => {
    expect(await countPendingSaPayroll()).toBe(4)
    expect(errorLog).not.toHaveBeenCalled()
  })
  it('a readable zero is 0', async () => {
    result = { count: 0, error: null, status: 200 }
    expect(await countPendingSaPayroll()).toBe(0)
    expect(errorLog).not.toHaveBeenCalled()
  })
  it.each([
    ['errored', { count: null, error: { code: '500' }, status: 500 }],
    ['never reached the server (status 0)', { count: null, error: null, status: 0 }],
  ] as Array<[string, Res]>)('read %s: null (UNKNOWN, never 0) and the failure is logged with a constant message', async (_n, res) => {
    result = res
    expect(await countPendingSaPayroll()).toBeNull()
    expect(errorLog).toHaveBeenCalledTimes(1)
    expect(errorLog.mock.calls[0][0]).toBe('[nav] pending SA payroll count failed')
  })
  it('a throw: null (UNKNOWN) and logged', async () => {
    result = 'throw'
    expect(await countPendingSaPayroll()).toBeNull()
    expect(errorLog).toHaveBeenCalledTimes(1)
  })
})
