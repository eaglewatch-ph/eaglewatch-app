import { describe, it, expect, vi, beforeEach } from 'vitest'

const upsert = vi.fn(async () => ({ error: null }))
const fakeSb = { from: vi.fn(() => ({ upsert })) }
const hasAdminClient = vi.fn(() => true)
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => hasAdminClient(),
  createAdminClient: () => fakeSb,
}))
const authResult: { value: Response | null } = { value: null }
vi.mock('@/lib/cron/auth', () => ({ assertCronAuth: () => authResult.value }))
vi.mock('./outcome', () => ({ recordCronOutcome: vi.fn(async () => {}) }))

import { withCronHealth } from './with-cron-health'
import { recordCronOutcome } from './outcome'
import { defineHeartbeatCron } from './registry'

const cron = defineHeartbeatCron({ key: 'test-job', label: 'Test job', schedule: '* * * * *' })
const req = new Request('http://localhost/api/cron/test-job')

beforeEach(() => {
  vi.clearAllMocks()
  hasAdminClient.mockReturnValue(true)
  authResult.value = null
})

describe('withCronHealth', () => {
  it('stamps the heartbeat, records ok, and wraps the payload', async () => {
    const GET = withCronHealth(cron, async () => ({ swept: 3 }))
    const res = await GET(req)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, swept: 3 })
    expect(upsert).toHaveBeenCalledWith(
      { key: 'cron.health.test-job.last_cron_at', value: expect.any(String) },
      { onConflict: 'key' },
    )
    expect(recordCronOutcome).toHaveBeenCalledWith(
      fakeSb, cron,
      { status: 'ok', error: null, durationMs: expect.any(Number), skipFold: false },
    )
  })

  it('treats a void handler as an empty success payload', async () => {
    const GET = withCronHealth(cron, async () => {})
    const res = await GET(req)
    expect(await res.json()).toEqual({ ok: true })
  })

  it('records failed + returns 500 with the message when the handler throws', async () => {
    const GET = withCronHealth(cron, async () => { throw new Error('boom') })
    const res = await GET(req)
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ ok: false, error: 'boom' })
    expect(recordCronOutcome).toHaveBeenCalledWith(
      fakeSb, cron,
      { status: 'failed', error: 'boom', durationMs: expect.any(Number) },
    )
  })

  it('short-circuits on auth denial without stamping or recording', async () => {
    authResult.value = new Response('Unauthorized', { status: 401 })
    const GET = withCronHealth(cron, async () => ({}))
    const res = await GET(req)
    expect(res.status).toBe(401)
    expect(upsert).not.toHaveBeenCalled()
    expect(recordCronOutcome).not.toHaveBeenCalled()
  })

  it('returns 503 without stamping when the admin client is unconfigured', async () => {
    hasAdminClient.mockReturnValue(false)
    const GET = withCronHealth(cron, async () => ({}))
    const res = await GET(req)
    expect(res.status).toBe(503)
    expect(upsert).not.toHaveBeenCalled()
  })

  it('still runs the handler and records ok when the heartbeat upsert rejects', async () => {
    // Pins the "transient stamp failure must not abort the run" guarantee.
    upsert.mockRejectedValueOnce(new Error('db down'))
    const GET = withCronHealth(cron, async () => ({ swept: 1 }))
    const res = await GET(req)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, swept: 1 })
    expect(recordCronOutcome).toHaveBeenCalledWith(
      fakeSb, cron,
      { status: 'ok', error: null, durationMs: expect.any(Number), skipFold: false },
    )
  })

  it('records a degraded outcome with the detail when the payload opts in', async () => {
    const handler = vi.fn(async () => ({ sent: 3, failed: 2, degraded: true, degraded_detail: '2 of 5 sends failed' }))
    const res = await withCronHealth(cron, handler)(req)
    expect(await res.json()).toMatchObject({ ok: true, degraded: true })
    expect(recordCronOutcome).toHaveBeenCalledWith(
      fakeSb, cron,
      expect.objectContaining({ status: 'degraded', error: '2 of 5 sends failed' }),
    )
  })

  it('a plain payload records ok with a numeric duration and no skipFold', async () => {
    const handler = vi.fn(async () => ({ n: 1 }))
    await withCronHealth(cron, handler)(req)
    const call = vi.mocked(recordCronOutcome).mock.calls.at(-1)![2]
    expect(call.status).toBe('ok')
    expect(typeof call.durationMs).toBe('number')
    expect(call.skipFold).toBeFalsy()
  })

  it('a skipped payload records ok but flags skipFold so the baseline is untouched', async () => {
    const handler = vi.fn(async () => ({ skipped: true, reason: 'disabled' }))
    const res = await withCronHealth(cron, handler)(req)
    expect(await res.json()).toMatchObject({ ok: true, skipped: true })
    expect(recordCronOutcome).toHaveBeenCalledWith(
      fakeSb, cron,
      expect.objectContaining({ status: 'ok', skipFold: true }),
    )
  })

  it('a thrown handler still records a duration on the failed outcome', async () => {
    const handler = vi.fn(async () => { throw new Error('boom') })
    await withCronHealth(cron, handler)(req)
    const call = vi.mocked(recordCronOutcome).mock.calls.at(-1)![2]
    expect(call.status).toBe('failed')
    expect(typeof call.durationMs).toBe('number')
  })
})
