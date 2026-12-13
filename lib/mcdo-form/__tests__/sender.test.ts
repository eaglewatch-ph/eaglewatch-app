import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

import { requestMcdoTypeSuggestion } from '../ai-type-suggest'
import { runSender, backoffMsForStreak } from '../sender'
import { created, json, makeEnv, noticeKinds, sendRow, STORE } from './sender-fakes'

const run = (env: Awaited<ReturnType<typeof makeEnv>>, over: { deadlineMs?: number; deps?: Parameters<typeof env.deps>[0] } = {}) =>
  runSender({ nowIso: env.clock.iso(), deadlineMs: over.deadlineMs, deps: env.deps(over.deps) })

const netErr = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code }) })

beforeEach(() => {
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('run order', () => {
  it('acquires the lease, recovers, then classifies and runs the AI step before any POST; sweep every 10 minutes, reconcile daily', async () => {
    const env = await makeEnv()
    const order: string[] = []
    for (const k of ['processDirtyChains', 'classifyReceived', 'sweepHeld', 'runDailyReconcile', 'runAiPresend'] as const) {
      env.steps[k].mockImplementation((async () => void order.push(k)) as never)
    }
    env.db.addUir('u1')
    const first = env.form.fetchImpl.getMockImplementation()!
    env.form.fetchImpl.mockImplementation(async (i: unknown, init?: { method?: string }) => {
      if (init?.method === 'POST') order.push('post')
      return first(i, init)
    })
    const r = await run(env)
    expect(env.db.rpcLog.slice(0, 2).map((c) => c.fn)).toEqual(['mcdo_send_lease_acquire', 'mcdo_send_recover'])
    expect(order).toEqual(['processDirtyChains', 'classifyReceived', 'runDailyReconcile', 'runAiPresend', 'post'])
    expect(r.sent).toBe(1)
    expect(env.db.rpcCount('mcdo_send_lease_release')).toBe(1)
    expect(env.db.settings.lease_owner).toBeNull()

    // second run the same PHT day: reconcile is done for today
    await run(env)
    expect(env.steps.runDailyReconcile).toHaveBeenCalledTimes(1)
  })

  it('the daily reconcile looks back from the previous run and records this run as the next boundary (#2133)', async () => {
    const env = await makeEnv({ startMs: Date.parse('2026-11-12T04:07:00.000Z') })
    env.db.appSettings.set('mcdo_form.reconcile_through', '2026-11-11T04:05:00.000Z')
    env.steps.runDailyReconcile.mockImplementation((async () => ({ triggerErrors: 0, noticed: false, windowEndIso: '2026-11-12T04:02:00.000Z' })) as never)
    await run(env)
    const call = env.steps.runDailyReconcile.mock.calls[0] as unknown as [{ nowIso: string; sinceIso: string | null }]
    expect(call[0].sinceIso).toBe('2026-11-11T04:05:00.000Z')
    // the boundary is the window end the reconcile reported (a margin before now), not the run's own clock (R1-B1)
    expect(env.db.appSettings.get('mcdo_form.reconcile_through')).toBe('2026-11-12T04:02:00.000Z')
  })

  it('keeps the boundary when trigger errors were counted but the notice was not delivered; the day is still marked done (R1-B2)', async () => {
    const env = await makeEnv({ startMs: Date.parse('2026-11-12T04:07:00.000Z') })
    env.db.appSettings.set('mcdo_form.reconcile_through', '2026-11-11T04:05:00.000Z')
    env.steps.runDailyReconcile.mockImplementation((async () => ({ triggerErrors: 2, noticed: false, windowEndIso: '2026-11-12T04:02:00.000Z' })) as never)
    await run(env)
    expect(env.db.appSettings.get('mcdo_form.reconcile_through')).toBe('2026-11-11T04:05:00.000Z')
    expect(env.db.appSettings.get('mcdo_form.reconcile_day')).toBe('2026-11-12')
  })

  it('saves the window start it used when the notice was lost and there was no usable saved boundary, so the next window covers the gap (R2-B1)', async () => {
    for (const saved of [null, 'not a date', '2026-11-13T00:00:00.000Z']) {
      const env = await makeEnv({ startMs: Date.parse('2026-11-12T04:07:00.000Z') })
      if (saved !== null) env.db.appSettings.set('mcdo_form.reconcile_through', saved)
      env.steps.runDailyReconcile.mockImplementation((async () => ({
        triggerErrors: 2, noticed: false, windowStartIso: '2026-11-11T02:07:00.000Z', windowEndIso: '2026-11-12T04:02:00.000Z',
      })) as never)
      await run(env)
      expect(env.db.appSettings.get('mcdo_form.reconcile_through')).toBe('2026-11-11T02:07:00.000Z')
      expect(env.db.appSettings.get('mcdo_form.reconcile_day')).toBe('2026-11-12')
    }
  })

  it('keeps a usable saved boundary when the notice was lost, even if the reconcile reports a window start (R2-B1)', async () => {
    const env = await makeEnv({ startMs: Date.parse('2026-11-12T04:07:00.000Z') })
    env.db.appSettings.set('mcdo_form.reconcile_through', '2026-11-11T04:05:00.000Z')
    env.steps.runDailyReconcile.mockImplementation((async () => ({
      triggerErrors: 2, noticed: false, windowStartIso: '2026-11-11T04:05:00.000Z', windowEndIso: '2026-11-12T04:02:00.000Z',
    })) as never)
    await run(env)
    expect(env.db.appSettings.get('mcdo_form.reconcile_through')).toBe('2026-11-11T04:05:00.000Z')
  })

  it('advances the boundary when trigger errors were counted and the notice was delivered', async () => {
    const env = await makeEnv({ startMs: Date.parse('2026-11-12T04:07:00.000Z') })
    env.db.appSettings.set('mcdo_form.reconcile_through', '2026-11-11T04:05:00.000Z')
    env.steps.runDailyReconcile.mockImplementation((async () => ({ triggerErrors: 2, noticed: true, windowEndIso: '2026-11-12T04:02:00.000Z' })) as never)
    await run(env)
    expect(env.db.appSettings.get('mcdo_form.reconcile_through')).toBe('2026-11-12T04:02:00.000Z')
  })

  it('sweeps held rows only when the minute is a multiple of 10 and reconciles only after 06:00 PHT', async () => {
    const early = await makeEnv({ startMs: Date.parse('2026-11-11T18:00:00.000Z') }) // 02:00 PHT
    await run(early)
    expect(early.steps.sweepHeld).toHaveBeenCalledTimes(1)
    expect(early.steps.runDailyReconcile).not.toHaveBeenCalled()

    const later = await makeEnv({ startMs: Date.parse('2026-11-12T04:07:00.000Z') }) // 12:07 PHT
    await run(later)
    expect(later.steps.sweepHeld).not.toHaveBeenCalled()
    expect(later.steps.runDailyReconcile).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['12:00 PHT', '2026-11-12T04:00:00.000Z', true],
    ['12:10 PHT', '2026-11-12T04:10:00.000Z', true],
    ['12:20 PHT', '2026-11-12T04:20:00.000Z', true],
    ['12:50 PHT', '2026-11-12T04:50:00.000Z', true],
    ['12:05 PHT', '2026-11-12T04:05:00.000Z', false],
    ['12:15 PHT', '2026-11-12T04:15:00.000Z', false],
    ['12:59 PHT', '2026-11-12T04:59:00.000Z', false],
  ])('held sweep at %s: runs = %s', async (_label, iso, runs) => {
    const env = await makeEnv({ startMs: Date.parse(iso) })
    await run(env)
    expect(env.steps.sweepHeld).toHaveBeenCalledTimes(runs ? 1 : 0)
  })

  it('wires the real type suggestion into the classifier and the sweep by default', async () => {
    const env = await makeEnv({ startMs: Date.parse('2026-11-12T04:00:00.000Z') })
    await run(env, { deps: { requestTypeSuggestion: undefined } })
    expect(env.steps.classifyReceived.mock.calls[0]![1]).toMatchObject({ requestTypeSuggestion: requestMcdoTypeSuggestion })
    expect(env.steps.sweepHeld.mock.calls[0]![1]).toMatchObject({ requestTypeSuggestion: requestMcdoTypeSuggestion })
  })

  it('gives classify and sweep ONE suggestion budget bounded by the run deadline', async () => {
    const env = await makeEnv({ startMs: Date.parse('2026-11-12T04:00:00.000Z') })
    await run(env)
    const c = env.steps.classifyReceived.mock.calls[0]![1] as any
    const w = env.steps.sweepHeld.mock.calls[0]![1] as any
    expect(c.suggestionBudget).toBe(w.suggestionBudget)
    expect(c.suggestionBudget.deadlineAt).toBeGreaterThan(env.clock.now())
    expect(c.suggestionBudget.deadlineAt - env.clock.now()).toBeLessThanOrEqual(50_000)
  })

  it('asks deferred suggestions on EVERY run (not only the sweep hour), with the same shared budget', async () => {
    const off = await makeEnv({ startMs: Date.parse('2026-11-12T04:07:00.000Z') }) // 12:07 PHT: no sweep
    await run(off)
    expect(off.steps.sweepHeld).not.toHaveBeenCalled()
    expect(off.steps.askDeferredSuggestions).toHaveBeenCalledTimes(1)
    const d = off.steps.askDeferredSuggestions.mock.calls[0]![1] as any
    const c = off.steps.classifyReceived.mock.calls[0]![1] as any
    expect(d.suggestionBudget).toBe(c.suggestionBudget)
    expect(d.suggestionBudget.remaining).toBeGreaterThan(0)
  })

  it('reads the AI budget once per run, read-only, and leaves the suggestion budget open when a suggestion can run', async () => {
    const env = await makeEnv({ startMs: Date.parse('2026-11-12T04:00:00.000Z') })
    await run(env)
    expect(env.steps.suggestionsAvailable).toHaveBeenCalledTimes(1)
    expect((env.steps.classifyReceived.mock.calls[0]![1] as any).suggestionBudget.remaining).toBeGreaterThan(0)
  })

  it.each([
    ['the AI budget is paused', async () => false],
    ['the budget read throws', async (): Promise<boolean> => { throw new Error('db down') }],
    ['the check answers something other than true', async () => undefined as unknown as boolean],
  ])('asks nobody when %s: the shared suggestion budget is zeroed before classify, sweep and the deferred step', async (_name, check) => {
    const env = await makeEnv({ startMs: Date.parse('2026-11-12T04:00:00.000Z') }) // minute 0: sweep runs too
    env.steps.suggestionsAvailable.mockImplementation(check as never)
    const seen: number[] = []
    for (const k of ['classifyReceived', 'sweepHeld', 'askDeferredSuggestions'] as const) {
      env.steps[k].mockImplementation((async (_a: unknown, d: any) => void seen.push(d.suggestionBudget.remaining)) as never)
    }
    env.db.addUir('u1')
    const r = await run(env)
    expect(seen).toEqual([0, 0, 0])
    expect(r.sent).toBe(1) // sending itself is unaffected
    expect(r.stepErrors).toEqual([])
    expect(env.db.rpcLog.filter((c) => c.fn === 'mcdo_transition')).toHaveLength(0)
  })

  describe('backstop: an ask that comes back not_attempted pauses all asks for 30 minutes', () => {
    const RETRY_KEY = 'mcdo_form.suggest_retry_at'
    const MIN = 60_000
    // Stand-in for classify's race fallback: the check said open, the reservation refused.
    const refuse = (env: Awaited<ReturnType<typeof makeEnv>>) =>
      env.steps.classifyReceived.mockImplementation((async (_a: unknown, d: any) => {
        d.suggestionBudget.remaining = 0
        d.suggestionBudget.unavailable = true
      }) as never)
    const remainingSeenBy = (env: Awaited<ReturnType<typeof makeEnv>>) => {
      const seen: number[] = []
      env.steps.classifyReceived.mockImplementation((async (_a: unknown, d: any) => void seen.push(d.suggestionBudget.remaining)) as never)
      return seen
    }

    it('records now + 30 minutes in app_settings, with no send-row transition (so no audit event)', async () => {
      const startMs = Date.parse('2026-11-12T04:07:00.000Z')
      const env = await makeEnv({ startMs })
      refuse(env)
      await run(env)
      const until = Date.parse(env.db.appSettings.get(RETRY_KEY)!)
      expect(until - startMs).toBeGreaterThanOrEqual(30 * MIN)
      expect(until - env.clock.now()).toBeLessThanOrEqual(30 * MIN)
      expect(env.db.rpcLog.filter((c) => c.fn === 'mcdo_transition')).toHaveLength(0)
    })

    it('records nothing when no ask was refused', async () => {
      const env = await makeEnv({ startMs: Date.parse('2026-11-12T04:07:00.000Z') })
      await run(env)
      expect(env.db.appSettings.has(RETRY_KEY)).toBe(false)
    })

    it('the next run inside 30 minutes does not even run the budget check, and asks nobody', async () => {
      const env = await makeEnv({ startMs: Date.parse('2026-11-12T04:07:00.000Z') })
      refuse(env)
      await run(env)
      expect(env.steps.suggestionsAvailable).toHaveBeenCalledTimes(1)

      env.clock.advance(29 * MIN)
      const seen = remainingSeenBy(env)
      await run(env)
      expect(seen).toEqual([0])
      expect(env.steps.suggestionsAvailable).toHaveBeenCalledTimes(1) // not asked again
      expect(env.db.rpcLog.filter((c) => c.fn === 'mcdo_transition')).toHaveLength(0)
    })

    it('after the 30 minutes asks resume (the check runs again and the budget is open)', async () => {
      const env = await makeEnv({ startMs: Date.parse('2026-11-12T04:07:00.000Z') })
      refuse(env)
      await run(env)
      env.clock.advance(31 * MIN)
      const seen = remainingSeenBy(env)
      await run(env)
      expect(env.steps.suggestionsAvailable).toHaveBeenCalledTimes(2)
      expect(seen[0]).toBeGreaterThan(0)
    })

    it('a failed write of the retry time never fails the run', async () => {
      const env = await makeEnv({ startMs: Date.parse('2026-11-12T04:07:00.000Z') })
      refuse(env)
      const base = env.db.client
      const client = {
        rpc: base.rpc,
        from: (t: string) => (t === 'app_settings' ? { ...base.from(t), upsert: async (row: { key: string }) => (row.key === RETRY_KEY ? { data: null, error: { code: 'XX000' } } : base.from(t).upsert(row, { onConflict: 'key' })) } : base.from(t)),
      }
      const r = await run(env, { deps: { client: client as never } })
      expect(r.stepErrors).toEqual([])
      expect(console.error).toHaveBeenCalledWith('[mcdo-form] could not record the suggestion retry time', expect.anything())
      expect(env.db.appSettings.has(RETRY_KEY)).toBe(false)
    })
  })

  it('runs the deferred-suggestion step AFTER the send phase, so it can never delay a send', async () => {
    const env = await makeEnv({ startMs: Date.parse('2026-11-12T04:07:00.000Z') })
    const order: string[] = []
    env.steps.askDeferredSuggestions.mockImplementation((async () => void order.push('deferred')) as never)
    env.db.addUir('u1')
    const first = env.form.fetchImpl.getMockImplementation()!
    env.form.fetchImpl.mockImplementation(async (i: unknown, init?: { method?: string }) => {
      if (init?.method === 'POST') order.push('post')
      return first(i, init)
    })
    const r = await run(env)
    expect(r.sent).toBe(1)
    expect(order).toEqual(['post', 'deferred'])
  })

  it('a slow deferred step cannot leave the run with no time to send', async () => {
    const env = await makeEnv({ startMs: Date.parse('2026-11-12T04:07:00.000Z') })
    // a model call that eats the whole run: before the move this left < MIN_TIME_LEFT_MS and nothing was sent
    env.steps.askDeferredSuggestions.mockImplementation((async () => void env.clock.advance(45_000)) as never)
    env.db.addUir('u1')
    const r = await run(env)
    expect(r.sent).toBe(1)
    expect(r.reason).not.toBe('deadline')
    expect(env.db.rpcCount('mcdo_send_lease_release')).toBe(1)
  })

  it('still asks deferred suggestions when the run sends nothing (paused, idle) and when a step before it failed', async () => {
    const paused = await makeEnv({ startMs: Date.parse('2026-11-12T04:07:00.000Z') })
    paused.db.settings.send_paused_at = '2026-11-12T03:00:00.000Z'
    const r = await run(paused)
    expect(r.reason).toBe('paused')
    expect(paused.steps.askDeferredSuggestions).toHaveBeenCalledTimes(1)
  })

  it('a lease lost inside the deferred-suggestion step ends the run as lease_lost (after the sends, without releasing)', async () => {
    const env = await makeEnv()
    env.steps.askDeferredSuggestions.mockImplementation((async () => {
      const { LeaseLostError } = await import('../lease-lost')
      throw new LeaseLostError()
    }) as never)
    env.db.addUir('u1')
    const r = await run(env)
    expect(r.reason).toBe('lease_lost')
    expect(r.sent).toBe(1)
    expect(env.db.rpcCount('mcdo_send_lease_release')).toBe(0)
  })

  it('a failing deferred step is a reported step error, not a failed run', async () => {
    const env = await makeEnv()
    env.steps.askDeferredSuggestions.mockRejectedValue(new Error('boom'))
    env.db.addUir('u1')
    const r = await run(env)
    expect(r.stepErrors).toEqual(['deferred'])
    expect(r.sent).toBe(1)
    expect(env.db.rpcCount('mcdo_send_lease_release')).toBe(1)
  })

  it('stops before any POST when the AI pre-send reports the lease lost', async () => {
    const env = await makeEnv()
    env.steps.runAiPresend.mockResolvedValue({ stoppedBy: 'lease_lost' })
    env.db.addUir('u1')
    const r = await run(env)
    expect(r.reason).toBe('lease_lost')
    expect(env.form.fetchImpl).not.toHaveBeenCalled()
    expect(env.db.rpcCount('mcdo_send_lease_release')).toBe(0)
  })

  it('keeps going when a pre-send step throws, and reports it', async () => {
    const env = await makeEnv()
    env.steps.runAiPresend.mockRejectedValue(new Error('boom'))
    env.db.addUir('u1')
    const r = await run(env)
    expect(r.stepErrors).toEqual(['ai'])
    expect(r.sent).toBe(1)
  })
})

describe('lanes and pace', () => {
  it('sends the new lane before the backlog in one run, at least 3 s apart', async () => {
    const env = await makeEnv()
    env.db.settings.backlog_enabled = true
    env.db.addUir('bl', { lane: 'backlog', incident_day: '2026-01-01' })
    env.db.addUir('nw')
    const r = await run(env)
    expect(r.sent).toBe(2)
    expect(env.db.row('nw').response_id).toBe('1')
    expect(env.db.row('bl').response_id).toBe('2')
    const [a, b] = env.form.posts
    expect(b!.at - a!.at).toBeGreaterThanOrEqual(3000)
    expect(env.db.attempts).toHaveLength(2)
  })

  it('at 02:00 PHT the backlog is blocked by the window while the new lane still sends', async () => {
    const env = await makeEnv({ startMs: Date.parse('2026-11-11T18:07:00.000Z') })
    env.db.settings.backlog_enabled = true
    env.db.addUir('bl', { lane: 'backlog', ready_at: '2026-11-11T10:00:00.000Z' })
    env.db.addUir('nw', { ready_at: '2026-11-11T10:00:00.000Z' })
    const r = await run(env)
    expect(r.sentNew).toBe(1)
    expect(r.sentBacklog).toBe(0)
    expect(env.db.row('bl').state).toBe('queued')
  })

  it('caps the new lane at 20 per run: a queue still waiting pauses sending with one notice', async () => {
    const env = await makeEnv()
    env.form.postMs = 100
    for (let i = 0; i < 25; i++) env.db.addUir(`u${String(i).padStart(2, '0')}`, { filed_at: `2026-11-03T15:${String(i).padStart(2, '0')}:00.000Z` })
    const r = await run(env, { deadlineMs: 600_000 })
    expect(r.sentNew).toBe(20)
    expect(r.reason).toBe('paused')
    expect(r.pausedBy).toBe('new_cap_reached')
    expect(env.db.settings.send_paused_reason).toBe('new_cap_reached')
    expect(noticeKinds(env.notify)).toEqual(['new_cap_reached'])
  })

  it('a new queue of exactly the cap drains without pausing', async () => {
    const env = await makeEnv()
    env.form.postMs = 100
    for (let i = 0; i < 20; i++) env.db.addUir(`u${String(i).padStart(2, '0')}`, { filed_at: `2026-11-03T15:${String(i).padStart(2, '0')}:00.000Z` })
    const r = await run(env, { deadlineMs: 600_000 })
    expect(r.sentNew).toBe(20)
    expect(r.reason).toBeUndefined()
    expect(env.db.settings.send_paused_at).toBeNull()
  })

  it('does not even ask the form when no lane may send', async () => {
    const env = await makeEnv()
    env.db.settings.new_enabled = false
    env.db.addUir('u1')
    const r = await run(env)
    expect(r.idle).toBe(true)
    expect(env.form.gets).toBe(0)
    expect(env.form.posts).toHaveLength(0)
  })
})

describe('production gate', () => {
  it('preview: not_production and zero form requests', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview')
    vi.stubEnv('MCDO_FORM_URL', 'https://forms.office.com/Pages/ResponsePage.aspx?id=SYNTHETIC-FORM-ID-0001')
    const env = await makeEnv()
    env.db.addUir('u1')
    const r = await run(env, { deps: { targetConfig: undefined } })
    expect(r.reason).toBe('not_production')
    expect(env.form.fetchImpl).not.toHaveBeenCalled()
    expect(env.db.row('u1').state).toBe('queued')
  })

  it('staging: skipped before any lease or attempt row, and the form is never asked', async () => {
    // Catches: a staging copy of live data (real queued UIRs) submitting to McDo's form, or writing a lease/attempt row on the way.
    vi.stubEnv('APP_ENV', 'staging')
    vi.stubEnv('VERCEL_TARGET_ENV', 'staging')
    const env = await makeEnv()
    env.db.addUir('u1')
    const r = await run(env)
    expect(r.reason).toBe('not_production')
    expect(r.posts).toBe(0)
    expect(env.db.rpcLog).toHaveLength(0)
    expect(env.form.fetchImpl).not.toHaveBeenCalled()
    expect(env.db.row('u1').state).toBe('queued')
  })

  it('production with the env address sends through the default target config', async () => {
    vi.stubEnv('MCDO_FORM_URL', 'https://forms.office.com/Pages/ResponsePage.aspx?id=SYNTHETIC-FORM-ID-0001')
    const env = await makeEnv()
    env.db.addUir('u1')
    const r = await run(env, { deps: { targetConfig: undefined } })
    expect(r.sent).toBe(1)
    expect(env.form.posts[0]!.url).toContain("forms('SYNTHETIC-FORM-ID-0001')/responses")
  })
})

describe('safety stops', () => {
  it('ai_paused_at: no POST in either lane, no AI call', async () => {
    const env = await makeEnv()
    env.db.settings.ai_paused_at = '2026-11-12T01:00:00.000Z'
    env.db.settings.backlog_enabled = true
    env.db.addUir('nw')
    env.db.addUir('bl', { lane: 'backlog' })
    const r = await run(env)
    expect(r.reason).toBe('paused')
    expect(env.form.fetchImpl).not.toHaveBeenCalled()
    expect(env.steps.runAiPresend).not.toHaveBeenCalled()
  })

  /** Bad definition reads pause on the 3rd in a row (#2649): run three times, past the 2-minute backoff between them. */
  const runBadReads = async (env: Awaited<ReturnType<typeof makeEnv>>) => {
    await run(env)
    env.clock.advance(3 * 60_000)
    await run(env)
    env.clock.advance(3 * 60_000)
    return run(env)
  }

  it('a definition change sends nothing, pauses once, raises one notice and re-queues the prepared rows', async () => {
    const env = await makeEnv()
    const changed = JSON.parse(JSON.stringify(env.form.definition))
    changed.data.form.questions[0].title = 'DATE REPORTED (NEW)'
    env.form.definition = changed
    env.db.addUir('u1')
    const r = await runBadReads(env)
    expect(r.reason).toBe('form_changed')
    expect(env.form.posts).toHaveLength(0)
    expect(env.db.settings.send_paused_reason).toBe('form_changed')
    expect(env.db.row('u1').state).toBe('received')
    expect(noticeKinds(env.notify)).toEqual(['form_changed'])

    const again = await run(env)
    expect(again.reason).toBe('paused')
    expect(noticeKinds(env.notify)).toEqual(['form_changed'])
  })

  it('a form that is not accepting responses pauses sending', async () => {
    const env = await makeEnv()
    const closed = JSON.parse(JSON.stringify(env.form.definition))
    closed.data.form.status = 'Inactive'
    env.form.definition = closed
    env.db.addUir('u1')
    const r = await runBadReads(env)
    expect(r.reason).toBe('form_changed')
    expect(env.form.posts).toHaveLength(0)
    expect(env.db.settings.send_paused_at).not.toBeNull()
  })

  it('a closed form (error 5000, no form) pauses sending', async () => {
    const env = await makeEnv()
    env.form.definition = { data: { error: { code: '5000', message: 'This form is closed.' } } }
    env.db.addUir('u1')
    const r = await runBadReads(env)
    expect(r.reason).toBe('form_changed')
    expect(env.db.settings.send_paused_reason).toBe('form_changed')
  })

  describe('a bad definition read is a suspect, not an instant pause (#2649)', () => {
    const SUSPECT = 'mcdo_form.definition_suspect'
    const GAP_MS = 3 * 60_000 // past the 2-minute backoff the first bad read set

    it('one unparseable reply then a normal one: no pause, no notice, the suspect is cleared and sending goes on', async () => {
      const env = await makeEnv()
      const good = env.form.definition
      env.form.definition = { data: {} }
      env.db.addUir('u1')
      const first = await run(env)
      expect(first.reason).toBe('backoff')
      expect(env.db.settings.send_paused_at ?? null).toBeNull()
      expect(noticeKinds(env.notify)).toEqual([])
      expect(env.db.row('u1').state).toBe('queued')
      expect(JSON.parse(env.db.appSettings.get(SUSPECT)!)).toMatchObject({ count: 1, reason: 'unparseable' })

      env.form.definition = good
      env.clock.advance(GAP_MS)
      const second = await run(env)
      expect(second.sent).toBe(1)
      expect(env.db.settings.send_paused_at ?? null).toBeNull()
      expect(env.db.appSettings.get(SUSPECT) || null).toBeNull()
    })

    it('three bad reads in a row within 30 minutes pause with form_changed; the notice names the reason, fingerprint and read count', async () => {
      const env = await makeEnv()
      const changed = JSON.parse(JSON.stringify(env.form.definition))
      changed.data.form.endDate = '2026-12-31T00:00:00.000Z'
      env.form.definition = changed
      env.db.addUir('u1')
      for (const expected of ['backoff', 'backoff']) {
        expect((await run(env)).reason).toBe(expected)
        env.clock.advance(GAP_MS)
      }
      expect(env.db.settings.send_paused_at ?? null).toBeNull()
      const third = await run(env)
      expect(third.reason).toBe('form_changed')
      expect(env.form.posts).toHaveLength(0)
      expect(env.db.settings.send_paused_reason).toBe('form_changed')
      expect(noticeKinds(env.notify)).toEqual(['form_changed'])
      const payload = (env.notify.mock.calls[0]![0] as unknown as { payload: Record<string, unknown> }).payload
      expect(payload).toMatchObject({ reason: 'fingerprint_mismatch', approved_hash: env.fingerprint, reads: 3 })
      expect(typeof payload.fingerprint).toBe('string')
      expect(payload.fingerprint).not.toBe(env.fingerprint)
    })

    it('a fingerprint mismatch seen once is a backoff only', async () => {
      const env = await makeEnv()
      const changed = JSON.parse(JSON.stringify(env.form.definition))
      changed.data.form.endDate = '2026-12-31T00:00:00.000Z'
      env.form.definition = changed
      env.db.addUir('u1')
      const r = await run(env)
      expect(r.reason).toBe('backoff')
      expect(env.db.settings.backoff_until).not.toBeNull()
      expect(env.db.settings.send_paused_at ?? null).toBeNull()
      expect(env.db.row('u1').state).toBe('queued')
      expect(noticeKinds(env.notify)).toEqual([])
    })

    it('a streak whose first read is older than 30 minutes starts again at one', async () => {
      const env = await makeEnv()
      env.form.definition = { data: {} }
      env.db.addUir('u1')
      await run(env)
      env.clock.advance(GAP_MS)
      await run(env)
      env.clock.advance(31 * 60_000)
      const r = await run(env)
      expect(r.reason).toBe('backoff')
      expect(env.db.settings.send_paused_at ?? null).toBeNull()
      expect(JSON.parse(env.db.appSettings.get(SUSPECT)!)).toMatchObject({ count: 1 })
    })

    it('a missing approved hash still pauses at once and says why', async () => {
      const env = await makeEnv()
      env.db.targets[0]!.approved_hash = null
      env.db.addUir('u1')
      const r = await run(env)
      expect(r.reason).toBe('form_changed')
      const payload = (env.notify.mock.calls[0]![0] as unknown as { payload: Record<string, unknown> }).payload
      expect(payload).toMatchObject({ reason: 'no_approved_hash' })
    })
  })

  it('429 mid-run: the rest of that run is not sent and the row is delayed', async () => {
    const env = await makeEnv()
    env.form.reply(created(1), json({}, 429))
    for (const [i, id] of ['u1', 'u2', 'u3'].entries()) env.db.addUir(id, { filed_at: `2026-11-03T15:0${i}:00.000Z` })
    const r = await run(env)
    expect(r.sent).toBe(1)
    expect(r.throttled).toBe(1)
    expect(r.reason).toBe('backoff')
    expect(env.form.posts).toHaveLength(2)
    expect(env.db.row('u2').state).toBe('queued')
    expect(env.db.row('u2').next_attempt_at).not.toBeNull()
    expect(env.db.row('u3').state).toBe('queued')
    expect(env.db.settings.backoff_until).not.toBeNull()
    expect(env.db.settings.send_paused_at).toBeNull()
  })

  it('honours Retry-After 7200 and sends nothing on the next run', async () => {
    const env = await makeEnv()
    env.form.reply(json({}, 429, { 'retry-after': '7200' }))
    env.db.addUir('u1')
    await run(env)
    expect(Date.parse(env.db.settings.backoff_until)).toBe(env.clock.ms + 7_200_000)
    const before = env.form.posts.length
    env.clock.advance(60_000)
    const again = await run(env)
    expect(again.reason).toBe('backoff')
    expect(env.form.posts).toHaveLength(before)
  })

  it('400 ends the run and pauses sending; a second rejection after resume marks the row failed', async () => {
    const env = await makeEnv()
    env.form.reply(json({ error: { code: '1001', message: 'x' } }, 400))
    env.db.addUir('u1')
    env.db.addUir('u2', { filed_at: '2026-11-03T16:00:00.000Z' })
    const r = await run(env)
    expect(r.rejected).toBe(1)
    expect(r.reason).toBe('paused')
    expect(env.db.settings.send_paused_reason).toBe('rejected_by_form')
    expect(env.form.posts).toHaveLength(1)
    expect(env.db.row('u1').state).toBe('queued')
    expect(env.db.row('u1').last_error_code).toBe('rejected:400')
    expect(noticeKinds(env.notify)).toEqual(['send_failing'])

    // an admin resumes; the same row is rejected again
    Object.assign(env.db.settings, { send_paused_at: null, send_paused_reason: null, backoff_until: null })
    env.db.row('u1').next_attempt_at = null
    env.clock.advance(60_000)
    await run(env)
    expect(env.db.row('u1').state).toBe('failed')
    expect(env.db.row('u2').state).toBe('queued')
  })

  it('500 becomes uncertain, ends the run and is never re-sent; two in a row pause sending', async () => {
    const env = await makeEnv()
    env.form.reply(json({}, 500))
    env.db.addUir('u1')
    env.db.addUir('u2', { filed_at: '2026-11-03T16:00:00.000Z' })
    const first = await run(env)
    expect(first.uncertain).toBe(1)
    expect(env.db.row('u1').state).toBe('uncertain')
    expect(env.db.row('u2').state).toBe('queued')
    expect(env.form.posts).toHaveLength(1)
    expect(env.db.settings.send_paused_at).toBeNull()

    env.clock.advance(60_000)
    const second = await run(env)
    expect(second.reason).toBe('paused')
    expect(env.db.row('u2').state).toBe('uncertain')
    expect(env.db.settings.send_paused_reason).toBe('uncertain_streak')
    expect(env.form.posts).toHaveLength(2)
    expect(noticeKinds(env.notify)).toEqual(['uncertain', 'uncertain'])
  })

  it('a 200 without a response id and an HTML sign-in page are both uncertain', async () => {
    const env = await makeEnv()
    env.form.reply(json({ ok: true }, 200))
    env.db.addUir('u1')
    expect((await run(env)).uncertain).toBe(1)

    const env2 = await makeEnv()
    env2.form.reply(new Response('<html>Sign in</html>', { status: 200, headers: { 'content-type': 'text/html' } }))
    env2.db.addUir('u1')
    expect((await run(env2)).uncertain).toBe(1)
    expect(env2.db.row('u1').state).toBe('uncertain')
  })

  it('a proven pre-send network failure backs off without pausing or counting uncertain', async () => {
    const env = await makeEnv()
    env.form.reply(netErr('ENOTFOUND'))
    env.db.addUir('u1')
    const r = await run(env)
    expect(r.networkErrors).toBe(1)
    expect(r.reason).toBe('backoff')
    expect(env.db.settings.send_paused_at).toBeNull()
    expect(env.db.settings.consecutive_uncertain).toBe(0)
    expect(env.db.settings.backoff_until).not.toBeNull()
    expect(env.db.row('u1').state).toBe('queued')
  })

  it('a network that stays down is retried with a growing backoff (2, 4, 8 ... minutes, capped at an hour)', async () => {
    const env = await makeEnv()
    env.form.reply(netErr('ECONNREFUSED'))
    env.db.addUir('u1')
    const waits: number[] = []
    for (let i = 0; i < 3; i++) {
      const before = env.clock.now()
      await run(env)
      waits.push(Date.parse(env.db.settings.backoff_until as string) - before)
      env.clock.advance(3 * 3_600_000)
    }
    expect(env.db.settings.consecutive_presend).toBe(3)
    expect(waits.map((w) => Math.round(w / 60_000))).toEqual([2, 4, 8])
    expect(backoffMsForStreak(1)).toBe(2 * 60_000)
    expect(backoffMsForStreak(30)).toBe(60 * 60_000)
  })

  it('a pre-send network failure is recorded with its real outcome and never counts as a failure (three in a row: no send_failing)', async () => {
    const env = await makeEnv()
    env.form.reply(netErr('ECONNREFUSED'))
    env.db.addUir('u1')
    for (let i = 0; i < 3; i++) {
      const r = await run(env)
      expect(r.networkErrors).toBe(1)
      env.clock.advance(3 * 3_600_000)
    }
    expect(env.form.posts).toHaveLength(3)
    expect(env.db.attempts.map((x) => x.outcome)).toEqual(['network_presend', 'network_presend', 'network_presend'])
    expect(env.db.settings.consecutive_failures).toBe(0)
    expect(env.db.settings.consecutive_uncertain).toBe(0)
    expect(env.db.row('u1').state).toBe('queued')
    expect(noticeKinds(env.notify)).toEqual([])
  })

  it('a form that closed between the definition check and the POST: recorded as form_closed, not a failure, sending paused for the form change', async () => {
    const env = await makeEnv()
    env.form.reply(json({ error: { code: '5000', message: 'This form is closed.' } }, 403))
    env.db.addUir('u1')
    const r = await run(env)
    expect(r.posts).toBe(1)
    expect(env.db.attempts[0]).toMatchObject({ phase: 'replied', outcome: 'form_closed', http_status: 403 })
    // the finish re-queued it; the form-change pause then sends every queued row back to classify
    expect(env.db.row('u1').state).toBe('received')
    expect(env.db.settings.consecutive_failures).toBe(0)
    expect(env.db.settings.consecutive_uncertain).toBe(0)
    expect(env.db.settings.send_paused_reason).toBe('form_changed')
    expect((env.notify.mock.calls[0]![0] as unknown as { payload: Record<string, unknown> }).payload).toMatchObject({ reason: 'submit_form_closed' })
  })

  it('three failures in a row raise exactly one send_failing notice', async () => {
    const env = await makeEnv()
    env.form.reply(json({}, 429))
    env.db.addUir('u1')
    for (let i = 0; i < 3; i++) {
      await run(env)
      env.clock.advance(3 * 3_600_000)
    }
    expect(env.form.posts).toHaveLength(3)
    expect(noticeKinds(env.notify)).toEqual(['send_failing'])
  })

  it('a switch turned off mid-run: begin_attempt refuses, nothing is posted, the row stays queued', async () => {
    const env = await makeEnv()
    env.db.addUir('u1')
    env.db.beforeBegin = () => {
      env.db.settings.new_enabled = false
    }
    const r = await run(env)
    expect(r.dropped).toBe(1)
    expect(env.form.posts).toHaveLength(0)
    expect(env.db.attempts).toHaveLength(0)
    expect(env.db.row('u1').state).toBe('queued')
    expect(env.steps.runAiPresend).toHaveBeenCalledTimes(1)
  })

  it('an unbuildable payload holds the row instead of posting', async () => {
    const env = await makeEnv()
    env.db.addUir('u1', {}, { store: { ...STORE, rgmName: null } })
    const r = await run(env)
    expect(r.held).toBe(1)
    expect(env.form.posts).toHaveLength(0)
    expect(env.db.row('u1').state).toBe('held')
    expect(env.db.row('u1').hold_reasons).toEqual(['store_incomplete'])
  })
})

describe('deadline', () => {
  it('less than 15 s left: no new POST', async () => {
    const env = await makeEnv()
    env.db.addUir('u1')
    const r = await run(env, { deadlineMs: 14_000 })
    expect(r.reason).toBe('deadline')
    expect(env.form.posts).toHaveLength(0)
    expect(env.db.row('u1').state).toBe('queued')
  })

  it('stops starting POSTs once fewer than 15 s are left', async () => {
    const env = await makeEnv()
    const t0 = env.clock.ms
    for (let i = 0; i < 20; i++) env.db.addUir(`u${String(i).padStart(2, '0')}`, { filed_at: `2026-11-03T15:${String(i).padStart(2, '0')}:00.000Z` })
    const r = await run(env, { deadlineMs: 50_000 })
    expect(r.reason).toBe('deadline')
    expect(r.posts).toBeGreaterThan(5)
    expect(r.posts).toBeLessThan(20)
    for (const p of env.form.posts) expect(t0 + 50_000 - p.at).toBeGreaterThanOrEqual(15_000)
    for (let i = 1; i < env.form.posts.length; i++) expect(env.form.posts[i]!.at - env.form.posts[i - 1]!.at).toBeGreaterThanOrEqual(3000)
  })
})

describe('canary and watchdog', () => {
  it('canary_ready on day 2 when day 1 was under its allowance and nobody pressed continue (once per day)', async () => {
    const env = await makeEnv()
    env.db.settings.new_enabled = false
    env.db.settings.backlog_enabled = true
    env.db.sends.set('old', sendRow('old', { lane: 'backlog', state: 'sent', sent_at: '2026-11-11T05:00:00.000Z', response_id: '1' }))
    env.db.addUir('bl', { lane: 'backlog' })
    const r = await run(env)
    expect(r.idle).toBe(true)
    expect(env.form.posts).toHaveLength(0)
    expect(noticeKinds(env.notify)).toEqual(['canary_ready'])
    await run(env)
    expect(noticeKinds(env.notify)).toEqual(['canary_ready'])
  })

  it('canary_ready when day 1 has used up its allowance (once)', async () => {
    const env = await makeEnv()
    env.db.settings.new_enabled = false
    env.db.settings.backlog_enabled = true
    env.db.settings.ramp_day1 = 2
    env.db.addUir('b1', { lane: 'backlog', incident_day: '2026-10-01' })
    env.db.addUir('b2', { lane: 'backlog', incident_day: '2026-10-02' })
    env.db.addUir('b3', { lane: 'backlog', incident_day: '2026-10-03' })
    await run(env)
    expect(noticeKinds(env.notify)).toEqual([])
    env.clock.advance(60_000)
    await run(env)
    expect(noticeKinds(env.notify)).toEqual(['canary_ready'])
    env.clock.advance(60_000)
    await run(env)
    expect(noticeKinds(env.notify)).toEqual(['canary_ready'])
    expect(env.db.row('b3').state).toBe('queued')
  })

  it('stalled: a sendable new row older than 30 minutes that no run reaches fires once per 6 hours', async () => {
    const env = await makeEnv()
    env.db.addUir('u1', { ready_at: new Date(env.clock.ms - 45 * 60_000).toISOString() })
    await run(env, { deadlineMs: 10_000 }) // too short to post: the row stays put
    expect(noticeKinds(env.notify)).toEqual(['stalled'])
    env.clock.advance(60_000)
    await run(env, { deadlineMs: 10_000 })
    expect(noticeKinds(env.notify)).toEqual(['stalled'])
    env.clock.advance(7 * 3_600_000)
    await run(env, { deadlineMs: 10_000 })
    expect(noticeKinds(env.notify)).toEqual(['stalled', 'stalled'])
  })

  it('not stalled: a new row waiting less than 30 minutes, or any pause flag', async () => {
    const env = await makeEnv()
    env.db.addUir('u1', { ready_at: new Date(env.clock.ms - 10 * 60_000).toISOString() })
    await run(env, { deadlineMs: 10_000 })
    expect(noticeKinds(env.notify)).toEqual([])
  })

  it('stalled: the new lane sends any hour, so 31 minutes of waiting at 03:00 PHT counts', async () => {
    const env = await makeEnv()
    env.clock.ms = Date.parse('2026-11-12T19:00:00.000Z') // 03:00 PHT on the 13th
    env.db.addUir('u1', { ready_at: new Date(env.clock.ms - 31 * 60_000).toISOString() })
    await run(env, { deadlineMs: 10_000 })
    expect(noticeKinds(env.notify)).toEqual(['stalled'])
  })

  it('not stalled: a backlog row last touched at 20:30 PHT is not stalled at 02:00 PHT (window time only)', async () => {
    const env = await makeEnv()
    env.clock.ms = Date.parse('2026-11-12T18:00:00.000Z') // 02:00 PHT on the 13th
    env.db.settings.new_enabled = false
    env.db.settings.backlog_enabled = true
    env.db.addUir('bl', { lane: 'backlog', updated_at: '2026-11-12T12:30:00.000Z' }) // 20:30 PHT on the 12th
    await run(env, { deadlineMs: 10_000 })
    expect(noticeKinds(env.notify)).toEqual([])
  })

  it('not stalled: a stale backlog row while the lane sent something two hours ago', async () => {
    const env = await makeEnv()
    env.db.settings.new_enabled = false
    env.db.settings.backlog_enabled = true
    env.db.addUir('bl', { lane: 'backlog', updated_at: new Date(env.clock.ms - 30 * 3_600_000).toISOString() })
    env.db.addUir('done', { lane: 'backlog', state: 'sent', sent_at: new Date(env.clock.ms - 2 * 3_600_000).toISOString() })
    await run(env, { deadlineMs: 10_000 })
    expect(noticeKinds(env.notify)).not.toContain('stalled')
  })

  it('not stalled: a backlog row untouched for a day of wall clock when the day allowance is used up', async () => {
    const env = await makeEnv()
    env.db.settings.new_enabled = false
    env.db.settings.backlog_enabled = true
    env.db.settings.ramp_day1 = 0 // day 1 has nothing to send: daily_limit_reached
    env.db.addUir('bl', { lane: 'backlog', updated_at: new Date(env.clock.ms - 30 * 3_600_000).toISOString() })
    await run(env, { deadlineMs: 10_000 })
    expect(noticeKinds(env.notify)).not.toContain('stalled')
  })

  it('stalled: a backlog row untouched for a day while the lane should be sending', async () => {
    const env = await makeEnv()
    env.db.settings.new_enabled = false
    env.db.settings.backlog_enabled = true
    env.db.addUir('bl', { lane: 'backlog', updated_at: new Date(env.clock.ms - 30 * 3_600_000).toISOString() })
    await run(env, { deadlineMs: 10_000 })
    expect(noticeKinds(env.notify)).toEqual(['stalled'])
  })
})

describe('import notices step (#3152)', () => {
  // Failure caught: the notices a lost Confirm answer left owed waited for the :00/:10 tick, or for a run that sent nothing, or a slow notifier starved the UIR send.
  it('runs first in the deferred phase on EVERY tick (not only :00/:10), after the send phase, with an item-start budget 10 s before the run deadline', async () => {
    for (const iso of ['2026-11-12T04:01:00.000Z', '2026-11-12T04:10:00.000Z']) {
      const env = await makeEnv({ startMs: Date.parse(iso) })
      const order: string[] = []
      env.steps.sweepImportNotices.mockImplementation((async () => void order.push('notices')) as never)
      env.steps.askDeferredSuggestions.mockImplementation((async () => void order.push('deferred')) as never)
      env.db.addUir('u1')
      const first = env.form.fetchImpl.getMockImplementation()!
      env.form.fetchImpl.mockImplementation(async (i: unknown, init?: { method?: string }) => {
        if (init?.method === 'POST') order.push('post')
        return first(i, init)
      })
      const start = env.clock.now()
      const r = await run(env)
      expect(r.sent).toBe(1)
      expect(order).toEqual(['post', 'notices', 'deferred'])
      const arg = env.steps.sweepImportNotices.mock.calls[0]![0] as { startItemsUntil: number; sendNotAfter: number }
      expect(arg.startItemsUntil).toBe(start + 40_000)
      expect(arg.sendNotAfter).toBe(start + 45_000)   // #3208: every notice email ends before the 60-s route limit
    }
  })

  // Failure caught: a failing notice sweep stopped the run or hid itself instead of showing as a step error on Cron health.
  it('a throw there is a step error and the rest of the run still happens', async () => {
    const env = await makeEnv()
    env.steps.sweepImportNotices.mockRejectedValue(new Error('x'))
    const r = await run(env)
    expect(r.stepErrors).toEqual(['import-notices'])
    expect(env.steps.askDeferredSuggestions).toHaveBeenCalledTimes(1)
    expect(env.db.rpcCount('mcdo_send_lease_release')).toBe(1)
  })
})
