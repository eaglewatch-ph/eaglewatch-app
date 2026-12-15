import { beforeEach, describe, expect, it, vi } from 'vitest'

// The bulk chase pack reads the whole roster and every document record through fetchAllRows, which THROWS on any failed page (an error, or
// a request that never reached the server). Pin that a failed records read, including a LATER page, rejects: the loader never returns an
// empty or partial pack for it (both print-pack routes turn the rejection into status 500: plain text from the Excel route, a small HTML page from the PDF route).
const h = vi.hoisted(() => ({
  empCount: 1,
  recordsFail: null as null | { onCall: number; result: unknown },
  recordCalls: 0,
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => ({
      select: () => {
        const q: any = {
          eq: () => q,
          not: () => q,
          in: () => q,
          order: () => q,
          range: async (from: number, to: number) => {
            if (table === 'employees') {
              const n = Math.max(0, Math.min(to - from + 1, h.empCount - from))
              const data = Array.from({ length: n }, (_, i) => ({
                id: `g${from + i}`, full_name: `Guard ${from + i}`, guard_code: String(1000 + from + i), position: 'Security Guard', status: 'on_duty',
                employee_type: 'guard', detachment_id: 'd1', license_expiry_date: null, detachments: { name: 'Alpha' },
              }))
              return { data, error: null, status: 200 }
            }
            h.recordCalls += 1
            if (h.recordsFail && h.recordCalls === h.recordsFail.onCall) return h.recordsFail.result
            // Page 1 is full (1000 rows) so a second page is requested; later pages are empty.
            const full = h.recordCalls === 1
            const data = full ? Array.from({ length: 1000 }, () => ({ employee_id: 'nobody', document_type_id: 't-nbi', expiry_date: '2026-01-01', pending_renewal_id: null })) : []
            return { data, error: null, status: 200 }
          },
        }
        return q
      },
    }),
  }),
}))
vi.mock('@/lib/doc201/read', () => ({
  getDoc201TypeMap: async () => new Map([['t-nbi', 'nbi_clearance']]),
  getDoc201EventTypeMap: async () => new Map(),
  getDoc201Records: async () => [],
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-09' }))

import { loadAllDetachmentDocRows } from '../queries'

beforeEach(() => {
  h.empCount = 1
  h.recordsFail = null
  h.recordCalls = 0
})

describe('loadAllDetachmentDocRows: a failed records read is never an empty or partial pack', () => {
  it('both reads fine -> groups come back', async () => {
    const groups = await loadAllDetachmentDocRows('2026-11-09')
    expect(groups.length).toBeGreaterThan(0)
  })

  it('the first records page errors -> rejects', async () => {
    h.recordsFail = { onCall: 1, result: { data: null, error: { message: 'boom' }, status: 500 } }
    await expect(loadAllDetachmentDocRows('2026-11-09')).rejects.toThrow()
  })

  it('a LATER records page errors -> rejects (no partial pack)', async () => {
    h.recordsFail = { onCall: 2, result: { data: null, error: { message: 'boom' }, status: 500 } }
    await expect(loadAllDetachmentDocRows('2026-11-09')).rejects.toThrow()
    expect(h.recordCalls).toBe(2)
  })

  it('a records request that never reached the server (status 0, no error) -> rejects, not an empty read', async () => {
    h.recordsFail = { onCall: 1, result: { data: null, error: null, status: 0 } }
    await expect(loadAllDetachmentDocRows('2026-11-09')).rejects.toThrow()
  })
})
