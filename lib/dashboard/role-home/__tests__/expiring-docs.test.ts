import { describe, it, expect, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ rows: [] as any[] }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const q: any = {}
    for (const m of ['select', 'not', 'gte', 'lte']) q[m] = () => q
    q.in = async () => ({ data: mocks.rows })
    return { from: () => q }
  },
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-06-11' }))
import { getExpiringDocsForDetachments } from '../fetchers/expiring-docs'

describe('getExpiringDocsForDetachments', () => {
  it('leaves a resignation letter out of the supervisor Expiring Documents card (its date is a last working day, not a renewal deadline)', async () => {
    const row = (id: string, key: string) => ({ id, expiry_date: '2026-06-20', document_types: { label: key, key }, employees: { full_name: 'Juan Cruz', status: 'on_duty', detachment_id: 'd1' } })
    mocks.rows = [row('r1', 'nbi_clearance'), row('r2', 'resignation_letter')]
    const docs = await getExpiringDocsForDetachments(['d1'])
    expect(docs.map((d) => d.id)).toEqual(['r1'])
  })
})
