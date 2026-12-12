import { describe, expect, it, vi } from 'vitest'

// The Queue tab's 30-day created_at window must not hide work still waiting on an admin: the Pending tile counts every pending request,
// so a pending request filed 31 days ago has to be in the list and in the CSV too.
const calls = vi.hoisted(() => ({ list: [] as [string, ...unknown[]][] }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const q: Record<string, unknown> = {}
    for (const m of ['from', 'select', 'order', 'eq', 'gte', 'lte', 'in', 'or']) q[m] = (...a: unknown[]) => { calls.list.push([m, ...a]); return q }
    return q
  },
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async (build: () => unknown) => { build(); return [] } }))

import { queueCutoffApplies } from '../guard-request-config'
import { loadAllForExport } from '../export-loader'

describe('Guard Request Queue 30-day window', () => {
  it('a pending or flagged request filed 31 days ago is not cut off the Queue; approved and cancelled still age out', () => {
    expect(queueCutoffApplies('queue', 'pending')).toBe(false)
    expect(queueCutoffApplies('queue', 'flagged')).toBe(false)
    expect(queueCutoffApplies('queue', 'approved')).toBe(true)
    expect(queueCutoffApplies('queue', 'cancelled')).toBe(true)
    expect(queueCutoffApplies('all', 'approved')).toBe(false)
  })

  it('the CSV export keeps pending/flagged of any age and cuts only the finished ones, like the page', async () => {
    calls.list = []
    await loadAllForExport({ searchParams: {} })
    const or = calls.list.find(([m]) => m === 'or')
    expect(or?.[1]).toMatch(/^created_at\.gte\..+,status\.in\.\(pending,flagged\)$/)
    expect(calls.list.some(([m, col]) => m === 'gte' && col === 'created_at')).toBe(false)

    calls.list = []
    await loadAllForExport({ searchParams: { status: 'pending' } })
    expect(calls.list.some(([m, col]) => (m === 'gte' || m === 'or') && String(col).startsWith('created_at'))).toBe(false)

    calls.list = []
    await loadAllForExport({ searchParams: { status: 'approved' } })
    expect(calls.list.some(([m, col]) => m === 'gte' && col === 'created_at')).toBe(true)

    calls.list = []
    await loadAllForExport({ searchParams: { tab: 'all' } })
    expect(calls.list.some(([m, col]) => (m === 'gte' || m === 'or') && String(col).startsWith('created_at'))).toBe(false)
  })
})
