// editGuardSoundoffWithReason / deleteGuardSoundoffSilent / deleteGuardSoundoff:
//   • the write goes through the SERVICE ROLE (the only UPDATE RLS policy on
//     guard_soundoffs is "submitter or admin", so a session-client UPDATE by an SA
//     matches 0 rows and "succeeds" silently) — every gate must hold on its own and
//     fail closed: scope, NULL detachment, period lock (closed AND unknown), and a
//     0-row update surfaces as an error, never ok;
//   • the payroll-period lock is judged on the ANCHORED DTR work date (an End anchors
//     to its Start's PHT date), under every detachment that feeds the cell — not
//     String(submitted_at).slice(0,10);
//   • a delete is locked against every cell its ±2-day re-derive can touch.
// The first block pins the action's contract end to end; the second ("anchored lock
// model") scripts the lock reads row by row.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

type Fake = ReturnType<typeof fakeSupabase>
let session: Fake = fakeSupabase({ tables: {} })
let adminFake: Fake = fakeSupabase({ tables: {} })

const requireSAScope = vi.hoisted(() => vi.fn())
const getOwnSiteDetachmentIds = vi.hoisted(() => vi.fn())
const periodLockState = vi.hoisted(() => vi.fn())
const logAuditEvent = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => session.client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => adminFake.client, hasAdminClient: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ error: 'rate limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  resolveAuditContext: async () => ({ actor: { role: 'admin' }, ip: null, userAgent: null }),
  logAuditEvent,
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'edit', day_off_blocked: 'b', delete: 'd', soft_delete: 'soft_delete' } },
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/dtr-scope', async (importOriginal) => ({
  requireSAScope,
  isPeriodClosed: async () => false,
  periodLockState,
  // the real message mapper, so the assertions below pin the user-facing wording
  periodLockMessage: (await importOriginal<typeof import('@/lib/dtr-scope')>()).periodLockMessage,
  REASON_CODES: ['schedule_change', 'forgot', 'incorrect_soundoff_data', 'other'],
}))
vi.mock('@/lib/soundoff/own-site-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/soundoff/own-site-scope')>()),
  getOwnSiteDetachmentIds,
}))

import {
  editGuardSoundoffWithReason, deleteGuardSoundoffSilent, deleteGuardSoundoff,
} from '../actions'

const ROW = {
  id: 'so-1', guard_id: 'g1', type: 'end', detachment_id: 'd1',
  submitted_at: '2026-09-22T01:00:00Z', submitted_by: 'guard-user', filed_on_behalf: false,
}
const INPUT = {
  soundoffId: 'so-1', hoursRendered: 8, shift: 'DS' as const,
  reasonCode: 'schedule_change' as const, reasonDetail: null,
}

const CLOSED = { error: 'Payroll period is closed. Ask an admin to reopen it.' }
const UNKNOWN = { error: "Couldn't check the payroll period — try again." }

// `anchor` scripts the lock's anchor lookup for an End: { data: 'YYYY-MM-DD' } is the PHT
// date of the open Start the End closes (the latest earlier start/end row of the guard),
// anything else is an unreadable anchor. Default: no earlier row => the End's own date.
function setup(
  row: unknown,
  opts: { updated?: unknown; selectError?: unknown; anchor?: unknown; unconfirmError?: unknown; ownEmployeeIds?: string[] } = {},
) {
  // the row (and the right) are read through the SERVICE ROLE, first; the session reads nothing of guard_soundoffs
  session = fakeSupabase({ tables: {} })
  const anchor = 'anchor' in opts ? (opts.anchor as { data: unknown; error: unknown }) : null
  const r = row as { id: string; type: string; submitted_at: string; detachment_id: string | null } | null
  loadedRow = row as { shift?: string | null; hours_rendered?: number | null } | null
  const prevStart = anchor && typeof anchor.data === 'string'
    ? [{ id: 'st-prev', type: 'start', submitted_at: `${anchor.data}T04:00:00.000Z`, detachment_id: 'd1' }]
    : []
  // The anchor is derived from the ONE neighbourhood read (#2355 snapshot contract): the window holds the Start the End closes and the
  // target itself; an unreadable anchor is an unreadable window. Reads on the service role, in call order: the target row, the window,
  // then the latest Start and End before it; then the existing DTR cell(s).
  const target = r && (r.type === 'start' || r.type === 'end') ? [{ id: r.id, type: r.type, submitted_at: r.submitted_at, detachment_id: r.detachment_id }] : []
  const windowRead = anchor && r?.type === 'end' && (anchor.error || anchor.data === null) ? anchor : { data: [...prevStart, ...target], error: null }
  const lockReads = [{ data: row, error: opts.selectError }, windowRead, { data: [], error: null }, { data: [], error: null }]
  adminFake = fakeSupabase({ tables: {
    // the caller's own employee records (user_id / linked_user_ids), read only for an End above the filing range (#2695)
    employees: { select: { data: (opts.ownEmployeeIds ?? []).map((id) => ({ id })), error: null } },
    guard_soundoffs: { select: lockReads, update: { data: opts.updated ?? [{ id: 'so-1' }], error: null } },
    // existing DTR cell(s) of the lock, then the post-save read for the truthfulness warning
    dtr_entries: {
      select: [{ data: [], error: null }, { data: null, error: null }],
      update: { data: null, error: opts.unconfirmError ?? null },
    },
  } })
}
const adminUpdates = () => adminFake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'update')
const sessionSoundoffUpdates = () => session.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'update')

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

describe('editGuardSoundoffWithReason — allow', () => {
  it('SA in scope (not the submitter): updates through the admin client and returns ok', async () => {
    setup(ROW)
    const res = await editLoaded(INPUT, '/p')
    expect(res).toEqual({ ok: true })
    expect(adminUpdates()).toHaveLength(1)
    expect(sessionSoundoffUpdates()).toHaveLength(0)
    expect(periodLockState).toHaveBeenCalledWith(adminFake.client, 'd1', '2026-09-22')
  })

  it('pins the service-role write to the one live row (id + not trashed)', async () => {
    setup(ROW)
    await editLoaded(INPUT, '/p')
    expect(adminUpdates()[0].filters).toEqual([['eq', 'id', 'so-1'], ['is', 'deleted_at', null]])
  })

  it('uses the PHT work date for the lock (01:00 PHT is the previous UTC day)', async () => {
    setup({ ...ROW, submitted_at: '2026-09-21T17:30:00Z' })
    await editLoaded(INPUT, '/p')
    expect(periodLockState).toHaveBeenCalledWith(adminFake.client, 'd1', '2026-09-22')
  })

  it('the submitter outside the SA scope is allowed', async () => {
    getOwnSiteDetachmentIds.mockResolvedValue([])
    // the row already holds the posted shift / hours: not a material End change, so the own-End window (#3342) does not apply
    setup({ ...ROW, submitted_by: 'sa-1', shift: 'DS', hours_rendered: 8 })
    expect(await editLoaded(INPUT, '/p')).toEqual({ ok: true })
  })

  it('a NULL-detachment row is editable by its submitter, with no period lookup', async () => {
    setup({ ...ROW, detachment_id: null, submitted_by: 'sa-1', shift: 'DS', hours_rendered: 8 }) // not a material End change (#3342)
    expect(await editLoaded(INPUT, '/p')).toEqual({ ok: true })
    expect(periodLockState).not.toHaveBeenCalled()
  })

  it('an admin skips scope and the period lock', async () => {
    requireSAScope.mockImplementation(async () => ({
      error: null, supabase: session.client, user: { id: 'adm' }, isAdmin: true, roles: ['admin'],
    }))
    setup({ ...ROW, detachment_id: null })
    expect(await editLoaded(INPUT, '/p')).toEqual({ ok: true })
    expect(periodLockState).not.toHaveBeenCalled()
  })

  // #2355: the un-confirm of the anchored DTR cell is part of edit_guard_soundoff_locked's transaction, so it is no longer a best-effort
  // second statement. A failure inside the RPC rolls the whole edit back: the action must report failure, never "saved".
  it('an RPC error (e.g. while un-confirming) rolls the edit back: the action reports failure and claims no save', async () => {
    setup(ROW)
    adminFake.client.rpc = async (fn: string, args?: unknown) => {
      adminFake.rpcCalls.push({ fn, args })
      return { data: null, error: { code: '57014', message: 'boom' } }
    }
    const res = await editLoaded(INPUT, '/p')
    expect(res).toEqual({ error: 'Could not save the edit. Try again.' })
    expect(res).not.toHaveProperty('ok')
  })
})

describe('editGuardSoundoffWithReason — period lock covers the anchored date of an End', () => {
  // NS Start 18:00 on 09-30 (last day of a CLOSED period); End 06:00 on 10-01 (open).
  // The actor is the row's own reporter: these tests pin the LOCK model; a site-derived right would refuse an unreadable anchor first.
  // It already holds the posted shift / hours (not a material End change, so the own-End window of #3342 stays out of this lock-model block).
  const CROSS_MIDNIGHT_END = { ...ROW, submitted_at: '2026-09-30T22:00:00Z', submitted_by: 'sa-1', shift: 'DS', hours_rendered: 8 }
  const closedOn = (d: string) => periodLockState.mockImplementation(async (_c: unknown, _d: string, date: string) => (date === d ? 'closed' : 'open'))

  it('refuses an End whose anchored date is closed although its own date is open', async () => {
    closedOn('2026-09-30')
    setup(CROSS_MIDNIGHT_END, { anchor: { data: '2026-09-30', error: null } })
    expect(await editLoaded(INPUT, '/p')).toEqual(CLOSED)
    expect(adminUpdates()).toHaveLength(0)
    // the anchor is resolved from the guard's rows now, not the soundoff_work_date RPC
    expect(adminFake.rpcCalls).toEqual([])
    expect(periodLockState).toHaveBeenCalledWith(adminFake.client, 'd1', '2026-09-30')
    expect(periodLockState).toHaveBeenCalledWith(adminFake.client, 'd1', '2026-10-01')
  })

  it('also refuses when only the own date of the End is closed (anchored date open)', async () => {
    closedOn('2026-10-01')
    setup(CROSS_MIDNIGHT_END, { anchor: { data: '2026-09-30', error: null } })
    expect(await editLoaded(INPUT, '/p')).toEqual(CLOSED)
    expect(adminUpdates()).toHaveLength(0)
  })

  it('allows it when both dates are open', async () => {
    setup(CROSS_MIDNIGHT_END, { anchor: { data: '2026-09-30', error: null } })
    expect(await editLoaded(INPUT, '/p')).toEqual({ ok: true })
  })

  it('an unreadable anchor lookup is unknown → refused', async () => {
    setup(CROSS_MIDNIGHT_END, { anchor: { data: null, error: { message: 'permission denied' } } })
    expect(await editLoaded(INPUT, '/p')).toEqual(UNKNOWN)
    expect(adminUpdates()).toHaveLength(0)
  })

  it('a null anchored date is unknown → refused', async () => {
    setup(CROSS_MIDNIGHT_END, { anchor: { data: null, error: null } })
    expect(await editLoaded(INPUT, '/p')).toEqual(UNKNOWN)
    expect(adminUpdates()).toHaveLength(0)
  })

  it('closed beats unknown when the dates disagree', async () => {
    periodLockState.mockImplementation(async (_c: unknown, _d: string, date: string) => (date === '2026-09-30' ? 'closed' : 'unknown'))
    setup(CROSS_MIDNIGHT_END, { anchor: { data: '2026-09-30', error: null } })
    expect(await editLoaded(INPUT, '/p')).toEqual(CLOSED)
  })

  it('a Start checks only its own date (no anchor lookup)', async () => {
    setup({ ...ROW, type: 'start', submitted_by: 'sa-1' }, { anchor: { data: null, error: { message: 'must not matter' } } })
    expect(await editLoaded(INPUT, '/p')).toEqual({ ok: true })
    // no anchor lookup of any kind: the one RPC is the locked edit itself
    expect(adminFake.rpcCalls.map((c) => c.fn)).toEqual(['edit_guard_soundoff_locked'])
    expect(periodLockState).toHaveBeenCalledTimes(1)
    expect(periodLockState).toHaveBeenCalledWith(adminFake.client, 'd1', '2026-09-22')
  })
})

describe('editGuardSoundoffWithReason — hours of an End', () => {
  it.each([99999, 500, 48.5, -1, NaN, Infinity, null, undefined, '8'])('refuses %j and writes nothing', async (hoursRendered) => {
    setup(ROW)
    const res = await editLoaded({ ...INPUT, hoursRendered } as unknown as typeof INPUT, '/p')
    expect(res).toEqual({ error: 'Hours must be between 0 and 48.' })
    expect(adminFake.rpcCalls.filter((c) => c.fn === 'edit_guard_soundoff_locked')).toHaveLength(0)
  })
  // R7-B1: an active SA who filed the row has the own-report right; the reason form must not let them past the 24 h filing cap.
  it('own-report staff caller: 48 is refused with the filing-range error and the locked write is never called', async () => {
    getOwnSiteDetachmentIds.mockResolvedValue([])
    setup({ ...ROW, submitted_by: 'sa-1' })
    expect(await editLoaded({ ...INPUT, hoursRendered: 48 }, '/p')).toEqual({ error: 'Hours rendered must be a number between 0.5 and 24.' })
    expect(adminFake.rpcCalls.filter((c) => c.fn === 'edit_guard_soundoff_locked')).toHaveLength(0)
  })
  it('own-site staff caller (not the filer) correcting a COLLEAGUE\'s End: 48 still reaches the locked write', async () => {
    setup(ROW, { ownEmployeeIds: ['sa-own-employee'] })
    expect(await editLoaded({ ...INPUT, hoursRendered: 48 }, '/p')).toEqual({ ok: true })
    expect(adminFake.rpcCalls.filter((c) => c.fn === 'edit_guard_soundoff_locked')).toHaveLength(1)
  })
  // #2695: a colleague (or a linked login) filed an End on the caller's OWN employee record: the right is 'own-site', not 'own-report', yet it is the caller's own time.
  it('own-site staff caller editing an End on their OWN employee record: 30 is refused with the filing-range error, no locked write', async () => {
    setup(ROW, { ownEmployeeIds: ['g1'] })
    expect(await editLoaded({ ...INPUT, hoursRendered: 30 }, '/p')).toEqual({ error: 'Hours rendered must be a number between 0.5 and 24.' })
    expect(adminFake.rpcCalls.filter((c) => c.fn === 'edit_guard_soundoff_locked')).toHaveLength(0)
  })
  it('own-site staff caller editing an End on their OWN employee record: 24 still saves', async () => {
    // the End already holds 24 h / DS, so the save is not a material End change (a material one on one's own record is own_record_locked, #3342)
    setup({ ...ROW, shift: 'DS', hours_rendered: 24 }, { ownEmployeeIds: ['g1'] })
    expect(await editLoaded({ ...INPUT, hoursRendered: 24 }, '/p')).toEqual({ ok: true })
  })
  it('a Start ignores the hours it was sent', async () => {
    setup({ ...ROW, type: 'start' })
    expect(await editLoaded({ ...INPUT, hoursRendered: 99999 }, '/p')).toEqual({ ok: true })
    expect(adminFake.rpcCalls.find((c) => c.fn === 'edit_guard_soundoff_locked')?.args).toMatchObject({ p_patch: { hours_rendered: null } })
  })
})

describe('editGuardSoundoffWithReason — deny', () => {
  // #3342. Catches: the database's own-record / pending-report answers surfacing as "Could not save the edit" or raw text instead of their own sentence.
  it.each([
    ['own_record_locked', "You can't change your own End of Duty. Ask another SA or admin."],
    ['end_report_pending', "Review the guard's pending report first, then correct the hours."],
    // R1-B3: this card has no report fields, so "reload" is a dead end for an own End edit that now owes a report; the sentence names the page that asks
    ['report_reason_missing', 'These hours need a duty extension or undertime report. Change them from Edit on this End of Duty in Sound-off History, where the report questions are asked.'],
  ])('the database status %s returns its fixed copy', async (status, copy) => {
    setup(ROW)
    const rpc = adminFake.client.rpc
    adminFake.client.rpc = async (fn: string, args?: unknown) => (fn === 'edit_guard_soundoff_locked' ? { data: { status }, error: null } : rpc(fn, args))
    expect(await editLoaded(INPUT, '/p')).toEqual({ error: copy })
    expect(adminUpdates()).toHaveLength(0)
  })
  // Catches: a hours correction landing on an End whose report is still undecided, so the report would then judge figures that no longer exist; or on the staff member's own End.
  it('the app-side belt refuses a pending-report End and an own-record End before the RPC', async () => {
    setup(ROW)
    adminFake = fakeSupabase({ tables: { employees: { select: { data: [], error: null } }, duty_extensions: { select: { data: [{ review_status: 'pending' }], error: null } }, undertime_reports: { select: { data: [], error: null } }, guard_soundoffs: { select: [{ data: ROW, error: null }, { data: [{ id: 'so-1', type: 'end', submitted_at: ROW.submitted_at, detachment_id: 'd1' }], error: null }] } } })
    expect(await editLoaded(INPUT, '/p')).toEqual({ error: "Review the guard's pending report first, then correct the hours." })
    setup(ROW, { ownEmployeeIds: ['g1'] })
    expect(await editLoaded(INPUT, '/p')).toEqual({ error: "You can't change your own End of Duty. Ask another SA or admin." })
    expect(adminFake.rpcCalls.filter((c) => c.fn === 'edit_guard_soundoff_locked')).toHaveLength(0)
  })
  it('refuses a row outside the SA scope, writing nothing', async () => {
    getOwnSiteDetachmentIds.mockResolvedValue(['other'])
    setup(ROW)
    expect(await editLoaded(INPUT, '/p')).toEqual({ error: "You can't change this sound-off." })
    expect(adminUpdates()).toHaveLength(0)
  })

  // Catches (R7-B1): an out-of-scope caller who sends a mismatched baseline getting the stale-form text, which tells a live row from a missing one.
  it('R7-B1: an out-of-scope caller with a mismatched baseline gets the same fixed refusal, not the stale-form text', async () => {
    getOwnSiteDetachmentIds.mockResolvedValue(['other'])
    setup(ROW)
    expect(await editGuardSoundoffWithReason({ ...INPUT, expected: { shift: 'NS', hours: 3 } }, '/p')).toEqual({ error: "You can't change this sound-off." })
    expect(adminUpdates()).toHaveLength(0)
  })

  // Catches (R7-B2): a request with no baseline skipping the stale-value check and overwriting a correction that landed meanwhile.
  it('R7-B2: a request with no loaded baseline is refused as stale and the locked write is never called', async () => {
    setup(ROW)
    const res = await editGuardSoundoffWithReason(INPUT, '/p')
    expect(res.error).toMatch(/changed by someone else since you opened it/)
    expect(adminFake.rpcCalls.filter((c) => c.fn === 'edit_guard_soundoff_locked')).toHaveLength(0)
  })

  it('refuses a NULL-detachment row for a non-admin non-submitter', async () => {
    setup({ ...ROW, detachment_id: null })
    expect(await editLoaded(INPUT, '/p')).toEqual({ error: "You can't change this sound-off." })
    expect(adminUpdates()).toHaveLength(0)
  })

  it('refuses when the payroll period is closed', async () => {
    periodLockState.mockResolvedValue('closed')
    setup(ROW)
    expect(await editLoaded(INPUT, '/p'))
      .toEqual({ error: 'Payroll period is closed. Ask an admin to reopen it.' })
    expect(adminUpdates()).toHaveLength(0)
  })

  it('fails closed with a distinct message when the period lock is unknown', async () => {
    periodLockState.mockResolvedValue('unknown')
    setup(ROW)
    const res = await editLoaded(INPUT, '/p')
    expect(res).toEqual({ error: "Couldn't check the payroll period — try again." })
    expect(adminUpdates()).toHaveLength(0)
  })

  it('returns an error (not ok) when the update touches 0 rows', async () => {
    setup(ROW, { updated: [] })
    const res = await editLoaded(INPUT, '/p')
    expect(res.ok).toBeUndefined()
    expect(res.error).toMatch(/wasn't saved/i)
  })

  it('surfaces a failed read of the existing row instead of "not found"', async () => {
    setup(null, { selectError: { message: 'read failed' } })
    expect(await editLoaded(INPUT, '/p')).toEqual({ error: 'Could not load the sound-off. Try again.' })
  })

  it('not found', async () => {
    setup(null)
    expect(await editLoaded(INPUT, '/p')).toEqual({ error: "You can't change this sound-off." })
  })

  it('does not read a trashed (soft-deleted) sound-off — "not found" and no write', async () => {
    setup(null) // the live-only read finds nothing for a trashed row
    expect(await editLoaded(INPUT, '/p')).toEqual({ error: "You can't change this sound-off." })
    const read = adminFake.calls.find((c) => c.table === 'guard_soundoffs' && c.op === 'select')
    expect(read?.filters).toEqual([['eq', 'id', 'so-1'], ['is', 'deleted_at', null]])
    expect(adminUpdates()).toHaveLength(0)
  })
})

describe('anchored lock model', () => {
  const COULDNT_CHECK = "Couldn't check the payroll period — try again."
  const CLOSED_MSG = 'Payroll period is closed. Ask an admin to reopen it.'
  const NOT_SAVED = "This sound-off wasn't saved — it may have just been deleted. Refresh and try again."

  // PHT = UTC+8.
  const START_D = { id: 'st1', type: 'start', submitted_at: '2026-09-10T10:00:00.000Z', detachment_id: 'd1' } // 18:00 PHT 09-10
  const END_D1 = { id: 'en1', type: 'end', submitted_at: '2026-09-11T00:30:00.000Z', detachment_id: 'd1' }     // 08:30 PHT 09-11
  const EARLY_START = { id: 'st2', type: 'start', submitted_at: '2026-09-09T22:00:00.000Z', detachment_id: 'd1' } // 06:00 PHT 09-10

  type Row = {
    id: string; guard_id: string; type: string; detachment_id: string | null
    submitted_at: string; submitted_by: string; filed_on_behalf: boolean; deleted_at: string | null
    hours_rendered: number | null; shift: string | null
  }
  const rowOf = (base: typeof START_D, over: Partial<Row> = {}): Row => ({
    id: base.id, guard_id: 'g1', type: base.type, detachment_id: base.detachment_id,
    submitted_at: base.submitted_at, submitted_by: 'guard-1', filed_on_behalf: false, deleted_at: null,
    hours_rendered: base.type === 'end' ? 8 : null, shift: 'DS', ...over,
  })

  // closed: set of "detachment|date" cells whose payroll period is closed.
  let closed = new Set<string>()
  let unknownCells = new Set<string>()
  beforeEach(() => {
    closed = new Set(); unknownCells = new Set()
    periodLockState.mockReset()
    periodLockState.mockImplementation(async (_c: unknown, det: string, date: string) => {
      const key = `${det}|${date}`
      return closed.has(key) ? 'closed' : unknownCells.has(key) ? 'unknown' : 'open'
    })
    requireSAScope.mockReset()
    getOwnSiteDetachmentIds.mockReset()
    getOwnSiteDetachmentIds.mockResolvedValue(['d1'])
    logAuditEvent.mockReset()
    logAuditEvent.mockResolvedValue(undefined)
    session = fakeSupabase({ tables: {} })
    adminFake = fakeSupabase({ tables: {} })
  })

  // The SESSION client reads only the target row (authorisation). Every lock read
  // (anchor, window, predecessor, dtr cells) goes through the ADMIN client, in call
  // order: (End only) the exact anchor lookup `prev` (the latest earlier Start) and, when
  // it found a Start, the closing-End probe `closing` → the window `rows` → the latest
  // Start `before` and the latest End before the window → dtr_entries cells `dtrCells` →
  // (edit only) the post-save DTR cell read for the warning.
  function setupLock(o: {
    row?: Row | null
    prev?: unknown          // anchor lookup result (an End only): the latest earlier Start
    prevError?: unknown
    closing?: unknown       // closing-End probe (only read when `prev` holds a Start)
    rows?: unknown          // the window; defaults to the target row itself (edit) / START_D (delete)
    rowsError?: unknown
    before?: unknown        // the single start/end row before the window
    beforeError?: unknown
    dtrCells?: { detachment_id: string | null; work_date: string }[]
    dtrCellsError?: unknown
    del?: boolean
    isAdmin?: boolean
    userId?: string
    site?: boolean          // act as an SA at the row's site (not its reporter)
    adminUpdate?: { data?: unknown; error?: unknown }
    cell?: unknown
    cellError?: unknown
    darOwns?: boolean | 'error'
  }) {
    const theRow = o.row === undefined ? rowOf(START_D) : o.row
    loadedRow = theRow
    // Default actor: the row's own reporter (the lock model is under test; the site right has its own describe below).
    const actor = o.userId ?? (o.site ? 'sa-1' : 'guard-1')
    const lockReads: { data?: unknown; error?: unknown }[] = []
    // #2355 snapshot contract: an End's anchor comes from the ONE neighbourhood read (window + the latest Start / End before it), never
    // from a separate anchor lookup. `prev` (the Start an End closes) therefore rides in the window, or in the "latest Start before it" read when
    // the window does not hold it; an unreadable anchor (`prevError`) is an unreadable window.
    const prevRows = Array.isArray(o.prev) ? (o.prev as { id: string; type: string }[]) : []
    const windowRows = (o.rows ?? (o.del ? [START_D] : theRow ? [theRow] : [])) as { id: string }[]
    const prevOutside = prevRows.filter((p) => !windowRows.some((w) => w.id === p.id))
    lockReads.push({ data: theRow })
    lockReads.push(o.rowsError || (theRow?.type === 'end' && o.prevError)
      ? { data: null, error: o.rowsError ?? o.prevError }
      : { data: windowRows, error: null })
    lockReads.push(o.beforeError ? { data: null, error: o.beforeError } : { data: o.before ?? (theRow?.type === 'end' ? prevOutside : []), error: null })
    lockReads.push({ data: [], error: null }) // the latest End before the window
    const isAdmin = o.isAdmin ?? false
    const dtrReads: { data?: unknown; error?: unknown }[] = []
    if (!isAdmin) dtrReads.push(o.dtrCellsError ? { data: null, error: o.dtrCellsError } : { data: o.dtrCells ?? [], error: null })
    if (!o.del) {
      dtrReads.push(o.cellError
        ? { data: null, error: o.cellError }
        : { data: o.cell === undefined ? { manually_edited_at: null, status: 'present' } : o.cell, error: null })
    }
    session = fakeSupabase({
      tables: {},
      rpc: {
        dar_owns_hours: o.darOwns === 'error'
          ? { data: null, error: { message: 'function does not exist' } }
          : { data: o.darOwns ?? false, error: null },
      },
    })
    adminFake = fakeSupabase({
      tables: {
        guard_soundoffs: { select: lockReads, update: o.adminUpdate ?? { data: [{ id: 'x' }], error: null } },
        dtr_entries: { select: dtrReads, update: { data: null, error: null } },
      },
    })
    requireSAScope.mockResolvedValue({
      error: null, supabase: session.client, user: { id: actor }, isAdmin, roles: isAdmin ? ['admin'] : ['sa'],
    })
  }

  const edit = (id = 'st1', hours: number | null = null) => editLoaded({
    soundoffId: id, hoursRendered: hours, shift: 'DS', reasonCode: 'incorrect_soundoff_data', reasonDetail: null,
  }, '/dash')

  const writes = (f: ReturnType<typeof fakeSupabase>, table: string, op: 'update' | 'delete' = 'update') =>
    f.calls.filter((c) => c.table === table && c.op === op)

  describe('editGuardSoundoffWithReason — the write', () => {
    it('SA in scope, not the submitter: writes through the ADMIN client, filtered to a live row, and is ok', async () => {
      setupLock({ site: true })
      const res = await edit()
      expect(res).toEqual({ ok: true })
      expect(writes(session, 'guard_soundoffs')).toHaveLength(0)
      const [w] = writes(adminFake, 'guard_soundoffs')
      // updated_at / last_edited_by are set by the RPC from p_actor, not sent in the patch
      expect(w.payload).toMatchObject({ shift: 'DS', edit_reason_code: 'incorrect_soundoff_data' })
      expect(adminFake.rpcCalls[0].args).toMatchObject({ p_id: 'st1', p_actor: 'sa-1', p_right: 'own-site' })
      expect(w.filters).toEqual(expect.arrayContaining([['eq', 'id', 'st1'], ['is', 'deleted_at', null]]))
      expect(logAuditEvent).toHaveBeenCalledTimes(1)
      expect(logAuditEvent.mock.calls[0][0].metadata).toEqual({
        reason_code: 'incorrect_soundoff_data', work_date: '2026-09-10', detachment_id: 'd1',
      })
    })

    it('SA outside the detachment scope: denied, nothing written', async () => {
      setupLock({ row: rowOf(START_D, { detachment_id: 'dX' }), site: true })
      const res = await edit()
      expect(res).toEqual({ error: "You can't change this sound-off." })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
      expect(writes(session, 'guard_soundoffs')).toHaveLength(0)
    })

    it('NULL detachment + non-submitter non-admin: denied', async () => {
      setupLock({ row: rowOf(START_D, { detachment_id: null }), site: true })
      expect(await edit()).toEqual({ error: "You can't change this sound-off." })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
    })

    it('the submitter with a NULL detachment is allowed', async () => {
      setupLock({ row: rowOf(START_D, { detachment_id: null, submitted_by: 'guard-1' }), userId: 'guard-1' })
      expect(await edit()).toEqual({ ok: true })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(1)
    })

    it('an admin is allowed on a NULL-detachment row and skips the lock', async () => {
      setupLock({ row: rowOf(START_D, { detachment_id: null }), isAdmin: true })
      expect(await edit()).toEqual({ ok: true })
      expect(periodLockState).not.toHaveBeenCalled()
    })

    it('a trashed or missing row is "not found": the read is pinned to live rows', async () => {
      // the fake applies no filters: a trashed row is one the live-only read does not return
      setupLock({ row: null })
      expect(await edit()).toEqual({ error: "You can't change this sound-off." })
      const read = adminFake.calls.find((c) => c.table === 'guard_soundoffs' && c.op === 'select')
      expect(read?.filters).toEqual([['eq', 'id', 'st1'], ['is', 'deleted_at', null]])
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
    })

    it('0 rows updated: error, NO un-confirm, NO audit', async () => {
      setupLock({ adminUpdate: { data: [], error: null } })
      expect(await edit()).toEqual({ error: NOT_SAVED })
      expect(writes(adminFake, 'dtr_entries')).toHaveLength(0)
      expect(logAuditEvent).not.toHaveBeenCalled()
    })

    it('an update error is surfaced (user-facing wording); no un-confirm, no audit', async () => {
      setupLock({ adminUpdate: { data: null, error: { message: 'boom' } } })
      expect(await edit()).toEqual({ error: 'Could not save the edit. Try again.' })
      expect(writes(adminFake, 'dtr_entries')).toHaveLength(0)
      expect(logAuditEvent).not.toHaveBeenCalled()
    })

    // Every RPC answer maps to its own message (a "busy" guard must say retry, not "deleted"; a conflict re-judges once).
    const scriptRpc = (...answers: { data?: unknown; error?: unknown }[]) => {
      let n = 0
      adminFake.client.rpc = async (fn: string, args?: unknown) => {
        adminFake.rpcCalls.push({ fn, args })
        return answers[Math.min(n++, answers.length - 1)]
      }
    }
    const BUSY = "Another change to this guard's sound-offs was in progress. Try again in a moment."
    it.each([
      ['gone', { data: { status: 'gone' }, error: null }, NOT_SAVED],
      ['busy (lock timeout)', { data: null, error: { code: '55P03', message: 'x' } }, BUSY],
      ['busy (deadlock)', { data: null, error: { code: '40P01', message: 'x' } }, BUSY],
      ['period_closed (closed between judgment and lock)', { data: { status: 'period_closed' }, error: null }, CLOSED_MSG],
      ['unknown', { data: { status: 'unknown' }, error: null }, COULDNT_CHECK],
      ['refused (right lost under the lock)', { data: { status: 'refused' }, error: null }, "You can't change this sound-off."],
    ])('reason form: RPC %s maps to its message and writes no audit', async (_n, answer, message) => {
      setupLock({})
      scriptRpc(answer)
      expect(await edit()).toEqual({ error: message })
      expect(logAuditEvent).not.toHaveBeenCalled()
    })

  })

  describe('editGuardSoundoffWithReason — the period lock uses the ANCHORED work date', () => {
    it('an End at 08:30 PHT on D+1 anchors to the Start on D: refused when D is closed', async () => {
      closed.add('d1|2026-09-10')
      setupLock({ row: rowOf(END_D1), prev: [START_D] })
      expect(await edit('en1', 8)).toEqual({ error: CLOSED_MSG })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
    })

    it('a Start at 06:00 PHT on D (UTC date D-1) is judged on D: allowed when only D-1 is closed', async () => {
      closed.add('d1|2026-09-09')
      setupLock({ row: rowOf(EARLY_START) })
      expect(await edit('st2')).toEqual({ ok: true })
      expect(periodLockState).toHaveBeenCalledWith(expect.anything(), 'd1', '2026-09-10')
      expect(periodLockState).not.toHaveBeenCalledWith(expect.anything(), 'd1', '2026-09-09')
    })

    it('a lock read that cannot be answered refuses the edit', async () => {
      unknownCells.add('d1|2026-09-10')
      setupLock({})
      expect(await edit()).toEqual({ error: COULDNT_CHECK })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
    })

    it('a failed anchor read refuses a non-admin (cannot place the cell)', async () => {
      setupLock({ row: rowOf(END_D1), prevError: { message: 'down' } })
      expect(await edit('en1', 8)).toEqual({ error: COULDNT_CHECK })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
    })

    it('an unparseable submitted_at refuses a non-admin instead of throwing', async () => {
      setupLock({ row: rowOf(START_D, { submitted_at: 'garbage' }) })
      expect(await edit()).toEqual({ error: COULDNT_CHECK })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
    })

    it('an End anchored to a Start at ANOTHER detachment is refused when that detachment\'s cell is closed', async () => {
      closed.add('d2|2026-09-10')
      setupLock({ row: rowOf(END_D1), prev: [{ ...START_D, detachment_id: 'd2' }] })
      expect(await edit('en1', 8)).toEqual({ error: CLOSED_MSG })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
    })

    it('an End whose Start is months old is judged on the Start date (no 31-day window)', async () => {
      closed.add('d1|2026-06-01')
      setupLock({ row: rowOf(END_D1), prev: [{ id: 'old', type: 'start', submitted_at: '2026-06-01T10:00:00.000Z', detachment_id: 'd1' }] })
      expect(await edit('en1', 8)).toEqual({ error: CLOSED_MSG })
    })

    it('a Start at A whose End is at B is refused when B\'s cell is closed (one cell per guard/date takes the End detachment)', async () => {
      closed.add('dB|2026-09-10')
      setupLock({ rows: [rowOf(START_D), { ...END_D1, detachment_id: 'dB' }] })
      expect(await edit()).toEqual({ error: CLOSED_MSG })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
    })

    it('refused when the EXISTING dtr_entries cell sits under a detachment whose period is closed', async () => {
      closed.add('dC|2026-09-10')
      setupLock({ dtrCells: [{ detachment_id: 'dC', work_date: '2026-09-10' }] })
      expect(await edit()).toEqual({ error: CLOSED_MSG })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
    })

    it('refused when the dtr_entries read fails (non-admin)', async () => {
      setupLock({ dtrCellsError: { message: 'down' } })
      expect(await edit()).toEqual({ error: COULDNT_CHECK })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
    })

    it('refused when the window or predecessor read fails', async () => {
      setupLock({ rowsError: { message: 'down' } })
      expect(await edit()).toEqual({ error: COULDNT_CHECK })
      setupLock({ beforeError: { message: 'down' } })
      expect(await edit()).toEqual({ error: COULDNT_CHECK })
    })

    it('the row and the lock reads use the ADMIN client; the session reads no sound-off at all', async () => {
      setupLock({})
      await edit()
      expect(session.calls.filter((c) => c.table === 'guard_soundoffs')).toHaveLength(0)
      expect(adminFake.calls.filter((c) => c.table === 'dtr_entries' && c.op === 'select').length).toBeGreaterThanOrEqual(1)
    })

    it('a row and anchor with NO detachment at all is open by owner rule (nothing to look up)', async () => {
      setupLock({ row: rowOf(START_D, { detachment_id: null, submitted_by: 'sa-1' }), userId: 'sa-1' })
      expect(await edit()).toEqual({ ok: true })
      expect(periodLockState).not.toHaveBeenCalled()
    })

    it('a NULL-detachment End whose Start has a detachment is still locked on that Start cell', async () => {
      closed.add('d1|2026-09-10')
      setupLock({ row: rowOf(END_D1, { detachment_id: null, submitted_by: 'sa-1' }), prev: [START_D], userId: 'sa-1' })
      expect(await edit('en1', 8)).toEqual({ error: CLOSED_MSG })
    })

    it('an admin is not blocked by a closed period', async () => {
      closed.add('d1|2026-09-10')
      setupLock({ isAdmin: true })
      expect(await edit()).toEqual({ ok: true })
    })
  })

  describe('editGuardSoundoffWithReason — un-confirm and truthfulness warning', () => {
    it('un-confirms the ANCHORED cell (Start date for a next-morning End), via the admin client', async () => {
      setupLock({ row: rowOf(END_D1), prev: [START_D] })
      expect(await edit('en1', 8)).toEqual({ ok: true })
      // the un-confirm rides the RPC (same transaction as the edit): p_unconfirm_date is the ANCHORED work date, not the End's own date
      expect(adminFake.rpcCalls).toHaveLength(1)
      expect(adminFake.rpcCalls[0]).toMatchObject({
        fn: 'edit_guard_soundoff_locked',
        args: { p_id: 'en1', p_unconfirm_date: '2026-09-10', p_patch: expect.objectContaining({ hours_rendered: 8, shift: 'DS', edit_reason_code: 'incorrect_soundoff_data' }) },
      })
      // and the app issues no second, best-effort un-confirm statement of its own
      expect((adminFake.rpcCalls[0].args as { p_patch: object }).p_patch).not.toHaveProperty('confirmed_by')
    })

    it('a failed RPC (the edit + un-confirm transaction rolled back) is a failure with no audit and no warning read', async () => {
      setupLock({})
      adminFake.client.rpc = async (fn: string, args?: unknown) => {
        adminFake.rpcCalls.push({ fn, args })
        return { data: null, error: { code: '57014', message: 'nope' } }
      }
      expect(await edit()).toEqual({ error: 'Could not save the edit. Try again.' })
      expect(logAuditEvent).not.toHaveBeenCalled()
    })

    it('a hand-edited DTR cell: ok + a warning that pay will not change', async () => {
      setupLock({ cell: { manually_edited_at: '2026-09-11T01:00:00Z', status: 'present' } })
      const res = await edit()
      expect(res.ok).toBe(true)
      expect(res.warning).toMatch(/hand-edited/i)
      expect(res.warning).toMatch(/saved/i)
    })

    it('a leave / absent cell: ok + a warning', async () => {
      setupLock({ cell: { manually_edited_at: null, status: 'leave' } })
      expect((await edit()).warning).toMatch(/leave or absent/i)
      setupLock({ cell: { manually_edited_at: null, status: 'absent' } })
      expect((await edit()).warning).toMatch(/leave or absent/i)
    })

    it('DAR-owned hours: ok + a warning', async () => {
      setupLock({ darOwns: true })
      const res = await edit()
      expect(res.ok).toBe(true)
      expect(res.warning).toMatch(/DAR/)
      // #1482: a DAR-owned cell refuses a direct edit, so the advice points to the DAR, never the DTR cell.
      expect(res.warning).toMatch(/Ask the site supervisor to change them in the DAR\.$/)
      expect(res.warning).not.toMatch(/Edit the DTR cell/)
      expect(session.rpcCalls).toEqual([{ fn: 'dar_owns_hours', args: { p_detachment_id: 'd1', p_work_date: '2026-09-10' } }])
    })

    it('a clean cell: no warning key at all', async () => {
      setupLock({})
      expect(await edit()).toEqual({ ok: true })
    })

    it('read errors (cell and rpc) never fail the action and add no warning', async () => {
      setupLock({ cellError: { message: 'x' }, darOwns: 'error' })
      expect(await edit()).toEqual({ ok: true })
    })
  })

  describe('deleteGuardSoundoffSilent — lock covers the ±2-day re-derive neighbourhood', () => {
    const del = () => deleteGuardSoundoffSilent('st1', '/dash')
    const setupDelete = (o: Omit<Parameters<typeof setup>[0], 'row' | 'del'>) => {
      setupLock({ row: rowOf(START_D), del: true, ...o })
    }

    it('refused when a neighbour End would re-anchor onto a closed date once the Start is gone', async () => {
      // With the Start, END_D1 anchors to 09-10 (open); without it, END_D1 is an orphan on 09-11 (closed).
      closed.add('d1|2026-09-11')
      setupDelete({ rows: [START_D, END_D1] })
      expect(await del()).toEqual({ error: CLOSED_MSG })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
    })

    it('refused when the neighbour End at ANOTHER detachment would land on a closed cell of its own', async () => {
      closed.add('d2|2026-09-11')
      setupDelete({ rows: [START_D, { ...END_D1, detachment_id: 'd2' }] })
      expect(await del()).toEqual({ error: CLOSED_MSG })
    })

    it('refused when the lock cannot be read', async () => {
      unknownCells.add('d1|2026-09-10')
      setupDelete({ rows: [START_D] })
      expect(await del()).toEqual({ error: COULDNT_CHECK })
    })

    it('an End target is judged on its exact (months-old) Start, not the 31-day window', async () => {
      closed.add('d2|2026-06-01')
      setupLock({
        row: rowOf(END_D1), del: true,
        prev: [{ id: 'old', type: 'start', submitted_at: '2026-06-01T10:00:00.000Z', detachment_id: 'd2' }],
        rows: [END_D1],
      })
      expect(await deleteGuardSoundoffSilent('en1', '/dash')).toEqual({ error: CLOSED_MSG })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
    })

    it('refused (never throws) on an unparseable timestamp', async () => {
      setupLock({ row: rowOf(START_D, { submitted_at: 'garbage' }), del: true })
      expect(await del()).toEqual({ error: COULDNT_CHECK })
    })

    it('refused when the predecessor read fails', async () => {
      setupDelete({ beforeError: { message: 'down' } })
      expect(await del()).toEqual({ error: COULDNT_CHECK })
    })

    it('a predecessor OLDER than the 31-day window anchors the post-delete End: refused when that old cell is closed', async () => {
      // July Start (d2, in a closed period), Sept Start (target), Sept End. Deleting the Sept Start
      // re-anchors the End to the July Start — beyond the 31-day window, only the predecessor read finds it.
      closed.add('d2|2026-07-01')
      setupDelete({
        rows: [START_D, END_D1],
        before: [{ id: 'jul', type: 'start', submitted_at: '2026-07-01T10:00:00.000Z', detachment_id: 'd2' }],
      })
      expect(await del()).toEqual({ error: CLOSED_MSG })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
    })

    it('the lock reads go through the ADMIN client, never the session', async () => {
      setupDelete({ rows: [START_D] })
      await del()
      expect(session.calls.filter((c) => c.table === 'guard_soundoffs')).toHaveLength(0) // the row itself is read by the service role too
      expect(adminFake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'select').length).toBeGreaterThanOrEqual(2)
    })

    it('refused when the existing DTR cell sits under a detachment whose period is closed', async () => {
      closed.add('dB|2026-09-10')
      setupDelete({ rows: [START_D], dtrCells: [{ detachment_id: 'dB', work_date: '2026-09-10' }] })
      expect(await del()).toEqual({ error: CLOSED_MSG })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
    })

    it('refused when the dtr_entries read fails', async () => {
      setupDelete({ rows: [START_D], dtrCellsError: { message: 'down' } })
      expect(await del()).toEqual({ error: COULDNT_CHECK })
    })

    it('refused when the start/end read fails', async () => {
      setupDelete({ rowsError: { message: 'down' } })
      expect(await del()).toEqual({ error: COULDNT_CHECK })
    })

    it('allowed when every touched cell is open; an admin skips the lock', async () => {
      setupDelete({ rows: [START_D, END_D1] })
      expect(await del()).toEqual({ ok: true })
      closed.add('d1|2026-09-10')
      setupDelete({ rows: [START_D, END_D1], isAdmin: true })
      expect(await del()).toEqual({ ok: true })
    })
  })

  describe('deleteGuardSoundoff (self-delete) — now period-locked for non-admins', () => {
    // A thrown server-action error is redacted in production, so the guard would never see the
    // lock wording: the refusal redirects with a FlashToast error key instead (components/FlashToast.tsx).
    const LIST = '/dashboard/reports/guard/soundoff'
    const NEW = '/dashboard/reports/guard/soundoff/new'
    // The guard's SESSION sees only the target row (SA-filed rows are hidden by RLS);
    // every lock read comes from the ADMIN client.
    function setupSelf(o: {
      roles?: string[]; rows?: unknown; rowsError?: unknown; target?: Record<string, unknown>
      prev?: unknown; before?: unknown; dtrCells?: unknown[]
    }) {
      const target = o.target ?? { id: 'st1', submitted_by: 'guard-1', filed_on_behalf: false, guard_id: 'g1', submitted_at: START_D.submitted_at, detachment_id: 'd1', type: 'start' }
      session = fakeSupabase({
        user: { id: 'guard-1' },
        tables: {
          profiles: { select: { data: { roles: o.roles ?? [], status: 'active' } } },
        },
      })
      // the service role reads the target row first, then the lock
      const lockReads: { data?: unknown; error?: unknown }[] = [{ data: target }]
      // the window, then the latest Start / End before it (an End's anchor comes from this one read, #2355)
      const win = (o.rows ?? [START_D]) as { id: string }[]
      const prevOutside = (Array.isArray(o.prev) ? (o.prev as { id: string }[]) : []).filter((p) => !win.some((w) => w.id === p.id))
      lockReads.push(o.rowsError ? { data: null, error: o.rowsError } : { data: win, error: null })
      lockReads.push({ data: o.before ?? prevOutside, error: null }, { data: [], error: null })
      adminFake = fakeSupabase({
        tables: {
          guard_soundoffs: { select: lockReads, update: { data: [{ id: 'st1' }], error: null } },
          dtr_entries: { select: { data: o.dtrCells ?? [], error: null } },
        },
      })
    }

    it('redirects with the closed-period flash and does not delete', async () => {
      closed.add('d1|2026-09-10')
      setupSelf({})
      await expect(deleteGuardSoundoff('st1')).rejects.toMatchObject({ digest: `NEXT_REDIRECT;${LIST}?flash=soundoff_period_closed` })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
      expect(logAuditEvent).not.toHaveBeenCalled()
    })

    it('an SA-filed anchoring Start the guard cannot see (RLS) still locks the delete: the reads use the ADMIN client', async () => {
      // The guard deletes their own End next morning; the Start (SA-filed, closed period d2) is invisible to the session.
      closed.add('d2|2026-09-10')
      setupSelf({
        target: { id: 'en1', submitted_by: 'guard-1', filed_on_behalf: false, guard_id: 'g1', submitted_at: END_D1.submitted_at, detachment_id: 'd1', type: 'end' },
        prev: [{ ...START_D, detachment_id: 'd2' }],
        rows: [{ ...START_D, detachment_id: 'd2' }, END_D1],
      })
      await expect(deleteGuardSoundoff('en1')).rejects.toMatchObject({ digest: `NEXT_REDIRECT;${LIST}?flash=soundoff_period_closed` })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
      expect(session.calls.filter((c) => c.table === 'guard_soundoffs')).toHaveLength(0) // the session reads no sound-off
      expect(adminFake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'select').length).toBeGreaterThanOrEqual(3)
    })

    it('redirects with the could-not-check flash when the lock is unreadable', async () => {
      setupSelf({ rowsError: { message: 'down' } })
      await expect(deleteGuardSoundoff('st1')).rejects.toMatchObject({ digest: `NEXT_REDIRECT;${LIST}?flash=soundoff_period_unknown` })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
    })

    it('a lock refusal from the /new duplicate prompt lands back on that page with the error flash (not ?flash=deleted)', async () => {
      closed.add('d1|2026-09-10')
      setupSelf({})
      await expect(deleteGuardSoundoff('st1', `${NEW}?flash=deleted`)).rejects.toMatchObject({
        digest: `NEXT_REDIRECT;${NEW}?flash=soundoff_period_closed`,
      })
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(0)
    })

    // P2b: every helper outcome keeps today's landing. The RPC answers are scripted; lock-unknown (the lock cannot be read) and
    // served-unavailable (the served check cannot be read) are asserted SEPARATELY, each with its own FlashToast key.
    const scriptRpc = (...answers: { data?: unknown; error?: unknown }[]) => {
      let n = 0
      adminFake.client.rpc = async (fn: string, args?: unknown) => {
        adminFake.rpcCalls.push({ fn, args })
        return answers[Math.min(n++, answers.length - 1)]
      }
    }
    const flash = (key: string) => ({ digest: `NEXT_REDIRECT;${LIST}?flash=${key}` })
    it('lock-unknown: an unreadable lock lands on soundoff_period_unknown (not the served-check key)', async () => {
      setupSelf({ dtrCells: undefined, rowsError: { message: 'down' } })
      await expect(deleteGuardSoundoff('st1')).rejects.toMatchObject(flash('soundoff_period_unknown'))
    })
    it('served-unavailable: an admin (no lock) whose neighbourhood cannot be read lands on soundoff_served_check_unavailable', async () => {
      setupSelf({ roles: ['admin'], rowsError: { message: 'down' } })
      await expect(deleteGuardSoundoff('st1')).rejects.toMatchObject(flash('soundoff_served_check_unavailable'))
      expect(adminFake.rpcCalls).toHaveLength(0)
    })
    it.each([
      ['period_closed', { data: { status: 'period_closed' }, error: null }, 'soundoff_period_closed'],
      ['unknown', { data: { status: 'unknown' }, error: null }, 'soundoff_period_unknown'],
      ['busy: lock timeout', { data: null, error: { code: '55P03', message: 'x' } }, 'soundoff_write_busy'],
      ['busy: deadlock', { data: null, error: { code: '40P01', message: 'x' } }, 'soundoff_write_busy'],
    ])('RPC %s redirects with %s flash and writes no audit', async (_n, answer, key) => {
      setupSelf({})
      scriptRpc(answer)
      await expect(deleteGuardSoundoff('st1')).rejects.toMatchObject(flash(key))
      expect(logAuditEvent).not.toHaveBeenCalled()
    })
    it('RPC gone (already in Trash) lands on the list with no flash and no audit', async () => {
      setupSelf({})
      scriptRpc({ data: { status: 'gone' }, error: null })
      await expect(deleteGuardSoundoff('st1')).rejects.toMatchObject({ digest: `NEXT_REDIRECT;${LIST}` })
      expect(logAuditEvent).not.toHaveBeenCalled()
    })
    it('RPC refused (the actor lost the right under the lock) is the one fixed refusal', async () => {
      setupSelf({})
      scriptRpc({ data: { status: 'refused' }, error: null })
      await expect(deleteGuardSoundoff('st1')).rejects.toThrow("You can't change this sound-off.")
    })
    it('a failed write the re-read does not find committed throws the fixed text (never the exception text) and audits nothing', async () => {
      setupSelf({})
      scriptRpc({ data: null, error: { code: '57014', message: 'secret internals' } })
      await expect(deleteGuardSoundoff('st1')).rejects.toThrow("Couldn't move this sound-off to Trash. Try again.")
      expect(logAuditEvent).not.toHaveBeenCalled()
    })

    it('deletes (then redirects) when the period is open', async () => {
      setupSelf({})
      await expect(deleteGuardSoundoff('st1')).rejects.toThrow('NEXT_REDIRECT')
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(1)
    })

    it('an admin is not blocked by a closed period', async () => {
      closed.add('d1|2026-09-10')
      setupSelf({ roles: ['admin'] })
      await expect(deleteGuardSoundoff('st1')).rejects.toThrow('NEXT_REDIRECT')
      expect(writes(adminFake, 'guard_soundoffs')).toHaveLength(1)
    })
  })
})

let loadedRow: { shift?: string | null; hours_rendered?: number | null } | null = null
// R7-B2: a form-facing edit needs the baseline the form loaded; these fixtures send the shift / hours the target row holds.
function editLoaded(input: Parameters<typeof editGuardSoundoffWithReason>[0], path: string) {
  return editGuardSoundoffWithReason({ expected: { shift: loadedRow?.shift ?? null, hours: loadedRow?.hours_rendered ?? null }, ...input }, path)
}
