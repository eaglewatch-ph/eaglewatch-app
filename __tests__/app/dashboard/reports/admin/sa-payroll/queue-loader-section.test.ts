// loadSectionPage: a failed read is flagged, never an empty section.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { loadSectionPage } from '@/app/dashboard/reports/admin/sa-payroll/queue-loader'
import { parseSaPayrollFilter } from '@/lib/sa-payroll/queue'

type Res = { data: unknown; count?: number | null; error: unknown; status?: number }
let result: Res = { data: [], count: 0, error: null, status: 200 }
const client = {
  from: () => {
    const q: Record<string, unknown> = {}
    const chain = () => q
    for (const m of ['select', 'eq', 'or', 'order', 'lte', 'gte', 'lt', 'gt', 'is', 'ilike']) q[m] = chain
    q.range = async () => result
    return q
  },
}
const run = () => loadSectionPage({ supabase: client, section: 'pending', filter: parseSaPayrollFilter({}), sort: null, today: '2026-10-12', page: 1, perPage: 25 })
const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
beforeEach(() => { warn.mockClear(); result = { data: [], count: 0, error: null, status: 200 } })

describe('loadSectionPage', () => {
  it('rows + total, not failed', async () => {
    result = { data: [{ id: 'r1' }], count: 9, error: null, status: 200 }
    expect(await run()).toEqual({ rows: [{ id: 'r1' }], totalRows: 9, failed: false })
  })
  it('a successful empty section is an empty section, not failed', async () => {
    expect(await run()).toEqual({ rows: [], totalRows: 0, failed: false })
  })
  it.each([
    ['errors', { data: null, count: null, error: { code: '500', message: 'boom' }, status: 500 }],
    ['never reached the server (status 0)', { data: null, count: null, error: null, status: 0 }],
  ] as Array<[string, Res]>)('a read that %s is failed (and logged), not an empty section', async (_n, res) => {
    result = res
    expect(await run()).toEqual({ rows: [], totalRows: 0, failed: true })
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
