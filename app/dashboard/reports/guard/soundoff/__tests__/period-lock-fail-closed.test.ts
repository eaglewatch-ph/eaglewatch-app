// deleteGuardSoundoffSilent (service-role soft-delete) and createGuardSoundoffAsSA
// (SA backfill) read the payroll-period lock FAIL CLOSED: a 'closed' lock and an
// unreadable ('unknown') lock both refuse a non-admin before anything is written,
// with distinct messages. (Previously isPeriodClosed read an error as "open".)
// The lock covers every DTR work date the write can affect: an End also feeds the
// cell of the open Start it closes (soundoff_work_date), which can be a closed
// period while the End's own date is open.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

type Fake = ReturnType<typeof fakeSupabase>
let session: Fake
let adminFake: Fake
const requireSAScope = vi.hoisted(() => vi.fn())
const getOwnSiteDetachmentIds = vi.hoisted(() => vi.fn())
const periodLockState = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => session.client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => adminFake.client, hasAdminClient: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ error: 'rate limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  resolveAuditContext: async () => ({ actor: { role: 'admin' }, ip: null, userAgent: null }),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'e', day_off_blocked: 'b', delete: 'd', soft_delete: 's' } },
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/dtr-scope', async (importOriginal) => ({
  requireSAScope,
  periodLockState,
  periodLockMessage: (await importOriginal<typeof import('@/lib/dtr-scope')>()).periodLockMessage,
  REASON_CODES: ['forgot', 'other'],
}))
vi.mock('@/lib/soundoff/own-site-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/soundoff/own-site-scope')>()),
  getOwnSiteDetachmentIds,
}))

import { deleteGuardSoundoffSilent, createGuardSoundoffAsSA } from '../actions'

const CLOSED = { error: 'Payroll period is closed. Ask an admin to reopen it.' }
const UNKNOWN = { error: "Couldn't check the payroll period — try again." }

// 2026-09-22T17:00Z is 2026-09-23 01:00 PHT — the lock must be asked about the PHT day.
const ROW = {
  id: 'so-1', guard_id: 'g1', type: 'start', detachment_id: 'd1',
  // Filed by the acting SA themselves (an own report): the lock model is under test, not the site right.
  submitted_at: '2026-09-22T17:00:00Z', submitted_by: 'sa-1', filed_on_behalf: false,
}
const adminWrites = () => adminFake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'update')
// NS Start 18:00 on 09-30 (last day of a CLOSED period); End 06:00 on 10-01 (open).
const END_ROW = { ...ROW, type: 'end', submitted_at: '2026-09-30T22:00:00Z' }
const closedOn = (d: string) =>
  periodLockState.mockImplementation(async (_c: unknown, _d: string, date: string) => (date === d ? 'closed' : 'open'))
const sessionInserts = () => session.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'insert')

beforeEach(() => {
  requireSAScope.mockReset()
  getOwnSiteDetachmentIds.mockReset()
  periodLockState.mockReset()
  requireSAScope.mockImplementation(async () => ({
    error: null, supabase: session.client, user: { id: 'sa-1' }, isAdmin: false, roles: ['sa'],
  }))
  getOwnSiteDetachmentIds.mockResolvedValue(['d1'])
  periodLockState.mockResolvedValue('open')
})

describe('deleteGuardSoundoffSilent — period lock fails closed', () => {
  // `anchor` scripts the lock's anchor lookup for an End: { data: 'YYYY-MM-DD' } is the PHT
  // date of the open Start it closes (the latest earlier start/end row of the guard);
  // anything else is an unreadable anchor. A delete's lock reads (service role, in call
  // order): (End) anchor lookup, the guard's window (incl. the target), the row before it,
  // then the existing DTR cell(s).
  function setup(row: unknown = ROW, anchor: { data: unknown; error: unknown } = { data: '2026-09-23', error: null }) {
    session = fakeSupabase({ tables: {} })
    const r = row as { id: string; type: string; submitted_at: string; detachment_id: string | null }
    const isEnd = r.type === 'end'
    const prevStart = isEnd && typeof anchor.data === 'string'
      ? [{ id: 'st-prev', type: 'start', submitted_at: `${anchor.data}T04:00:00.000Z`, detachment_id: 'd1' }]
      : []
    const prev = typeof anchor.data === 'string' ? { data: prevStart, error: null } : anchor
    const target = { id: r.id, type: r.type, submitted_at: r.submitted_at, detachment_id: r.detachment_id }
    adminFake = fakeSupabase({
      tables: {
        guard_soundoffs: {
          // (End) latest Start + closing-End probe, the window, the latest Start / End before it
          select: [
            { data: row, error: null }, // the service role reads the target row first
            // an unreadable End anchor is an unreadable neighbourhood (the anchor comes from the judged window)
            isEnd && typeof anchor.data !== 'string' ? anchor : { data: [...prevStart, target], error: null },
            { data: [], error: null }, { data: [], error: null },
          ],
          update: { data: [{ id: 'so-1' }], error: null },
        },
        dtr_entries: { select: { data: [], error: null } },
      },
    })
  }

  it('open: soft-deletes through the admin client, asking about the PHT work date', async () => {
    setup()
    expect(await deleteGuardSoundoffSilent('so-1', '/p')).toEqual({ ok: true })
    expect(adminWrites()).toHaveLength(1)
    expect(periodLockState).toHaveBeenCalledWith(adminFake.client, 'd1', '2026-09-23')
  })

  it('pins the service-role soft-delete to the one live row (id + not already trashed)', async () => {
    setup()
    await deleteGuardSoundoffSilent('so-1', '/p')
    expect(adminWrites()[0].filters).toEqual([['eq', 'id', 'so-1'], ['is', 'deleted_at', null]])
  })

  it('a Start checks only its own date (no anchor lookup)', async () => {
    setup(ROW, { data: null, error: { message: 'must not matter' } })
    expect(await deleteGuardSoundoffSilent('so-1', '/p')).toEqual({ ok: true })
    // only the locked trash RPC itself: no anchor lookup RPC
    expect(adminFake.rpcCalls.map((c) => c.fn)).toEqual(['trash_guard_soundoff_locked'])
    expect(periodLockState).toHaveBeenCalledTimes(1)
  })

  it('an End whose anchored date is closed (own date open) is refused', async () => {
    closedOn('2026-09-30')
    setup(END_ROW, { data: '2026-09-30', error: null })
    expect(await deleteGuardSoundoffSilent('so-1', '/p')).toEqual(CLOSED)
    expect(adminWrites()).toHaveLength(0)
    // the anchor is resolved from the guard's rows now, not the soundoff_work_date RPC
    expect(adminFake.rpcCalls).toEqual([])
    expect(periodLockState).toHaveBeenCalledWith(adminFake.client, 'd1', '2026-09-30')
    expect(periodLockState).toHaveBeenCalledWith(adminFake.client, 'd1', '2026-10-01')
  })

  it('an End with an unreadable anchor lookup is unknown → refused', async () => {
    setup(END_ROW, { data: null, error: { message: 'permission denied' } })
    expect(await deleteGuardSoundoffSilent('so-1', '/p')).toEqual(UNKNOWN)
    expect(adminWrites()).toHaveLength(0)
  })

  it('closed: refuses and writes nothing', async () => {
    periodLockState.mockResolvedValue('closed')
    setup()
    expect(await deleteGuardSoundoffSilent('so-1', '/p')).toEqual(CLOSED)
    expect(adminWrites()).toHaveLength(0)
  })

  it('unknown: refuses with the "try again" wording and writes nothing', async () => {
    periodLockState.mockResolvedValue('unknown')
    setup()
    expect(await deleteGuardSoundoffSilent('so-1', '/p')).toEqual(UNKNOWN)
    expect(adminWrites()).toHaveLength(0)
  })

  // P2b: every locked-delete outcome keeps its own message (a busy guard must say retry, never "already in Trash").
  const scriptRpc = (...answers: { data?: unknown; error?: unknown }[]) => {
    let n = 0
    adminFake.client.rpc = async (fn: string, args?: unknown) => {
      adminFake.rpcCalls.push({ fn, args })
      return answers[Math.min(n++, answers.length - 1)]
    }
  }
  const BUSY = { error: "Another change to this guard's sound-offs was in progress. Try again in a moment." }
  it.each([
    ['period_closed (closed between judgment and lock)', { data: { status: 'period_closed' }, error: null }, CLOSED],
    ['unknown', { data: { status: 'unknown' }, error: null }, UNKNOWN],
    ['gone (already in Trash)', { data: { status: 'gone' }, error: null }, { error: 'This sound-off is already in Trash or no longer exists.' }],
    ['refused (the right was lost under the lock)', { data: { status: 'refused' }, error: null }, { error: "You can't change this sound-off." }],
    ['busy: lock timeout', { data: null, error: { code: '55P03', message: 'x' } }, BUSY],
    ['busy: deadlock', { data: null, error: { code: '40P01', message: 'x' } }, BUSY],
    ['a failed write (never the exception text)', { data: null, error: { code: '57014', message: 'secret internals' } }, { error: "Couldn't move this sound-off to Trash. Try again." }],
  ])('RPC %s maps to its own message and audits nothing', async (_n, answer, expected) => {
    setup()
    scriptRpc(answer)
    expect(await deleteGuardSoundoffSilent('so-1', '/p')).toEqual(expected)
  })

  it('lock-unknown and served-unavailable are different refusals: an unreadable lock says "payroll period", an unreadable neighbourhood for an admin says the served check', async () => {
    periodLockState.mockResolvedValue('unknown')
    setup()
    expect(await deleteGuardSoundoffSilent('so-1', '/p')).toEqual(UNKNOWN)
    // admin: no period lock is read at all; the neighbourhood read failing is the served-check message
    requireSAScope.mockImplementation(async () => ({
      error: null, supabase: session.client, user: { id: 'admin-1' }, isAdmin: true, roles: ['admin'],
    }))
    adminFake = fakeSupabase({ tables: { guard_soundoffs: { select: [{ data: ROW, error: null }, { data: null, error: { message: 'down' } }] } } })
    expect(await deleteGuardSoundoffSilent('so-1', '/p')).toEqual({ error: "Couldn't check whether this detachment was in service on that date — try again." })
    expect(adminFake.rpcCalls).toHaveLength(0)
  })

  it('an admin skips the lock entirely', async () => {
    requireSAScope.mockImplementation(async () => ({
      error: null, supabase: session.client, user: { id: 'admin-1' }, isAdmin: true, roles: ['admin'],
    }))
    periodLockState.mockResolvedValue('unknown')
    setup()
    expect(await deleteGuardSoundoffSilent('so-1', '/p')).toEqual({ ok: true })
    expect(periodLockState).not.toHaveBeenCalled()
  })
})

describe('createGuardSoundoffAsSA — period lock fails closed', () => {
  const input = {
    guardId: 'g1', detachmentId: 'd1', workDate: '2026-09-30', type: 'start' as const,
    shift: 'DS' as const, hoursRendered: null, reasonCode: 'forgot' as never, reasonDetail: null,
  }
  // An End first reads the guard's window (+ the two rows before it, + the first rows after it) to pick its time. Then
  // the backfill's lock reads (service role, in call order, same as an edit's): (End) the
  // anchor lookup = the guard's latest earlier start/end row, the guard's window, the row
  // before it, then the existing DTR cell(s). `anchor` { data: 'YYYY-MM-DD' } is the PHT date
  // of the open Start the End closes (at `startDet`); anything else is an unreadable anchor.
  // INSERT fires only trg_upsert_dtr -> apply_soundoff_to_dtr (the new row's own cell), never
  // the ±2-day re-derive, so no neighbourhood is locked.
  function setup(
    anchor: { data: unknown; error: unknown } = { data: '2026-09-29', error: null },
    o: { end?: boolean; startDet?: string; startAt?: string; dtrCells?: unknown[]; windowError?: unknown; stampError?: unknown; later?: { data: unknown; error: unknown } } = {},
  ) {
    session = fakeSupabase({ tables: {
      detachments: { select: { data: { status: 'active' } } },
      guard_soundoffs: { insert: { data: { id: 'n1' } } },
    } })
    const prevStart = typeof anchor.data === 'string'
      ? [{ id: 'st-prev', type: 'start', submitted_at: o.startAt ?? `${anchor.data}T04:00:00.000Z`, detachment_id: o.startDet ?? 'd1' }]
      : []
    const prev = typeof anchor.data === 'string' ? { data: prevStart, error: null } : anchor
    adminFake = fakeSupabase({ tables: {
      guard_soundoffs: { select: [
        ...(o.end ? [
          o.stampError ? { data: null, error: o.stampError } : { data: prevStart, error: null },
          ...(o.stampError ? [] : [{ data: [], error: null }, { data: [], error: null }, o.later ?? { data: [], error: null }]),
        ] : []),
        ...(o.end ? [prev, ...(prevStart.length ? [{ data: [], error: null }] : [])] : []),
        o.windowError ? { data: null, error: o.windowError } : { data: o.end ? prevStart : [], error: null },
        { data: [], error: null },
      ] },
      dtr_entries: { select: { data: o.dtrCells ?? [], error: null } },
    } })
  }
  const endInput = { ...input, type: 'end' as const, hoursRendered: 8 }

  it('open: files the backfill (a Start asks only about its workDate, with the admin client)', async () => {
    setup()
    expect(await createGuardSoundoffAsSA(input, '/p')).toEqual({ ok: true })
    expect(periodLockState).toHaveBeenCalledTimes(1)
    expect(periodLockState).toHaveBeenCalledWith(adminFake.client, 'd1', '2026-09-30')
    expect(adminFake.rpcCalls).toHaveLength(0)
    expect(sessionInserts()).toHaveLength(1)
  })

  it('an End whose anchored date is closed (workDate open) is refused, inserting nothing', async () => {
    closedOn('2026-09-29')
    setup({ data: '2026-09-29', error: null }, { end: true })
    expect(await createGuardSoundoffAsSA(endInput, '/p')).toEqual(CLOSED)
    expect(sessionInserts()).toHaveLength(0)
    // the anchor is resolved from the guard's rows now, not the soundoff_work_date RPC
    expect(adminFake.rpcCalls).toEqual([])
    expect(periodLockState).toHaveBeenCalledWith(adminFake.client, 'd1', '2026-09-29')
    expect(periodLockState).toHaveBeenCalledWith(adminFake.client, 'd1', '2026-09-30')
  })

  it('an End with an unreadable anchor lookup is unknown → refused', async () => {
    setup({ data: null, error: { message: 'permission denied' } }, { end: true })
    expect(await createGuardSoundoffAsSA(endInput, '/p')).toEqual(UNKNOWN)
    expect(sessionInserts()).toHaveLength(0)
  })

  it('an End with both dates open is filed', async () => {
    setup(undefined, { end: true })
    expect(await createGuardSoundoffAsSA(endInput, '/p')).toEqual({ ok: true })
    expect(sessionInserts()).toHaveLength(1)
  })

  it('an End for a night Start is filed at Start + hours (not noon, which is before the Start and leaves the duty open), judged on the Start\'s date', async () => {
    // Start 19:00 PHT 09-30; 12 h => 07:00 PHT 10-01
    setup({ data: '2026-09-30', error: null }, { end: true, startAt: '2026-09-30T11:00:00.000Z' })
    expect(await createGuardSoundoffAsSA({ ...endInput, hoursRendered: 12 }, '/p')).toEqual({ ok: true })
    expect(sessionInserts()[0].payload).toMatchObject({ submitted_at: '2026-09-30T23:00:00.000000Z' })
    expect(periodLockState).toHaveBeenCalledWith(adminFake.client, 'd1', '2026-09-30')
  })

  // An End in the future leaves the guard unable to Start or End until that time passes (for an admin too: no lock involved).
  const fileNightEndAt = async (now: string) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(now))
    try {
      // Start 19:00 PHT 09-30; 12 h => 07:00 PHT 10-01
      setup({ data: '2026-09-30', error: null }, { end: true, startAt: '2026-09-30T11:00:00.000Z' })
      return await createGuardSoundoffAsSA({ ...endInput, hoursRendered: 12 }, '/p')
    } finally { vi.useRealTimers() }
  }

  it('an End that would land in the future is refused with that time, inserting nothing', async () => {
    expect(await fileNightEndAt('2026-09-30T22:59:00.000Z')).toEqual({
      error: 'This End would be saved at Oct 1, 2026, 7:00 AM, which is still in the future. Check the hours, or save it again after that time.',
    })
    expect(sessionInserts()).toHaveLength(0)
  })

  it('the same End is filed once that time has come', async () => {
    expect(await fileNightEndAt('2026-09-30T23:00:00.000Z')).toEqual({ ok: true })
    expect(sessionInserts()).toHaveLength(1)
  })

  // A guard may close a forgotten Start days later, past the window: a second End at Start + hours would take the Start from it.
  it('an End for a night Start already closed by an End after the window stays at noon', async () => {
    const later = { data: [{ id: 'e-late', type: 'end', submitted_at: '2026-10-05T00:00:00.000Z', detachment_id: 'd1' }], error: null }
    setup({ data: '2026-09-30', error: null }, { end: true, startAt: '2026-09-30T11:00:00.000Z', later })
    expect(await createGuardSoundoffAsSA({ ...endInput, hoursRendered: 12 }, '/p')).toEqual({ ok: true })
    expect(sessionInserts()[0].payload).toMatchObject({ submitted_at: '2026-09-30T12:00:00+08:00' })
  })

  it.each([
    ['the window', { stampError: { message: 'down' } }],
    ['the rows after the window', { later: { data: null, error: { message: 'down' } } }],
  ])('an End whose time cannot be picked (unreadable: %s) is refused, never stamped, even for an admin', async (_n, unreadable) => {
    requireSAScope.mockImplementation(async () => ({
      error: null, supabase: session.client, user: { id: 'admin-1' }, isAdmin: true, roles: ['admin'],
    }))
    setup(undefined, { end: true, ...unreadable })
    expect(await createGuardSoundoffAsSA(endInput, '/p')).toEqual({ error: 'The system was busy and your sound-off was not saved. Please try again.' })
    expect(sessionInserts()).toHaveLength(0)
  })

  // Per-cell lock script: "detachment|date" -> state.
  const cellStates = (m: Record<string, string>) =>
    periodLockState.mockImplementation(async (_c: unknown, det: string, date: string) => m[`${det}|${date}`] ?? 'open')

  it('an End anchored to a Start at ANOTHER detachment is refused when that Start cell is closed', async () => {
    cellStates({ 'd2|2026-09-29': 'closed' })
    setup({ data: '2026-09-29', error: null }, { end: true, startDet: 'd2' })
    expect(await createGuardSoundoffAsSA(endInput, '/p')).toEqual(CLOSED)
    expect(sessionInserts()).toHaveLength(0)
    expect(periodLockState).toHaveBeenCalledWith(adminFake.client, 'd2', '2026-09-29')
  })

  it('an End anchored to a Start at another detachment is filed when every cell is open', async () => {
    setup({ data: '2026-09-29', error: null }, { end: true, startDet: 'd2' })
    expect(await createGuardSoundoffAsSA(endInput, '/p')).toEqual({ ok: true })
    expect(sessionInserts()).toHaveLength(1)
    // the new End's own cell, the anchored cell under the new row's AND the Start's detachment
    expect(periodLockState).toHaveBeenCalledWith(adminFake.client, 'd1', '2026-09-30')
    expect(periodLockState).toHaveBeenCalledWith(adminFake.client, 'd1', '2026-09-29')
    expect(periodLockState).toHaveBeenCalledWith(adminFake.client, 'd2', '2026-09-29')
  })

  it('refused when the EXISTING dtr_entries cell on the date sits under a closed detachment', async () => {
    cellStates({ 'dC|2026-09-30': 'closed' })
    setup(undefined, { dtrCells: [{ detachment_id: 'dC', work_date: '2026-09-30' }] })
    expect(await createGuardSoundoffAsSA(input, '/p')).toEqual(CLOSED)
    expect(sessionInserts()).toHaveLength(0)
  })

  it('an unreadable lock read (guard window) refuses a non-admin, inserting nothing', async () => {
    setup(undefined, { windowError: { message: 'down' } })
    expect(await createGuardSoundoffAsSA(input, '/p')).toEqual(UNKNOWN)
    expect(sessionInserts()).toHaveLength(0)
  })

  it('an admin skips the lock entirely', async () => {
    requireSAScope.mockImplementation(async () => ({
      error: null, supabase: session.client, user: { id: 'admin-1' }, isAdmin: true, roles: ['admin'],
    }))
    periodLockState.mockResolvedValue('unknown')
    setup(undefined, { end: true })
    expect(await createGuardSoundoffAsSA(endInput, '/p')).toEqual({ ok: true })
    expect(periodLockState).not.toHaveBeenCalled()
  })

  it('closed: refuses and inserts nothing', async () => {
    periodLockState.mockResolvedValue('closed')
    setup()
    expect(await createGuardSoundoffAsSA(input, '/p')).toEqual(CLOSED)
    expect(sessionInserts()).toHaveLength(0)
  })

  it('unknown: refuses with the "try again" wording and inserts nothing', async () => {
    periodLockState.mockResolvedValue('unknown')
    setup()
    expect(await createGuardSoundoffAsSA(input, '/p')).toEqual(UNKNOWN)
    expect(sessionInserts()).toHaveLength(0)
  })
})
