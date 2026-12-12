import { beforeEach, describe, expect, it, vi } from 'vitest'

// loadDetachmentDocRows feeds the Overview drill, the detachment page / PDF / Excel and the supervisors' chase list. A failed read must come
// back as `unavailable`, never as "no expired documents" or an all-missing sheet. The employees read was already covered; these pin the
// document-records read (the larger one), including a failure in only one chunk of a big site.
const h = vi.hoisted(() => {
  const mkEmp = (i: number) => ({
    id: `g${i}`, full_name: `Guard ${i}`, guard_code: String(1000 + i), position: 'Security Guard', status: 'on_duty',
    employee_type: 'guard', detachment_id: 'd1', license_expiry_date: null, detachments: { name: 'Alpha' },
  })
  return {
    mkEmp,
    state: { empRows: [] as ReturnType<typeof mkEmp>[], empError: null as unknown, empStatusZero: false, failChunkWith: null as string | null, failAsStatusZero: false, recordCalls: 0 },
  }
})

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => ({
      select: () => {
        if (table === 'employees') {
          const q: any = {
            eq: () => q,
            not: () => q,
            limit: async () => (h.state.empStatusZero
              ? { data: null, error: null, status: 0 }
              : { data: h.state.empError ? null : h.state.empRows, error: h.state.empError, status: 200 }),
          }
          return q
        }
        // employee_document_records: the chunk's .in('employee_id', ids) is the first .in(); the query is thenable.
        let ids: string[] = []
        const q: any = {
          in: (col: string, v: string[]) => { if (col === 'employee_id') ids = v; return q },
          not: () => q,
          lt: () => q,
          is: () => q,
          then: (resolve: (v: unknown) => unknown) => {
            h.state.recordCalls += 1
            const failed = h.state.failChunkWith !== null && ids.includes(h.state.failChunkWith)
            if (failed && h.state.failAsStatusZero) return Promise.resolve({ data: null, error: null, status: 0 }).then(resolve)
            return Promise.resolve(failed ? { data: null, error: { message: 'boom' } } : { data: [], error: null }).then(resolve)
          },
        }
        return q
      },
    }),
  }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-09' }))

import { loadDetachmentDocRows } from '../queries'

const TYPE_MAP = new Map([['t-nbi', 'nbi_clearance' as const]])

beforeEach(() => {
  h.state.empRows = Array.from({ length: 3 }, (_, i) => h.mkEmp(i))
  h.state.empError = null
  h.state.empStatusZero = false
  h.state.failChunkWith = null
  h.state.failAsStatusZero = false
  h.state.recordCalls = 0
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('loadDetachmentDocRows: a failed read is unavailable, never an empty or all-missing result', () => {
  it('employees read fine + records read errors -> unavailable (not "no expired documents", not an all-missing sheet)', async () => {
    h.state.failChunkWith = 'g0'
    const res = await loadDetachmentDocRows('d1', '2026-11-09', TYPE_MAP)
    expect(res.unavailable).toBe(true)
    expect(res.rows).toEqual([])
    expect(res.expired).toEqual([])
    expect(res.missing).toEqual([])
  })

  it('a failure in only ONE chunk of a big site (more than 50 guards) is still unavailable, not a partial sheet', async () => {
    h.state.empRows = Array.from({ length: 60 }, (_, i) => h.mkEmp(i))
    h.state.failChunkWith = 'g55' // second chunk
    const res = await loadDetachmentDocRows('d1', '2026-11-09', TYPE_MAP)
    expect(h.state.recordCalls).toBe(2)
    expect(res.unavailable).toBe(true)
    expect(res.rows).toEqual([])
  })

  it('a chunk that resolves { data: null, error: null, status: 0 } (network failure) is unavailable, not an empty chunk', async () => {
    h.state.failChunkWith = 'g0'
    h.state.failAsStatusZero = true
    const res = await loadDetachmentDocRows('d1', '2026-11-09', TYPE_MAP)
    expect(res.unavailable).toBe(true)
    expect(res.rows).toEqual([])
    expect(res.missing).toEqual([])
  })

  it('both reads fine -> a normal result (no unavailable flag)', async () => {
    const res = await loadDetachmentDocRows('d1', '2026-11-09', TYPE_MAP)
    expect(res.unavailable).toBeUndefined()
    expect(res.rows.length).toBe(3)
  })

  it('the employees read failing is still unavailable', async () => {
    h.state.empError = { message: 'down' }
    const res = await loadDetachmentDocRows('d1', '2026-11-09', TYPE_MAP)
    expect(res.unavailable).toBe(true)
  })

  it('an employees read that resolves { data: null, error: null, status: 0 } (network failure) is unavailable, not "nobody to chase"', async () => {
    h.state.empStatusZero = true
    const res = await loadDetachmentDocRows('d1', '2026-11-09', TYPE_MAP)
    expect(res.unavailable).toBe(true)
    expect(res.rows).toEqual([])
    expect(h.state.recordCalls).toBe(0)
  })
})
