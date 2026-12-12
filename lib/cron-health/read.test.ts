import { describe, it, expect, vi, beforeEach } from 'vitest'
const adminRpc = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: adminRpc }) }))
import type { SupabaseClient } from '@supabase/supabase-js'
import { readCronHealth } from './read'
import { ddoAutomation, processNotificationEmails, cronDarCheckDeadlines, renewalScanSweep } from './registry'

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

describe('readCronHealth — renewal sweep backlog (D4)', () => {
  beforeEach(() => {
    adminRpc.mockReset()
    adminRpc.mockResolvedValue({ data: [{ pending: 3, due_now: 1, oldest: '2026-10-05T01:00:00Z' }], error: null })
  })
  const sweep = (reports: Awaited<ReturnType<typeof readCronHealth>>) => reports.find((r) => r.cron.key === renewalScanSweep.key)!

  it('appends "· 3 scans pending sweep (1 due tonight)" to the sweep row', async () => {
    const r = sweep(await readCronHealth(fakeClient({ rows: [] })))
    expect(r.detail).toBe('Healthy · 3 scans pending sweep (1 due tonight)')
    expect(adminRpc).toHaveBeenCalledWith('renewal_sweep_backlog')
  })
  it('appends "· none pending" when nothing is pending', async () => {
    adminRpc.mockResolvedValue({ data: [{ pending: 0, due_now: 0, oldest: null }], error: null })
    expect(sweep(await readCronHealth(fakeClient({ rows: [] }))).detail).toBe('Healthy · none pending')
  })
  it('appends "· backlog count unavailable" on an RPC error and still returns every row', async () => {
    adminRpc.mockResolvedValue({ data: null, error: { message: 'boom' } })
    const reports = await readCronHealth(fakeClient({ rows: [] }))
    expect(sweep(reports).detail).toBe('Healthy · backlog count unavailable')
    expect(reports.length).toBeGreaterThan(30)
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
  it('every other row is unchanged and only ONE backlog RPC is made', async () => {
    const reports = await readCronHealth(fakeClient({ rows: [] }))
    const others = reports.filter((r) => r.cron.key !== renewalScanSweep.key)
    expect(others.every((r) => !r.detail.includes('pending sweep') && !r.detail.includes('backlog'))).toBe(true)
    expect(adminRpc).toHaveBeenCalledTimes(1)
  })
})
