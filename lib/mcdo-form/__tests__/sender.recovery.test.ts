import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

import { backoffMsForStreak, FAILING_AT, runSender, UNCERTAIN_PAUSE_AT } from '../sender'
import { created, json, makeEnv, noticeKinds } from './sender-fakes'

beforeEach(() => {
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const run = (env: Awaited<ReturnType<typeof makeEnv>>) => runSender({ nowIso: env.clock.iso(), deps: env.deps() })
const minutesAgo = (env: Awaited<ReturnType<typeof makeEnv>>, m: number) => new Date(env.clock.ms - m * 60_000).toISOString()

describe('crash recovery', () => {
  it('crash after the claim, before the attempt: the stale claim goes back to queued', async () => {
    const env = await makeEnv()
    env.db.settings.new_enabled = false // look at the state recovery leaves, before any send
    env.db.addUir('u1', { state: 'sending', claim_id: 'dead-claim', claimed_at: minutesAgo(env, 10) })
    const r = await run(env)
    expect(r.recovered).toBe(1)
    expect(env.db.row('u1').state).toBe('queued')
    expect(env.db.row('u1').claim_id).toBeNull()
    expect(env.form.posts).toHaveLength(0)
  })

  it('crash after the claim: the same run then sends the recovered row exactly once', async () => {
    const env = await makeEnv()
    env.db.addUir('u1', { state: 'sending', claim_id: 'dead-claim', claimed_at: minutesAgo(env, 10) })
    const r = await run(env)
    expect(r.sent).toBe(1)
    expect(env.form.posts).toHaveLength(1)
    expect(env.db.attempts).toHaveLength(1)
  })

  it('a young claim is left alone (the other run may still be working)', async () => {
    const env = await makeEnv()
    env.db.addUir('u1', { state: 'sending', claim_id: 'live-claim', claimed_at: minutesAgo(env, 1) })
    const r = await run(env)
    expect(r.recovered).toBe(0)
    expect(env.db.row('u1').state).toBe('sending')
    expect(env.form.posts).toHaveLength(0)
  })

  it('crash after the attempt, before the reply: the row becomes uncertain and is never re-sent', async () => {
    const env = await makeEnv()
    env.db.addUir('u1', { state: 'sending', claim_id: 'dead-claim', claimed_at: minutesAgo(env, 10) })
    env.db.attempts.push({ id: 'att-1', uir_id: 'u1', target: 'mcdo', phase: 'dispatching', outcome: null, started_at: minutesAgo(env, 10) })
    const first = await run(env)
    expect(first.recovered).toBe(1)
    expect(env.db.row('u1').state).toBe('uncertain')
    expect(env.db.attempts[0]!.phase).toBe('abandoned')
    expect(env.form.posts).toHaveLength(0)
    env.clock.advance(120_000)
    await run(env)
    await run(env)
    expect(env.form.posts).toHaveLength(0)
    expect(env.db.attempts).toHaveLength(1)
  })

  it('an attempt younger than two leases is not abandoned: the row stays locked', async () => {
    const env = await makeEnv()
    env.db.addUir('u1', { state: 'sending', claim_id: 'c', claimed_at: minutesAgo(env, 1) })
    env.db.attempts.push({ id: 'att-1', uir_id: 'u1', target: 'mcdo', phase: 'dispatching', outcome: null, started_at: minutesAgo(env, 1) })
    const r = await run(env)
    expect(r.recovered).toBe(0)
    expect(env.db.row('u1').state).toBe('sending')
    expect(env.form.posts).toHaveLength(0)
  })

  it('a test-target attempt is abandoned without touching the row', async () => {
    const env = await makeEnv()
    env.db.addUir('u1')
    env.db.attempts.push({ id: 'att-t', uir_id: 'u1', target: 'test', phase: 'dispatching', outcome: null, started_at: minutesAgo(env, 10) })
    await run(env)
    expect(env.db.attempts.find((a) => a.id === 'att-t')!.phase).toBe('abandoned')
    expect(env.db.row('u1').state).toBe('sent')
  })

  it('the finish write AND the stash fail after a 200: the run stops, the next run makes the row uncertain and posts it again never', async () => {
    const env = await makeEnv()
    env.form.reply(created(41))
    env.db.addUir('u1')
    env.db.addUir('u2', { filed_at: '2026-11-03T16:00:00.000Z' })
    env.db.failRpc.set('mcdo_send_finish_attempt', 3)
    env.db.failRpc.set('mcdo_send_stash_response', 3) // the stash fails too: nothing records the reply
    const first = await run(env)
    expect(first.finishFailed).toBe(1)
    expect(first.stashed).toBe(0)
    expect(first.posts).toBe(1)
    expect(env.db.row('u1').state).toBe('sending')
    expect(env.db.attempts[0]!.phase).toBe('dispatching')
    expect(env.db.row('u2').state).toBe('queued')

    env.clock.advance(5 * 60_000)
    const second = await run(env)
    expect(second.recovered).toBe(1)
    expect(env.db.row('u1').state).toBe('uncertain')
    expect(env.db.attempts[0]!.phase).toBe('abandoned')
    expect(env.db.row('u2').state).toBe('sent')
    // u1 was posted once, ever; u2 once
    expect(env.form.posts).toHaveLength(2)
  })

  it('the finish write fails once after a 200: the finish is retried and the row is sent, nothing stashed', async () => {
    const env = await makeEnv()
    env.form.reply(created(43))
    env.db.addUir('u1')
    env.db.failRpc.set('mcdo_send_finish_attempt', 1)
    const r = await run(env)
    expect(r.sent).toBe(1)
    expect(r.finishFailed).toBe(0)
    expect(env.db.rpcCount('mcdo_send_finish_attempt')).toBe(2)
    expect(env.db.rpcCount('mcdo_send_stash_response')).toBe(0)
    expect(env.db.row('u1').state).toBe('sent')
  })

  it('the finish write keeps failing after a 200: the response id is stashed and the next run marks the row sent (never re-sent)', async () => {
    const env = await makeEnv()
    env.form.reply(created(44), created(46))
    env.db.addUir('u1')
    env.db.addUir('u2', { filed_at: '2026-11-03T16:00:00.000Z' })
    env.db.failRpc.set('mcdo_send_finish_attempt', 3)
    const first = await run(env)
    expect(first.finishFailed).toBe(1)
    expect(first.stashed).toBe(1)
    expect(first.posts).toBe(1)
    expect(env.db.rpcCount('mcdo_send_finish_attempt')).toBe(3)
    expect(env.db.rpcCount('mcdo_send_stash_response')).toBe(1)
    expect(env.db.attempts[0]).toMatchObject({ phase: 'dispatching', response_id: '44', http_status: 201 })
    expect(env.db.row('u1').state).toBe('sending')
    expect(env.db.row('u2').state).toBe('queued')

    env.clock.advance(5 * 60_000)
    const second = await run(env)
    expect(second.recovered).toBe(1)
    expect(env.db.row('u1')).toMatchObject({ state: 'sent', response_id: '44' })
    expect(env.db.attempts[0]).toMatchObject({ phase: 'replied', outcome: 'sent' })
    expect(env.db.receipts.get('44')).toBe('u1')
    expect(env.db.settings.consecutive_uncertain).toBe(0)
    expect(env.db.row('u2').state).toBe('sent')
    expect(env.form.posts).toHaveLength(2) // u1 once, u2 once
  })

  it('the stash fails once and then works: still recorded', async () => {
    const env = await makeEnv()
    env.form.reply(created(45))
    env.db.addUir('u1')
    env.db.failRpc.set('mcdo_send_finish_attempt', 3)
    env.db.failRpc.set('mcdo_send_stash_response', 1)
    const r = await run(env)
    expect(r.stashed).toBe(1)
    expect(env.db.rpcCount('mcdo_send_stash_response')).toBe(2)
  })

  it('a late receipt on the abandoned attempt makes the uncertain row sent (and a ledger entry)', async () => {
    const env = await makeEnv()
    env.db.addUir('u1')
    env.db.failRpc.set('mcdo_send_finish_attempt', 3)
    env.db.failRpc.set('mcdo_send_stash_response', 3)
    await run(env)
    env.clock.advance(5 * 60_000)
    await run(env)
    expect(env.db.row('u1').state).toBe('uncertain')
    const attemptId = env.db.attempts[0]!.id as string

    const res = await env.db.rpc('mcdo_send_finish_attempt', { p_attempt: attemptId, p_outcome: 'sent', p_http_status: 201, p_response_id: '41', p_next_attempt_at: null })
    expect(res.data).toBe(true)
    expect(env.db.row('u1').state).toBe('sent')
    expect(env.db.row('u1').response_id).toBe('41')
    expect(env.db.receipts.get('41')).toBe('u1')
    // a second late reply is a no-op
    expect((await env.db.rpc('mcdo_send_finish_attempt', { p_attempt: attemptId, p_outcome: 'sent', p_http_status: 201, p_response_id: '42', p_next_attempt_at: null })).data).toBe(false)
  })

  it('an unexpected throw while submitting is treated as uncertain, never retried', async () => {
    const env = await makeEnv()
    env.db.addUir('u1')
    env.form.reply(new Error('weird'))
    const r = await run(env)
    expect(r.uncertain).toBe(1)
    expect(env.db.row('u1').state).toBe('uncertain')
    env.clock.advance(60_000)
    await run(env)
    expect(env.form.posts).toHaveLength(1)
  })

  it('a row that already has a receipt is refused by begin_attempt even if its state says queued', async () => {
    const env = await makeEnv()
    env.db.addUir('u1')
    env.db.receipts.set('99', 'u1')
    const r = await run(env)
    expect(r.posts).toBe(0)
    expect(r.dropped).toBe(1)
  })
})

describe('the reply is recorded before the settings are read', () => {
  type Env = Awaited<ReturnType<typeof makeEnv>>
  /** A client whose FIRST `times` settings SELECTs after the first POST fail (updates and later reads work). */
  function failSettingsReadAfterPost(env: Env, times = 1) {
    const base = env.db.client
    let failures = 0
    const failed = () => failures > 0
    const client = {
      rpc: base.rpc,
      from: (t: string) => {
        const api = base.from(t)
        if (t !== 'mcdo_form_settings') return api
        return {
          ...api,
          select: (...a: unknown[]) => {
            if (failures >= times || env.form.posts.length === 0) return (api as { select: (...x: unknown[]) => unknown }).select(...a)
            failures++
            return { maybeSingle: async () => ({ data: null, error: { code: 'XX000', message: 'injected' } }) }
          },
        }
      },
    }
    return { client: client as never, wasFailed: failed, failures: () => failures }
  }
  const runWith = (env: Env, client: never) => runSender({ nowIso: env.clock.iso(), deps: env.deps({ client }) })

  // sent / rejected need no settings at all after the reply, so the injected failure may never fire: the reply must be recorded either way.
  it('a 201 with a response id is persisted even when the settings read then fails', async () => {
    const env = await makeEnv()
    env.form.reply(created(51))
    env.db.addUir('u1')
    const f = failSettingsReadAfterPost(env)
    // The end-of-run settings read may surface the injected error AFTER the reply is stored; only the stored reply matters here.
    await runWith(env, f.client).catch(() => undefined)
    expect(env.db.attempts[0]).toMatchObject({ phase: 'replied', outcome: 'sent', response_id: '51' })
    expect(env.db.row('u1')).toMatchObject({ state: 'sent', response_id: '51' })
    expect(env.db.receipts.get('51')).toBe('u1')
  })

  it('a rejected reply is recorded even when the settings read then fails', async () => {
    const env = await makeEnv()
    env.form.reply(json({ error: { code: '1001', message: 'x' } }, 400))
    env.db.addUir('u1')
    const f = failSettingsReadAfterPost(env)
    const r = await runWith(env, f.client)
    expect(r.rejected).toBe(1)
    expect(env.db.attempts[0]).toMatchObject({ phase: 'replied', outcome: 'rejected', http_status: 400 })
  })

  it('a throttled reply is recorded (and backed off) even when the settings read fails', async () => {
    const env = await makeEnv()
    env.form.reply(json({}, 429))
    env.db.addUir('u1')
    const f = failSettingsReadAfterPost(env)
    const r = await runWith(env, f.client)
    expect(f.wasFailed()).toBe(true)
    expect(r.throttled).toBe(1)
    expect(env.db.attempts[0]).toMatchObject({ phase: 'replied', outcome: 'throttled', http_status: 429 })
    expect(env.db.row('u1').state).toBe('queued')
    expect(env.db.settings.backoff_until).not.toBeNull()
  })

  it('an uncertain reply is recorded even when the settings read fails (the committed streak is read again; the notice still goes out)', async () => {
    const env = await makeEnv()
    env.form.reply(new Error('weird'))
    env.db.addUir('u1')
    const f = failSettingsReadAfterPost(env)
    const r = await runWith(env, f.client)
    expect(f.wasFailed()).toBe(true)
    expect(r.uncertain).toBe(1)
    expect(env.db.attempts[0]).toMatchObject({ phase: 'replied', outcome: 'uncertain' })
    expect(env.db.row('u1').state).toBe('uncertain')
    expect(noticeKinds(env.notify)).toContain('uncertain')
  })

  it('uncertain at the threshold: the pause still happens when only the pre-finish settings read fails', async () => {
    const env = await makeEnv()
    env.form.reply(new Error('weird'))
    env.db.addUir('u1')
    env.db.settings.consecutive_uncertain = UNCERTAIN_PAUSE_AT - 1
    const f = failSettingsReadAfterPost(env)
    const r = await runWith(env, f.client)
    expect(f.wasFailed()).toBe(true)
    expect(r.uncertain).toBe(1)
    expect(env.db.attempts[0]).toMatchObject({ phase: 'replied', outcome: 'uncertain' })
    expect(env.db.settings.consecutive_uncertain).toBe(UNCERTAIN_PAUSE_AT)
    expect(env.db.settings.send_paused_at).not.toBeNull()
    expect(env.db.settings.send_paused_reason).toBe('uncertain_streak')
  })

  it('uncertain with BOTH settings reads failing: the reply is recorded and sending is paused (fail-safe), the notice says the count is unknown', async () => {
    const env = await makeEnv()
    env.form.reply(new Error('weird'))
    env.db.addUir('u1')
    const f = failSettingsReadAfterPost(env, 2)
    const r = await runWith(env, f.client)
    expect(f.failures()).toBe(2)
    expect(r.uncertain).toBe(1)
    expect(r.reason).toBe('paused')
    expect(env.db.attempts[0]).toMatchObject({ phase: 'replied', outcome: 'uncertain' })
    expect(env.db.row('u1').state).toBe('uncertain')
    expect(env.db.settings.send_paused_at).not.toBeNull()
    expect(env.db.settings.send_paused_reason).toBe('uncertain_streak')
    expect(noticeKinds(env.notify)).toContain('uncertain')
    expect(JSON.stringify(env.notify.mock.calls)).toContain('could not be read')
  })

  it('throttled at the failing threshold: the send_failing notice and the committed back-off survive a failed pre-finish read', async () => {
    const env = await makeEnv()
    env.form.reply(json({}, 429))
    env.db.addUir('u1')
    env.db.settings.consecutive_failures = FAILING_AT - 1
    const startMs = env.clock.ms
    const f = failSettingsReadAfterPost(env)
    const r = await runWith(env, f.client)
    expect(f.wasFailed()).toBe(true)
    expect(r.throttled).toBe(1)
    expect(env.db.settings.consecutive_failures).toBe(FAILING_AT)
    expect(noticeKinds(env.notify).filter((k) => k === 'send_failing')).toHaveLength(1)
    expect(Date.parse(env.db.settings.backoff_until as string)).toBeGreaterThanOrEqual(startMs + backoffMsForStreak(FAILING_AT))
  })

  it('with the settings readable, the uncertain streak still pauses sending at the threshold', async () => {
    const env = await makeEnv()
    env.form.reply(new Error('weird'))
    env.db.addUir('u1')
    env.db.settings.consecutive_uncertain = UNCERTAIN_PAUSE_AT - 1
    const r = await run(env)
    expect(r.uncertain).toBe(1)
    expect(r.reason).toBe('paused')
    expect(env.db.settings.consecutive_uncertain).toBe(UNCERTAIN_PAUSE_AT)
    expect(env.db.settings.send_paused_reason).toBe('uncertain_streak')
  })

  it('with the settings readable, one uncertain below the threshold does not pause', async () => {
    const env = await makeEnv()
    env.form.reply(new Error('weird'))
    env.db.addUir('u1')
    const r = await run(env)
    expect(r.uncertain).toBe(1)
    expect(env.db.settings.send_paused_reason ?? null).toBeNull()
  })
})
