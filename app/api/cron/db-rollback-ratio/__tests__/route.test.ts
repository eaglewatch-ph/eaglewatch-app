import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeAppSettings } from '@/lib/notifications/__tests__/fake-app-settings'

// The route with the real decision + copy; only the cron wrapper, the notifier and Supabase are stubbed.
vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: unknown) => (req: Request) => (handler as (sb: unknown, r: Request) => unknown)(sb, req),
}))
vi.mock('@/lib/cron-health/registry', () => ({ dbRollbackRatio: {} }))
vi.mock('server-only', () => ({}))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))

const SAMPLE_KEY = 'db.rollback_ratio.last_sample'
const T0 = new Date(Date.now() - 60 * 60_000).toISOString()
const RESET = '2026-11-17T12:42:00.000Z'

let settings = fakeAppSettings()
let counters = { commits: '10000', rollbacks: '20000' }
let breakdownAnswer: { data: unknown; error: unknown } = { data: null, error: null }
const sb = {
  from: (t: string) => settings.from(t),
  rpc: async (fn: string) => {
    if (fn === 'db_txn_counters') return { data: [{ ...counters, stats_reset: null }], error: null }
    if (fn === 'db_txn_rollback_breakdown') return breakdownAnswer
    throw new Error(`unexpected rpc ${fn}`)
  },
}

import { GET } from '../route'
const run = () => (GET as unknown as (r: Request) => Promise<Record<string, unknown>>)(new Request('http://x'))

const prevSample = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ at: T0, commits: 1000, rollbacks: 1000, statsReset: null, ...extra })
const prevBreakdown = {
  statementsAvailable: true,
  statementsReset: RESET,
  statementsDealloc: 0,
  byRole: { service_role: 100 },
  sessionsAbandoned: 4,
  sessionsFatal: 0,
  sessionsKilled: 0,
}

beforeEach(() => {
  vi.clearAllMocks()
  settings = fakeAppSettings()
  counters = { commits: '10000', rollbacks: '20000' } // +19,000 rollbacks / +9,000 commits: well over the ratio threshold
})

describe('db-rollback-ratio route', () => {
  it('still sends the core alert when the breakdown RPC errors (a missing/denied function must not silence the alert)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    settings.store.set(SAMPLE_KEY, prevSample())
    breakdownAnswer = { data: null, error: { code: '42883', message: 'function does not exist' } }
    const out = await run()
    expect(out.fired).toBe(1)
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    const arg = notifyAdmins.mock.calls[0][0]
    expect(arg.body).toContain('Who rolled back: not available.')
    expect(arg.payload).toMatchObject({ breakdown_available: false, by_role: null, without_statement: null })
    // the sample still advances, without a breakdown
    expect(JSON.parse(settings.get(SAMPLE_KEY) as string).breakdown ?? null).toBeNull()
  })

  it('alerts from a pre-change stored sample with no breakdown (first hour after deploy) and stores one for next time', async () => {
    settings.store.set(SAMPLE_KEY, prevSample()) // no `breakdown` key at all
    breakdownAnswer = {
      data: { statements_available: true, statements_reset: RESET, statements_dealloc: 0, by_role: { service_role: '5100' }, sessions_abandoned: 4, sessions_fatal: 0, sessions_killed: 0 },
      error: null,
    }
    const out = await run()
    expect(out.fired).toBe(1)
    expect(notifyAdmins.mock.calls[0][0].body).toContain('No per-role breakdown from the previous sample')
    expect(JSON.parse(settings.get(SAMPLE_KEY) as string).breakdown.byRole).toEqual({ service_role: 5_100 })
  })

  it('puts the per-role delta in the email and the payload when both samples have a breakdown', async () => {
    settings.store.set(SAMPLE_KEY, prevSample({ breakdown: prevBreakdown }))
    breakdownAnswer = {
      data: { statements_available: true, statements_reset: RESET, statements_dealloc: 0, by_role: { service_role: '5200', authenticated: '300' }, sessions_abandoned: 5, sessions_fatal: 0, sessions_killed: 0 },
      error: null,
    }
    await run()
    const arg = notifyAdmins.mock.calls[0][0]
    expect(arg.body).toContain('service_role 5,100 · authenticated 300')
    expect(arg.payload).toMatchObject({
      breakdown_available: true,
      by_role: { service_role: 5_100, authenticated: 300 },
      without_statement: 13_600,
      sessions_abandoned_delta: 1,
    })
  })

  it('throws when the baseline read fails, and leaves the stored sample alone (a read error is not a first run)', async () => {
    settings.store.set(SAMPLE_KEY, prevSample({ breakdown: prevBreakdown }))
    settings.failRead = true
    breakdownAnswer = { data: null, error: null }
    await expect(run()).rejects.toThrow(/app_settings read failed/)
    expect(notifyAdmins).not.toHaveBeenCalled()
    expect(settings.upserts).toEqual([])
    expect(JSON.parse(settings.get(SAMPLE_KEY) as string).commits).toBe(1000)
  })

  describe('Realtime walsender tally (#2410)', () => {
    const rpcAnswer = (xmax: string, walsenders: unknown[]) => ({
      data: { statements_available: true, statements_reset: RESET, statements_dealloc: 0, by_role: { service_role: '100' }, sessions_abandoned: 4, sessions_fatal: 0, sessions_killed: 0, xmax, walsenders },
      error: null,
    })
    const wsRow = { pid: 268825, backend_start: '2026-11-28T00:10:00.000Z', application_name: 'realtime_replication_connection' }

    it('stores xmax and the walsender list with xmaxBase = the previous sample\'s xmax for a new session', async () => {
      settings.store.set(SAMPLE_KEY, prevSample({ breakdown: { ...prevBreakdown, xmax: 3_480_000, walsenders: [] } }))
      counters = { commits: '1000', rollbacks: '1000' }
      breakdownAnswer = rpcAnswer('3485000', [wsRow])
      const out = await run()
      expect(out.fired).toBe(0)
      const stored = JSON.parse(settings.get(SAMPLE_KEY) as string).breakdown
      expect(stored.xmax).toBe(3_485_000)
      expect(stored.walsenders).toEqual([
        { pid: 268825, backendStart: '2026-11-28T00:10:00.000Z', appName: 'realtime_replication_connection', xmaxBase: 3_480_000, commitsBase: 1000 },
      ])
    })

    it('a walsender exit between two runs suppresses the alert and the run reports the allowance', async () => {
      // Without the tally: 13,100 rollbacks vs 19,000 commits would fire (40.8%); all of them are the session flushing.
      settings.store.set(
        SAMPLE_KEY,
        prevSample({
          breakdown: { ...prevBreakdown, xmax: 3_480_000, walsenders: [{ pid: 268825, backendStart: '2026-11-28T00:10:00.000Z', appName: 'realtime_replication_connection', xmaxBase: 3_471_900, commitsBase: 1000 }] },
        }),
      )
      counters = { commits: '20000', rollbacks: '14100' } // +13,100 rollbacks / +19,000 commits
      breakdownAnswer = rpcAnswer('3485000', [])
      const out = await run()
      expect(notifyAdmins).not.toHaveBeenCalled()
      expect(out).toMatchObject({ fired: 0, reason: 'below-threshold', replication_allowance: 13_100 })
      expect(JSON.parse(settings.get(SAMPLE_KEY) as string).breakdown.walsenders).toEqual([])
    })

    it('puts the raw delta, the allowance and the ended count in the alert payload when a flood still fires', async () => {
      settings.store.set(
        SAMPLE_KEY,
        prevSample({
          breakdown: { ...prevBreakdown, xmax: 3_480_000, walsenders: [{ pid: 268825, backendStart: '2026-11-28T00:10:00.000Z', appName: 'realtime_replication_connection', xmaxBase: 3_471_900, commitsBase: 1000 }] },
        }),
      )
      counters = { commits: '20000', rollbacks: '400000' }
      breakdownAnswer = rpcAnswer('3485000', [])
      await run()
      expect(notifyAdmins.mock.calls[0][0].payload).toMatchObject({
        raw_rollback_delta: 399_000,
        replication_allowance: 13_100,
        replication_sessions_ended: 1,
        rollback_delta: 385_900,
      })
    })
  })
})
