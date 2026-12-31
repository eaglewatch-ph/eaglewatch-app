import { beforeEach, describe, it, expect, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ rows: [] as any[] }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    // Filters on the document-type key and the renewal marker, and caps a reply at 1,000 rows, as PostgREST does.
    from: () => {
      let rows = mocks.rows
      let from = 0
      let to = 999
      const q: any = {}
      for (const m of ['select', 'not', 'gte', 'lte', 'order']) q[m] = () => q
      q.in = (col: string, vs: string[]) => {
        if (col === 'document_types.key') rows = rows.filter((r) => vs.includes(r.document_types.key))
        return q
      }
      q.is = (col: string, v: null) => { rows = rows.filter((r) => (r[col] ?? null) === v); return q }
      q.range = (a: number, b: number) => { from = a; to = b; return q }
      q.then = (res: (r: unknown) => unknown) => Promise.resolve({ data: rows.slice(from, Math.min(to + 1, from + 1000)), error: null }).then(res)
      return q
    },
  }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-06-11' }))
import { getExpiringDocsForDetachments } from '../fetchers/expiring-docs'

const row = (id: string, key: string, over: Record<string, unknown> = {}) => ({
  id, expiry_date: '2026-06-20', pending_renewal_id: null, document_types: { label: key, key },
  employees: { full_name: 'Juan Cruz', status: 'on_duty', detachment_id: 'd1' }, ...over,
})

describe('getExpiringDocsForDetachments', () => {
  beforeEach(() => { mocks.rows = [] })

  it('leaves a resignation letter out of the supervisor Expiring Documents card (its date is a last working day, not a renewal deadline)', async () => {
    mocks.rows = [row('r1', 'nbi_clearance'), row('r2', 'resignation_letter')]
    const docs = await getExpiringDocsForDetachments(['d1'])
    expect(docs.map((d) => d.id)).toEqual(['r1'])
  })

  // Failure caught: a to-do row for a paper already under renewal review, or of a type the linked 201 list never shows.
  it('lists only what the 201 Files expiring list chases: 201 document types with no renewal under review', async () => {
    mocks.rows = [row('r1', 'drug_test'), row('r2', 'medical_cert', { pending_renewal_id: 'p1' }), row('r3', 'company_id')]
    const docs = await getExpiringDocsForDetachments(['d1'])
    expect(docs.map((d) => d.id)).toEqual(['r1'])
  })

  // Failure caught: the total and the 7-day urgency stop at PostgREST's 1,000 rows.
  it('pages past 1,000 documents', async () => {
    mocks.rows = Array.from({ length: 1001 }, (_, i) => row(`r${i}`, 'nbi_clearance'))
    expect(await getExpiringDocsForDetachments(['d1'])).toHaveLength(1001)
  })
})
