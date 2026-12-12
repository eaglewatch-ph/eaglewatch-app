import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MovementRecordsParams } from './records-params'

// The Records tab shares resolveGuardSearch with the Queue. Now that the
// resolver FAILS CLOSED (throws when a guard-code lookup errors), the Records
// reader must not let that become "no filter" (every record) or "no matches":
// it returns no rows plus a short error the page renders.

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  viewQueried: false,
  viewResult: { data: [] as unknown[] | null, count: 0 as number | null, error: null as unknown, status: undefined as number | undefined } as { data: unknown[] | null; count: number | null; error: unknown; status?: number },
}))

vi.mock('./guard-search', () => ({
  resolveGuardSearch: mocks.resolve,
  applyGuardSearch: (q: unknown) => q,
}))
vi.mock('./resolve-user-names', () => ({ resolveUserNames: vi.fn(async () => new Map()) }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: vi.fn(async () => new Map()) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: vi.fn((table: string) => {
      if (table === 'v_guard_movement_queue') mocks.viewQueried = true
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'overlaps', 'order', 'eq', 'gte', 'lte', 'not', 'in', 'range']) b[m] = vi.fn(() => b)
      b.then = (resolve: (v: unknown) => unknown) =>
        resolve(table === 'v_guard_movement_queue' ? mocks.viewResult : { data: [], count: 0, error: null })
      return b
    }),
  })),
}))

import { loadMovementRecords, GUARD_SEARCH_FAILED_MESSAGE, RECORDS_LOAD_FAILED_MESSAGE } from './records-query'

const params = {
  q: 'cruz', det: '', type: '', status: '', startDate: '', endDate: '',
  trainingGap: false, page: 1, pageSize: 50, sort: null,
} as never as MovementRecordsParams

beforeEach(() => {
  mocks.viewQueried = false
  mocks.viewResult = { data: [], count: 0, error: null, status: undefined }
  mocks.resolve.mockReset()
})

describe('loadMovementRecords — guard search fails closed', () => {
  it('a failed guard-code lookup returns no rows + a short error, and never queries the view unfiltered', async () => {
    mocks.resolve.mockRejectedValue(new Error('Guard search failed'))
    const r = await loadMovementRecords({ params })
    expect(r).toEqual({ rows: [], total: 0, error: GUARD_SEARCH_FAILED_MESSAGE })
    expect(mocks.viewQueried).toBe(false)
  })

  it('success is unchanged: the view is queried and no error is set', async () => {
    mocks.resolve.mockResolvedValue({ tokens: ['cruz'], codeIds: [[]] })
    const r = await loadMovementRecords({ params })
    expect(mocks.viewQueried).toBe(true)
    expect(r.error).toBeUndefined()
    expect(r).toMatchObject({ rows: [], total: 0 })
  })
})

describe('loadMovementRecords — the list read itself', () => {
  beforeEach(() => mocks.resolve.mockResolvedValue({ tokens: [], codeIds: [] }))

  it('a failed list read returns an error, not "0 records" (the page would show an all-clear)', async () => {
    mocks.viewResult = { data: null as never, count: null, error: { code: 'XX000' } }
    const r = await loadMovementRecords({ params })
    expect(r.error).toBe(RECORDS_LOAD_FAILED_MESSAGE)
    expect(r).toMatchObject({ rows: [], total: 0 })
  })

  it('a status-0 network failure (null data, no error) is a failed read, not zero records', async () => {
    mocks.viewResult = { data: null, count: null, error: null, status: 0 }
    const r = await loadMovementRecords({ params })
    expect(r.error).toBe(RECORDS_LOAD_FAILED_MESSAGE)
    expect(r).toMatchObject({ rows: [], total: 0 })
  })

  it('an empty successful read is total 0 with no error', async () => {
    const r = await loadMovementRecords({ params })
    expect(r.error).toBeUndefined()
    expect(r.total).toBe(0)
  })

  it('a discipline-case return row carries rbtd_is_discipline_case so the status widget asks for the note', async () => {
    mocks.viewResult = {
      data: [{ id: 'm1', movement_type: 'request_back_to_duty', review_status: 'pending', guard_id: 'g1', rbtd_is_discipline_case: true, rbtd_violation_count: 3, effective_date: '2026-11-01', created_at: '2026-11-01T00:00:00Z' }],
      count: 1,
      error: null,
    }
    const r = await loadMovementRecords({ params })
    expect(r.rows[0].rbtd_is_discipline_case).toBe(true)
    expect(r.rows[0].rbtd_violation_count).toBe(3)
  })
})
