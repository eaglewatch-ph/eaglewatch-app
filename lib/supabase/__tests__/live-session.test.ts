import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkSessionLive } from '../live-session'

const client = (getUser: () => Promise<{ data: { user: unknown | null } | null; error: unknown }>) => ({ auth: { getUser } })

afterEach(() => { vi.useRealTimers() })

describe('checkSessionLive', () => {
  it('a user comes back: live', async () => {
    expect(await checkSessionLive(client(async () => ({ data: { user: { id: 'u' } }, error: null })))).toBe('live')
  })
  it('a revoked session (403 session_not_found) or a missing one: dead', async () => {
    expect(await checkSessionLive(client(async () => ({ data: { user: null }, error: { name: 'AuthApiError', status: 403 } })))).toBe('dead')
    expect(await checkSessionLive(client(async () => ({ data: { user: null }, error: { name: 'AuthSessionMissingError', status: 400 } })))).toBe('dead')
  })
  it('a revoked session as auth-js really reports it (403/404 with a session_not_found / user_not_found / bad_jwt code): dead', async () => {
    for (const [status, code] of [[403, 'session_not_found'], [404, 'user_not_found'], [401, 'bad_jwt']] as const) {
      expect(await checkSessionLive(client(async () => ({ data: { user: null }, error: { name: 'AuthApiError', status, code } })))).toBe('dead')
    }
  })
  it('anything that is not positive evidence of a revoked session is unknown, so a live user is never signed out by an incident', async () => {
    // A non-JSON 500/429 or a Cloudflare 52x: auth-js wraps it in AuthUnknownError with NO status.
    expect(await checkSessionLive(client(async () => ({ data: { user: null }, error: { name: 'AuthUnknownError', message: 'boom' } })))).toBe('unknown')
    // A JSON 429 is an AuthApiError with status 429.
    expect(await checkSessionLive(client(async () => ({ data: { user: null }, error: { name: 'AuthApiError', status: 429, code: 'over_request_rate_limit' } })))).toBe('unknown')
    // No user and no error says nothing about the session.
    expect(await checkSessionLive(client(async () => ({ data: { user: null }, error: null })))).toBe('unknown')
    expect(await checkSessionLive(client(async () => ({ data: null, error: null })))).toBe('unknown')
  })
  it('the service down (retryable error or 5xx) or a throw: unknown, never dead', async () => {
    expect(await checkSessionLive(client(async () => ({ data: null, error: { name: 'AuthRetryableFetchError', status: 0 } })))).toBe('unknown')
    expect(await checkSessionLive(client(async () => ({ data: null, error: { name: 'AuthApiError', status: 502 } })))).toBe('unknown')
    expect(await checkSessionLive(client(async () => { throw new Error('boom') }))).toBe('unknown')
  })
  it('no answer within the budget: unknown', async () => {
    vi.useFakeTimers()
    const pending = checkSessionLive(client(() => new Promise(() => {})))
    await vi.advanceTimersByTimeAsync(6000)
    expect(await pending).toBe('unknown')
  })
})
