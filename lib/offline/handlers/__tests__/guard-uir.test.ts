import { describe, it, expect, vi } from 'vitest'
import { makeGuardUirHandler } from '@/lib/offline/handlers/guard-uir'
import type { QueueItem } from '@/lib/offline/queue'
import { TRAINING_LOCK_BODY } from '@/lib/auth/account-gate'

function item(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    id: 'q1', v: 1, formId: 'guard-uir', userId: 'u1',
    clientSubmissionId: 'cs-1', kind: 'formdata',
    payload: [['incident_type', 'Theft'], ['who_text', 'A guard']],
    doneUrls: [], pendingPhotos: [], status: 'pending', attempts: 0,
    savedAt: 0, label: 'UIR', ...overrides,
  }
}

describe('makeGuardUirHandler', () => {
  it('thrown NEXT_REDIRECT → ok, and reconstructs FormData with id + photo_urls', async () => {
    let seen: FormData | null = null
    const submit = vi.fn(async (_prev: unknown, fd: FormData) => {
      seen = fd
      throw { digest: 'NEXT_REDIRECT;replace;/x;307;' }
    })
    const handler = makeGuardUirHandler(submit as never)
    const res = await handler(item(), { photo_urls: ['https://x/a.jpg', 'https://x/b.jpg'] })
    expect(res).toEqual({ ok: true })
    expect(seen!.get('client_submission_id')).toBe('cs-1')
    expect(seen!.get('incident_type')).toBe('Theft')
    expect(JSON.parse(seen!.get('photo_urls') as string)).toEqual(['https://x/a.jpg', 'https://x/b.jpg'])
  })

  it('a redirect to /login (signed out, nothing saved) → transient, stays queued (#2034)', async () => {
    const submit = vi.fn(async () => { throw { digest: 'NEXT_REDIRECT;replace;/login;307;' } })
    const handler = makeGuardUirHandler(submit as never)
    expect(await handler(item(), {})).toEqual({ ok: false, transient: true, error: 'Signed out — will retry after you sign in.' })
  })

  it('the action\'s signed-out Error or the middleware\'s 401 text → transient, stays queued (#2034)', async () => {
    for (const thrown of [Object.assign(new Error('x'), { digest: 'EW_SIGNED_OUT' }), new Error('You are signed out. Sign in again, then try again.')]) {
      const handler = makeGuardUirHandler((async () => { throw thrown }) as never)
      expect(await handler(item(), {})).toEqual({ ok: false, transient: true, error: 'Signed out — will retry after you sign in.' })
    }
  })

  it('an account-gate answer keeps the item queued with its reason (#716: it used to fail for good)', async () => {
    const handler = makeGuardUirHandler((async () => { throw new Error(TRAINING_LOCK_BODY) }) as never)
    expect(await handler(item(), {})).toEqual({ ok: false, transient: true, error: 'Finish your required training first. This report is still saved on this phone.', retryAfterMs: 60_000 })
  })

  it('a replay keeps the ORIGINAL filing time: filed_at from the queued payload reaches the action unchanged', async () => {
    let seen: FormData | null = null
    const submit = vi.fn(async (_prev: unknown, fd: FormData) => { seen = fd; throw { digest: 'NEXT_REDIRECT;replace;/x;307;' } })
    const handler = makeGuardUirHandler(submit as never)
    await handler(item({ payload: [['incident_type', 'Theft'], ['filed_at', '2026-11-10T05:00:00.000Z']], savedAt: Date.parse('2026-11-10T05:00:00Z') }), {})
    expect(seen!.get('filed_at')).toBe('2026-11-10T05:00:00.000Z')
  })

  it('returned rate-limit error (retryAfter) → transient', async () => {
    const submit = vi.fn(async () => ({ error: 'Too many submissions.', retryAfter: 120 }))
    const handler = makeGuardUirHandler(submit as never)
    expect(await handler(item(), {})).toEqual({ ok: false, transient: true, error: 'Too many submissions.', retryAfterMs: 120_000 })
  })

  // #2201: rateLimitError() returns { error: 'rate_limit_exceeded', message: <readable>, retryAfter }; the hub showed the raw code.
  it('a rate-limit result shows its readable message, not the raw rate_limit_exceeded code, and stays transient (#2201)', async () => {
    const submit = vi.fn(async () => ({ error: 'rate_limit_exceeded', message: 'You have filed too many reports. Try again in 20 minutes.', retryAfter: 1200 }))
    const handler = makeGuardUirHandler(submit as never)
    expect(await handler(item(), {})).toEqual({ ok: false, transient: true, error: 'You have filed too many reports. Try again in 20 minutes.', retryAfterMs: 1_200_000, rateLimited: true })
  })

  it('returned validation error (no retryAfter) → permanent', async () => {
    const submit = vi.fn(async () => ({ error: 'Please pick a risk code.' }))
    const handler = makeGuardUirHandler(submit as never)
    expect(await handler(item(), {})).toEqual({ ok: false, transient: false, error: 'Please pick a risk code.' })
  })

  it('network TypeError → transient', async () => {
    const submit = vi.fn(async () => { throw new TypeError('Failed to fetch') })
    const handler = makeGuardUirHandler(submit as never)
    expect(await handler(item(), {})).toMatchObject({ ok: false, transient: true })
  })

  it('no uploaded photos → photo_urls is an empty JSON array', async () => {
    let seen: FormData | null = null
    const submit = vi.fn(async (_p: unknown, fd: FormData) => { seen = fd; throw { digest: 'NEXT_REDIRECT;replace;/x;307;' } })
    const handler = makeGuardUirHandler(submit as never)
    await handler(item(), {})
    expect(seen!.get('photo_urls')).toBe('[]')
  })

  it('a queued __grammar_token/__grammar_decisions pair survives the replay unmodified', async () => {
    let seen: FormData | null = null
    const submit = vi.fn(async (_p: unknown, fd: FormData) => { seen = fd; throw { digest: 'NEXT_REDIRECT;replace;/x;307;' } })
    const handler = makeGuardUirHandler(submit as never)
    const decisions = JSON.stringify([{ checkId: 'c1' }])
    await handler(item({ payload: [['who_text', 'A guard'], ['__grammar_token', 'tok-1'], ['__grammar_decisions', decisions]] }), {})
    expect(seen!.get('__grammar_token')).toBe('tok-1')
    expect(seen!.get('__grammar_decisions')).toBe(decisions)
  })
})
