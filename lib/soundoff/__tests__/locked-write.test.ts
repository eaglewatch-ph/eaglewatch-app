// The locked guard sound-off write helpers (#2355): the app judges from ONE neighbourhood snapshot and the RPC commits it under the
// per-guard lock. Each test names the production failure it would catch.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fakeSupabase, type Filter } from './fake-supabase'

const periodLockState = vi.hoisted(() => vi.fn())
vi.mock('@/lib/dtr-scope', () => ({ periodLockState }))
let adminForServed: ReturnType<typeof fakeSupabase>
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => adminForServed.client, hasAdminClient: () => true }))

import {
  trashGuardSoundoffLocked, runGuardTrashPass, editJudgement, type LiveRow, type TrashOutcome,
} from '../locked-write'

const has = (filters: Filter[], fn: string) => filters.some((f) => f[0] === fn)
const eqId = (filters: Filter[]) => filters.find((f) => f[0] === 'eq' && f[1] === 'id')

// A Start at 17 March 12:00 PHT, microsecond precision like PostgREST; the guard filed it themselves (own-report).
const ROW: LiveRow = {
  id: 's1', guard_id: 'g1', type: 'start', detachment_id: 'd1', submitted_at: '2026-03-17T04:00:00.123456+00:00',
  submitted_by: 'u1', filed_on_behalf: false,
}
const OWN = { userId: 'u1', active: true, roles: ['guard'], ownSiteIds: [] as string[] }
const ADMIN = { userId: 'a1', active: true, roles: ['admin'], ownSiteIds: [] as string[] }

type Opts = {
  window?: unknown
  windowError?: boolean
  dtrError?: boolean
  rpc?: unknown | unknown[]
  /** what the "who deleted it" re-read returns */
  reread?: { data?: unknown; error?: unknown }
  /** the live-row read of a retry */
  fresh?: { data?: unknown; error?: unknown }
}
function setup(o: Opts = {}) {
  const rpcAnswers = Array.isArray(o.rpc) ? o.rpc : [o.rpc ?? { data: { status: 'ok' }, error: null }]
  let rpcN = 0
  const admin = fakeSupabase({
    tables: {
      guard_soundoffs: {
        select: (filters) => {
          if (has(filters, 'gte')) return o.windowError ? { data: null, error: { message: 'x' } } : { data: o.window ?? [ROW], error: null }
          if (has(filters, 'lt')) return { data: [], error: null }
          if (eqId(filters) && has(filters, 'is')) return o.fresh ?? { data: ROW, error: null }
          return o.reread ?? { data: { deleted_at: null, deleted_by: null }, error: null }
        },
      },
      dtr_entries: { select: o.dtrError ? { data: null, error: { message: 'x' } } : { data: [], error: null } },
    },
    rpc: { trash_guard_soundoff_locked: () => rpcAnswers[Math.min(rpcN++, rpcAnswers.length - 1)] as { data?: unknown; error?: unknown } },
  })
  adminForServed = admin
  const supabase = fakeSupabase({ tables: { detachments: { select: { data: { status: 'active' }, error: null } } } })
  return { admin, supabase }
}
const run = (s: ReturnType<typeof setup>, identity = OWN, row = ROW) =>
  trashGuardSoundoffLocked({ supabase: s.supabase.client, admin: s.admin.client, identity, row })

beforeEach(() => { periodLockState.mockReset(); periodLockState.mockResolvedValue('open') })

describe('trashGuardSoundoffLocked', () => {
  it('sends the judged snapshot verbatim (µs timestamps, cells, dates, the right) so the RPC can pin exactly what was judged', async () => {
    const s = setup()
    expect(await run(s)).toEqual({ kind: 'moved' })
    const args = s.admin.rpcCalls[0].args as Record<string, unknown>
    expect(args).toMatchObject({
      p_actor: 'u1', p_id: 's1', p_right: 'own-report',
      p_expected_row: { guard_id: 'g1', type: 'start', detachment_id: 'd1', submitted_at: ROW.submitted_at, submitted_by: 'u1', filed_on_behalf: false },
      p_rows: [{ id: 's1', type: 'start', submitted_at: '2026-03-17T04:00:00.123456+00:00', detachment_id: 'd1' }],
      p_cells: [{ detachment_id: 'd1', work_date: '2026-03-17' }],
      p_dates: ['2026-03-17'],
    })
    expect(s.admin.rpcCalls[0].fn).toBe('trash_guard_soundoff_locked')
  })

  it('an admin judges no period lock: no cells and no dates are sent, but the neighbourhood is still pinned', async () => {
    const s = setup()
    expect(await run(s, ADMIN)).toEqual({ kind: 'moved' })
    const args = s.admin.rpcCalls[0].args as Record<string, unknown>
    expect(args).toMatchObject({ p_right: 'admin', p_cells: [], p_dates: [] })
    expect((args.p_rows as unknown[]).length).toBe(1)
    expect(periodLockState).not.toHaveBeenCalled()
  })

  it('R1-B1 sequence: a conflict re-judges from fresh reads, so a period that closed meanwhile refuses instead of deleting into it', async () => {
    // First judgment: open. The guard's rows change (conflict). Second judgment: the period is now closed.
    periodLockState.mockResolvedValueOnce('open').mockResolvedValue('closed')
    const s = setup({ rpc: { data: { status: 'conflict' }, error: null } })
    expect(await run(s)).toEqual({ kind: 'refused', reason: 'locked' })
    expect(s.admin.rpcCalls).toHaveLength(1)
  })

  it('a second conflict in a row is busy (retry text), never a third attempt', async () => {
    const s = setup({ rpc: { data: { status: 'conflict' }, error: null } })
    expect(await run(s)).toEqual({ kind: 'refused', reason: 'busy' })
    expect(s.admin.rpcCalls).toHaveLength(2)
  })

  it('a conflict whose target vanished meanwhile is gone, not a retry loop', async () => {
    const s = setup({ rpc: { data: { status: 'conflict' }, error: null }, fresh: { data: null, error: null } })
    expect(await run(s)).toEqual({ kind: 'refused', reason: 'gone' })
  })

  it.each(['55P03', '40P01'])('SQLSTATE %s (lock timeout / deadlock) is busy and skippable, not a failure that stops a bulk pass', async (code) => {
    const s = setup({ rpc: { data: null, error: { code, message: 'x' } } })
    expect(await run(s)).toEqual({ kind: 'refused', reason: 'busy' })
  })

  it('any other RPC error is a failure, and the ambiguity re-read says whether THIS actor\'s delete landed', async () => {
    const err = { data: null, error: { code: '57014', message: 'x' } }
    expect(await run(setup({ rpc: err, reread: { data: { deleted_at: 'now', deleted_by: 'u1' }, error: null } }))).toEqual({ kind: 'failed', moved: true })
    expect(await run(setup({ rpc: err, reread: { data: { deleted_at: 'now', deleted_by: 'someone-else' }, error: null } }))).toEqual({ kind: 'failed', moved: false })
    expect(await run(setup({ rpc: err, reread: { data: null, error: { message: 'x' } } }))).toEqual({ kind: 'failed', moved: 'unknown' })
  })

  it.each<[string, TrashOutcome]>([
    ['gone', { kind: 'refused', reason: 'gone' }],
    ['period_closed', { kind: 'refused', reason: 'locked' }],
    ['unknown', { kind: 'refused', reason: 'lock-unknown' }],
    ['refused', { kind: 'refused', reason: 'no-right' }],
  ])('RPC status %s maps to its own refusal', async (status, expected) => {
    expect(await run(setup({ rpc: { data: { status }, error: null } }))).toEqual(expected)
  })

  it('an unreadable lock (cells) and an unreadable neighbourhood are different refusals: lock-unknown vs served-unavailable', async () => {
    expect(await run(setup({ dtrError: true }))).toEqual({ kind: 'refused', reason: 'lock-unknown' })
    // Admin: no lock read at all; the neighbourhood read failing is the served-check message.
    expect(await run(setup({ windowError: true }), ADMIN)).toEqual({ kind: 'refused', reason: 'served-unavailable' })
  })

  it('no right at all (someone else\'s row, not staff) is refused before any lock or RPC', async () => {
    const s = setup()
    expect(await run(s, { ...OWN, userId: 'other' })).toEqual({ kind: 'refused', reason: 'no-right' })
    expect(s.admin.rpcCalls).toHaveLength(0)
  })
})

describe('a deadlock (40P01) on the locked RPC', () => {
  const DEADLOCK = { data: null, error: { code: '40P01', message: 'deadlock detected' } }
  beforeEach(() => { vi.spyOn(Math, 'random').mockReturnValue(0); vi.spyOn(console, 'warn').mockImplementation(() => {}) })
  afterEach(() => vi.restoreAllMocks())

  // FAILS IF the shared adapter turns the first 40P01 straight into "busy" (main: no retry before the SQLSTATE is mapped), so a delete
  // that one more try would have landed is refused as busy.
  it('is repeated BEFORE it becomes busy: the second try lands the delete, with the same judged arguments', async () => {
    const s = setup({ rpc: [DEADLOCK, { data: { status: 'ok' }, error: null }] })
    expect(await run(s)).toEqual({ kind: 'moved' })
    expect(s.admin.rpcCalls).toHaveLength(2)
    expect(s.admin.rpcCalls[1].args).toEqual(s.admin.rpcCalls[0].args)
  })

  // FAILS IF a deadlock that outlives every try is shown as anything but the skippable busy refusal, or is tried more than 3 times.
  it('every try 40P01 -> busy after exactly 3 requests', async () => {
    const s = setup({ rpc: DEADLOCK })
    expect(await run(s)).toEqual({ kind: 'refused', reason: 'busy' })
    expect(s.admin.rpcCalls).toHaveLength(3)
  })
})

describe('runGuardTrashPass', () => {
  const mk = (id: string, guard: string, at: string): LiveRow => ({ ...ROW, id, guard_id: guard, submitted_at: at })
  const moved: TrashOutcome = { kind: 'moved' }

  it('R1-P2a: a failure on one guard does not lose a delete another worker still had in flight (its move is audited and counted)', async () => {
    const rows = [mk('a1', 'g1', '2026-03-01T00:00:00Z'), mk('b1', 'g2', '2026-03-01T00:00:00Z'), mk('c1', 'g3', '2026-03-01T00:00:00Z'), mk('d1', 'g4', '2026-03-01T00:00:00Z'), mk('e1', 'g5', '2026-03-01T00:00:00Z')]
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    const started: string[] = []
    const trashOne = async (row: LiveRow): Promise<TrashOutcome> => {
      started.push(row.id)
      if (row.id === 'a1') { await Promise.resolve(); release(); return { kind: 'failed', moved: false } }
      await gate // still in flight when a1 fails
      return moved
    }
    const pass = await runGuardTrashPass({ rows, trashOne, recheck: async () => false })
    expect(pass.failed).toBe(true)
    expect(pass.movedIds.sort()).toEqual(['b1', 'c1', 'd1'])
    // the 5th guard was never scheduled after the failure
    expect(started).not.toContain('e1')
    expect(pass.notProcessed).toBe(1)
  })

  it('an ambiguous failed row is re-read once more at the end; a row that did move is audited, one still unknown is reported', async () => {
    const rows = [mk('a1', 'g1', '2026-03-01T00:00:00Z'), mk('b1', 'g2', '2026-03-01T00:00:00Z')]
    const pass = await runGuardTrashPass({
      rows, concurrency: 2,
      trashOne: async () => ({ kind: 'failed', moved: 'unknown' }),
      recheck: async (row) => (row.id === 'a1' ? true : 'unknown'),
    })
    expect(pass.movedIds).toEqual(['a1'])
    expect(pass.uncertainIds).toEqual(['b1'])
  })

  it('rows of one guard run strictly one at a time, oldest first, guards ascending', async () => {
    const order: string[] = []
    let inFlightPerGuard = 0
    const rows = [mk('g2-b', 'g2', '2026-03-02T00:00:00Z'), mk('g1-b', 'g1', '2026-03-02T00:00:00Z'), mk('g1-a', 'g1', '2026-03-01T00:00:00Z'), mk('g2-a', 'g2', '2026-03-01T00:00:00Z')]
    const pass = await runGuardTrashPass({
      rows, concurrency: 1, recheck: async () => false,
      trashOne: async (row) => {
        if (row.guard_id === 'g1') { inFlightPerGuard++; expect(inFlightPerGuard).toBe(1) }
        order.push(row.id)
        await Promise.resolve()
        if (row.guard_id === 'g1') inFlightPerGuard--
        return moved
      },
    })
    expect(order).toEqual(['g1-a', 'g1-b', 'g2-a', 'g2-b'])
    expect(pass.movedIds).toHaveLength(4)
  })

  it('time budget: nothing new starts after the cutoff and the rest is reported as notProcessed (the action must answer inside its 60 s limit)', async () => {
    let clock = 0
    const rows = [mk('a', 'g1', '2026-03-01T00:00:00Z'), mk('b', 'g1', '2026-03-02T00:00:00Z'), mk('c', 'g1', '2026-03-03T00:00:00Z')]
    const pass = await runGuardTrashPass({
      rows, budgetMs: 40_000, now: () => clock, recheck: async () => false,
      trashOne: async () => { clock += 25_000; return moved },
    })
    expect(pass.movedIds).toEqual(['a', 'b'])
    expect(pass.notProcessed).toBe(1)
    expect(pass.failed).toBe(false)
  })

  it('counts every refusal reason in its own bucket (lock-unknown and served-unavailable share "unknown")', async () => {
    const reasons = ['no-right', 'other-site', 'locked', 'lock-unknown', 'not-served', 'served-unavailable', 'gone', 'busy'] as const
    const rows = reasons.map((r, i) => mk(`r${i}`, `g${i}`, '2026-03-01T00:00:00Z'))
    const pass = await runGuardTrashPass({
      rows, recheck: async () => false,
      trashOne: async (row) => ({ kind: 'refused', reason: reasons[Number(row.id.slice(1))] }),
    })
    expect(pass.skippedBy).toEqual({ noRight: 1, otherSite: 1, locked: 1, notServed: 1, unknown: 2, gone: 1, busy: 1, reportPending: 0 })
  })
})

describe('editJudgement', () => {
  const start = (id: string, at: string, det: string) => ({ id, type: 'start', submitted_at: at, detachment_id: det })
  it('F8: a type change judges the cells of the OLD row and of the NEW row, so neither the date it leaves nor the one it lands on is skipped', async () => {
    // A Day-Off at store d1 on 17 March turns into a Start at store d2: the cell it leaves (d1, 17 Mar) and the one it lands on (d2, 17 Mar).
    const admin = fakeSupabase({ tables: { dtr_entries: { select: { data: [], error: null } } } })
    const off: LiveRow = { ...ROW, id: 'o1', type: 'day_off', detachment_id: 'd1' }
    const j = await editJudgement(admin.client, [], off, { type: 'start', detachmentId: 'd2' })
    const keys = (j?.cells ?? []).map((c) => `${c.detachmentId}|${c.workDate}`).sort()
    expect(keys).toEqual(['d1|2026-03-17', 'd2|2026-03-17'])
    expect(j?.dates).toEqual(['2026-03-17'])
  })
  it('a Start turned into a Day-Off re-anchors its End: the End\'s new (orphan) date is judged and pinned', async () => {
    const admin = fakeSupabase({ tables: { dtr_entries: { select: { data: [], error: null } } } })
    const s = start('s1', '2026-03-17T10:00:00.000000+00:00', 'd1')
    const e = { id: 'e1', type: 'end', submitted_at: '2026-03-18T00:30:00.000000+00:00', detachment_id: 'd1' }
    const j = await editJudgement(admin.client, [s, e], { ...ROW, id: 's1', submitted_at: s.submitted_at }, { type: 'day_off', detachmentId: 'd1' })
    expect(j?.dates.sort()).toEqual(['2026-03-17', '2026-03-18'])
  })
  it('null when the End is not in the snapshot (cannot judge) or the DTR read fails', async () => {
    const admin = fakeSupabase({ tables: { dtr_entries: { select: { data: null, error: { message: 'x' } } } } })
    expect(await editJudgement(admin.client, [], { ...ROW, type: 'end' })).toBeNull()
    expect(await editJudgement(admin.client, [start('s1', ROW.submitted_at, 'd1')], ROW)).toBeNull()
  })
})

// ---- #2573: the database's one-store refusal ----------------------------------------------------------------------------------------
import { editGuardSoundoffLocked, restoreGuardSoundoffLocked } from '@/lib/soundoff/locked-write'
import { isOneStoreViolation, oneStoreDbMessage, ONE_STORE_DB_REFUSAL, ONE_STORE_DB_REFUSAL_SELF, ONE_STORE_DB_UNCHECKABLE } from '@/lib/soundoff/one-store-per-day'

describe('one-store refusal (EWS01) from the guard-sound-off trigger', () => {
  const failing = (error: { code: string; message: string }) => ({ rpc: vi.fn(async () => ({ data: null, error })) })
  const row = { id: 'r1', guard_id: 'g1', type: 'start', detachment_id: 'd1', submitted_at: '2026-11-02T00:00:00Z', submitted_by: 'u', filed_on_behalf: false }
  const editArgs = { actorId: 'a', right: 'admin' as const, row, patch: { detachment_id: 'd2' }, rows: [], cells: [], dates: [], unconfirmDate: null }
  // Catches: a database refusal reading as 'failed' (raw text) or as 'conflict' (a re-judge loops to "busy", #2497).
  it('an edit answered with EWS01 is status one-store (never conflict or failed), carrying the error', async () => {
    const out = await editGuardSoundoffLocked(failing({ code: 'EWS01', message: 'one_store_clash' }), editArgs)
    expect(out.status).toBe('one-store')
    expect(out.error?.code).toBe('EWS01')
  })
  it('a Restore answered with EWS01 is { kind: one-store }, never busy', async () => {
    const out = await restoreGuardSoundoffLocked(failing({ code: 'EWS01', message: 'one_store_clash' }), 'actor', 'r1')
    expect(out).toMatchObject({ kind: 'one-store' })
  })
  // Catches: the new own-record Restore refusal (#170) falling through to "restore answered own_record_locked" (the generic failure) instead of the fixed own-record copy.
  it('a Restore answered own_record_locked is { kind: own-record-locked }, never a generic error', async () => {
    const admin = { rpc: vi.fn(async () => ({ data: { status: 'own_record_locked' }, error: null })) }
    expect(await restoreGuardSoundoffLocked(admin, 'actor', 'r1')).toEqual({ kind: 'own-record-locked' })
  })
  // Catches: the new pending-report Restore refusal (#187) falling through to "restore answered end_report_pending" (the generic failure) instead of its own outcome.
  it('a Restore answered end_report_pending is { kind: report-pending }, never a generic error', async () => {
    const admin = { rpc: vi.fn(async () => ({ data: { status: 'end_report_pending' }, error: null })) }
    expect(await restoreGuardSoundoffLocked(admin, 'actor', 'r1')).toEqual({ kind: 'report-pending' })
  })
  it('the trigger\'s isolation and mixed-statement refusals are one-store family with the retry sentence; an unrelated P0001 is not', async () => {
    for (const message of ['one_store_isolation', 'one_store_mixed_statement']) {
      const out = await editGuardSoundoffLocked(failing({ code: 'P0001', message }), editArgs)
      expect(out.status).toBe('one-store')
      expect(oneStoreDbMessage(out.error)).toBe(ONE_STORE_DB_UNCHECKABLE)
    }
    expect(isOneStoreViolation({ code: 'P0001', message: 'soundoff_period_closed' })).toBe(false)
    expect((await editGuardSoundoffLocked(failing({ code: 'P0001', message: 'soundoff_period_closed' }), editArgs)).status).toBe('failed')
  })
  it('the sentence: guard wording for the guard\'s own submit, staff wording otherwise', () => {
    expect(oneStoreDbMessage({ code: 'EWS01' })).toBe(ONE_STORE_DB_REFUSAL)
    expect(oneStoreDbMessage({ code: 'EWS01' }, true)).toBe(ONE_STORE_DB_REFUSAL_SELF)
  })
})

// ---- #3342: the own End window statuses -------------------------------------------------------------------------------------------
describe('own End window statuses (20270218100300)', () => {
  const answering = (data: unknown) => ({ rpc: vi.fn(async () => ({ data, error: null })) })
  const row = { id: 'r1', guard_id: 'g1', type: 'end', detachment_id: 'd1', submitted_at: '2026-11-02T00:00:00Z', submitted_by: 'u', filed_on_behalf: false }
  const editArgs = { actorId: 'a', right: 'own-report' as const, row, patch: { hours_rendered: 8 }, rows: [], cells: [], dates: [], unconfirmDate: null }

  // Catches: the generic "edit answered end_locked" failure text, which would send every refused guard to "Try again".
  it.each(['end_locked', 'own_record_locked', 'end_report_linked', 'end_store_required', 'report_reason_missing', 'reason_required', 'end_report_pending'])(
    'an edit answered %s keeps its own status',
    async (status) => {
      expect((await editGuardSoundoffLocked(answering({ status }), editArgs)).status).toBe(status)
    },
  )

  // Catches: `data` dropped by callLockedRpc, so the audit event could never say that a report was filed.
  it('an ok edit carries the database report answer', async () => {
    expect(await editGuardSoundoffLocked(answering({ status: 'ok', report: 'filed' }), editArgs)).toMatchObject({ status: 'ok', report: 'filed' })
    expect(await editGuardSoundoffLocked(answering({ status: 'ok' }), editArgs)).toMatchObject({ status: 'ok', report: 'none' })
  })

  // Catches: a bulk skip for a locked End / pending report landing in the wrong bucket (wrong count text).
  it('trash refusals map to skip buckets: locked Ends and Starts under no-right, a pending report to its own bucket', async () => {
    const { skipKeyOf } = await import('@/lib/soundoff/locked-write')
    expect(skipKeyOf('end-locked')).toBe('noRight')
    expect(skipKeyOf('start-has-end')).toBe('noRight')
    expect(skipKeyOf('report-pending')).toBe('reportPending')
  })
})
