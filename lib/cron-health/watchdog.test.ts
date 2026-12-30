// #2208: the escalation pass stamps escalated_at on the original alert rows only AFTER the escalation was actually delivered.
// notifyAdmins swallows a failed admin_notifications insert, so its result is checked; an undelivered one retries next hour.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('server-only', () => ({}))
const readCronHealth = vi.fn()
vi.mock('./read', () => ({ readCronHealth: (...a: unknown[]) => readCronHealth(...a) }))
// Mutable: empty for the escalation tests below, holds one job in the episode-hold tests.
const MONITORED = vi.hoisted((): unknown[] => [])
vi.mock('./registry', () => ({ MONITORED_CRONS: MONITORED }))
const snooze = vi.hoisted(() => ({ on: false }))
vi.mock('./settings', () => ({ parseEscalationHours: () => 24, ESCALATION_HOURS_KEY: 'k', isSnoozedUntil: () => snooze.on }))
vi.mock('./escalation', async (orig) => ({
  ...(await orig<typeof import('./escalation')>()),
  planEscalations: () => [{ job: 'job1', ageHours: 30, rowIds: ['n1'], oldestCreatedAt: '2026-10-01T00:00:00Z' }],
}))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ enabled: true }) }))

const stamp = vi.fn()
let stampError: unknown = null
// The group-stamp function (#3173). Default: not applied yet, so the tests below run the per-row fallback exactly as before.
const MISSING_FN = { code: 'PGRST202', message: 'Could not find the function public.stamp_cron_escalations in the schema cache' }
const rpc = vi.fn()
const sb = {
  rpc: (...a: unknown[]) => rpc(...a),
  from: (t: string) => {
    if (t === 'admin_notifications') {
      let updating = false
      const q: Record<string, unknown> = {
        then: (res: (v: unknown) => unknown) => res({ data: [{ id: 'n1', created_at: '2026-10-01T00:00:00Z', payload: {} }], error: updating ? stampError : null }),
        update: (...a: unknown[]) => { stamp(...a); updating = true; return q },
      }
      for (const m of ['select', 'eq', 'is', 'lt', 'order', 'limit']) q[m] = () => q
      return q
    }
    const q: Record<string, unknown> = { maybeSingle: async () => ({ data: { value: '24' } }), upsert: async () => ({ error: null }) }
    for (const m of ['select', 'eq', 'in']) q[m] = () => q
    // the pass claim's conditional update: always lands here
    q.update = () => ({ eq() { return this }, select: async () => ({ data: [{ key: 'claim' }], error: null }) })
    return q
  },
} as never

import { runCronHealthWatchdog } from './watchdog'

beforeEach(() => {
  vi.clearAllMocks()
  stampError = null
  readCronHealth.mockResolvedValue([])
  rpc.mockResolvedValue({ data: null, error: MISSING_FN })
  notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
})

describe('runCronHealthWatchdog: escalation delivery before the stamp (#2208)', () => {
  it('delivered: the original rows are stamped escalated', async () => {
    const out = await runCronHealthWatchdog(sb)
    expect(out).toMatchObject({ escalated: 1, errors: [] })
    expect(stamp).toHaveBeenCalledTimes(1)
  })
  it('in-app row not written: not counted, rows NOT stamped (they retry next hour), the job is reported', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: false })
    const out = await runCronHealthWatchdog(sb)
    expect(out).toMatchObject({ escalated: 0, errors: ['escalation:job1'] })
    expect(stamp).not.toHaveBeenCalled()
  })
  it('in-app not expected (kind or channel off): nothing to retry, rows are stamped', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, emailSent: false })
    const out = await runCronHealthWatchdog(sb)
    expect(out).toMatchObject({ escalated: 1, errors: [] })
    expect(stamp).toHaveBeenCalledTimes(1)
  })
  it('in-app row missing but the [CRITICAL] email went out: rows ARE stamped (no hourly re-send), the job is still reported', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: true })
    const out = await runCronHealthWatchdog(sb)
    expect(out).toMatchObject({ escalated: 1, errors: ['escalation:job1'] })
    expect(stamp).toHaveBeenCalledTimes(1)
  })
  // #3169: a failed stamp re-runs the pass the next hour; the repeat must carry the same text and provider key so the provider drops it.
  it('two passes for one episode at different hours send the same subject, body and provider key', async () => {
    stampError = { code: '42501', message: 'x' }
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-10-02T01:00:00Z'))
      await runCronHealthWatchdog(sb)
      vi.setSystemTime(new Date('2026-10-02T02:00:00Z'))
      await runCronHealthWatchdog(sb)
    } finally {
      vi.useRealTimers()
    }
    expect(notifyAdmins).toHaveBeenCalledTimes(2)
    const [a, b] = notifyAdmins.mock.calls.map((c) => c[0] as { title: string; body: string; idempotencyBase: string })
    expect(a.idempotencyBase).toBe('cron.health_escalation:n1')
    expect(b).toMatchObject({ title: a.title, body: a.body, idempotencyBase: a.idempotencyBase })
  })
  // #3173: per-row stamps could stamp only part of a group and re-key the next pass's escalation email.
  it('group stamp function applied: the whole group is stamped in one rpc call, with no per-row update', async () => {
    rpc.mockResolvedValue({ data: 1, error: null })
    const out = await runCronHealthWatchdog(sb)
    expect(out).toMatchObject({ escalated: 1, errors: [] })
    expect(rpc).toHaveBeenCalledWith('stamp_cron_escalations', { p_ids: ['n1'], p_stamp: expect.any(String) })
    expect(stamp).not.toHaveBeenCalled()
  })
  it('group stamp function missing (migration not applied yet): falls back to the per-row stamp', async () => {
    const out = await runCronHealthWatchdog(sb)
    expect(out).toMatchObject({ escalated: 1, errors: [] })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(stamp).toHaveBeenCalledTimes(1)
  })
  // 42P01 / PGRST205 (a missing TABLE) must not count as the missing stamp FUNCTION: they would send the stamp to the non-atomic per-row fallback (PR #94 R1-B1).
  it.each(['42501', '42P01', 'PGRST205'])('group stamp function fails for another reason (%s): counted as a failed stamp, no per-row fallback', async (code) => {
    rpc.mockResolvedValue({ data: null, error: { code, message: 'stamp failed' } })
    const out = await runCronHealthWatchdog(sb)
    expect(out).toMatchObject({ escalated: 0, errors: ['escalation:job1'] })
    expect(stamp).not.toHaveBeenCalled()
  })
  it('stamp update returns an error: reported by job code only, not counted as escalated', async () => {
    stampError = { code: '42501', message: 'secret detail' }
    const out = await runCronHealthWatchdog(sb)
    expect(out).toMatchObject({ escalated: 0, errors: ['escalation:job1'] })
    expect(JSON.stringify(out)).not.toContain('secret detail')
  })
})

// Issue #82: a reading that cannot be read must neither close an open episode nor open a new one.
describe('runCronHealthWatchdog: an unreadable cause holds the episode (#82)', () => {
  const cron = {
    key: 'job1', label: 'Job one',
    alertStateKey: 'k.state', enabledKey: 'k.enabled', channelsKey: 'k.channels', audienceKey: 'k.audience',
    snoozeUntilKey: 'k.snooze', lastAlertAtKey: 'k.lastAlertAt', lastFiredAtKey: 'k.lastFiredAt', firstSeenAtKey: 'k.firstSeen',
  }
  const report = (over: Record<string, unknown>) => ({
    cron, verdict: 'ok', consecutiveFailures: 0, failStreak: 3, lastError: null, detail: '', partialFailure: null, causeUnreadable: false, staleHours: 30, ...over,
  })
  const stuck = report({ verdict: 'failing', partialFailure: { errors: 1, firstSqlstate: 'P0001' } })
  const unreadable = report({ verdict: 'ok', causeUnreadable: true })

  // An in-memory app_settings so the episode state really persists between passes.
  const store = new Map<string, string>()
  let upsertError: { code: string } | null = null
  let updateError: { code: string } | null = null
  const statefulSb = {
    rpc: (...a: unknown[]) => rpc(...a),
    from: (t: string) => {
      if (t !== 'app_settings') return (sb as unknown as { from: (t: string) => unknown }).from(t)
      let keys: string[] = []
      let eqKey: string | null = null
      const q: Record<string, unknown> = {
        select: () => q,
        in: (_c: string, k: string[]) => { keys = k; return q },
        eq: (_c: string, k: string) => { eqKey = k; return q },
        maybeSingle: async () => ({ data: eqKey && store.has(eqKey) ? { value: store.get(eqKey) } : null }),
        then: (res: (v: unknown) => unknown) => res({ data: keys.filter((k) => store.has(k)).map((k) => ({ key: k, value: store.get(k) })), error: null }),
        // the conditional update: compare and write with no await between them, so it is atomic
        update: (patch: { value: string }) => {
          const where: Record<string, string> = {}
          const u = {
            eq: (c: string, v: string) => { where[c] = v; return u },
            select: async () => {
              if (updateError) return { data: null, error: updateError }
              if (store.get(where.key) !== where.value) return { data: [], error: null }
              store.set(where.key, patch.value)
              return { data: [{ key: where.key }], error: null }
            },
          }
          return u
        },
        upsert: async (rows: { key: string; value: string } | { key: string; value: string }[], opts?: { ignoreDuplicates?: boolean }) => {
          // first_seen_at is seeded with ignoreDuplicates; only the watchdog's own stamps are made to fail.
          if (upsertError && JSON.stringify(rows).includes('k.lastAlertAt')) return { error: upsertError }
          for (const r of Array.isArray(rows) ? rows : [rows]) if (!(opts?.ignoreDuplicates && store.has(r.key))) store.set(r.key, r.value)
          return { error: null }
        },
      }
      return q
    },
  } as never
  const alertCalls = (kind: string) => notifyAdmins.mock.calls.filter((c) => (c[0] as { type: string }).type === kind).map((c) => c[0] as { title: string })

  beforeEach(() => { store.clear(); upsertError = null; updateError = null; snooze.on = false; MONITORED.length = 0; MONITORED.push(cron) })

  it('fire, then an unreadable read, then a readable stuck read: one alert, no false "recovered", no second fire', async () => {
    readCronHealth.mockResolvedValueOnce([stuck])
    expect(await runCronHealthWatchdog(statefulSb)).toMatchObject({ fired: 1, cleared: 0 })
    expect(store.get('k.state')).toBe('failing')

    // the proving reading is unreadable this pass: nothing is sent and the episode stays open
    readCronHealth.mockResolvedValueOnce([unreadable])
    expect(await runCronHealthWatchdog(statefulSb)).toMatchObject({ fired: 0, cleared: 0 })
    expect(store.get('k.state')).toBe('failing')
    expect(alertCalls('cron.health_alert')).toHaveLength(1)

    // readable and still stuck: the same episode, so no second alert
    readCronHealth.mockResolvedValueOnce([stuck])
    expect(await runCronHealthWatchdog(statefulSb)).toMatchObject({ fired: 0, cleared: 0 })
    expect(alertCalls('cron.health_alert')).toHaveLength(1)
  })

  it('a held episode is still an active problem for the escalation pass (not skipped as recovered)', async () => {
    store.set('k.state', 'failing')
    readCronHealth.mockResolvedValueOnce([unreadable])
    await runCronHealthWatchdog(statefulSb)
    expect(alertCalls('cron.health_escalation')).toHaveLength(1)
  })

  it('a readable ok reading still clears the episode and sends "recovered"', async () => {
    store.set('k.state', 'failing')
    readCronHealth.mockResolvedValueOnce([report({ verdict: 'ok' })])
    expect(await runCronHealthWatchdog(statefulSb)).toMatchObject({ fired: 0, cleared: 1 })
    expect(store.get('k.state')).toBe('ok')
  })

  // Issue #558: a job that kept failing sent nothing after day one.
  describe('daily reminder of an open episode', () => {
    const HOUR = 3600_000
    const T0 = Date.parse('2026-10-01T17:00:00Z')
    const iso = (ms: number) => new Date(ms).toISOString()
    const failing = (lastRunMs: number) => report({ verdict: 'failing', consecutiveFailures: 3, lastCronAt: iso(lastRunMs) })
    const passAt = (ms: number, r: unknown) => {
      vi.setSystemTime(ms)
      readCronHealth.mockResolvedValueOnce([r])
      return runCronHealthWatchdog(statefulSb)
    }
    /** An episode already open, last alerted two days before T0. */
    const openEpisode = (state: string) => {
      store.set('k.state', state)
      store.set('k.lastAlertAt', iso(T0 - 48 * HOUR))
    }

    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })

    it('one alert, silence for the next hours, one reminder a day later (same clock hour), none an hour after it', async () => {
      await passAt(T0, failing(T0 - HOUR))
      expect(await passAt(T0 + HOUR, failing(T0 - HOUR))).toMatchObject({ fired: 0, reminded: 0 })
      expect(await passAt(T0 + 23 * HOUR, failing(T0 + 22 * HOUR))).toMatchObject({ reminded: 0 })
      // the hourly pass can arrive a little under 24 h after the last one
      expect(await passAt(T0 + 24 * HOUR - 60_000, failing(T0 + 23 * HOUR))).toMatchObject({ fired: 0, reminded: 1 })
      expect(await passAt(T0 + 25 * HOUR, failing(T0 + 24.5 * HOUR))).toMatchObject({ reminded: 0 })

      const sent = alertCalls('cron.health_alert') as unknown as { title: string; body: string; payload: Record<string, unknown>; episode: { lastAlertAt: string } }[]
      expect(sent).toHaveLength(2)
      expect(sent[1].title).toBe(`Still not fixed: ${sent[0].title}`)
      expect(sent[1].body.startsWith(sent[0].body)).toBe(true)
      expect(sent[1].payload).toMatchObject({ job: 'job1', reminder: true })
      // the queued email copy stays wanted only when its stamp matches the persisted one
      expect(sent[1].episode.lastAlertAt).toBe(store.get('k.lastAlertAt'))
      expect(store.get('k.lastFiredAt')).toBe(store.get('k.lastAlertAt'))
    })

    it('a muted job is not reminded', async () => {
      openEpisode('failing')
      store.set('k.enabled', 'false')
      expect(await passAt(T0, failing(T0 - HOUR))).toMatchObject({ reminded: 0 })
      expect(alertCalls('cron.health_alert')).toHaveLength(0)
    })

    it('a snoozed job is not reminded', async () => {
      openEpisode('failing')
      snooze.on = true
      expect(await passAt(T0, failing(T0 - HOUR))).toMatchObject({ reminded: 0 })
      expect(alertCalls('cron.health_alert')).toHaveLength(0)
    })

    it('an episode only held because its cause is unreadable is not reminded', async () => {
      openEpisode('failing')
      expect(await passAt(T0, unreadable)).toMatchObject({ reminded: 0 })
      expect(alertCalls('cron.health_alert')).toHaveLength(0)
    })

    it('a failing job that has not run since the last alert is not reminded; a stalled one is', async () => {
      openEpisode('failing')
      // a weekly job (8-day window) waiting for its next run
      const waiting = report({ verdict: 'failing', consecutiveFailures: 3, lastCronAt: iso(T0 - 72 * HOUR), staleHours: 192 })
      expect(await passAt(T0, waiting)).toMatchObject({ reminded: 0 })
      openEpisode('stale')
      expect(await passAt(T0, report({ verdict: 'stale', lastCronAt: iso(T0 - 72 * HOUR) }))).toMatchObject({ reminded: 1 })
    })

    // `failing` outranks `stale`, so a dead job never changes verdict: its silence past its own window must still remind.
    it('a failing job that has stopped running (last run older than its stale window) is reminded', async () => {
      openEpisode('failing')
      expect(await passAt(T0, failing(T0 - 72 * HOUR))).toMatchObject({ reminded: 1 })
    })

    it('the stamp cannot be written: nothing is sent (no hourly resend) and the job is reported', async () => {
      openEpisode('failing')
      upsertError = { code: '42501' }
      vi.spyOn(console, 'error').mockImplementationOnce(() => {})
      expect(await passAt(T0, failing(T0 - HOUR))).toMatchObject({ reminded: 0, errors: ['job1'] })
      expect(alertCalls('cron.health_alert')).toHaveLength(0)
    })
  })

  // Issue #576: two passes at once (the hourly route started twice) both decided to send.
  describe('one pass at a time', () => {
    const CLAIM = 'cron.health.pass_claim'
    const claimedAgo = (minutes: number) => `${new Date(Date.now() - minutes * 60_000).toISOString()} other-pass`
    const twoAtOnce = () => Promise.all([runCronHealthWatchdog(statefulSb), runCronHealthWatchdog(statefulSb)])

    beforeEach(() => { readCronHealth.mockResolvedValue([stuck]) })

    it('two overlapping passes with a due reminder send ONE reminder', async () => {
      store.set('k.state', 'failing')
      store.set('k.lastAlertAt', new Date(Date.now() - 48 * 3600_000).toISOString())
      const out = await twoAtOnce()
      expect(alertCalls('cron.health_alert')).toHaveLength(1)
      expect(out[0].reminded + out[1].reminded).toBe(1)
    })

    it('two overlapping passes on a new failure send ONE alert', async () => {
      const out = await twoAtOnce()
      expect(alertCalls('cron.health_alert')).toHaveLength(1)
      expect(out[0].fired + out[1].fired).toBe(1)
    })

    it('a fresh claim: nothing is sent or changed, and the pass reports skipped', async () => {
      const held = claimedAgo(9)
      store.set(CLAIM, held)
      expect(await runCronHealthWatchdog(statefulSb)).toEqual({ checked: 0, fired: 0, cleared: 0, reminded: 0, escalated: 0, errors: [], skipped: true })
      expect(notifyAdmins).not.toHaveBeenCalled()
      expect([...store]).toEqual([[CLAIM, held]])
    })

    it('a claim older than 10 minutes (a killed pass) is taken over', async () => {
      store.set(CLAIM, claimedAgo(11))
      expect(await runCronHealthWatchdog(statefulSb)).toMatchObject({ fired: 1 })
      expect(store.get(CLAIM)).toBe('')
    })

    it('the claim cannot be written: the pass still runs (a duplicate beats a missed alert)', async () => {
      updateError = { code: '57014' }
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        expect(await runCronHealthWatchdog(statefulSb)).toMatchObject({ fired: 1 })
      } finally {
        log.mockRestore()
      }
    })

    it('a pass that throws releases its claim', async () => {
      readCronHealth.mockRejectedValueOnce(new Error('read failed'))
      await expect(runCronHealthWatchdog(statefulSb)).rejects.toThrow('read failed')
      expect(store.get(CLAIM)).toBe('')
    })
  })
})
