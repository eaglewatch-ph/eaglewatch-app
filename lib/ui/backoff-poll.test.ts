/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { startBackoffPoll } from './backoff-poll'
import { POLL_BASE_MS } from './poll-health'
import { SIGNED_OUT_BODY } from '@/lib/auth/signed-out'

/** Let queued microtasks (the awaits inside the loop) settle. */
const flush = () => vi.advanceTimersByTimeAsync(0)

/** Advance real-ish time, letting each scheduled async tick resolve. */
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true })
}

describe('startBackoffPoll', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setHidden(false)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('polls at the base cadence while healthy', async () => {
    const run = vi.fn().mockResolvedValue(undefined)
    const stop = startBackoffPoll({ run })
    expect(run).not.toHaveBeenCalled() // not immediate by default

    await advance(POLL_BASE_MS)
    expect(run).toHaveBeenCalledTimes(1)
    await advance(POLL_BASE_MS)
    expect(run).toHaveBeenCalledTimes(2)
    stop()
  })

  it('seeds immediately when asked', async () => {
    const run = vi.fn().mockResolvedValue(undefined)
    const stop = startBackoffPoll({ run, immediate: true })
    await flush()
    expect(run).toHaveBeenCalledTimes(1)
    stop()
  })

  it('swallows a rejection instead of leaking an unhandled promise (EWIAPP-D)', async () => {
    const run = vi.fn().mockRejectedValue(new Error('An unexpected response was received from the server.'))
    const stop = startBackoffPoll({ run, immediate: true })
    // The assertion that matters is simply that this does not throw and the
    // loop keeps its schedule.
    await flush()
    expect(run).toHaveBeenCalledTimes(1)
    stop()
  })

  it('reports only the first failure, however long the outage runs', async () => {
    const run = vi.fn().mockRejectedValue(new Error('boom'))
    const onFirstFailure = vi.fn()
    const stop = startBackoffPoll({ run, onFirstFailure, immediate: true })

    await flush()
    // Run well past the backoff ceiling so many attempts have happened.
    for (let i = 0; i < 10; i++) await advance(16 * POLL_BASE_MS)

    expect(run.mock.calls.length).toBeGreaterThan(3)
    expect(onFirstFailure).toHaveBeenCalledTimes(1)
    expect(onFirstFailure.mock.calls[0][0]).toBeInstanceOf(Error)
    stop()
  })

  it('backs off — an hour of failure costs far fewer calls than the base cadence', async () => {
    const run = vi.fn().mockRejectedValue(new Error('boom'))
    const stop = startBackoffPoll({ run, immediate: true })
    await flush()
    await advance(60 * POLL_BASE_MS) // one hour

    // At a flat 60s cadence this would be ~61 calls; backoff keeps it in single
    // digits. That reduction IS the fix.
    expect(run.mock.calls.length).toBeLessThan(10)
    stop()
  })

  it('resets to the base cadence after a success', async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(undefined)
    const stop = startBackoffPoll({ run, immediate: true })
    await flush() // failure 1 → next delay 2×
    await advance(2 * POLL_BASE_MS) // failure 2 → next delay 4×
    await advance(4 * POLL_BASE_MS) // success → back to 1×
    const afterRecovery = run.mock.calls.length

    await advance(POLL_BASE_MS)
    expect(run.mock.calls.length).toBe(afterRecovery + 1)
    stop()
  })

  it('skips work while the tab is hidden but keeps the schedule alive', async () => {
    const run = vi.fn().mockResolvedValue(undefined)
    const stop = startBackoffPoll({ run })
    setHidden(true)
    await advance(5 * POLL_BASE_MS)
    expect(run).not.toHaveBeenCalled()

    // Becoming visible again must resume — the pre-fix `return` inside a
    // setInterval tick was safe, but the same `return` in a self-scheduling
    // loop would have killed it permanently.
    setHidden(false)
    await advance(POLL_BASE_MS)
    expect(run.mock.calls.length).toBeGreaterThan(0)
    stop()
  })

  it('runs a catch-up pass the moment the tab becomes visible', async () => {
    const run = vi.fn().mockResolvedValue(undefined)
    const stop = startBackoffPoll({ run })
    setHidden(true)
    await advance(POLL_BASE_MS)
    expect(run).not.toHaveBeenCalled()

    setHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(run).toHaveBeenCalledTimes(1)
    stop()
  })

  it('makes no further calls after stop()', async () => {
    const run = vi.fn().mockResolvedValue(undefined)
    const stop = startBackoffPoll({ run })
    await advance(POLL_BASE_MS)
    const calls = run.mock.calls.length
    stop()
    await advance(10 * POLL_BASE_MS)
    expect(run.mock.calls.length).toBe(calls)
  })

  it('stops listening for visibility changes after stop()', async () => {
    const run = vi.fn().mockResolvedValue(undefined)
    const stop = startBackoffPoll({ run })
    stop()
    setHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(run).not.toHaveBeenCalled()
  })

  it('does not flag stale on a single failure — one blip is not an outage', async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error('blip')).mockResolvedValue(undefined)
    const onStaleChange = vi.fn()
    const stop = startBackoffPoll({ run, onStaleChange, immediate: true })
    await flush()
    expect(onStaleChange).not.toHaveBeenCalled()
    stop()
  })

  it('flags stale on the second consecutive failure and clears on recovery', async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(undefined)
    const onStaleChange = vi.fn()
    const stop = startBackoffPoll({ run, onStaleChange, immediate: true })

    await flush() // failure 1 — still quiet
    expect(onStaleChange).not.toHaveBeenCalled()

    await advance(2 * POLL_BASE_MS) // failure 2 — now stale
    expect(onStaleChange).toHaveBeenCalledTimes(1)
    expect(onStaleChange).toHaveBeenLastCalledWith(true)

    await advance(4 * POLL_BASE_MS) // success — recovers
    expect(onStaleChange).toHaveBeenCalledTimes(2)
    expect(onStaleChange).toHaveBeenLastCalledWith(false)
    stop()
  })

  it('fires onStaleChange only on transitions, not every tick', async () => {
    const run = vi.fn().mockRejectedValue(new Error('boom'))
    const onStaleChange = vi.fn()
    const stop = startBackoffPoll({ run, onStaleChange, immediate: true })
    await flush()
    // Many failing attempts across a long outage...
    for (let i = 0; i < 10; i++) await advance(16 * POLL_BASE_MS)
    expect(run.mock.calls.length).toBeGreaterThan(3)
    // ...still exactly one `true`. This is what lets a consumer wire it
    // straight to setState without re-rendering on every tick.
    expect(onStaleChange).toHaveBeenCalledTimes(1)
    expect(onStaleChange).toHaveBeenCalledWith(true)
    stop()
  })

  it('recovers from stale even after the backoff ceiling is reached', async () => {
    let fail = true
    const run = vi.fn().mockImplementation(() => (fail ? Promise.reject(new Error('boom')) : Promise.resolve()))
    const onStaleChange = vi.fn()
    const stop = startBackoffPoll({ run, onStaleChange, immediate: true })
    await flush()
    for (let i = 0; i < 6; i++) await advance(16 * POLL_BASE_MS)
    expect(onStaleChange).toHaveBeenLastCalledWith(true)

    fail = false
    await advance(16 * POLL_BASE_MS)
    expect(onStaleChange).toHaveBeenLastCalledWith(false)
    stop()
  })

  it('does not announce staleness after stop()', async () => {
    let reject: (e: unknown) => void = () => {}
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockImplementationOnce(() => new Promise((_, rj) => { reject = rj }))
    const onStaleChange = vi.fn()
    const stop = startBackoffPoll({ run, onStaleChange, immediate: true })
    await flush() // failure 1
    await advance(2 * POLL_BASE_MS) // second attempt in flight
    stop()
    reject(new Error('landed late')) // would have been the stale-making failure
    await flush()
    expect(onStaleChange).not.toHaveBeenCalled()
  })

  it('does not report a failure that lands after stop()', async () => {
    let reject: (e: unknown) => void = () => {}
    const run = vi.fn().mockImplementation(() => new Promise((_, rj) => { reject = rj }))
    const onFirstFailure = vi.fn()
    const stop = startBackoffPoll({ run, onFirstFailure, immediate: true })
    await flush()
    stop()
    reject(new Error('landed late'))
    await flush()
    expect(onFirstFailure).not.toHaveBeenCalled()
  })

  describe('signed-out rejection', () => {
    const CEILING_MS = POLL_BASE_MS * 16

    it('marks the poller stale at once, without a report, and does not back off by the failure streak', async () => {
      const run = vi.fn().mockRejectedValue(new Error(SIGNED_OUT_BODY))
      const onFirstFailure = vi.fn()
      const onStaleChange = vi.fn()
      const stop = startBackoffPoll({ run, onFirstFailure, onStaleChange, immediate: true })
      await flush()
      expect(run).toHaveBeenCalledTimes(1)
      expect(onStaleChange).toHaveBeenCalledExactlyOnceWith(true) // first rejection, not after two
      expect(onFirstFailure).not.toHaveBeenCalled()
      await advance(CEILING_MS)
      expect(onStaleChange).toHaveBeenCalledTimes(1) // flips only: still stale, no repeat
      expect(onFirstFailure).not.toHaveBeenCalled()
      stop()
    })

    it('keeps one slow retry at the ceiling interval instead of no timer', async () => {
      const run = vi.fn().mockRejectedValue(new Error(SIGNED_OUT_BODY))
      const stop = startBackoffPoll({ run, immediate: true })
      await flush()
      expect(run).toHaveBeenCalledTimes(1)
      await advance(CEILING_MS - 1)
      expect(run).toHaveBeenCalledTimes(1) // nothing sooner than the ceiling
      await advance(1)
      expect(run).toHaveBeenCalledTimes(2) // rejected attempts stay scheduled (consumers that count attempts rely on it)
      await advance(CEILING_MS)
      expect(run).toHaveBeenCalledTimes(3)
      stop()
    })

    it('recovers on the next success: stale cleared and the healthy cadence is back', async () => {
      const run = vi.fn().mockRejectedValueOnce(new Error(SIGNED_OUT_BODY)).mockResolvedValue(undefined)
      const onStaleChange = vi.fn()
      const stop = startBackoffPoll({ run, onStaleChange, immediate: true })
      await flush()
      expect(onStaleChange).toHaveBeenLastCalledWith(true)
      await advance(CEILING_MS)
      expect(run).toHaveBeenCalledTimes(2)
      expect(onStaleChange.mock.calls).toEqual([[true], [false]])
      await advance(POLL_BASE_MS)
      expect(run).toHaveBeenCalledTimes(3)
      stop()
    })

    it('stays stale through an ordinary failure that follows a signed-out one (no false clear without a success)', async () => {
      const run = vi
        .fn()
        .mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
        .mockRejectedValueOnce(new Error('boom'))
        .mockRejectedValue(new Error('boom'))
      const onStaleChange = vi.fn()
      const stop = startBackoffPoll({ run, onStaleChange, immediate: true })
      await flush()
      expect(onStaleChange.mock.calls).toEqual([[true]])
      await advance(CEILING_MS)
      expect(run).toHaveBeenCalledTimes(2) // the ordinary failure: streak is 1, below the stale line on its own
      expect(onStaleChange.mock.calls).toEqual([[true]]) // still stale, no emit(false) without a successful read
      await advance(POLL_BASE_MS * 2) // streak backoff: the second consecutive failure
      expect(run).toHaveBeenCalledTimes(3)
      expect(onStaleChange.mock.calls).toEqual([[true]])
      stop()
    })

    it('signed out, then an ordinary failure, then a success: the success clears it', async () => {
      const run = vi
        .fn()
        .mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValue(undefined)
      const onStaleChange = vi.fn()
      const stop = startBackoffPoll({ run, onStaleChange, immediate: true })
      await flush()
      await advance(CEILING_MS)
      expect(run).toHaveBeenCalledTimes(2)
      expect(onStaleChange.mock.calls).toEqual([[true]])
      await advance(POLL_BASE_MS * 2)
      expect(run).toHaveBeenCalledTimes(3)
      expect(onStaleChange.mock.calls).toEqual([[true], [false]])
      stop()
    })

    it('resumes with one attempt when the tab becomes visible again, and carries on once signed in', async () => {
      const run = vi.fn().mockRejectedValueOnce(new Error(SIGNED_OUT_BODY)).mockResolvedValue(undefined)
      const stop = startBackoffPoll({ run, immediate: true })
      await flush()
      expect(run).toHaveBeenCalledTimes(1)
      setHidden(true)
      document.dispatchEvent(new Event('visibilitychange'))
      await flush()
      expect(run).toHaveBeenCalledTimes(1) // hidden: nothing
      setHidden(false)
      document.dispatchEvent(new Event('visibilitychange'))
      await flush()
      expect(run).toHaveBeenCalledTimes(2)
      await advance(POLL_BASE_MS)
      expect(run).toHaveBeenCalledTimes(3) // healthy cadence again
      stop()
    })

    it.each(['focus', 'pageshow'])('resumes promptly on window %s (a tab that never went hidden)', async (evt) => {
      const run = vi.fn().mockRejectedValueOnce(new Error(SIGNED_OUT_BODY)).mockResolvedValue(undefined)
      const onStaleChange = vi.fn()
      const stop = startBackoffPoll({ run, onStaleChange, immediate: true })
      await flush()
      expect(run).toHaveBeenCalledTimes(1)
      window.dispatchEvent(new Event(evt))
      await flush()
      expect(run).toHaveBeenCalledTimes(2)
      expect(onStaleChange.mock.calls).toEqual([[true], [false]])
      stop()
    })

    it('a visibility resume does not overlap a tick that is still in flight', async () => {
      let release: () => void = () => {}
      const run = vi.fn().mockImplementation(() => new Promise<void>((r) => { release = r }))
      const stop = startBackoffPoll({ run, immediate: true })
      await flush()
      expect(run).toHaveBeenCalledTimes(1) // still pending
      document.dispatchEvent(new Event('visibilitychange'))
      await flush()
      expect(run).toHaveBeenCalledTimes(1) // no second concurrent run
      release()
      await flush()
      stop()
    })

    it('focus does not add extra polls while healthy, and nothing listens after stop()', async () => {
      const run = vi.fn().mockResolvedValue(undefined)
      const stop = startBackoffPoll({ run, immediate: true })
      await flush()
      window.dispatchEvent(new Event('focus'))
      await flush()
      expect(run).toHaveBeenCalledTimes(1)
      stop()

      const run2 = vi.fn().mockRejectedValue(new Error(SIGNED_OUT_BODY))
      const stop2 = startBackoffPoll({ run: run2, immediate: true })
      await flush()
      stop2()
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new Event('pageshow'))
      await flush()
      expect(run2).toHaveBeenCalledTimes(1)
    })
  })

  describe('one run() in flight at a time, whatever triggered it', () => {
    it('a visible resume while the hidden-tick timer is pending: the old timer does not start a second run', async () => {
      let release: () => void = () => {}
      const run = vi.fn().mockImplementation(() => new Promise<void>((r) => { release = r }))
      const stop = startBackoffPoll({ run })
      setHidden(true)
      await advance(POLL_BASE_MS) // hidden tick: skips the work, reschedules at +POLL_BASE_MS
      expect(run).not.toHaveBeenCalled()
      await advance(POLL_BASE_MS / 2)
      setHidden(false)
      document.dispatchEvent(new Event('visibilitychange')) // attempt A starts; the rescheduled timer is still pending
      await flush()
      expect(run).toHaveBeenCalledTimes(1)
      await advance(POLL_BASE_MS) // well past when the old timer would have fired
      expect(run).toHaveBeenCalledTimes(1) // A is still in flight: no second concurrent run
      release()
      await flush()
      stop()
    })

    it('after the slow attempt settles exactly one next timer is scheduled (no double cadence)', async () => {
      const resolvers: Array<() => void> = []
      const run = vi.fn().mockImplementation(() => new Promise<void>((r) => { resolvers.push(r) }))
      const stop = startBackoffPoll({ run })
      setHidden(true)
      await advance(POLL_BASE_MS)
      await advance(POLL_BASE_MS / 2)
      setHidden(false)
      document.dispatchEvent(new Event('visibilitychange'))
      await flush()
      await advance(POLL_BASE_MS) // the old timer's moment passes while A runs
      expect(run).toHaveBeenCalledTimes(1)
      resolvers[0]() // A settles; one timer is scheduled from here
      await flush()
      await advance(POLL_BASE_MS - 1)
      expect(run).toHaveBeenCalledTimes(1) // nothing sooner than one interval after A
      await advance(1)
      expect(run).toHaveBeenCalledTimes(2) // exactly one more call
      resolvers[1]()
      await flush()
      await advance(POLL_BASE_MS)
      expect(run).toHaveBeenCalledTimes(3) // and the cadence stays single, not doubled
      stop()
    })

    it('an older success cannot be overtaken by a signed-out rejection that never starts (no false stale flip)', async () => {
      let release: () => void = () => {}
      const run = vi
        .fn()
        .mockImplementationOnce(() => new Promise<void>((r) => { release = r })) // A: slow success
        .mockRejectedValue(new Error(SIGNED_OUT_BODY)) // B: would be the signed-out rejection
      const onStaleChange = vi.fn()
      const stop = startBackoffPoll({ run, onStaleChange })
      setHidden(true)
      await advance(POLL_BASE_MS)
      await advance(POLL_BASE_MS / 2)
      setHidden(false)
      document.dispatchEvent(new Event('visibilitychange'))
      await flush()
      await advance(POLL_BASE_MS) // B's timer would fire here
      expect(run).toHaveBeenCalledTimes(1)
      expect(onStaleChange).not.toHaveBeenCalled()
      release()
      await flush()
      expect(onStaleChange).not.toHaveBeenCalled() // A's success on a never-stale loop emits nothing
      stop()
    })

    it.each(['focus', 'pageshow'])(
      'a window %s while signed out and an attempt is in flight does not start a second run',
      async (evt) => {
        let release: () => void = () => {}
        const run = vi
          .fn()
          .mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
          .mockImplementation(() => new Promise<void>((r) => { release = r }))
        const stop = startBackoffPoll({ run, immediate: true })
        await flush()
        expect(run).toHaveBeenCalledTimes(1) // now signed out
        window.dispatchEvent(new Event(evt))
        await flush()
        expect(run).toHaveBeenCalledTimes(2) // the wake attempt, slow
        window.dispatchEvent(new Event(evt))
        document.dispatchEvent(new Event('visibilitychange'))
        await flush()
        expect(run).toHaveBeenCalledTimes(2) // no overlap while it is in flight
        release()
        await flush()
        stop()
      },
    )
  })
})
