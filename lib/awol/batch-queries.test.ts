import { describe, it, expect, vi } from 'vitest'

const read = vi.hoisted(() => ({ result: { data: null as unknown[] | null, error: null as unknown }, batch: { data: null as unknown, error: null as unknown } }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    const q: Record<string, unknown> = {}
    for (const m of ['from', 'select', 'is']) q[m] = () => q
    q.not = () => Promise.resolve(read.result)
    q.eq = () => q
    q.in = () => q
    q.maybeSingle = () => Promise.resolve(read.batch)
    return q
  },
}))

import { getCurrentBatch, loadDueItems } from './batch-queries'

describe('loadDueItems', () => {
  it('throws when the case read fails, so nobody reads "no letters due" off a failed read', async () => {
    read.result = { data: null, error: { message: 'boom' } }
    await expect(loadDueItems('2026-10-05')).rejects.toThrow('boom')
  })

  it('maps a healthy read', async () => {
    read.result = { data: [{ id: 'c1', employees: { id: 'e1', full_name: 'Guard One' }, awol_notices: [] }], error: null }
    expect(await loadDueItems('2026-10-05')).toMatchObject([{ id: 'c1', employeeId: 'e1', employeeName: 'Guard One' }])
  })
})

describe('getCurrentBatch', () => {
  it('throws when the read fails, so a failed read never looks like "no batch this week" (the page, the cron and the anomaly rule all treat null as "unhandled")', async () => {
    read.batch = { data: null, error: { message: 'boom' } }
    await expect(getCurrentBatch('2026-10-05')).rejects.toThrow('boom')
  })

  it('returns the batch, or null when there is none', async () => {
    read.batch = { data: { id: 'b1', status: 'approved' }, error: null }
    expect(await getCurrentBatch('2026-10-05')).toMatchObject({ id: 'b1' })
    read.batch = { data: null, error: null }
    expect(await getCurrentBatch('2026-10-05')).toBeNull()
  })
})
