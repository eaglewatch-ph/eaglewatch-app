import { describe, it, expect, vi, beforeEach } from 'vitest'

const B = '1b4e28ba-2fa1-11d2-883f-0016d3cca427'

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
  serverFrom: vi.fn(),
  gate: vi.fn(),
  audit: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_name: unknown, handler: (user: { id: string }, input: unknown) => unknown) => (input: unknown) => handler({ id: 'admin' }, input),
}))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin' })) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: mocks.gate }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.audit,
  AUDIT_ACTIONS: { detachment: { status_update: 'su', bulk_status: 'bs', bulk_status_undo: 'bsu', bulk_min_years: 'bm' } },
}))
vi.mock('@/lib/datetime/pht', async () => ({
  ...(await vi.importActual<typeof import('@/lib/datetime/pht')>('@/lib/datetime/pht')),
  todayPHT: () => '2026-10-07',
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-07', getRequestNow: () => Date.parse('2026-10-07T04:00:00Z') }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ rpc: mocks.rpc, from: mocks.from })) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({ from: mocks.serverFrom })) }))

import { updateDetachmentStatus } from '../actions'
import { getCloseStoreActivity } from '../close-warning-actions'
import { bulkUpdateDetachmentStatus, undoDetachmentStatusChange, countDatedTerminated } from '../bulk-actions'
import { TERMINATION_COPY as C, parseStatusUndoToken } from '@/lib/detachments/termination'

const setRow = (over: Partial<{ batch_id: string; changed: number; unchanged: number; stale: number }> = {}) =>
  ({ data: [{ batch_id: B, changed: 1, unchanged: 0, stale: 0, ...over }], error: null })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.gate.mockResolvedValue({ ok: true })
})

describe('updateDetachmentStatus', () => {
  it('refuses a future termination date without calling the RPC', async () => {
    const r = await updateDetachmentStatus('a', 'terminated', { endDate: '2026-10-08' })
    expect(r).toEqual({ ok: false, error: C.future })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('terminates with today (PHT) and returns an undo token for the batch', async () => {
    mocks.rpc.mockResolvedValueOnce(setRow())
    const r = await updateDetachmentStatus('a', 'terminated', { endDate: '2026-10-07', expectedStatus: 'operational' })
    expect(mocks.rpc).toHaveBeenCalledWith('set_detachment_status', expect.objectContaining({
      p_ids: ['a'], p_status: 'terminated', p_end_date: '2026-10-07', p_expected_status: 'operational',
    }))
    expect(r.ok).toBe(true)
    if (r.ok) expect(parseStatusUndoToken(r.undoToken!)).toBe(B)
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
      resourceId: 'a', metadata: expect.objectContaining({ batch_id: B, to: 'terminated', end_date: '2026-10-07' }),
    }))
  })

  it('stale: refuses with the changed-since copy and writes no audit', async () => {
    mocks.rpc.mockResolvedValueOnce(setRow({ changed: 0, stale: 1 }))
    const r = await updateDetachmentStatus('a', 'terminated', { endDate: '2026-10-07', expectedStatus: 'operational' })
    expect(r).toEqual({ ok: false, error: C.stale })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('pill (single_post) on a stale tab also refuses with the stale copy', async () => {
    mocks.rpc.mockResolvedValueOnce(setRow({ changed: 0, unchanged: 0, stale: 1 }))
    const r = await updateDetachmentStatus('a', 'single_post', { expectedStatus: 'operational' })
    expect(r).toEqual({ ok: false, error: C.stale })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('an invisible/gone row (nothing changed, unchanged or stale) is "Store not found.", never success', async () => {
    mocks.rpc.mockResolvedValueOnce(setRow({ changed: 0, unchanged: 0, stale: 0 }))
    const r = await updateDetachmentStatus('a', 'operational')
    expect(r).toEqual({ ok: false, error: 'Store not found.' })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('already in that status: ok with no undo token and no audit', async () => {
    mocks.rpc.mockResolvedValueOnce(setRow({ changed: 0, unchanged: 1 }))
    const r = await updateDetachmentStatus('a', 'operational')
    expect(r).toEqual({ ok: true, undoToken: null })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('gate denial throws and never reaches the RPC', async () => {
    mocks.gate.mockResolvedValueOnce({ ok: false, error: 'Read-only' })
    await expect(updateDetachmentStatus('a', 'operational')).rejects.toThrow('Read-only')
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
})

describe('bulkUpdateDetachmentStatus', () => {
  it('terminating needs a date; with one it returns applied + an undo token', async () => {
    const bad = await bulkUpdateDetachmentStatus('terminated', { mode: 'ids', ids: ['a', 'b'] })
    expect(bad).toEqual({ ok: false, error: C.needDate })
    expect(mocks.rpc).not.toHaveBeenCalled()

    mocks.rpc.mockResolvedValueOnce(setRow({ changed: 2 }))
    const r = await bulkUpdateDetachmentStatus('terminated', { mode: 'ids', ids: ['a', 'b'] }, { endDate: '2026-10-07' })
    expect(mocks.rpc).toHaveBeenCalledWith('set_detachment_status', expect.objectContaining({
      p_ids: ['a', 'b'], p_status: 'terminated', p_end_date: '2026-10-07',
    }))
    expect(r).toMatchObject({ ok: true, applied: 2, undo: { token: expect.any(String) } })
    if (r.ok) expect(parseStatusUndoToken(r.undo!.token)).toBe(B)
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ batch_id: B, count: 2 }) }))
  })

  it('M2: the audit row carries the resolved ids next to batch_id (self-contained)', async () => {
    mocks.rpc.mockResolvedValueOnce(setRow({ changed: 2 }))
    await bulkUpdateDetachmentStatus('terminated', { mode: 'ids', ids: ['a', 'b'] }, { endDate: '2026-10-07' })
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ ids: ['a', 'b'], batch_id: B, count: 2 }),
    }))
  })

  it('an active target ignores any endDate: the RPC gets p_end_date null and a future date is not even judged', async () => {
    mocks.rpc.mockResolvedValueOnce(setRow({ changed: 1 }))
    const r = await bulkUpdateDetachmentStatus('operational', { mode: 'ids', ids: ['a'] }, { endDate: '2099-01-01' })
    expect(r).toMatchObject({ ok: true, applied: 1 })
    expect(mocks.rpc).toHaveBeenCalledWith('set_detachment_status', expect.objectContaining({ p_status: 'operational', p_end_date: null }))
  })

  it('a denied gate returns { ok:false } and never reads or writes anything', async () => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'Read-only' })
    expect(await bulkUpdateDetachmentStatus('operational', { mode: 'ids', ids: ['a'] })).toEqual({ ok: false, error: 'Read-only' })
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(mocks.from).not.toHaveBeenCalled()
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('filter mode with a failed read says so (never "applied: 0") and does not call the RPC', async () => {
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'order', 'eq', 'or', 'in']) b[m] = vi.fn(() => b)
    b.range = vi.fn(async () => ({ data: null, error: { message: 'boom' } }))
    mocks.from.mockReturnValue(b)
    expect(await bulkUpdateDetachmentStatus('operational', { mode: 'filter', filter: {}, excludedIds: [] }))
      .toEqual({ ok: false, error: 'Could not read the selection. Try again.' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
})

describe('undoDetachmentStatusChange', () => {
  it('a denied gate returns { ok:false } without calling the RPC', async () => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'Read-only' })
    expect(await undoDetachmentStatusChange(JSON.stringify({ __kind: 'status', batchId: B }))).toEqual({ ok: false, error: 'Read-only' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('rejects a legacy bare-map token as expired without calling the RPC', async () => {
    const r = await undoDetachmentStatusChange(JSON.stringify({ a: 'operational' }))
    expect(r).toEqual({ ok: false, error: C.undoExpired })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it("words a 'not visible' skip from the RPC's own details (end to end through the action)", async () => {
    mocks.rpc.mockResolvedValueOnce({ data: [{ restored: 1, skipped: 1, details: [{ detachment_id: 'b', restored: false, reason: 'not visible' }] }], error: null })
    const r = await undoDetachmentStatusChange(JSON.stringify({ __kind: 'status', batchId: B }))
    expect(r).toEqual({ ok: true, restored: 1, skipped: 1, message: '1 store restored, 1 skipped (no longer visible to you).' })
  })

  it('replays a valid batch and reports restored/skipped', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: [{ restored: 1, skipped: 1, details: [{ detachment_id: 'b', restored: false, reason: 'changed since' }] }], error: null })
    const r = await undoDetachmentStatusChange(JSON.stringify({ __kind: 'status', batchId: B }))
    expect(mocks.rpc).toHaveBeenCalledWith('undo_detachment_status_batch', { p_batch_id: B })
    expect(r).toEqual({ ok: true, restored: 1, skipped: 1, message: '1 store restored, 1 skipped (changed since).' })
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: { batch_id: B, restored: 1, skipped: 1 } }))
  })
})

describe('countDatedTerminated', () => {
  it('counts only terminated stores that carry a date', async () => {
    const rows = [
      { id: 'a', status: 'terminated', end_date: '2026-09-01' },
      { id: 'b', status: 'terminated', end_date: null },
      { id: 'c', status: 'operational', end_date: null },
    ]
    // fetchAllRows pages with .order().range(); one short page ends the loop.
    const builder: Record<string, unknown> = {}
    for (const m of ['select', 'in', 'order']) builder[m] = vi.fn(() => builder)
    builder.range = vi.fn(async () => ({ data: rows, error: null }))
    mocks.from.mockReturnValue(builder)
    expect(await countDatedTerminated({ mode: 'ids', ids: ['a', 'b', 'c'] })).toBe(1)
    expect(mocks.from).toHaveBeenCalledWith('detachments')
  })

  // A fake detachments table behind fetchAllRows: .order().range(from, to) slices a fixed row list. A filter is resolved
  // with the server's client (some presets filter on contact fields).
  function pagedTable(rows: { id: string; status: string; end_date: string | null }[]) {
    const ranges: [number, number][] = []
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'order', 'eq', 'or', 'in']) b[m] = vi.fn(() => b)
    b.range = vi.fn(async (from: number, to: number) => {
      ranges.push([from, to])
      return { data: rows.slice(from, to + 1), error: null }
    })
    mocks.serverFrom.mockReturnValue(b)
    mocks.from.mockImplementation(() => { throw new Error('unexpected read of detachments on the login client') })
    return { ranges, order: b.order as ReturnType<typeof vi.fn> }
  }

  it('filter mode honours excludedIds', async () => {
    pagedTable([
      { id: 'a', status: 'terminated', end_date: '2026-09-01' },
      { id: 'b', status: 'terminated', end_date: '2026-09-02' },
      { id: 'c', status: 'terminated', end_date: null },
      { id: 'd', status: 'operational', end_date: null },
    ])
    expect(await countDatedTerminated({ mode: 'filter', filter: {}, excludedIds: [] })).toBe(2)
    expect(await countDatedTerminated({ mode: 'filter', filter: {}, excludedIds: ['b'] })).toBe(1)
  })

  it('M14: a filter matching more than 1,000 stores is PAGED (two pages, unique id tiebreak), never truncated', async () => {
    const all = Array.from({ length: 1005 }, (_, i) => ({ id: `id-${String(i).padStart(4, '0')}`, status: 'terminated', end_date: '2026-09-01' }))
    const { ranges, order } = pagedTable(all)
    expect(await countDatedTerminated({ mode: 'filter', filter: {}, excludedIds: [] })).toBe(1005)
    expect(ranges).toEqual([[0, 999], [1000, 1999]])
    expect(order).toHaveBeenCalledWith('id', { ascending: true })
    // an exclusion that lives on page 2 is still honoured
    expect(await countDatedTerminated({ mode: 'filter', filter: {}, excludedIds: ['id-1003'] })).toBe(1004)
  })

  it('a denied gate THROWS (the caller cannot mistake a denial for "0 dated stores")', async () => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'Read-only' })
    await expect(countDatedTerminated({ mode: 'ids', ids: ['a'] })).rejects.toThrow('Read-only')
    expect(mocks.from).not.toHaveBeenCalled()
  })
})

// The read behind the pre-termination warning: it counts guards, so it is gated like the termination itself.
describe('getCloseStoreActivity', () => {
  const STORE = '1b4e28ba-2fa1-11d2-883f-0016d3cca427'
  const ask = (endDate = '2026-10-05') => getCloseStoreActivity({ stores: { mode: 'ids', ids: [STORE] }, endDate })
  const chain = (result: unknown) => {
    const q: unknown = new Proxy({}, { get: (_, prop) => (prop === 'then' ? (res: (v: unknown) => unknown) => res(result) : () => q) })
    return q
  }

  it('allows a clients-section editor: distinct guards on duty, the count after the date and its latest day', async () => {
    const results = {
      employees: [{ data: ['g1', 'g2'].map((id) => ({ id, detachment_id: STORE, employee_type: 'guard', status: 'on_duty' })), error: null }],
      // first the open entries (one guard twice: yesterday and today), then the duty after the date
      dtr_entries: [{ data: [{ id: 'a', guard_id: 'g1' }, { id: 'b', guard_id: 'g1' }], error: null }, { data: [{ work_date: '2026-10-07' }], count: 4, error: null }],
      guard_soundoffs: [{ data: [], error: null }],
    }
    mocks.from.mockImplementation((table: keyof typeof results) => chain(results[table].shift()))
    expect(await ask()).toEqual({ ok: true, storeCount: 1, data: { assigned: 2, incoming: 0, onDutyNow: 1, dutyAfter: 4, latestDutyAfter: '2026-10-07' } })
    expect(mocks.gate).toHaveBeenCalledWith('clients')
  })

  // Fails if a guard who has not started is called assigned or is not read at all, or office staff are called guards.
  it('counts guards and supervisors only, those still waiting to start apart from the assigned', async () => {
    const rows = [
      ['guard', 'on_duty'], ['guard', 'borrowed'], ['supervisor', 'on_duty'],
      ['guard', 'issued_assignment_order'], ['supervisor', 'issued_assignment_order'],
      ['office', 'on_duty'], ['office', 'issued_assignment_order'], ['sa', 'on_duty'],
      ['guard', 'on_leave'], ['guard', 'suspended'], ['guard', 'awol'],
    ].map(([employee_type, status], i) => ({ id: `e${i}`, detachment_id: STORE, employee_type, status }))
    // Unlike `chain`, this one applies the .in() filters, so a status the read never asks for stays unread.
    const filtered = (data: Record<string, string>[]) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'order', 'range']) q[m] = () => q
      q.in = (column: string, values: string[]) => filtered(data.filter((r) => values.includes(r[column])))
      q.then = (res: (v: unknown) => unknown) => res({ data, error: null })
      return q
    }
    mocks.from.mockImplementation((table: string) => (table === 'employees' ? filtered(rows) : chain({ data: [], count: 0, error: null })))
    expect(await ask()).toMatchObject({ ok: true, data: { assigned: 3, incoming: 2 } })
  })

  // Where DAR owns a store's hours a sound-off writes no DTR row: the guard is visible only as a Start with no later End.
  it('counts a guard on duty by an open Start alone, once, and not one whose duty has ended', async () => {
    const start = (id: string, guard_id: string) => ({ id, guard_id, submitted_at: '2026-10-07T00:00:00+00:00' })
    const results = {
      employees: [{ data: [], error: null }],
      dtr_entries: [{ data: [{ id: 'a', guard_id: 'g1' }], error: null }, { data: [], count: 0, error: null }],
      // the Starts at the store, then those guards' Ends anywhere: g3's End is the one of the duty before its Start
      guard_soundoffs: [
        { data: [start('s1', 'g1'), start('s3', 'g3'), start('s4', 'g4')], error: null },
        { data: [{ id: 'e3', guard_id: 'g3', submitted_at: '2026-10-06T10:00:00+00:00' }, { id: 'e4', guard_id: 'g4', submitted_at: '2026-10-07T03:00:00+00:00' }], error: null },
      ],
    }
    mocks.from.mockImplementation((table: keyof typeof results) => chain(results[table].shift()))
    expect(await ask()).toMatchObject({ ok: true, data: { onDutyNow: 2 } })
  })

  it('denies an admin without clients edit, reading nothing', async () => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'read-only' })
    expect(await ask()).toEqual({ ok: false })
    expect(mocks.from).not.toHaveBeenCalled()
  })

  // Fails if a failed count reads as "nobody there", which would show no warning at all.
  it('answers not-ok when any read fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const failing of ['employees', 'guard_soundoffs']) {
      mocks.from.mockImplementation((table: string) => chain(table === failing ? { data: null, error: { message: 'boom' } } : { data: [], count: 0, error: null }))
      expect(await ask(), failing).toEqual({ ok: false })
    }
    log.mockRestore()
  })
})
