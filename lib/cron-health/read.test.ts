import { describe, it, expect, vi, beforeEach } from 'vitest'
const adminRpc = vi.hoisted(() => vi.fn())
const adminFrom = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: adminRpc, from: adminFrom }) }))
import type { SupabaseClient } from '@supabase/supabase-js'
import { readCronHealth } from './read'
import { ddoAutomation, processNotificationEmails, cronDarCheckDeadlines, renewalScanSweep, dtrFlagsDrain, borrowedAutoReturn } from './registry'

/** Minimal fake Supabase client for readCronHealth: app_settings select-in
 *  chain resolving {data,error}; the two pg_cron RPCs resolve from opts. */
function fakeClient(opts: {
  rows?: { key: string; value: string }[]
  selectError?: string
  runs?: unknown[]
  meta?: { present: boolean; active: boolean; schedule: string | null }
  metaError?: string
  metaReject?: boolean
}): SupabaseClient {
  return {
    from: () => ({
      select: () => ({
        in: async () =>
          opts.selectError
            ? { data: null, error: { message: opts.selectError } }
            : { data: opts.rows ?? [], error: null },
      }),
    }),
    rpc: async (fn: string) => {
      if (fn === 'get_cron_job_meta') {
        if (opts.metaReject) throw new Error('network abort') // client-level throw
        return opts.metaError
          ? { data: null, error: { message: opts.metaError } }
          : { data: opts.meta ? [opts.meta] : [], error: null }
      }
      return { data: opts.runs ?? [], error: null }
    },
  } as unknown as SupabaseClient
}

describe('readCronHealth', () => {
  it('rejects when a settings chunk select errors (never proceeds with an empty map)', async () => {
    const sb = fakeClient({ selectError: 'URL too long' })
    await expect(readCronHealth(sb)).rejects.toThrow(/settings read failed/)
  })

  it('uses the per-cron registry defaults when no app_settings overrides exist', async () => {
    const reports = await readCronHealth(fakeClient({ rows: [] }))
    const pump = reports.find((r) => r.cron.key === processNotificationEmails.key)
    expect(pump?.staleHours).toBe(3)
    expect(pump?.failStreak).toBe(3)
  })

  it('round-trips a fresh heartbeat into an ok verdict with lastCronAt echoed', async () => {
    const iso = new Date().toISOString()
    const reports = await readCronHealth(
      fakeClient({ rows: [{ key: ddoAutomation.heartbeatKey, value: iso }] }),
    )
    const ddo = reports.find((r) => r.cron.key === ddoAutomation.key)
    expect(ddo?.verdict).toBe('ok')
    expect(ddo?.lastCronAt).toBe(iso)
  })

  it('marks a pg_cron job missing when it is not scheduled (present=false)', async () => {
    const reports = await readCronHealth(
      fakeClient({ rows: [], meta: { present: false, active: false, schedule: null } }),
    )
    const pg = reports.find((r) => r.cron.key === cronDarCheckDeadlines.key)
    expect(pg?.verdict).toBe('missing')
    expect(pg?.scheduled).toBe(false)
  })

  it('fails open (scheduled null ⇒ ok) when the meta RPC errors', async () => {
    const reports = await readCronHealth(fakeClient({ rows: [], metaError: 'boom' }))
    const pg = reports.find((r) => r.cron.key === cronDarCheckDeadlines.key)
    expect(pg?.verdict).toBe('ok')
    expect(pg?.scheduled).toBeNull()
  })

  it('marks a heartbeat cron missing when never-run and its first-seen grace elapsed', async () => {
    // ddo default stale window is 30h; first-seen 40h ago, no heartbeat ⇒ missing
    const fortyHrsAgo = new Date(Date.now() - 40 * 3600_000).toISOString()
    const reports = await readCronHealth(
      fakeClient({ rows: [{ key: ddoAutomation.firstSeenAtKey, value: fortyHrsAgo }] }),
    )
    const ddo = reports.find((r) => r.cron.key === ddoAutomation.key)
    expect(ddo?.verdict).toBe('missing')
  })

  it('a meta-RPC throw does not blank a successful runs summary (decoupled)', async () => {
    const recentIso = new Date(Date.now() - 60_000).toISOString()
    const reports = await readCronHealth(
      fakeClient({
        rows: [],
        metaReject: true,
        runs: [{ status: 'succeeded', start_time: recentIso, end_time: recentIso, return_message: null }],
      }),
    )
    const pg = reports.find((r) => r.cron.key === cronDarCheckDeadlines.key)
    expect(pg?.scheduled).toBeNull() // meta threw ⇒ fail-open
    expect(pg?.lastCronAt).not.toBeNull() // runs summary preserved, not blanked
  })

  it('reports degraded when a fresh heartbeat is stamped degraded, with the detail', async () => {
    const iso = new Date().toISOString()
    const reports = await readCronHealth(fakeClient({ rows: [
      { key: ddoAutomation.heartbeatKey, value: iso },
      { key: ddoAutomation.statusKey, value: 'degraded' },
      { key: ddoAutomation.errorKey, value: '2 of 5 sends failed' },
    ] }))
    const ddo = reports.find((r) => r.cron.key === ddoAutomation.key)
    expect(ddo?.verdict).toBe('degraded')
    expect(ddo?.detail).toBe('2 of 5 sends failed')
  })

  it('threads heartbeat duration keys and flags a 10x run without changing the verdict', async () => {
    const iso = new Date().toISOString()
    const reports = await readCronHealth(fakeClient({ rows: [
      { key: ddoAutomation.heartbeatKey, value: iso },
      { key: ddoAutomation.durationKey, value: '300000' },
      { key: ddoAutomation.durationBaselineKey, value: '20000' },
    ] }))
    const ddo = reports.find((r) => r.cron.key === ddoAutomation.key)
    expect(ddo?.verdict).toBe('ok')
    expect(ddo?.lastDurationMs).toBe(300000)
    expect(ddo?.slow).toBe(true)
  })

  it('threads pg_cron durations from the RPC rows (median baseline excludes the newest run)', async () => {
    const recentIso = new Date(Date.now() - 60_000).toISOString()
    const older = (h: number) => new Date(Date.now() - h * 3600_000).toISOString()
    const reports = await readCronHealth(fakeClient({
      rows: [],
      meta: { present: true, active: true, schedule: '*/15 * * * *' },
      runs: [
        { status: 'succeeded', start_time: recentIso, end_time: recentIso, return_message: null, duration_ms: 400_000 },
        { status: 'succeeded', start_time: older(1), end_time: null, return_message: null, duration_ms: 30_000 },
        { status: 'succeeded', start_time: older(2), end_time: null, return_message: null, duration_ms: 20_000 },
        { status: 'succeeded', start_time: older(3), end_time: null, return_message: null, duration_ms: 40_000 },
      ],
    }))
    const pg = reports.find((r) => r.cron.key === cronDarCheckDeadlines.key)
    expect(pg?.lastDurationMs).toBe(400_000)
    expect(pg?.slow).toBe(true) // baseline = median(30k,20k,40k) = 30k; 400k ≥ 10× and ≥ 30s floor
  })
})

// each backlog RPC answers in its own shape (the renewal sweep's count, the DTR flag queue's health)
const RENEWAL = { data: [{ pending: 3, due_now: 1, oldest: '2026-10-05T01:00:00Z' }], error: null }
const QUEUE_OK = { data: [{ pending: 0, oldest: null, failing_keys: 0, first_sqlstate: null }], error: null }
const answer = (renewal: unknown, queue: unknown) => adminRpc.mockImplementation(async (fn: string) => (fn === 'renewal_sweep_backlog' ? renewal : queue))

describe('readCronHealth — renewal sweep backlog (D4)', () => {
  beforeEach(() => {
    adminRpc.mockReset()
    answer(RENEWAL, QUEUE_OK)
  })
  const sweep = (reports: Awaited<ReturnType<typeof readCronHealth>>) => reports.find((r) => r.cron.key === renewalScanSweep.key)!

  it('appends "· 3 scans pending sweep (1 due tonight)" to the sweep row', async () => {
    const r = sweep(await readCronHealth(fakeClient({ rows: [] })))
    expect(r.detail).toBe('Healthy · 3 scans pending sweep (1 due tonight)')
    expect(adminRpc).toHaveBeenCalledWith('renewal_sweep_backlog')
  })
  it('appends "· none pending" when nothing is pending', async () => {
    answer({ data: [{ pending: 0, due_now: 0, oldest: null }], error: null }, QUEUE_OK)
    expect(sweep(await readCronHealth(fakeClient({ rows: [] }))).detail).toBe('Healthy · none pending')
  })
  it('appends "· backlog count unavailable" on an RPC error and still returns every row', async () => {
    answer({ data: null, error: { message: 'boom' } }, QUEUE_OK)
    const reports = await readCronHealth(fakeClient({ rows: [] }))
    expect(sweep(reports).detail).toBe('Healthy · backlog count unavailable')
    expect(reports.length).toBeGreaterThan(30)
  })
  it('an unreadable renewal count never holds an episode (informational backlog: it cannot cause the verdict)', async () => {
    // FAILS IF the renewal row sets causeUnreadable: a recovered renewal sweep alert would be held open for as long as its count RPC errors
    answer({ data: null, error: { message: 'boom' } }, QUEUE_OK)
    expect(sweep(await readCronHealth(fakeClient({ rows: [] }))).causeUnreadable).toBe(false)
  })
  it('a throwing admin client does not fail the read', async () => {
    adminRpc.mockImplementation(() => { throw new Error('boom') })
    expect(sweep(await readCronHealth(fakeClient({ rows: [] }))).detail).toBe('Healthy · backlog count unavailable')
  })
  it('keeps the verdict text in front of the suffix (stale row)', async () => {
    const old = new Date(Date.now() - 40 * 3600_000).toISOString()
    const r = sweep(await readCronHealth(fakeClient({ rows: [{ key: renewalScanSweep.heartbeatKey, value: old }] })))
    expect(r.verdict).toBe('stale')
    expect(r.detail).toMatch(/^No run in \d+h \(threshold \d+h\) · 3 scans pending sweep \(1 due tonight\)$/)
  })
  it('every other row is unchanged and each declared backlog is read exactly once', async () => {
    // the 7th-Day Duty row reads its count from app_settings through the service-role client: none stored here
    adminFrom.mockImplementation(() => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }))
    const reports = await readCronHealth(fakeClient({ rows: [] }))
    const others = reports.filter((r) => r.cron.key !== renewalScanSweep.key && r.cron.key !== dtrFlagsDrain.key)
    expect(others.every((r) => !r.detail.includes('pending sweep') && !r.detail.includes('backlog') && !r.detail.includes('queued'))).toBe(true)
    expect(adminRpc.mock.calls.map((c) => c[0]).sort()).toEqual(['dtr_flags_queue_health', 'renewal_sweep_backlog'])
  })
})

describe('readCronHealth — DTR flag queue (EW #70)', () => {
  beforeEach(() => { adminRpc.mockReset(); answer(RENEWAL, QUEUE_OK) })
  const drain = (reports: Awaited<ReturnType<typeof readCronHealth>>) => reports.find((r) => r.cron.key === dtrFlagsDrain.key)!
  const minuteAgo = () => new Date(Date.now() - 60_000).toISOString()
  // the drain's pg_cron runs ALL succeeded (the job returns normally even when a key errors every time)
  const succeededRuns = () => [0, 1, 2].map((m) => ({ status: 'succeeded', start_time: new Date(Date.now() - (m + 1) * 60_000).toISOString(), end_time: new Date(Date.now() - (m + 1) * 60_000 + 500).toISOString(), return_message: '1' }))
  const live = { meta: { present: true, active: true, schedule: '* * * * *' }, runs: succeededRuns() }

  it('every run succeeded but a site-date errored 3 times in a row: the row is failing, with the code in the Detail (the reported bug)', async () => {
    // FAILS IF the queue is not read into the verdict: the row stays green while a site-day keeps stale flags for as long as the error lasts
    answer(RENEWAL, { data: [{ pending: 1, oldest: minuteAgo(), failing_keys: 1, first_sqlstate: 'P0001' }], error: null })
    const r = drain(await readCronHealth(fakeClient({ rows: [], ...live })))
    expect(r.verdict).toBe('failing')
    expect(r.detail).toBe('1 site-day keeps failing the flag recompute (first error code P0001); its flags stay stale · 1 queued')
  })
  it('an old ticket with no failing key is failing too (the job stopped or the queue never drains)', async () => {
    answer(RENEWAL, { data: [{ pending: 5, oldest: new Date(Date.now() - 3 * 3600_000).toISOString(), failing_keys: 0, first_sqlstate: null }], error: null })
    const r = drain(await readCronHealth(fakeClient({ rows: [], ...live })))
    expect(r.verdict).toBe('failing')
    expect(r.detail).toMatch(/^the oldest queued flag recompute is more than 2 hours old; flags stay stale until the queue drains · 5 queued$/)
  })
  it('a busy but healthy queue stays ok with "· N queued"; once the key succeeds (failing_keys 0) the alert clears by itself', async () => {
    answer(RENEWAL, { data: [{ pending: 7, oldest: minuteAgo(), failing_keys: 0, first_sqlstate: null }], error: null })
    const r = drain(await readCronHealth(fakeClient({ rows: [], ...live })))
    expect(r.verdict).toBe('ok')
    expect(r.detail).toBe('Healthy · 7 queued')
  })
  it('an unreadable queue never raises an alert (fail-open, as for a run result)', async () => {
    answer(RENEWAL, { data: null, error: { message: 'boom' } })
    const r = drain(await readCronHealth(fakeClient({ rows: [], ...live })))
    expect(r.verdict).toBe('ok')
    expect(r.detail).toBe('Healthy · backlog count unavailable')
    // ...but it is flagged unreadable, so the watchdog holds an open episode instead of reporting "recovered" (#82)
    expect(r.causeUnreadable).toBe(true)
  })
  it('a missing queue function is not unreadable (rolled-back migration: no queue, so recovery may clear)', async () => {
    answer(RENEWAL, { data: null, error: { code: 'PGRST202', message: 'x' } })
    expect(drain(await readCronHealth(fakeClient({ rows: [], ...live }))).causeUnreadable).toBe(false)
  })
  it('a readable queue is not unreadable, and a row without a backlog never is', async () => {
    const reports = await readCronHealth(fakeClient({ rows: [], ...live }))
    expect(drain(reports).causeUnreadable).toBe(false)
    expect(reports.find((r) => r.cron.key === processNotificationEmails.key)?.causeUnreadable).toBe(false)
  })
  it('an unscheduled job is still `missing` whatever the queue says (missing beats the stuck queue)', async () => {
    answer(RENEWAL, { data: [{ pending: 1, oldest: minuteAgo(), failing_keys: 2, first_sqlstate: 'P0001' }], error: null })
    const r = drain(await readCronHealth(fakeClient({ rows: [], meta: { present: false, active: false, schedule: null }, runs: succeededRuns() })))
    expect(r.verdict).toBe('missing')
  })
})

// Issue #82: a run result that cannot be read proves nothing, so it must be told apart from "no rows" and from a missing table.
describe('readCronHealth — unreadable run results (#82)', () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
  const live = {
    meta: { present: true, active: true, schedule: '0 1 * * *' },
    runs: [{ status: 'succeeded', start_time: ago(60_000), end_time: ago(59_000), return_message: null }],
  }
  const job = (reports: Awaited<ReturnType<typeof readCronHealth>>) => reports.find((r) => r.cron.key === borrowedAutoReturn.key)!
  // both run-result tables answer the same thing (chain methods all return the chain; awaiting it or maybeSingle() resolves)
  const tables = (answer: { data: unknown; error: unknown } | 'throw') => adminFrom.mockImplementation(() => {
    if (answer === 'throw') throw new Error('network abort')
    const q: Record<string, unknown> = { maybeSingle: async () => answer, then: (res: (v: unknown) => unknown) => res(answer) }
    for (const m of ['select', 'eq', 'gte', 'lte', 'gt', 'order', 'limit']) q[m] = () => q
    return q
  })
  beforeEach(() => { adminRpc.mockReset(); adminFrom.mockReset(); answer(RENEWAL, QUEUE_OK) })

  it('a read error is unreadable', async () => {
    tables({ data: null, error: { code: '57014', message: 'timeout' } })
    expect(job(await readCronHealth(fakeClient({ rows: [], ...live }))).causeUnreadable).toBe(true)
  })
  it('a throw is unreadable', async () => {
    tables('throw')
    expect(job(await readCronHealth(fakeClient({ rows: [], ...live }))).causeUnreadable).toBe(true)
  })
  it('a missing table (42P01 / PGRST205) is not unreadable', async () => {
    tables({ data: null, error: { code: '42P01', message: 'x' } })
    expect(job(await readCronHealth(fakeClient({ rows: [], ...live }))).causeUnreadable).toBe(false)
    tables({ data: null, error: { code: 'PGRST205', message: 'x' } })
    expect(job(await readCronHealth(fakeClient({ rows: [], ...live }))).causeUnreadable).toBe(false)
  })
  it('no rows is readable, not unreadable', async () => {
    tables({ data: [], error: null })
    expect(job(await readCronHealth(fakeClient({ rows: [], ...live }))).causeUnreadable).toBe(false)
  })
})
