import { describe, it, expect, vi, beforeEach } from 'vitest'
import { TERMINATION_COPY as C } from '@/lib/detachments/termination'

const m = vi.hoisted(() => ({
  insert: vi.fn(),
  upsert: vi.fn(),
  gate: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin' })) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: m.gate }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { idof: {} }, logAuditEvent: vi.fn() }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-07', getRequestNow: () => Date.parse('2026-10-07T04:00:00Z') }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'admin' } } }) } })),
}))
vi.mock('@/lib/idof-import/plan-server', () => ({
  buildPlanFromRows: vi.fn(async () => ({ unmatched: [] })),
  normalizeSite: (s: string) => s.toLowerCase(),
}))
vi.mock('@/lib/idof-import/parse', () => ({ parseHistoryCsv: vi.fn() }))
vi.mock('@/lib/idof-import/commit', () => ({ commitPlan: vi.fn() }))
vi.mock('@/lib/idof-import/revert', () => ({ revertRun: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === 'detachments') {
        return { insert: (row: unknown) => { m.insert(row); return { select: () => ({ single: async () => ({ data: { id: 'det-1' }, error: null }) }) } } }
      }
      if (table === 'idof_import_aliases') return { upsert: async (row: unknown) => { m.upsert(row); return { error: null } } }
      // idof_import_runs (replan)
      return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'run-1', status: 'previewed', parsed_payload: [] } }) }) }) }
    },
  }),
}))

import { createTerminatedSiteStub } from '../actions'

const base = { runId: 'run-1', site: 'Old Site', area: 'NCR', city: 'Manila' }

beforeEach(() => {
  vi.clearAllMocks()
  m.gate.mockResolvedValue({ ok: true })
})

describe('createTerminatedSiteStub termination date', () => {
  it('refuses a missing date and inserts nothing', async () => {
    expect(await createTerminatedSiteStub({ ...base, endDate: '' })).toEqual({ error: C.needDate })
    expect(m.insert).not.toHaveBeenCalled()
  })
  it('refuses a future date and inserts nothing', async () => {
    expect(await createTerminatedSiteStub({ ...base, endDate: '2026-10-08' })).toEqual({ error: C.future })
    expect(m.insert).not.toHaveBeenCalled()
  })
  it('accepts today (PHT) and a valid past date, inserting end_date', async () => {
    const res = await createTerminatedSiteStub({ ...base, endDate: '2024-02-29' })
    expect(res).toMatchObject({ ok: true })
    expect(m.insert).toHaveBeenCalledWith(expect.objectContaining({ status: 'terminated', end_date: '2024-02-29' }))
    m.insert.mockClear()
    await createTerminatedSiteStub({ ...base, endDate: '2026-10-07' })
    expect(m.insert).toHaveBeenCalledWith(expect.objectContaining({ end_date: '2026-10-07' }))
  })
})
