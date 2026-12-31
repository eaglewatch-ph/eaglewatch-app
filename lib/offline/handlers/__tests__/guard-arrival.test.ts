import { describe, it, expect, vi } from 'vitest'
import { makeGuardArrivalHandler } from '@/lib/offline/handlers/guard-arrival'
import type { QueueItem } from '@/lib/offline/queue'
import { LOGIN_NOT_ACTIVE_BODY } from '@/lib/auth/account-gate'

function item(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    id: 'q1', v: 1, formId: 'guard-arrival', userId: 'u1',
    clientSubmissionId: 'cs-1', kind: 'object',
    payload: { movementId: 'm1', latitude: 14.5, longitude: 121.0, soundedOffAt: '2026-06-11T01:00:00.000Z' },
    doneUrls: [], pendingPhotos: [], status: 'pending', attempts: 0,
    savedAt: 0, label: 'Arrival', ...overrides,
  }
}

describe('makeGuardArrivalHandler', () => {
  it('ok result → ok, and passes payload + photo + clientSubmissionId', async () => {
    let seen: Record<string, unknown> | null = null
    const record = vi.fn(async (input: Record<string, unknown>) => { seen = input; return { ok: true, data: { id: 's1' } } })
    const handler = makeGuardArrivalHandler(record as never)
    const res = await handler(item(), { photo_url: ['https://x/p.jpg'] })
    expect(res).toEqual({ ok: true })
    expect(seen).toMatchObject({
      movementId: 'm1', latitude: 14.5, longitude: 121.0,
      soundedOffAt: '2026-06-11T01:00:00.000Z',
      photoUrl: 'https://x/p.jpg', clientSubmissionId: 'cs-1',
    })
  })

  it('the action\'s signed-out Error or the middleware\'s 401 text → transient, stays queued (#2053: it used to fail for good)', async () => {
    for (const thrown of [Object.assign(new Error('x'), { digest: 'EW_SIGNED_OUT' }), new Error('You are signed out. Sign in again, then try again.')]) {
      const handler = makeGuardArrivalHandler((async () => { throw thrown }) as never)
      expect(await handler(item(), {})).toEqual({ ok: false, transient: true, error: 'Signed out — will retry after you sign in.' })
    }
  })

  it('an account-gate answer keeps the item queued with its reason (#716: it used to fail for good)', async () => {
    const handler = makeGuardArrivalHandler((async () => { throw new Error(LOGIN_NOT_ACTIVE_BODY) }) as never)
    expect(await handler(item(), {})).toEqual({ ok: false, transient: true, error: 'This login is not active. Ask the office to turn it on. This report is still saved on this phone.', retryAfterMs: 60_000 })
  })

  it('keeps the action\'s default revalidate — the replay runs from the layout with no router to refresh', async () => {
    let seen: Record<string, unknown> | null = null
    const record = vi.fn(async (input: Record<string, unknown>) => { seen = input; return { ok: true, data: { id: 's1' } } })
    const handler = makeGuardArrivalHandler(record as never)
    expect(await handler(item(), {})).toEqual({ ok: true })
    expect(seen).not.toHaveProperty('revalidate')
  })

  it('no uploaded photo → photoUrl null', async () => {
    let seen: Record<string, unknown> | null = null
    const record = vi.fn(async (input: Record<string, unknown>) => { seen = input; return { ok: true, data: { id: 's1' } } })
    const handler = makeGuardArrivalHandler(record as never)
    await handler(item(), {})
    expect(seen!.photoUrl).toBeNull()
  })

  it('error result (AO closed) → permanent', async () => {
    const record = vi.fn(async () => ({ error: 'This assignment order is not active.' }))
    const handler = makeGuardArrivalHandler(record as never)
    expect(await handler(item(), {})).toEqual({ ok: false, transient: false, error: 'This assignment order is not active.' })
  })

  it('a "could not verify" result (retryAfter, failed employees read #2096) is transient; a plain error stays permanent', async () => {
    const retry = makeGuardArrivalHandler(vi.fn(async () => ({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })))
    expect(await retry(item(), {})).toEqual({ ok: false, transient: true, error: 'Could not verify your access right now. Please try again.', retryAfterMs: 30_000 })
    const plain = makeGuardArrivalHandler(vi.fn(async () => ({ error: 'You are not authorized to record this arrival.' })))
    expect(await plain(item(), {})).toMatchObject({ ok: false, transient: false })
  })
  // Catches: a queued arrival failing for good at the sound-off rate limit, because the refusal carried no deadline or code (the shape gateSoundoffWrite returns).
  it('a rate-limit refusal (readable error, code, retryAfter) stays queued and holds the backlog', async () => {
    const limited = makeGuardArrivalHandler(vi.fn(async () => ({ error: 'Too many sound-offs. Try again later.', code: 'rate_limit_exceeded', retryAfter: 40 })))
    expect(await limited(item(), {})).toEqual({ ok: false, transient: true, error: 'Too many sound-offs. Try again later.', retryAfterMs: 40_000, rateLimited: true })
  })
  it('network TypeError → transient', async () => {
    const record = vi.fn(async () => { throw new TypeError('Failed to fetch') })
    const handler = makeGuardArrivalHandler(record as never)
    expect(await handler(item(), {})).toMatchObject({ ok: false, transient: true })
  })
})

describe('makeGuardArrivalHandler — already recorded', () => {
  it('alreadyRecorded → ok with a note, not a plain ok', async () => {
    const record = vi.fn(async () => ({
      ok: true as const,
      data: { id: 's9', alreadyRecorded: { soundedOffAt: '2026-06-11T01:00:00.000Z', recordedBy: 'supervisor' as const } },
    }))
    const handler = makeGuardArrivalHandler(record as never)
    const res = await handler(item(), {})
    expect(res).toMatchObject({ ok: true })
    const note = (res as { note?: string }).note
    expect(note).toMatch(/already recorded/i)
    expect(note).toContain('by a supervisor')
    expect(note).toContain('not sent again')
  })
})
