import { beforeEach, describe, expect, it, vi } from 'vitest'

// 3b-1 B8: the nightly route opts in to the closed-target notice (p_emit_store_closed: true ALWAYS), maps the new event
// `blocked_store_closed` to the materialization_blocked notification with block_reason 'store_closed', and reads the store name and
// closing date from the request's target store.
//
// Co-guard vote integrity (#2272 follow-up): after the nightly run the route calls guard_request_stuck_sweep, then delivers the stuck-transfer
// notices (supervisor in-app notice + admin inbox notice) with per-channel, per-episode state, a wall-clock deadline and honest amber verdicts.

type Row = Record<string, unknown>
type Res = { data: unknown; error: unknown }

const m = vi.hoisted(() => ({
  rpcCalls: [] as Array<{ name: string; args: unknown }>,
  rpcResult: { data: [], error: null } as { data: unknown; error: unknown },
  markResult: { data: 1, error: null } as { data: unknown; error: unknown },
  sweepResult: { data: [{ stuck_total: 0, pending_total: 0, unkeyed_total: 0 }], error: null } as { data: unknown; error: unknown },
  requests: [] as Array<Record<string, unknown>>,
  detachments: [] as Array<Record<string, unknown>>,
  detachmentsError: false,
  fanOut: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ inserted: 1, reason: 'sent' })),
  notifyAdmins: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })),
  selects: [] as string[],
  stuckRows: [] as Row[],
  stuckPages: [] as Array<{ cursor: string | null; limit: unknown }>,
  stuckReadError: null as unknown,
  existingNotice: { supervisor: false, admin: false } as { supervisor: boolean; admin: boolean },
  /** The episode (approved_at) of the notice that already exists; null = it matches whatever episode the query asks for. */
  noticeEpisode: null as string | null,
  existingChecks: [] as Array<{ table: string; calls: Array<[string, ...unknown[]]> }>,
  stamps: [] as Array<{ values: Row; calls: Array<[string, ...unknown[]]> }>,
  stampResult: (_col: string): Res => ({ data: [{ request_id: 'x' }], error: null }),
  now: 0,
}))

vi.mock('@/lib/cron-health/with-cron-health', () => ({ withCronHealth: (_reg: unknown, handler: unknown) => handler }))
vi.mock('@/lib/cron-health/registry', () => ({ guardRequestsMaterialize: {} }))
vi.mock('@/lib/guard-requests/notifications', () => ({ fanOutNotifications: (...a: unknown[]) => m.fanOut(...a) }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => m.notifyAdmins(...a) }))
vi.mock('@/lib/supabase/chunked-in', () => ({
  selectAllInChunks: async (ids: string[], build: (chunk: string[]) => unknown) => {
    const r = (await build(ids)) as { data: unknown[]; error: unknown }
    if (r.error) throw new Error('chunk failed')
    return r.data
  },
}))

import { GET } from '../route'

const sb = {
  rpc: async (name: string, args?: unknown) => {
    m.rpcCalls.push({ name, args })
    if (name === 'guard_request_licence_hold_mark_notified') return m.markResult
    return name === 'guard_request_stuck_sweep' ? m.sweepResult : m.rpcResult
  },
  from: (table: string) => {
    const calls: Array<[string, ...unknown[]]> = []
    let values: Row = {}
    const resolve = (): Res => {
      if (table === 'detachments') return m.detachmentsError ? { data: null, error: { code: 'XX000' } } : { data: m.detachments, error: null }
      if (table === 'guard_requests') {
        const inCall = calls.find((c) => c[0] === 'in')
        const ids = (inCall?.[2] as string[] | undefined) ?? []
        return { data: m.requests.filter((r) => ids.includes(r.id as string)), error: null }
      }
      if (table === 'guard_request_stuck_transfers') {
        if (calls.some((c) => c[0] === 'update')) { m.stamps.push({ values, calls }); return m.stampResult(Object.keys(values)[0]) }
        const gt = calls.find((c) => c[0] === 'gt')
        const lim = calls.find((c) => c[0] === 'limit')
        const cursor = (gt?.[2] as string | undefined) ?? null
        m.stuckPages.push({ cursor, limit: lim?.[1] })
        if (m.stuckReadError) return { data: null, error: m.stuckReadError }
        const page = m.stuckRows.filter((r) => cursor === null || (r.request_id as string) > cursor).slice(0, Number(lim?.[1] ?? 1000))
        return { data: page, error: null }
      }
      if (table === 'notifications' || table === 'admin_notifications') {
        m.existingChecks.push({ table, calls })
        const exists = table === 'notifications' ? m.existingNotice.supervisor : m.existingNotice.admin
        // a notice carries its episode in payload->>episode: it is found only by a query that asks for that same episode
        const found = exists && (m.noticeEpisode === null || calls.some((c) => c[0] === 'eq' && c[1] === 'payload->>episode' && c[2] === m.noticeEpisode))
        return { data: found ? [{ id: 'old' }] : [], error: null }
      }
      return { data: [], error: null }
    }
    const q: unknown = new Proxy({}, {
      get: (_, prop) => {
        if (prop === 'then') return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(resolve()).then(res, rej)
        return (...args: unknown[]) => {
          calls.push([String(prop), ...args])
          if (prop === 'select') m.selects.push(`${table}:${String(args[0])}`)
          if (prop === 'update') values = args[0] as Row
          return q
        }
      },
    })
    return q
  },
}
const run = () => (GET as unknown as (s: typeof sb) => Promise<Record<string, unknown>>)(sb)

const req = (over: Record<string, unknown> = {}) => ({
  id: 'r1', request_type: 'transfer', subject_guard_id: 'g1', filing_supervisor_id: 's1', detachment_id: 'home',
  admin_assigned_detachment_id: 'closed-store', start_date: '2026-11-10', end_date: null, status: 'approved',
  approved_at: APPROVED_AT, materialized_movement_id: null, ...over,
})

const APPROVED_AT = '2026-11-01T01:02:03.123456+00:00'
const stuck = (id: string, over: Row = {}): Row => ({
  request_id: id, approved_at: APPROVED_AT, night_count: 7, first_night: '2026-11-02', last_night: '2026-11-08',
  supervisor_notified_at: null, admin_notified_at: null, ...over,
})
const idOf = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
const sweep = (stuck_total: number, pending_total: number, unkeyed_total = 0) => ({ data: [{ stuck_total, pending_total, unkeyed_total }], error: null })

beforeEach(() => {
  m.rpcCalls = []
  m.rpcResult = { data: [], error: null }
  m.sweepResult = sweep(0, 0)
  m.markResult = { data: 1, error: null }
  m.requests = []
  m.detachments = []
  m.detachmentsError = false
  m.selects = []
  m.stuckRows = []
  m.stuckPages = []
  m.stuckReadError = null
  m.existingNotice = { supervisor: false, admin: false }
  m.existingChecks = []
  m.noticeEpisode = null
  m.stamps = []
  m.stampResult = () => ({ data: [{ request_id: 'x' }], error: null })
  m.now = 1_000_000
  m.fanOut.mockReset()
  m.fanOut.mockResolvedValue({ inserted: 1, reason: 'sent' })
  m.notifyAdmins.mockReset()
  m.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
  vi.spyOn(Date, 'now').mockImplementation(() => m.now)
})

describe('guard-requests-materialize event keys (#2375)', () => {
  const keyOf = (i = 0) => (m.fanOut.mock.calls[i][2] as { eventKey?: string }).eventKey
  const events = (...evs: string[]) => { m.rpcResult = { data: evs.map((e) => ({ out_event: e, out_request_id: 'r1', out_guard_status: 'awol_unverified' })), error: null } }

  // Failure caught: the nightly run re-processed the same event and every recipient got another inbox row and email; the key must still CHANGE for a new episode.
  it('every fanned-out event carries a key of request id + event + its episode; a re-approval (new approved_at) and a new movement change it', async () => {
    events('materialized', 'auto_returned', 'blocked', 'blocked_store_closed', 'blocked_licence', 'blocked_licence_return')
    m.requests = [req({ materialized_movement_id: 'mv-1', end_date: '2026-11-20' })]
    await run()
    const keys = m.fanOut.mock.calls.map((_c, i) => keyOf(i) as string)
    expect(keys).toHaveLength(6)
    expect(new Set(keys).size).toBe(6)
    for (const k of keys) expect(k.startsWith('r1|')).toBe(true)
    expect(keys[0]).toBe('r1|materialized|mv-1')
    expect(keys[4]).toContain(APPROVED_AT)

    m.fanOut.mockClear()
    events('blocked_licence')
    m.requests = [req({ approved_at: '2026-11-05T00:00:00+00:00' })]
    await run()
    expect(keyOf()).not.toBe(keys[4])
    expect(keyOf()).toBe('r1|blocked_licence|2026-11-05T00:00:00+00:00')
  })
  it('the same episode run twice produces the same key (what makes a repeat a no-op)', async () => {
    events('blocked_licence')
    m.requests = [req()]
    await run(); await run()
    expect(keyOf(0)).toBe(keyOf(1))
  })
  it('no episode value on the request: no key is passed (behaviour unchanged)', async () => {
    events('blocked_licence')
    m.requests = [req({ approved_at: null })]
    await run()
    expect(keyOf()).toBeUndefined()
  })
  // Failure caught: reading the new already_sent reason as "sent with 0 rows" left a delivered licence notice unmarked, so the SQL kept re-emitting it every night.
  it('a licence notice whose fan-out resolves already_sent is marked delivered', async () => {
    events('blocked_licence')
    m.requests = [req()]
    m.fanOut.mockResolvedValue({ inserted: 0, reason: 'already_sent' })
    await run()
    expect(m.rpcCalls.find((c) => c.name === 'guard_request_licence_hold_mark_notified')?.args).toEqual({ p_request_ids: ['r1'] })
  })
})

describe('guard-requests-materialize route', () => {
  it('always passes p_emit_store_closed: true (a new app must never call the old argument-less shape)', async () => {
    await run()
    expect(m.rpcCalls[0]).toEqual({ name: 'cron_materialize_due_requests', args: { p_emit_store_closed: true } })
  })

  it('blocked_store_closed -> materialization_blocked with block_reason store_closed, the store name and closing date', async () => {
    m.rpcResult = { data: [{ out_event: 'blocked_store_closed', out_request_id: 'r1', out_guard_status: null }], error: null }
    m.requests = [req()]
    m.detachments = [{ id: 'closed-store', name: 'Alpha Mall', end_date: '2026-11-01' }]
    const out = await run()
    expect(out).toMatchObject({ blockedStoreClosed: 1, blocked: 0 })
    expect(m.fanOut).toHaveBeenCalledTimes(1)
    const [r, event, ctx] = m.fanOut.mock.calls[0] as [Record<string, unknown>, string, { extraPayload: Record<string, unknown> }]
    expect(r.id).toBe('r1')
    expect(event).toBe('materialization_blocked')
    expect(ctx.extraPayload).toEqual({ block_reason: 'store_closed', request_type: 'transfer', store_name: 'Alpha Mall', end_date: '2026-11-01' })
    expect(ctx.extraPayload).not.toHaveProperty('guard_status')
  })

  it('blocked_licence and blocked_licence_return each fan out ONE materialization_blocked with their own block_reason, and are not fan-out failures [an unknown event aborting the run; the day-off strand never reaching HR (F5)]', async () => {
    m.rpcResult = { data: [
      { out_event: 'blocked_licence', out_request_id: 'r1', out_guard_status: null },
      { out_event: 'blocked_licence_return', out_request_id: 'r1', out_guard_status: null },
    ], error: null }
    m.requests = [req()]
    const out = await run()
    expect(out).toMatchObject({ blockedLicence: 1, blockedLicenceReturn: 1, blocked: 0 })
    expect(m.fanOut).toHaveBeenCalledTimes(2)
    const calls = m.fanOut.mock.calls as unknown as Array<[unknown, string, { extraPayload: Record<string, unknown> }]>
    expect(calls.map((c) => c[1])).toEqual(['materialization_blocked', 'materialization_blocked'])
    expect(calls[0][2].extraPayload).toEqual({ block_reason: 'licence', request_type: 'transfer' })
    expect(calls[1][2].extraPayload).toEqual({ block_reason: 'licence_return', request_type: 'transfer' })
    // licence notices stamp delivery, so a failed audience read must throw instead of resolving to a smaller audience (a partial audience is never marked delivered)
    expect((calls[0][2] as { strictAudience?: boolean }).strictAudience).toBe(true)
    expect((calls[1][2] as { strictAudience?: boolean }).strictAudience).toBe(true)
  })

  it('licence notices: only the ids whose fan-out succeeded are marked delivered (once, after the loop); a failed one is left for the next run [a lost one-time notice, #2526]', async () => {
    m.rpcResult = { data: [
      { out_event: 'blocked_licence', out_request_id: 'r1', out_guard_status: null },
      { out_event: 'blocked_licence', out_request_id: 'r2', out_guard_status: null },
      { out_event: 'blocked_licence_return', out_request_id: 'r3', out_guard_status: null },
      { out_event: 'blocked_licence', out_request_id: 'r4', out_guard_status: null },
      { out_event: 'blocked_store_closed', out_request_id: 'r5', out_guard_status: null },
    ], error: null }
    m.requests = ['r1', 'r2', 'r3', 'r4', 'r5'].map((id) => req({ id }))
    // r2 throws; r4 resolves "sent" with 0 rows (nothing went out)
    m.fanOut.mockImplementation(async (r: unknown) => {
      const id = (r as { id: string }).id
      if (id === 'r2') throw new Error('insert failed')
      if (id === 'r4') return { inserted: 0, reason: 'sent' }
      return { inserted: 1, reason: 'sent' }
    })
    const out = await run()
    const marks = m.rpcCalls.filter((c) => c.name === 'guard_request_licence_hold_mark_notified')
    expect(marks).toHaveLength(1)
    expect([...(marks[0].args as { p_request_ids: string[] }).p_request_ids].sort()).toEqual(['r1', 'r3'])
    expect(out).toMatchObject({ degraded: true })
    expect(out.degraded_detail).toContain('licence notices are retried next run')
  })

  it('a failed mark-delivered call turns the run amber and never throws; with no licence event the RPC is not called', async () => {
    m.rpcResult = { data: [{ out_event: 'blocked_licence', out_request_id: 'r1', out_guard_status: null }], error: null }
    m.requests = [req()]
    m.markResult = { data: null, error: { code: '42501' } }
    const out = await run()
    expect(out).toMatchObject({ degraded: true })
    expect(out.degraded_detail).toContain('not marked delivered (code 42501)')
    m.rpcCalls = []
    m.rpcResult = { data: [{ out_event: 'blocked_store_closed', out_request_id: 'r1', out_guard_status: null }], error: null }
    await run()
    expect(m.rpcCalls.some((c) => c.name === 'guard_request_licence_hold_mark_notified')).toBe(false)
  })

  it('a closing date or store name that cannot be read still notifies (null fields), and the run is not degraded by it', async () => {
    m.rpcResult = { data: [{ out_event: 'blocked_store_closed', out_request_id: 'r1', out_guard_status: null }], error: null }
    m.requests = [req()]
    m.detachmentsError = true
    const out = await run()
    const ctx = m.fanOut.mock.calls[0][2] as { extraPayload: Record<string, unknown> }
    expect(ctx.extraPayload).toMatchObject({ block_reason: 'store_closed', store_name: null, end_date: null })
    expect(out).not.toHaveProperty('degraded')
  })

  it('the permanent-out `blocked` event is unchanged: guard_status + request_type, no block_reason', async () => {
    m.rpcResult = { data: [{ out_event: 'blocked', out_request_id: 'r1', out_guard_status: 'dismissed' }], error: null }
    m.requests = [req({ request_type: 'vacation_leave' })]
    const out = await run()
    expect(out).toMatchObject({ blocked: 1, blockedStoreClosed: 0 })
    const ctx = m.fanOut.mock.calls[0][2] as { extraPayload: Record<string, unknown> }
    expect(m.fanOut.mock.calls[0][1]).toBe('materialization_blocked')
    expect(ctx.extraPayload).toEqual({ guard_status: 'dismissed', request_type: 'vacation_leave' })
  })

  it('materialized / auto_returned keep their mapping', async () => {
    m.rpcResult = { data: [
      { out_event: 'materialized', out_request_id: 'r1', out_guard_status: null },
      { out_event: 'auto_returned', out_request_id: 'r2', out_guard_status: null },
    ], error: null }
    m.requests = [req({ id: 'r1', request_type: 'vacation_leave' }), req({ id: 'r2', request_type: 'swap_day_off' })]
    await run()
    expect(m.fanOut.mock.calls.map((c) => c[1])).toEqual(['materialized', 'auto_returned'])
  })

  it('an rpc failure throws a constant message with no database text (h14)', async () => {
    m.rpcResult = { data: null, error: { code: '42883', message: 'function cron_materialize_due_requests(boolean) secret' } }
    const err = await run().catch((e: Error) => e)
    expect((err as Error).message).toBe('cron_materialize_due_requests failed (code 42883)')
  })

  it('a fan-out that THROWS (a failed lookup / insert) counts as a failed notice: amber with the count', async () => {
    m.rpcResult = { data: [{ out_event: 'materialized', out_request_id: 'r1', out_guard_status: null }], error: null }
    m.requests = [req({ request_type: 'vacation_leave' })]
    m.fanOut.mockRejectedValueOnce(new Error('guard request notification insert failed'))
    const out = await run()
    expect(out).toMatchObject({ degraded: true })
    expect(out.degraded_detail).toContain('1 of 1 notification fan-outs failed')
  })
})

describe('stuck-transfer sweep', () => {
  it('calls guard_request_stuck_sweep with p_min_nights 7 AFTER the nightly run, and with nothing at all to report the run is a cheap skip', async () => {
    const out = await run()
    expect(m.rpcCalls.map((c) => c.name)).toEqual(['cron_materialize_due_requests', 'guard_request_stuck_sweep'])
    expect(m.rpcCalls[1].args).toEqual({ p_min_nights: 7 })
    expect(out).toMatchObject({ skipped: true })
    expect(out).not.toHaveProperty('degraded')
  })

  it('a sweep error keeps the run and its counts: amber "stuck-transfer check failed (code X)", never a thrown failure, never skipped', async () => {
    m.rpcResult = { data: [{ out_event: 'materialized', out_request_id: 'r1', out_guard_status: null }], error: null }
    m.requests = [req({ request_type: 'vacation_leave' })]
    m.sweepResult = { data: null, error: { code: '57014', message: 'SECRET-SWEEP' } }
    const out = await run()
    expect(out).toMatchObject({ materialized: 1, degraded: true })
    expect(out.degraded_detail).toContain('stuck-transfer check failed (code 57014)')
    expect(JSON.stringify(out)).not.toContain('SECRET')
    expect(out).not.toHaveProperty('skipped')
  })

  it('a sweep error with no events is amber too, not a skip', async () => {
    m.sweepResult = { data: null, error: { code: '22023' } }
    const out = await run()
    expect(out).toMatchObject({ degraded: true })
    expect(out).not.toHaveProperty('skipped')
  })

  it('stuck_total > 0 turns the run amber with the plain-English detail (even when every notice is already delivered)', async () => {
    m.sweepResult = sweep(2, 0)
    const out = await run()
    expect(out).toMatchObject({ degraded: true, stuckTotal: 2 })
    expect(out.degraded_detail).toBe('2 approved transfer(s) not applied on 7+ nightly runs (a guard or store record was busy, or the request changed); see each request\'s activity')
    expect(out).not.toHaveProperty('skipped')
  })

  it('unkeyed_total > 0 is amber too: "have no approval time; the stuck check cannot track them"', async () => {
    m.sweepResult = sweep(0, 0, 3)
    const out = await run()
    expect(out).toMatchObject({ degraded: true, unkeyedTotal: 3 })
    expect(out.degraded_detail).toContain('3 approved transfer(s) have no approval time; the stuck check cannot track them')
  })
})

describe('stuck-transfer delivery', () => {
  const setup = (rows: Row[] = [stuck('r1')], requests = [req({ id: 'r1', status: 'approved' })]) => {
    m.stuckRows = rows
    m.requests = requests
    m.sweepResult = sweep(rows.length, rows.length)
  }

  it('sends the supervisor notice (materialization_blocked + still_busy payload) and the admin inbox notice, then stamps BOTH with the raw approved_at', async () => {
    setup()
    const out = await run()
    expect(m.fanOut).toHaveBeenCalledTimes(1)
    const [r, event, ctx] = m.fanOut.mock.calls[0] as [Record<string, unknown>, string, { extraPayload: Record<string, unknown>; strictAudience?: boolean }]
    expect(r.id).toBe('r1')
    expect(event).toBe('materialization_blocked')
    expect(ctx.strictAudience).toBe(true)   // #2322: this leg stamps delivery, so a failed audience read must throw (stamp stays NULL, retried next night)
    expect(ctx.extraPayload).toEqual({ block_reason: 'still_busy', request_type: 'transfer', first_night: '2026-11-02', nights: 7, episode: APPROVED_AT })
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(m.notifyAdmins.mock.calls[0][0]).toMatchObject({
      type: 'guard_request.transfer_stuck', resourceType: 'guard_request', resourceId: 'r1',
      idempotencyBase: `guard_request.transfer_stuck:r1:${APPROVED_AT}`,
      payload: expect.objectContaining({ request_id: 'r1', first_night: '2026-11-02', nights: 7, episode: APPROVED_AT }),
    })
    expect(m.stamps).toHaveLength(2)
    const cols = m.stamps.map((s) => Object.keys(s.values)[0]).sort()
    expect(cols).toEqual(['admin_notified_at', 'supervisor_notified_at'])
    for (const s of m.stamps) {
      const col = Object.keys(s.values)[0]
      expect(s.calls).toContainEqual(['eq', 'request_id', 'r1'])
      expect(s.calls).toContainEqual(['eq', 'approved_at', APPROVED_AT])   // the RAW string as read (microseconds), never through Date
      expect(s.calls).toContainEqual(['is', col, null])
      expect(s.calls.some((c) => c[0] === 'select')).toBe(true)
    }
    expect(out).toMatchObject({ degraded: true, stuckTotal: 1 })   // still stuck: amber until it is no longer stuck
  })

  it('pages with a keyset cursor: 1,050 pending rows -> 11 pages of 100, every row delivered and stamped (both channels)', async () => {
    const rows = Array.from({ length: 1050 }, (_, i) => stuck(idOf(i + 1)))
    m.stuckRows = rows
    m.requests = rows.map((r) => req({ id: r.request_id as string }))
    m.sweepResult = sweep(1050, 1050)
    await run()
    expect(m.stuckPages).toHaveLength(11)
    expect(m.stuckPages.every((p) => p.limit === 100)).toBe(true)
    expect(m.stuckPages[0].cursor).toBe('00000000-0000-0000-0000-000000000000')
    expect(m.stuckPages[1].cursor).toBe(idOf(100))
    expect(m.fanOut).toHaveBeenCalledTimes(1050)
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1050)
    expect(m.stamps).toHaveLength(2100)
  })

  it('stops at 50 pages (5,000 rows) per run; the rest stays pending and the run says so', async () => {
    const rows = Array.from({ length: 5100 }, (_, i) => stuck(idOf(i + 1)))
    m.stuckRows = rows
    m.requests = rows.map((r) => req({ id: r.request_id as string }))
    m.sweepResult = sweep(5100, 5100)
    const out = await run()
    expect(m.stuckPages).toHaveLength(50)
    expect(m.fanOut).toHaveBeenCalledTimes(5000)
    expect(out.degraded_detail).toContain('stuck-transfer notice(s) pending')
  })

  it('a supervisor channel that THROWS (a recipient-read error) leaves its stamp NULL, the admin channel is still stamped, the run is amber', async () => {
    setup()
    m.fanOut.mockRejectedValue(new Error('guard request notification lookup failed'))
    const out = await run()
    expect(m.stamps.map((s) => Object.keys(s.values)[0])).toEqual(['admin_notified_at'])
    expect(out).toMatchObject({ degraded: true })
    expect(out.degraded_detail).toContain('could not be delivered or recorded')
  })

  it('a supervisor fan-out that resolves sent with 0 rows is a failure; a genuine nothing-to-send reason is delivered (stamped)', async () => {
    setup()
    m.fanOut.mockResolvedValue({ inserted: 0, reason: 'sent' })
    await run()
    expect(m.stamps.map((s) => Object.keys(s.values)[0])).toEqual(['admin_notified_at'])
    m.stamps = []
    m.fanOut.mockResolvedValue({ inserted: 0, reason: 'no_recipients' })
    await run()
    expect(m.stamps.map((s) => Object.keys(s.values)[0]).sort()).toEqual(['admin_notified_at', 'supervisor_notified_at'])
  })

  it('notifyAdmins in-app failure (inAppExpected, no row id) leaves the admin stamp NULL; a disabled kind is stamped', async () => {
    setup()
    m.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: false })
    await run()
    expect(m.stamps.map((s) => Object.keys(s.values)[0])).toEqual(['supervisor_notified_at'])
    m.stamps = []
    m.notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, skipped: 'disabled', emailSent: false })
    await run()
    expect(m.stamps.map((s) => Object.keys(s.values)[0]).sort()).toEqual(['admin_notified_at', 'supervisor_notified_at'])
  })

  it('a notifyAdmins THROW leaves the admin stamp NULL (counted), the supervisor channel is unaffected', async () => {
    setup()
    m.notifyAdmins.mockRejectedValue(new Error('boom'))
    const out = await run()
    expect(m.stamps.map((s) => Object.keys(s.values)[0])).toEqual(['supervisor_notified_at'])
    expect(out).toMatchObject({ degraded: true })
  })

  it('a stamp UPDATE that returns 0 rows (the row was reset, or the key mismatched) is a failure: amber', async () => {
    setup()
    m.stampResult = () => ({ data: [], error: null })
    const out = await run()
    expect(out).toMatchObject({ degraded: true })
    expect(out.degraded_detail).toContain('could not be delivered or recorded')
  })

  it('an already-stamped channel is not sent again (only the pending channel goes out)', async () => {
    setup([stuck('r1', { supervisor_notified_at: '2026-11-09T00:00:00+00:00' })])
    await run()
    expect(m.fanOut).not.toHaveBeenCalled()
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(m.stamps.map((s) => Object.keys(s.values)[0])).toEqual(['admin_notified_at'])
  })

  it('EPISODE DEDUPE: an existing notice for this episode (created at or after approved_at) means no send, just the stamp', async () => {
    setup()
    m.existingNotice = { supervisor: true, admin: true }
    await run()
    expect(m.fanOut).not.toHaveBeenCalled()
    expect(m.notifyAdmins).not.toHaveBeenCalled()
    expect(m.stamps.map((s) => Object.keys(s.values)[0]).sort()).toEqual(['admin_notified_at', 'supervisor_notified_at'])
    const sup = m.existingChecks.find((c) => c.table === 'notifications')!
    expect(sup.calls).toContainEqual(['eq', 'kind', 'request_materialization_blocked'])
    expect(sup.calls).toContainEqual(['eq', 'related_request_id', 'r1'])
    expect(sup.calls).toContainEqual(['eq', 'payload->>block_reason', 'still_busy'])
    expect(sup.calls).toContainEqual(['gte', 'created_at', APPROVED_AT])
    const adm = m.existingChecks.find((c) => c.table === 'admin_notifications')!
    expect(adm.calls).toContainEqual(['eq', 'type', 'guard_request.transfer_stuck'])
    expect(adm.calls).toContainEqual(['eq', 'resource_id', 'r1'])
    expect(adm.calls).toContainEqual(['gte', 'created_at', APPROVED_AT])
  })

  it('an older-episode notice (none found at or after approved_at) is NOT a reason to skip: the notice is sent', async () => {
    setup()
    m.existingNotice = { supervisor: false, admin: false }
    await run()
    expect(m.fanOut).toHaveBeenCalledTimes(1)
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
  })

  it('R1-B2: the existence check matches on the exact episode (payload->>episode = the raw approved_at), not only on created_at', async () => {
    setup()
    await run()
    const sup = m.existingChecks.find((c) => c.table === 'notifications')!
    const adm = m.existingChecks.find((c) => c.table === 'admin_notifications')!
    expect(sup.calls).toContainEqual(['eq', 'payload->>episode', APPROVED_AT])
    expect(adm.calls).toContainEqual(['eq', 'payload->>episode', APPROVED_AT])
  })

  it('R1-B2: a notice that exists for an OLDER episode (it is created after the new approved_at, but names the old one) does not suppress this episode\'s notices', async () => {
    setup()
    m.existingNotice = { supervisor: true, admin: true }
    m.noticeEpisode = '2026-10-20T00:00:00.000000+00:00'
    await run()
    expect(m.fanOut).toHaveBeenCalledTimes(1)
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
    // twin: a notice for THIS episode still suppresses (the dedupe test above)
    m.fanOut.mockClear(); m.notifyAdmins.mockClear()
    m.noticeEpisode = APPROVED_AT
    await run()
    expect(m.fanOut).not.toHaveBeenCalled()
    expect(m.notifyAdmins).not.toHaveBeenCalled()
  })

  it('R1-B2: a stuck row whose request was undone and re-approved (a different approved_at) is skipped: no send, no stamp, no failure', async () => {
    setup([stuck('r1')], [req({ id: 'r1', approved_at: '2026-11-05T09:00:00.000000+00:00' })])
    const out = await run()
    expect(m.fanOut).not.toHaveBeenCalled()
    expect(m.notifyAdmins).not.toHaveBeenCalled()
    expect(m.stamps).toEqual([])
    expect(out.degraded_detail).not.toContain('could not be delivered or recorded')
  })

  it.each([
    ['cancelled', { status: 'cancelled' }],
    ['undone (pending again)', { status: 'pending', approved_at: null }],
    ['already materialized', { materialized_movement_id: 'mv1' }],
  ])('R1-B2: a stuck row whose request is %s is skipped: no send, no stamp', async (_label, over) => {
    setup([stuck('r1')], [req({ id: 'r1', ...over })])
    await run()
    expect(m.fanOut).not.toHaveBeenCalled()
    expect(m.notifyAdmins).not.toHaveBeenCalled()
    expect(m.stamps).toEqual([])
  })

  it('a request that cannot be found (deleted) is skipped without a send or a stamp', async () => {
    m.stuckRows = [stuck('gone')]
    m.requests = []
    m.sweepResult = sweep(1, 1)
    await run()
    expect(m.fanOut).not.toHaveBeenCalled()
    expect(m.stamps).toEqual([])
  })

  it('DEADLINE: once 200 s have passed since the handler began no new row is started; the cron-health verdict is still returned, "N pending" amber', async () => {
    const rows = [stuck(idOf(1)), stuck(idOf(2)), stuck(idOf(3))]
    m.stuckRows = rows
    m.requests = rows.map((r) => req({ id: r.request_id as string }))
    m.sweepResult = sweep(3, 3)
    m.fanOut.mockImplementation(async () => { m.now += 250_000; return { inserted: 1, reason: 'sent' } })
    const out = await run()
    expect(m.fanOut).toHaveBeenCalledTimes(1)   // the first row only
    expect(out).toMatchObject({ degraded: true })
    expect(out.degraded_detail).toContain('2 stuck-transfer notice(s) pending')
  })

  it('a stuck-transfer page that cannot be read is amber with the code, never a thrown failure', async () => {
    m.sweepResult = sweep(1, 1)
    m.stuckReadError = { code: 'XX000', message: 'SECRET-PAGE' }
    const out = await run()
    expect(out).toMatchObject({ degraded: true })
    expect(out.degraded_detail).toContain('stuck-transfer notices could not be read (code XX000)')
    expect(JSON.stringify(out)).not.toContain('SECRET')
  })
})
