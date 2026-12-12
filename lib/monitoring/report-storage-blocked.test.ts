/**
 * This module is browser-only (requestIdleCallback, window.setTimeout) and the
 * tests drive a throwing localStorage getter, so it needs a real DOM despite
 * being a .test.ts — see the environment split in vitest.config.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  reportStorageBlocked,
  _resetStorageBlockedReportForTests,
} from './report-storage-blocked'

const captureExceptionLazy = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('./sentry-lazy', () => ({ captureExceptionLazy }))

const ORIGINAL_LS = Object.getOwnPropertyDescriptor(window, 'localStorage')!
const ORIGINAL_SS = Object.getOwnPropertyDescriptor(window, 'sessionStorage')!

/** Run the idle callback synchronously so the assertions don't have to wait. */
function runIdleInline() {
  ;(window as unknown as { requestIdleCallback: (cb: () => void) => number }).requestIdleCallback =
    ((cb: () => void) => { cb(); return 0 }) as never
}

const BLOCKED = { storageBlocked: true, cookiesBlocked: false, surface: 'in-app' } as const

beforeEach(() => {
  _resetStorageBlockedReportForTests()
  captureExceptionLazy.mockClear()
  runIdleInline()
})

afterEach(() => {
  Object.defineProperty(window, 'localStorage', ORIGINAL_LS)
  Object.defineProperty(window, 'sessionStorage', ORIGINAL_SS)
  delete (window as unknown as Record<string, unknown>).requestIdleCallback
  vi.restoreAllMocks()
})

describe('reportStorageBlocked', () => {
  it('says nothing when neither cookies nor storage are blocked', () => {
    reportStorageBlocked({ storageBlocked: false, cookiesBlocked: false, surface: 'signin' })
    expect(captureExceptionLazy).not.toHaveBeenCalled()
  })

  it('reports a warning tagged so the conditions can be counted separately', () => {
    reportStorageBlocked({ storageBlocked: true, cookiesBlocked: true, surface: 'signin' })
    expect(captureExceptionLazy).toHaveBeenCalledTimes(1)
    const [err, ctx] = captureExceptionLazy.mock.calls[0] as unknown as [
      Error,
      { level: string; tags: Record<string, string> },
    ]
    expect(err.name).toBe('SiteDataBlocked')
    expect(ctx.level).toBe('warning')
    expect(ctx.tags).toMatchObject({
      site_data_blocked: 'true',
      storage_blocked: 'true',
      cookies_blocked: 'true',
      surface: 'signin',
    })
  })

  it('distinguishes storage-only from cookies-only — they are different faults', () => {
    reportStorageBlocked({ storageBlocked: true, cookiesBlocked: false, surface: 'in-app' })
    const [, ctx] = captureExceptionLazy.mock.calls[0] as unknown as [Error, { tags: Record<string, string> }]
    expect(ctx.tags.storage_blocked).toBe('true')
    expect(ctx.tags.cookies_blocked).toBe('false')
  })

  it('keeps ONE Sentry group — the message does not vary by condition', () => {
    reportStorageBlocked({ storageBlocked: true, cookiesBlocked: false, surface: 'signin' })
    _resetStorageBlockedReportForTests()
    reportStorageBlocked({ storageBlocked: false, cookiesBlocked: true, surface: 'in-app' })
    const [a] = captureExceptionLazy.mock.calls[0] as unknown as [Error]
    const [b] = captureExceptionLazy.mock.calls[1] as unknown as [Error]
    expect(a.message).toBe(b.message)
  })

  it('fires at most once per page load however many times it is called', () => {
    reportStorageBlocked(BLOCKED)
    reportStorageBlocked(BLOCKED)
    reportStorageBlocked({ storageBlocked: true, cookiesBlocked: true, surface: 'signin' })
    expect(captureExceptionLazy).toHaveBeenCalledTimes(1)
  })

  it('latches even when the first call is still queued on idle', () => {
    // The banner mounts on the shell AND can mount again on a nested surface
    // before the first idle callback has run. Latching at call time, not at
    // send time, is what keeps that to one event.
    const queued: Array<() => void> = []
    ;(window as unknown as { requestIdleCallback: (cb: () => void) => number }).requestIdleCallback =
      ((cb: () => void) => { queued.push(cb); return 0 }) as never
    reportStorageBlocked(BLOCKED)
    reportStorageBlocked(BLOCKED)
    expect(queued).toHaveLength(1)
    queued[0]()
    expect(captureExceptionLazy).toHaveBeenCalledTimes(1)
  })

  it('never reads storage — that would be self-defeating on a denied origin', () => {
    // If this module ever probed storage itself it would throw on exactly the
    // devices it exists to observe, and the report would never be sent.
    const denied = {
      configurable: true,
      get() { throw new DOMException('Access is denied for this document.', 'SecurityError') },
    }
    Object.defineProperty(window, 'localStorage', denied)
    Object.defineProperty(window, 'sessionStorage', denied)
    expect(() => reportStorageBlocked(BLOCKED)).not.toThrow()
    expect(captureExceptionLazy).toHaveBeenCalledTimes(1)
  })

  it('survives a Sentry path that throws synchronously', () => {
    captureExceptionLazy.mockImplementationOnce(() => { throw new Error('sentry chunk failed') })
    expect(() => reportStorageBlocked(BLOCKED)).not.toThrow()
  })

  it('survives a Sentry path that rejects', async () => {
    captureExceptionLazy.mockImplementationOnce(() => Promise.reject(new Error('offline')))
    const rejections: unknown[] = []
    const onRejection = (e: PromiseRejectionEvent) => { rejections.push(e.reason); e.preventDefault() }
    window.addEventListener('unhandledrejection', onRejection)
    try {
      reportStorageBlocked(BLOCKED)
      await Promise.resolve()
      await Promise.resolve()
      expect(rejections).toEqual([])
    } finally {
      window.removeEventListener('unhandledrejection', onRejection)
    }
  })

  it('survives a browser whose requestIdleCallback itself throws', () => {
    // Covers the OUTER try/catch. Without a test that reaches it, that catch is
    // untested defence — and this function is called from a render path, where
    // an escaping throw is exactly the class of failure the whole feature is
    // about. An instrumented or hardened browser can make this scheduler throw.
    ;(window as unknown as { requestIdleCallback: () => number }).requestIdleCallback =
      (() => { throw new TypeError('requestIdleCallback is gone') }) as never
    expect(() => reportStorageBlocked(BLOCKED)).not.toThrow()
  })

  it('falls back to a timeout where requestIdleCallback is unsupported', () => {
    vi.useFakeTimers()
    delete (window as unknown as Record<string, unknown>).requestIdleCallback
    reportStorageBlocked(BLOCKED)
    expect(captureExceptionLazy).not.toHaveBeenCalled() // deferred, not inline
    vi.runAllTimers()
    expect(captureExceptionLazy).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
  })
})
