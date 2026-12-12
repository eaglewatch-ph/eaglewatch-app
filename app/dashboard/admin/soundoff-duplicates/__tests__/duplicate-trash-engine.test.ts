import { beforeEach, describe, expect, it, vi } from 'vitest'

// R1-B2: the duplicate-page deletes of SA rows are judged by the duty engine as a `trash_many` hypothetical BEFORE any RPC call (the page
// offers Delete for same-day pairs hours apart, so the "duplicate" may be a real second duty: Start 08:00, End 12:00, Start 16:00, End
// 20:00). The engine refuses -> fixed copy naming what would break, no RPC call, nothing audited. The RPC's own refusal
// (sa_duplicate_not_interchangeable) maps to fixed copy, never the token; keep-earliest reports the rows the database skipped.
let saRows: Array<Record<string, unknown>> = []
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'me' } } }) },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { status: 'active', roles: ['super_admin'] } }) }) }) }),
  }),
}))
const rpc = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({ rpc, from: () => ({ select: () => ({ in: () => ({ is: async () => ({ data: saRows, error: null }) }) }) }) }),
}))
const audited: string[] = []
vi.mock('@/lib/audit-log', () => ({
  AUDIT_ACTIONS: { soundoff_duplicate: { resolve: 'soundoff_duplicate.resolve' } },
  logAuditEvent: async (e: { resourceId: string }) => { audited.push(e.resourceId) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/sa-payroll/periods', async (orig) => ({ ...(await orig<typeof import('@/lib/sa-payroll/periods')>()), readSaPeriods: async () => ({ ok: true, periods: [] }) }))
vi.mock('@/lib/sa-payroll/corrections/settled-window', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/corrections/settled-window')>()),
  settledPeriodsForInstants: async () => ({ ok: true, codes: [] }),
}))
const prepare = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/corrections/guard-prepare', () => ({ prepareGuardedChange: prepare }))

import { keepEarliestDeleteRest, resolveDuplicate } from '../actions'
import { DUPLICATE_NOT_INTERCHANGEABLE_MESSAGE, guardedChangeRefusalMessage } from '@/lib/sa-payroll/soundoff-guard-errors'

const KEEP = '11111111-1111-4111-8111-111111111111'
const SECOND_START = '22222222-2222-4222-8222-222222222222'
const COPY = '33333333-3333-4333-8333-333333333333'
const row = (id: string, at: string) => ({ id, sa_id: 'sa1', submitted_at: at, type: 'start', status: 'on_duty', shift: 'DS' })
const ENGINE_NO = { ok: false, reason: 'engine', error: guardedChangeRefusalMessage(['orphan_end']), kinds: ['orphan_end'] }

beforeEach(() => {
  rpc.mockReset(); audited.length = 0
  saRows = [row(SECOND_START, '2026-05-20T08:00:00Z')]
  prepare.mockReset().mockResolvedValue({ ok: true, fingerprint: 'fp', ts: [] })
})

describe('resolveDuplicate (SA): the duty engine judges the delete first', () => {
  it('asks the engine for a trash_many of exactly the named row, on the right SA', async () => {
    rpc.mockResolvedValue({ data: 'deleted', error: null })
    expect(await resolveDuplicate({ source: 'sa', deleteId: SECOND_START })).toEqual({ ok: true })
    expect(prepare).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      saId: 'sa1', change: { kind: 'trash_many', ids: [SECOND_START] },
      named: [expect.objectContaining({ id: SECOND_START, type: 'start', deleted_at: null })],
    }))
  })
  it('engine refuses (the delete would orphan the 20:00 End) -> fixed copy naming what would break; NO rpc call, nothing audited', async () => {
    prepare.mockResolvedValue(ENGINE_NO)
    const res = await resolveDuplicate({ source: 'sa', deleteId: SECOND_START })
    expect(res).toEqual({ ok: false, error: guardedChangeRefusalMessage(['orphan_end']) })
    expect((res as { error: string }).error).toContain('End of Duty with no Start')
    expect(rpc).not.toHaveBeenCalled()
    expect(audited).toEqual([])
  })
  it('a read failure of the engine inputs fails closed with the fixed read-failed copy; NO rpc call', async () => {
    prepare.mockResolvedValue({ ok: false, reason: 'read_failed', error: "Couldn't read this SA's sound-offs — nothing was changed. Try again." })
    expect(await resolveDuplicate({ source: 'sa', deleteId: SECOND_START })).toEqual({ ok: false, error: "Couldn't read this SA's sound-offs — nothing was changed. Try again." })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('an incomplete row (no type) fails closed; the engine is not asked', async () => {
    saRows = [{ id: SECOND_START, sa_id: 'sa1', submitted_at: '2026-05-20T08:00:00Z', type: null, status: 'on_duty', shift: 'DS' }]
    const res = await resolveDuplicate({ source: 'sa', deleteId: SECOND_START })
    expect(res.ok).toBe(false)
    expect(prepare).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })
  it('the guard side never asks the engine', async () => {
    rpc.mockResolvedValue({ data: 'deleted', error: null })
    expect(await resolveDuplicate({ source: 'guard', deleteId: SECOND_START })).toEqual({ ok: true })
    expect(prepare).not.toHaveBeenCalled()
  })
  it('the RPC refusing a non-interchangeable copy under the lock (the engine pre-check lost a race) maps to fixed copy, never the token', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'sa_duplicate_not_interchangeable', details: null, hint: null } })
    const res = await resolveDuplicate({ source: 'sa', deleteId: SECOND_START })
    expect(res).toEqual({ ok: false, error: DUPLICATE_NOT_INTERCHANGEABLE_MESSAGE })
    expect(JSON.stringify(res)).not.toContain('sa_duplicate_not_interchangeable')
    expect(audited).toEqual([])
  })
})

describe('keepEarliestDeleteRest (SA): the duty engine judges the whole delete set first', () => {
  it('engine refuses -> fixed copy, NO rpc call; the trash_many names every row to delete', async () => {
    saRows = [row(COPY, '2026-05-20T00:00:05Z'), row(SECOND_START, '2026-05-20T08:00:00Z')]
    prepare.mockResolvedValue(ENGINE_NO)
    expect(await keepEarliestDeleteRest({ source: 'sa', keepId: KEEP, deleteIds: [COPY, SECOND_START] }))
      .toEqual({ ok: false, error: guardedChangeRefusalMessage(['orphan_end']) })
    expect(prepare).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ change: { kind: 'trash_many', ids: [COPY, SECOND_START] } }))
    expect(rpc).not.toHaveBeenCalled()
  })
  it('rows the database skipped as not interchangeable come back as skippedOtherIds (left for a person), not as deleted', async () => {
    saRows = [row(COPY, '2026-05-20T00:00:05Z'), row(SECOND_START, '2026-05-20T08:00:00Z')]
    rpc.mockResolvedValue({ data: { status: 'ok', kept_id: KEEP, deleted_ids: [COPY], skipped_edited_ids: [], skipped_not_interchangeable_ids: [SECOND_START] }, error: null })
    expect(await keepEarliestDeleteRest({ source: 'sa', keepId: KEEP, deleteIds: [COPY, SECOND_START] }))
      .toEqual({ ok: true, deletedIds: [COPY], skippedEditedIds: [], skippedOtherIds: [SECOND_START] })
    expect(audited).toEqual([COPY])
  })
  it('the RPC error sa_duplicate_not_interchangeable maps to fixed copy', async () => {
    saRows = [row(COPY, '2026-05-20T00:00:05Z')]
    rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'sa_duplicate_not_interchangeable', details: null, hint: null } })
    expect(await keepEarliestDeleteRest({ source: 'sa', keepId: KEEP, deleteIds: [COPY] })).toEqual({ ok: false, error: DUPLICATE_NOT_INTERCHANGEABLE_MESSAGE })
  })
})
