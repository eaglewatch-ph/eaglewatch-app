// lib/monitoring/sentry-lazy.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

const sentryMock = vi.hoisted(() => ({
  init: vi.fn(),
  captureException: vi.fn(),
  setUser: vi.fn(),
  addBreadcrumb: vi.fn(),
  getUser: vi.fn(() => undefined as { id?: string } | undefined),
}))

vi.mock('@sentry/nextjs', () => ({
  init: sentryMock.init,
  captureException: sentryMock.captureException,
  setUser: sentryMock.setUser,
  addBreadcrumb: sentryMock.addBreadcrumb,
  getIsolationScope: () => ({ getUser: sentryMock.getUser }),
  makeBrowserOfflineTransport: vi.fn((t: unknown) => t),
  makeFetchTransport: vi.fn(),
}))

const supabaseAuthMock = vi.hoisted(() => ({
  onAuthStateChange: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: supabaseAuthMock }),
}))

// Each test gets a fresh module so the module-scoped promise cache resets.
async function freshModule() {
  vi.resetModules()
  return await import('./sentry-lazy')
}

beforeEach(() => {
  sentryMock.init.mockReset()
  sentryMock.captureException.mockReset()
  sentryMock.setUser.mockReset()
  sentryMock.addBreadcrumb.mockReset()
  sentryMock.getUser.mockReset()
  sentryMock.getUser.mockReturnValue(undefined)
  supabaseAuthMock.onAuthStateChange.mockReset()
})

describe('loadSentry', () => {
  it('imports and initializes exactly once across multiple calls', async () => {
    const mod = await freshModule()
    await Promise.all([mod.loadSentry(), mod.loadSentry()])
    await mod.loadSentry()
    expect(sentryMock.init).toHaveBeenCalledTimes(1)
  })

  it('retries after a failed init instead of caching the rejection forever', async () => {
    const mod = await freshModule()
    sentryMock.init.mockImplementationOnce(() => {
      throw new Error('init blew up')
    })
    await expect(mod.loadSentry()).rejects.toThrow('init blew up')
    // Second attempt succeeds — the rejected promise was NOT cached.
    await expect(mod.loadSentry()).resolves.toBeTruthy()
    expect(sentryMock.init).toHaveBeenCalledTimes(2)
  })

  it('passes the offline transport to init', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    const options = sentryMock.init.mock.calls[0][0]
    expect(options.transport).toBeDefined()
  })
})

describe('app_host tag', () => {
  it('sets the constant app_host scope tag at init (other under test: localhost)', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    const options = sentryMock.init.mock.calls[0][0]
    expect(options.initialScope).toEqual({ tags: { app_host: 'other' } })
  })
})

describe('onSentryReady', () => {
  it('fires callbacks registered before the load, once loaded', async () => {
    const mod = await freshModule()
    const cb = vi.fn()
    mod.onSentryReady(cb)
    expect(cb).not.toHaveBeenCalled()
    await mod.loadSentry()
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it('fires immediately when registered after the SDK is already up', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    const cb = vi.fn()
    mod.onSentryReady(cb)
    expect(cb).toHaveBeenCalledTimes(1)
  })
})

describe('captureExceptionLazy', () => {
  it('captures via the loaded SDK', async () => {
    const mod = await freshModule()
    const err = new Error('boom')
    await mod.captureExceptionLazy(err)
    expect(sentryMock.captureException).toHaveBeenCalledWith(err)
  })

  it('forwards level + tags so connectivity failures stay out of the crash stream', async () => {
    // useChunkRecovery reports offline / weak-signal chunk failures at level
    // 'info' with a `chunk_recovery` tag instead of dropping them (EWIAPP-C).
    // If the context stopped being forwarded they would silently read as
    // crashes again, which is the thing this separation exists to prevent.
    const mod = await freshModule()
    const err = new Error('Failed to load chunk /_next/static/chunks/abc.js from module 964893')
    await mod.captureExceptionLazy(err, { level: 'info', tags: { chunk_recovery: 'offline' } })
    expect(sentryMock.captureException).toHaveBeenCalledWith(err, {
      level: 'info',
      tags: { chunk_recovery: 'offline' },
    })
  })

  it('forwards a fingerprint so a caller can pin its own grouping', async () => {
    const mod = await freshModule()
    const err = new Error('x')
    await mod.captureExceptionLazy(err, { level: 'warning', tags: { a: 'b' }, fingerprint: ['fixed-group'] })
    expect(sentryMock.captureException).toHaveBeenCalledWith(err, {
      level: 'warning',
      tags: { a: 'b' },
      fingerprint: ['fixed-group'],
    })
  })

  it('NEVER rejects when the SDK cannot load (offline first visit)', async () => {
    const mod = await freshModule()
    sentryMock.init.mockImplementationOnce(() => {
      throw new Error('down')
    })
    await expect(mod.captureExceptionLazy(new Error('x'))).resolves.toBeUndefined()
    expect(sentryMock.captureException).not.toHaveBeenCalled()
  })
})

describe('user tagging', () => {
  it('subscribes to auth changes after init and forwards the user to Sentry.setUser', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    await vi.waitFor(() =>
      expect(supabaseAuthMock.onAuthStateChange).toHaveBeenCalledTimes(1)
    )
    const handler = supabaseAuthMock.onAuthStateChange.mock.calls[0][0]
    handler('SIGNED_IN', { user: { id: 'u1', email: 'guard@eaglewatch.ph' } })
    expect(sentryMock.setUser).toHaveBeenCalledWith({
      id: 'u1',
      email: 'guard@eaglewatch.ph',
    })
    handler('SIGNED_OUT', null)
    expect(sentryMock.setUser).toHaveBeenCalledWith(null)
  })
})

describe('beforeSend — $RS crash tag (EWIAPP-27/28)', () => {
  const rsEvent = () => ({
    exception: {
      values: [
        {
          type: 'TypeError',
          value: "Cannot read properties of null (reading 'parentNode')",
          stacktrace: { frames: [{ function: '$RS' }, { lineno: 77 }] },
        },
      ],
    },
    fingerprint: ['{{ default }}'],
  })

  async function beforeSend() {
    const mod = await freshModule()
    await mod.loadSentry()
    return sentryMock.init.mock.calls[0][0].beforeSend as (e: unknown, h?: unknown) => unknown
  }

  it('tags the streaming $RS null-parentNode crash as hydration_suspected and keeps it', async () => {
    const send = await beforeSend()
    const event = rsEvent()
    const out = send(event, {}) as ReturnType<typeof rsEvent> & { tags?: Record<string, string> }
    expect(out).toBe(event)
    expect(out.tags).toEqual({ hydration_suspected: 'rs-parentnode' })
    // Grouping is untouched so EWIAPP-28 keeps collecting into one issue.
    expect(out.fingerprint).toEqual(['{{ default }}'])
  })

  it('keeps existing tags', async () => {
    const send = await beforeSend()
    const out = send({ ...rsEvent(), tags: { chunk_recovery: 'offline' } }, {}) as { tags?: Record<string, string> }
    expect(out.tags).toEqual({ chunk_recovery: 'offline', hydration_suspected: 'rs-parentnode' })
  })

  it('leaves every other event alone', async () => {
    const send = await beforeSend()
    const other = { exception: { values: [{ value: 'boom', stacktrace: { frames: [{ function: '$RS' }] } }] } }
    expect(send(other, {})).toEqual({ exception: other.exception })
    const message = { message: 'Client hydration mismatch observed' }
    expect(send(message, {})).toEqual({ message: 'Client hydration mismatch observed' })
  })
})

describe('addBreadcrumbLazy', () => {
  it('adds a warning breadcrumb with the call-time timestamp when the SDK is already up', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    sentryMock.addBreadcrumb.mockReset()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    try {
      mod.addBreadcrumbLazy('action.rejected', 'gm-tracker:mark-returned')
    } finally {
      nowSpy.mockRestore()
    }
    expect(sentryMock.addBreadcrumb).toHaveBeenCalledTimes(1)
    expect(sentryMock.addBreadcrumb).toHaveBeenCalledWith({
      category: 'action.rejected',
      message: 'gm-tracker:mark-returned',
      level: 'warning',
      timestamp: 1_700_000_000,
    })
  })

  it('never forces an SDK load; a queued breadcrumb fires on readiness with its ORIGINAL timestamp', async () => {
    const mod = await freshModule()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    try {
      mod.addBreadcrumbLazy('action.rejected', 'ci-detail:status')
      expect(sentryMock.init).not.toHaveBeenCalled()
      expect(sentryMock.addBreadcrumb).not.toHaveBeenCalled()
      // Time passes before something else triggers the load.
      nowSpy.mockReturnValue(1_700_000_050_000)
      // Real macrotask wait: a (mutated) forced load goes through an async import().
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(sentryMock.init).not.toHaveBeenCalled()
      expect(sentryMock.addBreadcrumb).not.toHaveBeenCalled()
      await mod.loadSentry()
    } finally {
      nowSpy.mockRestore()
    }
    expect(sentryMock.addBreadcrumb).toHaveBeenCalledTimes(1)
    expect(sentryMock.addBreadcrumb).toHaveBeenCalledWith({
      category: 'action.rejected',
      message: 'ci-detail:status',
      level: 'warning',
      timestamp: 1_700_000_000,
    })
  })

  it('a throwing breadcrumb flushed from the ready queue does not break SDK init', async () => {
    const mod = await freshModule()
    sentryMock.addBreadcrumb.mockImplementation(() => {
      throw new Error('breadcrumb blew up')
    })
    mod.addBreadcrumbLazy('action.rejected', 'x:y')
    const later = vi.fn()
    mod.onSentryReady(later)
    await expect(mod.loadSentry()).resolves.toBeTruthy()
    expect(sentryMock.addBreadcrumb).toHaveBeenCalledTimes(1)
    // The callback queued AFTER the throwing one still ran.
    expect(later).toHaveBeenCalledTimes(1)
  })

  it('never throws, even if the SDK breadcrumb call throws', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    sentryMock.addBreadcrumb.mockReset()
    sentryMock.addBreadcrumb.mockImplementation(() => {
      throw new Error('breadcrumb blew up')
    })
    expect(() => mod.addBreadcrumbLazy('action.rejected', 'x:y')).not.toThrow()
    expect(sentryMock.addBreadcrumb).toHaveBeenCalledTimes(1)
  })
})

// Minimal client options prepareEvent reads (no client, no integrations, no stack frames).
const REAL_OPTS = { integrations: [], stackParser: () => [] } as never

describe('captureExceptionLazy user', () => {
  it('forwards an id-only event-level user', async () => {
    const mod = await freshModule()
    const err = new Error('x')
    await mod.captureExceptionLazy(err, { level: 'warning', user: { id: 'u1' } })
    expect(sentryMock.captureException).toHaveBeenCalledWith(err, { level: 'warning', user: { id: 'u1' } })
  })

  // R1-B1: the SDK KEY-MERGES an event user over the isolation scope's user. Run the context through the real
  // @sentry/core scope + merge code and assert on the FINAL event, not on the captureException arguments.
  it('ships an id-only user on the final merged event even when the scope holds another account with an email', async () => {
    const { Scope, prepareEvent } = await import('@sentry/core')
    const isolationScope = new Scope()
    isolationScope.setUser({ id: 'account-B', email: 'b@example.test' }) // what the auth listener stored
    let finalEvent: { user?: Record<string, unknown> } | undefined
    sentryMock.captureException.mockImplementation((_e: unknown, ctx: object) => {
      void prepareEvent(REAL_OPTS, { message: 'x' }, { captureContext: ctx as never }, new Scope(), undefined, isolationScope).then((ev) => {
        finalEvent = ev ?? undefined
      })
    })
    const mod = await freshModule()
    await mod.captureExceptionLazy(new Error('x'), { level: 'warning', user: { id: 'account-A' } })
    await vi.waitFor(() => expect(finalEvent).toBeDefined())
    expect(finalEvent?.user?.id).toBe('account-A')
    expect(finalEvent?.user?.email).toBeUndefined()
    // what is actually serialized: no stray identity key survives
    expect(JSON.parse(JSON.stringify(finalEvent?.user))).toEqual({ id: 'account-A' })
  })

  it('control: an id-only user WITHOUT the clearing keys would have kept the other account\'s email (proves the test sees the merge)', async () => {
    const { Scope, prepareEvent } = await import('@sentry/core')
    const isolationScope = new Scope()
    isolationScope.setUser({ id: 'account-B', email: 'b@example.test' })
    const ev = await prepareEvent(REAL_OPTS, { message: 'x' }, { captureContext: { user: { id: 'account-A' } } as never }, new Scope(), undefined, isolationScope)
    expect(ev?.user).toEqual({ id: 'account-A', email: 'b@example.test' })
  })
})

describe('setSentryUserIdIfUnknown (issue #2206)', () => {
  it('never loads the SDK; the id is applied once something else brings it up', async () => {
    const mod = await freshModule()
    mod.setSentryUserIdIfUnknown('u1')
    expect(sentryMock.init).not.toHaveBeenCalled()
    expect(sentryMock.setUser).not.toHaveBeenCalled()
    await mod.loadSentry()
    expect(sentryMock.setUser).toHaveBeenCalledWith({ id: 'u1' })
  })

  it('sets the user straight away when the SDK is already up and no user is known', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    mod.setSentryUserIdIfUnknown('u1')
    expect(sentryMock.setUser).toHaveBeenCalledWith({ id: 'u1' })
  })

  it('does not overwrite a user the auth listener already set', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    sentryMock.getUser.mockReturnValue({ id: 'from-auth-listener' })
    mod.setSentryUserIdIfUnknown('u1')
    expect(sentryMock.setUser).not.toHaveBeenCalled()
  })

  it('ignores a blank id', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    mod.setSentryUserIdIfUnknown('  ')
    expect(sentryMock.setUser).not.toHaveBeenCalled()
  })

  it('never throws, even if the scope read throws', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    sentryMock.getUser.mockImplementation(() => { throw new Error('scope down') })
    expect(() => mod.setSentryUserIdIfUnknown('u1')).not.toThrow()
  })

  it('leaves onAuthStateChange the authority: a later SIGNED_OUT clears the seeded user', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    mod.setSentryUserIdIfUnknown('u1')
    await vi.waitFor(() => expect(supabaseAuthMock.onAuthStateChange).toHaveBeenCalledTimes(1))
    supabaseAuthMock.onAuthStateChange.mock.calls[0][0]('SIGNED_OUT', null)
    expect(sentryMock.setUser).toHaveBeenLastCalledWith(null)
  })

  // R1-B2: provenance. A reply for a request that STARTED before the listener spoke must not re-seed.
  it('does not re-seed after SIGNED_OUT when the token reply settles late (request started before sign-out)', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    await vi.waitFor(() => expect(supabaseAuthMock.onAuthStateChange).toHaveBeenCalledTimes(1))
    const startedAt = mod.getSentryAuthGeneration() // token request starts
    supabaseAuthMock.onAuthStateChange.mock.calls[0][0]('SIGNED_OUT', null) // sign-out lands first
    sentryMock.setUser.mockClear()
    // the real signed-out scope has no id, which used to read as "unknown"
    sentryMock.getUser.mockReturnValue({ id: undefined })
    mod.setSentryUserIdIfUnknown('u1', startedAt) // then the reply settles
    expect(sentryMock.setUser).not.toHaveBeenCalled()
  })

  it('never overwrites a signed-out state the listener reported, even for a request started afterwards', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    await vi.waitFor(() => expect(supabaseAuthMock.onAuthStateChange).toHaveBeenCalledTimes(1))
    supabaseAuthMock.onAuthStateChange.mock.calls[0][0]('SIGNED_OUT', null)
    sentryMock.setUser.mockClear()
    mod.setSentryUserIdIfUnknown('u1', mod.getSentryAuthGeneration())
    mod.setSentryUserIdIfUnknown('u1')
    expect(sentryMock.setUser).not.toHaveBeenCalled()
  })

  // R2-F1: auth-js emits INITIAL_SESSION with a null session when loading the session FAILED (offline refresh).
  it('a null INITIAL_SESSION does not latch: a seed from a request started after it sets the id', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    await vi.waitFor(() => expect(supabaseAuthMock.onAuthStateChange).toHaveBeenCalledTimes(1))
    supabaseAuthMock.onAuthStateChange.mock.calls[0][0]('INITIAL_SESSION', null)
    sentryMock.setUser.mockClear()
    sentryMock.getUser.mockReturnValue({ id: undefined })
    mod.setSentryUserIdIfUnknown('u1', mod.getSentryAuthGeneration())
    expect(sentryMock.setUser).toHaveBeenLastCalledWith({ id: 'u1' })
  })

  it('a null INITIAL_SESSION still drops a seed from a request started before it (older generation)', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    await vi.waitFor(() => expect(supabaseAuthMock.onAuthStateChange).toHaveBeenCalledTimes(1))
    const startedAt = mod.getSentryAuthGeneration()
    supabaseAuthMock.onAuthStateChange.mock.calls[0][0]('INITIAL_SESSION', null)
    sentryMock.setUser.mockClear()
    mod.setSentryUserIdIfUnknown('u1', startedAt)
    expect(sentryMock.setUser).not.toHaveBeenCalled()
  })

  it('an INITIAL_SESSION that carries a user latches the listener as the authority', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    await vi.waitFor(() => expect(supabaseAuthMock.onAuthStateChange).toHaveBeenCalledTimes(1))
    supabaseAuthMock.onAuthStateChange.mock.calls[0][0]('INITIAL_SESSION', { user: { id: 'a', email: 'a@x' } })
    sentryMock.setUser.mockClear()
    mod.setSentryUserIdIfUnknown('u1', mod.getSentryAuthGeneration())
    expect(sentryMock.setUser).not.toHaveBeenCalled()
  })

  it('bumps the auth generation on every listener event', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    await vi.waitFor(() => expect(supabaseAuthMock.onAuthStateChange).toHaveBeenCalledTimes(1))
    const g0 = mod.getSentryAuthGeneration()
    supabaseAuthMock.onAuthStateChange.mock.calls[0][0]('SIGNED_IN', { user: { id: 'a', email: 'a@x' } })
    supabaseAuthMock.onAuthStateChange.mock.calls[0][0]('TOKEN_REFRESHED', { user: { id: 'a', email: 'a@x' } })
    expect(mod.getSentryAuthGeneration()).toBe(g0 + 2)
  })

  it('replaces an id it seeded when a later verified reply (current generation) is for another account', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    mod.setSentryUserIdIfUnknown('u1', mod.getSentryAuthGeneration())
    expect(sentryMock.setUser).toHaveBeenLastCalledWith({ id: 'u1' })
    sentryMock.getUser.mockReturnValue({ id: 'u1' }) // the scope now holds our seed
    mod.setSentryUserIdIfUnknown('u2', mod.getSentryAuthGeneration())
    expect(sentryMock.setUser).toHaveBeenLastCalledWith({ id: 'u2' })
  })

  it('still leaves a user somebody else set alone (only its own seed is replaceable)', async () => {
    const mod = await freshModule()
    await mod.loadSentry()
    mod.setSentryUserIdIfUnknown('u1', mod.getSentryAuthGeneration())
    sentryMock.getUser.mockReturnValue({ id: 'set-elsewhere' })
    sentryMock.setUser.mockClear()
    mod.setSentryUserIdIfUnknown('u2', mod.getSentryAuthGeneration())
    expect(sentryMock.setUser).not.toHaveBeenCalled()
  })
})
