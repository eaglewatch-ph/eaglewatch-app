import { beforeEach, describe, expect, it, vi } from 'vitest'

// The duplicate actions vs a settled payroll period (migration 20261020100001): the SA side refuses up front (padded, read-only
// pre-filter) with the period copy, maps a raced sa_settled_window from the RPC to the same copy, and quick repeats report the
// settled SA rows the database skipped as `skipped`. The guard side is untouched.
type Row = { id?: string; sa_id: string | null; submitted_at: string | null; type?: string; status?: string; shift?: string | null }
let saRows: Row[] = []
let saReadError: unknown = null
const reads: string[][] = []
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'me' } } }) },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { status: 'active', roles: ['super_admin'] } }) }) }) }),
  }),
}))
const rpc = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    rpc,
    from: () => ({ select: () => ({ in: (_c: string, ids: string[]) => { reads.push(ids); return { is: async () => ({ data: saRows, error: saReadError }) } } }) }),
  }),
}))
const audited: string[] = []
vi.mock('@/lib/audit-log', () => ({
  AUDIT_ACTIONS: { soundoff_duplicate: { resolve: 'soundoff_duplicate.resolve' } },
  logAuditEvent: async (e: { resourceId: string }) => { audited.push(e.resourceId) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const readSaPeriods = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/periods', async (orig) => ({ ...(await orig<typeof import('@/lib/sa-payroll/periods')>()), readSaPeriods }))
const settledPeriodsForInstants = vi.hoisted(() => vi.fn())
// the duty-engine pre-check (R1-B2) is proved in duplicate-trash-engine.test.ts; here it always passes
const prepare = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/corrections/guard-prepare', () => ({ prepareGuardedChange: prepare }))
vi.mock('@/lib/sa-payroll/corrections/settled-window', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/corrections/settled-window')>()),
  settledPeriodsForInstants,
}))

import { deleteQuickRepeats, keepEarliestDeleteRest, resolveDuplicate } from '../actions'
import { settledPeriodMessage } from '@/lib/sa-payroll/soundoff-guard-errors'
import { SUBMITTED_WINDOW_UNKNOWN } from '@/lib/sa-payroll/submitted-window'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const C = '33333333-3333-4333-8333-333333333333'
const raised = { code: 'P0001', message: 'sa_settled_window', details: '2026-10-A', hint: null }

beforeEach(() => {
  rpc.mockReset(); audited.length = 0; reads.length = 0
  saRows = [{ id: A, sa_id: 'sa1', submitted_at: '2026-05-10T01:00:00Z', type: 'start', status: 'on_duty', shift: 'DS' }]; saReadError = null
  prepare.mockReset().mockResolvedValue({ ok: true, fingerprint: 'fp', ts: [] })
  readSaPeriods.mockReset().mockResolvedValue({ ok: true, periods: [] })
  settledPeriodsForInstants.mockReset().mockResolvedValue({ ok: true, codes: [] })
})

describe('resolveDuplicate (SA) vs a settled period', () => {
  it('refuses up front with the period copy; the RPC is never called and nothing is audited', async () => {
    settledPeriodsForInstants.mockResolvedValue({ ok: true, codes: ['2026-10-A'] })
    expect(await resolveDuplicate({ source: 'sa', deleteId: A })).toEqual({ ok: false, error: settledPeriodMessage('2026-10-A') })
    expect(rpc).not.toHaveBeenCalled()
    expect(audited).toEqual([])
  })
  it('checks the row\'s own SA and instant', async () => {
    await resolveDuplicate({ source: 'sa', deleteId: A }).catch(() => {})
    expect(settledPeriodsForInstants).toHaveBeenCalledWith(expect.anything(), 'sa1', ['2026-05-10T01:00:00Z'], [])
  })
  it('fails closed when the rows or the periods cannot be read', async () => {
    saReadError = { message: 'boom' }
    expect(await resolveDuplicate({ source: 'sa', deleteId: A })).toEqual({ ok: false, error: SUBMITTED_WINDOW_UNKNOWN })
    saReadError = null
    readSaPeriods.mockResolvedValue({ ok: false })
    expect(await resolveDuplicate({ source: 'sa', deleteId: A })).toEqual({ ok: false, error: SUBMITTED_WINDOW_UNKNOWN })
    settledPeriodsForInstants.mockResolvedValue({ ok: false })
    readSaPeriods.mockResolvedValue({ ok: true, periods: [] })
    expect(await resolveDuplicate({ source: 'sa', deleteId: A })).toEqual({ ok: false, error: SUBMITTED_WINDOW_UNKNOWN })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('maps a RACED sa_settled_window from the RPC to the same copy, never the raw token', async () => {
    rpc.mockResolvedValue({ data: null, error: raised })
    const res = await resolveDuplicate({ source: 'sa', deleteId: A })
    expect(res).toEqual({ ok: false, error: settledPeriodMessage('2026-10-A') })
    expect(JSON.stringify(res)).not.toContain('sa_settled_window')
    expect(audited).toEqual([])
  })
  it('any other RPC error keeps the old fixed text', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'permission denied' } })
    expect(await resolveDuplicate({ source: 'sa', deleteId: A })).toEqual({ ok: false, error: 'Could not delete this sound-off — nothing was changed. Try again.' })
  })
  it('the guard side is untouched: no pre-read, no settled check', async () => {
    rpc.mockResolvedValue({ data: 'deleted', error: null })
    expect(await resolveDuplicate({ source: 'guard', deleteId: A })).toEqual({ ok: true })
    expect(reads).toEqual([])
    expect(settledPeriodsForInstants).not.toHaveBeenCalled()
  })
})

describe('keepEarliestDeleteRest (SA) vs a settled period', () => {
  it('refuses up front when any of the copies sits in a settled period; groups instants per SA', async () => {
    saRows = [{ sa_id: 'sa1', submitted_at: 'T1' }, { sa_id: 'sa1', submitted_at: 'T2' }, { sa_id: 'sa2', submitted_at: 'T3' }]   // settled refusal comes before the engine step
    settledPeriodsForInstants.mockImplementation(async (_a: unknown, sa: string) => ({ ok: true, codes: sa === 'sa2' ? ['2026-10-B'] : [] }))
    expect(await keepEarliestDeleteRest({ source: 'sa', keepId: A, deleteIds: [B, C] }))
      .toEqual({ ok: false, error: settledPeriodMessage('2026-10-B') })
    expect(settledPeriodsForInstants).toHaveBeenCalledWith(expect.anything(), 'sa1', ['T1', 'T2'], [])
    expect(rpc).not.toHaveBeenCalled()
  })
  it('maps a raced sa_settled_window to the period copy', async () => {
    rpc.mockResolvedValue({ data: null, error: raised })
    expect(await keepEarliestDeleteRest({ source: 'sa', keepId: A, deleteIds: [B] })).toEqual({ ok: false, error: settledPeriodMessage('2026-10-A') })
    expect(audited).toEqual([])
  })
})

describe('deleteQuickRepeats', () => {
  it('reports the settled SA rows the database skipped as `skipped` (only the unsettled ones are deleted and audited)', async () => {
    rpc.mockResolvedValue({ data: [{ source: 'sa', deleted_id: B, kept_id: A }], error: null })
    expect(await deleteQuickRepeats({ deleteIds: [B, C] })).toEqual({ ok: true, deleted: 1, skipped: 1 })
    expect(audited).toEqual([B])
    expect(settledPeriodsForInstants).not.toHaveBeenCalled()   // the DB decides, under the lock
  })
  it('maps a raced sa_settled_window to the period copy', async () => {
    rpc.mockResolvedValue({ data: null, error: raised })
    expect(await deleteQuickRepeats({ deleteIds: [B] })).toEqual({ ok: false, error: settledPeriodMessage('2026-10-A') })
  })
})
