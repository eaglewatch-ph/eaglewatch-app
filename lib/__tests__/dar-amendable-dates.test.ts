import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
const requireSupervisorOrAdmin = vi.fn()
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: () => requireSupervisorOrAdmin() }))

import { darAmendableDates, DAR_AMENDABLE_ERROR } from '../dar-scope'

const amend = async (args: { detachmentIds: string[]; dates: string[] }) =>
  (await darAmendableDates(fakeSupabase(), args)).byDetachment

type Row = Record<string, unknown>
let tables: Record<string, Row[]> = {}
let failTable: string | null = null
let reads: string[] = []

/** Tiny PostgREST fake: honours eq / is / in / lte / gte so the filters under test actually bite. */
function fakeSupabase() {
  return {
    from: (table: string) => {
      reads.push(table)
      const filters: Array<(r: Row) => boolean> = []
      let range: [number, number] | null = null
      const b: Record<string, unknown> = {}
      b.select = () => b
      b.order = () => b
      b.eq = (c: string, v: unknown) => { filters.push((r) => r[c] === v); return b }
      b.is = (c: string, v: unknown) => { filters.push((r) => (r[c] ?? null) === v); return b }
      b.in = (c: string, v: unknown[]) => { filters.push((r) => v.includes(r[c])); return b }
      b.lte = (c: string, v: string) => { filters.push((r) => String(r[c]) <= v); return b }
      b.gte = (c: string, v: string) => { filters.push((r) => String(r[c]) >= v); return b }
      b.range = (f: number, t: number) => { range = [f, t]; return b }
      b.then = (resolve: (v: unknown) => void) => {
        if (failTable === table) return resolve({ data: null, error: { message: 'boom' } })
        const all = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
        return resolve({ data: range ? all.slice(range[0], range[1] + 1) : all, error: null })
      }
      return b
    },
  } as never
}

const DATES = Array.from({ length: 15 }, (_, i) => `2026-06-${String(i + 1).padStart(2, '0')}`)
const sup = (over: Record<string, unknown> = {}) => ({ userId: 'u1', isAdmin: false, detachmentIds: ['d1'], ...over })
const range = (a: string, b: string) => DATES.filter((d) => d >= a && d <= b)

beforeEach(() => {
  requireSupervisorOrAdmin.mockReset()
  failTable = null
  reads = []
  tables = {
    detachments: [{ id: 'd1', batch_id: 'b1' }, { id: 'd2', batch_id: 'b2' }],
    payroll_periods: [],
    dar_supervisor_coverage: [],
  }
})

describe('darAmendableDates', () => {
  it('admin → every date for every id, closed periods INCLUDED, no lock lookup', async () => {
    requireSupervisorOrAdmin.mockResolvedValue({ userId: 'a', isAdmin: true, detachmentIds: [] })
    tables.payroll_periods = [{ batch_id: 'b1', start_date: '2026-06-01', end_date: '2026-06-15', status: 'closed' }]
    const r = await amend({ detachmentIds: ['d1', 'd2'], dates: DATES })
    expect([...(r.get('d1') ?? [])]).toEqual(DATES)
    expect([...(r.get('d2') ?? [])]).toEqual(DATES)
    expect(reads).toEqual([])
  })

  it('SA-only (requireSupervisorOrAdmin throws) → empty map and NO error (nothing to hide)', async () => {
    requireSupervisorOrAdmin.mockRejectedValue(new Error('Forbidden'))
    expect((await darAmendableDates(fakeSupabase(), { detachmentIds: ['d1'], dates: DATES })).error).toBeNull()
    const r = await amend({ detachmentIds: ['d1'], dates: DATES })
    expect(r.size).toBe(0)
  })

  it('primary supervisor → all dates except closed-period dates', async () => {
    requireSupervisorOrAdmin.mockResolvedValue(sup())
    tables.payroll_periods = [
      { batch_id: 'b1', start_date: '2026-06-10', end_date: '2026-06-20', status: 'closed' },
      { batch_id: 'b1', start_date: '2026-05-01', end_date: '2026-06-02', status: 'open' },   // open: no lock
      { batch_id: 'b2', start_date: '2026-06-01', end_date: '2026-06-15', status: 'closed' }, // other batch
    ]
    const r = await amend({ detachmentIds: ['d1', 'd2'], dates: DATES })
    expect([...(r.get('d1') ?? [])].sort()).toEqual(range('2026-06-01', '2026-06-09'))
    expect(r.has('d2')).toBe(false)
  })

  it('covering supervisor → exactly the covered window inside the view', async () => {
    requireSupervisorOrAdmin.mockResolvedValue(sup())
    tables.dar_supervisor_coverage = [{
      id: 'c1', detachment_id: 'd2', covering_from: '2026-06-03', covering_until: '2026-06-05', revoked_at: null,
      employees: { user_id: 'u1', linked_user_ids: [] },
    }]
    const r = await amend({ detachmentIds: ['d1', 'd2'], dates: DATES })
    expect([...(r.get('d2') ?? [])].sort()).toEqual(['2026-06-03', '2026-06-04', '2026-06-05'])
    expect(r.get('d1')?.size).toBe(15)
  })

  it('covering via linked_user_ids counts; a coverage row for someone else does not', async () => {
    requireSupervisorOrAdmin.mockResolvedValue(sup())
    tables.dar_supervisor_coverage = [
      { id: 'c1', detachment_id: 'd2', covering_from: '2026-06-03', covering_until: '2026-06-04', revoked_at: null,
        employees: { user_id: 'other', linked_user_ids: ['u1'] } },
      { id: 'c2', detachment_id: 'd3', covering_from: '2026-06-01', covering_until: '2026-06-15', revoked_at: null,
        employees: { user_id: 'someone', linked_user_ids: null } },
    ]
    const r = await amend({ detachmentIds: ['d1', 'd2', 'd3'], dates: DATES })
    expect([...(r.get('d2') ?? [])].sort()).toEqual(['2026-06-03', '2026-06-04'])
    expect(r.has('d3')).toBe(false)
  })

  it('a revoked coverage row is ignored', async () => {
    requireSupervisorOrAdmin.mockResolvedValue(sup())
    tables.dar_supervisor_coverage = [{
      id: 'c1', detachment_id: 'd2', covering_from: '2026-06-03', covering_until: '2026-06-05', revoked_at: '2026-06-04T00:00:00Z',
      employees: { user_id: 'u1', linked_user_ids: [] },
    }]
    const r = await amend({ detachmentIds: ['d1', 'd2'], dates: DATES })
    expect(r.has('d2')).toBe(false)
  })

  it('closed periods also lock covered days', async () => {
    requireSupervisorOrAdmin.mockResolvedValue(sup())
    tables.dar_supervisor_coverage = [{
      id: 'c1', detachment_id: 'd2', covering_from: '2026-06-03', covering_until: '2026-06-05', revoked_at: null,
      employees: { user_id: 'u1', linked_user_ids: [] },
    }]
    tables.payroll_periods = [{ batch_id: 'b2', start_date: '2026-06-05', end_date: '2026-06-30', status: 'closed' }]
    const r = await amend({ detachmentIds: ['d2'], dates: DATES })
    expect([...(r.get('d2') ?? [])].sort()).toEqual(['2026-06-03', '2026-06-04'])
  })

  it('a failed read fails closed (nothing amendable) instead of throwing', async () => {
    requireSupervisorOrAdmin.mockResolvedValue(sup())
    failTable = 'payroll_periods'
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const full = await darAmendableDates(fakeSupabase(), { detachmentIds: ['d1'], dates: DATES })
    spy.mockRestore()
    expect(full.byDetachment.size).toBe(0)
    expect(full.error).toBe(DAR_AMENDABLE_ERROR)
    expect(full.error).toMatch(/DAR buttons are hidden/)
  })

  // An admin's "See it as they do" preview (#614): the admin's every-date shortcut showed buttons the officer never gets.
  describe('an admin previewing a supervisor', () => {
    const previewAs = { detachmentIds: ['d1'], employeeIds: ['officer', 'officer-linked'] }
    const cover = (id: string, detachment_id: string, covering_employee_id: string, user_id: string) => ({
      id, detachment_id, covering_employee_id, covering_from: '2026-06-03', covering_until: '2026-06-05', revoked_at: null,
      employees: { user_id, linked_user_ids: [] },
    })
    const preview = async (detachmentIds: string[]) =>
      (await darAmendableDates(fakeSupabase(), { detachmentIds, dates: DATES, previewAs })).byDetachment
    beforeEach(() => {
      requireSupervisorOrAdmin.mockResolvedValue({ userId: 'a', isAdmin: true, detachmentIds: ['d1', 'd2', 'd3'] })
    })

    it('gets the officer\'s own site and covered window, without closed-period dates', async () => {
      tables.payroll_periods = [{ batch_id: 'b1', start_date: '2026-06-10', end_date: '2026-06-20', status: 'closed' }]
      tables.dar_supervisor_coverage = [cover('c1', 'd2', 'officer', 'u-officer')]
      const r = await preview(['d1', 'd2'])
      expect([...(r.get('d1') ?? [])]).toEqual(range('2026-06-01', '2026-06-09'))
      expect([...(r.get('d2') ?? [])]).toEqual(range('2026-06-03', '2026-06-05'))
    })

    // Failure: a window held by the officer's linked record missing from the preview, though they get it signed in.
    it('counts a window held by the officer\'s linked record', async () => {
      tables.dar_supervisor_coverage = [cover('c1', 'd2', 'officer-linked', 'u-officer')]
      const r = await preview(['d2'])
      expect([...(r.get('d2') ?? [])]).toEqual(range('2026-06-03', '2026-06-05'))
    })

    it('gets nothing at a site the officer neither owns nor covers, even one the admin covers', async () => {
      tables.dar_supervisor_coverage = [cover('c1', 'd3', 'admin-emp', 'a')]
      const r = await preview(['d2', 'd3'])
      expect(r.size).toBe(0)
    })
  })

  it('a non-admin passing previewAs gets nothing extra', async () => {
    requireSupervisorOrAdmin.mockResolvedValue(sup())
    tables.dar_supervisor_coverage = [{
      id: 'c1', detachment_id: 'd3', covering_employee_id: 'officer', covering_from: '2026-06-01', covering_until: '2026-06-15',
      revoked_at: null, employees: { user_id: 'someone', linked_user_ids: [] },
    }]
    const { byDetachment } = await darAmendableDates(fakeSupabase(), {
      detachmentIds: ['d1', 'd2', 'd3'], dates: DATES, previewAs: { detachmentIds: ['d2'], employeeIds: ['officer'] },
    })
    expect([...byDetachment.keys()]).toEqual(['d1'])
  })

  it('no dates or no ids → empty map without reading', async () => {
    requireSupervisorOrAdmin.mockResolvedValue(sup())
    expect((await amend({ detachmentIds: ['d1'], dates: [] })).size).toBe(0)
    expect((await amend({ detachmentIds: [], dates: DATES })).size).toBe(0)
    expect(reads).toEqual([])
  })
})
