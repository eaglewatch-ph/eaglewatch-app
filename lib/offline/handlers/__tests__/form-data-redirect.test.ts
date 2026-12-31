import { describe, it, expect, vi } from 'vitest'
import { makeFormDataRedirectHandler } from '../form-data-redirect'
import type { QueueItem } from '../../queue'
import { ACCESSIBILITY_DUE_BODY } from '@/lib/auth/account-gate'

function item(partial: Partial<QueueItem> = {}): QueueItem {
  return {
    id: 'i1', v: 1, formId: 'x', userId: 'u1', clientSubmissionId: 'cs1',
    kind: 'formdata', payload: [['a', '1'], ['b', '2']],
    doneUrls: [], pendingPhotos: [], status: 'pending', attempts: 0,
    savedAt: 0, label: 'x', ...partial,
  }
}

describe('makeFormDataRedirectHandler', () => {
  it('maps a thrown NEXT_REDIRECT to ok', async () => {
    const call = vi.fn(async () => { throw { digest: 'NEXT_REDIRECT;replace;/x' } })
    const h = makeFormDataRedirectHandler(call)
    expect(await h(item(), {})).toEqual({ ok: true })
  })

  // #2034: an action with no user redirects to /login BEFORE writing anything. Dequeuing that would lose the report;
  // it stays queued and is retried after sign-in (a transient failure backs off, it neither loops nor fails).
  it('maps a thrown redirect to /login to a transient failure, not ok', async () => {
    for (const digest of ['NEXT_REDIRECT;replace;/login;307;', 'NEXT_REDIRECT;push;/login?next=%2Fdashboard;307;']) {
      const call = vi.fn(async () => { throw { digest } })
      const h = makeFormDataRedirectHandler(call)
      expect(await h(item(), {})).toEqual({ ok: false, transient: true, error: 'Signed out — will retry after you sign in.' })
    }
  })

  // #2034/#2053: the action's thrown signed-out Error (also augmentation, which used to RETURN 'Not authenticated' = permanent fail).
  it('maps the action\'s signed-out Error and the middleware\'s 401 text to a transient failure', async () => {
    for (const thrown of [Object.assign(new Error('x'), { digest: 'EW_SIGNED_OUT' }), new Error('You are signed out. Sign in again, then try again.')]) {
      const h = makeFormDataRedirectHandler(vi.fn(async () => { throw thrown }))
      expect(await h(item(), {})).toEqual({ ok: false, transient: true, error: 'Signed out — will retry after you sign in.' })
    }
  })

  // #716: a send refused because of the account used to fail for good; it stays queued with the reason.
  it('an account-gate answer keeps the item queued with its reason', async () => {
    const h = makeFormDataRedirectHandler(vi.fn(async () => { throw new Error(ACCESSIBILITY_DUE_BODY) }))
    expect(await h(item(), {})).toEqual({ ok: false, transient: true, error: 'File your accessibility report first. This report is still saved on this phone.', retryAfterMs: 60_000 })
  })

  it('sets client_submission_id and replays the payload entries', async () => {
    let seen: FormData | null = null
    const call = vi.fn(async (fd: FormData) => { seen = fd; throw { digest: 'NEXT_REDIRECT' } })
    const h = makeFormDataRedirectHandler(call)
    await h(item(), {})
    expect(seen!.get('a')).toBe('1')
    expect(seen!.get('client_submission_id')).toBe('cs1')
  })

  it('injects a multiple photo field as a JSON array and a scalar as a string', async () => {
    let seen: FormData | null = null
    const call = vi.fn(async (fd: FormData) => { seen = fd; throw { digest: 'NEXT_REDIRECT' } })
    const it2 = item({
      doneUrls: [{ field: 'photo_urls', multiple: true, urls: [] }, { field: 'cctv_form_url', multiple: false, urls: [] }],
    })
    const h = makeFormDataRedirectHandler(call)
    await h(it2, { photo_urls: ['u1', 'u2'], cctv_form_url: ['c1'] })
    expect(seen!.get('photo_urls')).toBe(JSON.stringify(['u1', 'u2']))
    expect(seen!.get('cctv_form_url')).toBe('c1')
  })

  it('maps a returned { error } to a permanent failure', async () => {
    const call = vi.fn(async () => ({ error: 'bad' }))
    const h = makeFormDataRedirectHandler(call)
    expect(await h(item(), {})).toEqual({ ok: false, transient: false, error: 'bad' })
  })

  // The real refusal of the inspection / other-activity / Beyond 12 / critical-incident / augmentation actions: the readable text in `error`, the machine code in `code` (#304); the hub shows the readable text (#2201).
  it('a rate-limit refusal as the actions return it shows its readable text, stays transient and holds the backlog (#2201, #304)', async () => {
    const call = vi.fn(async () => ({ error: 'Too many submissions. Try again in 5 minutes.', code: 'rate_limit_exceeded', retryAfter: 300 }))
    const h = makeFormDataRedirectHandler(call)
    expect(await h(item(), {})).toEqual({ ok: false, transient: true, error: 'Too many submissions. Try again in 5 minutes.', retryAfterMs: 300_000, rateLimited: true })
  })

  it('maps a returned { retryAfter } to a transient failure', async () => {
    const call = vi.fn(async () => ({ error: 'rate', retryAfter: 60 }))
    const h = makeFormDataRedirectHandler(call)
    expect(await h(item(), {})).toEqual({ ok: false, transient: true, error: 'rate', retryAfterMs: 60_000 })
  })

  it('maps a network TypeError to transient', async () => {
    const call = vi.fn(async () => { throw new TypeError('Failed to fetch') })
    const h = makeFormDataRedirectHandler(call)
    expect(await h(item(), {})).toEqual({ ok: false, transient: true, error: 'Network — will retry.' })
  })
})

// #2491: the runner waits for the server's own retry deadline (relative ms, so server/client clock skew cannot matter).
describe('makeFormDataRedirectHandler: server retry deadline (#2491)', () => {
  const run = (res: unknown) => makeFormDataRedirectHandler(vi.fn(async () => res as never))(item(), {})
  // Catches: the runner re-sending a rate-limited item on its 5-minute curve because the handler dropped the server's retryAfter.
  it('turns retryAfter seconds into retryAfterMs', async () => {
    expect(await run({ error: 'rate', retryAfter: 1800 })).toEqual({ ok: false, transient: true, error: 'rate', retryAfterMs: 1_800_000 })
  })
  // Catches: a bad or hostile retryAfter parking a queued item for years.
  it('caps retryAfterMs at one hour', async () => {
    expect(await run({ error: 'rate', retryAfter: 1e9 })).toMatchObject({ transient: true, retryAfterMs: 3_600_000 })
  })
  // Catches: NaN reaching the runner's Math.max (a NaN schedule never becomes eligible), or a not-a-number retryAfter turning a retry permanent.
  it('a non-numeric retryAfter stays transient with no deadline key', async () => {
    const r = await run({ error: 'rate', retryAfter: NaN })
    expect(r).toEqual({ ok: false, transient: true, error: 'rate' })
    expect(r).not.toHaveProperty('retryAfterMs')
  })
})
