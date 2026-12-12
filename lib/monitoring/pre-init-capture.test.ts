// lib/monitoring/pre-init-capture.test.ts
import { describe, it, expect, vi } from 'vitest'
import { installPreInitCapture } from './pre-init-capture'

type Handler = (e: Event) => void
type SentryLike = { captureException(e: unknown): unknown }

function fakeTarget() {
  const listeners = new Map<string, Set<Handler>>()
  return {
    addEventListener(type: string, cb: Handler) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(cb)
    },
    removeEventListener(type: string, cb: Handler) {
      listeners.get(type)?.delete(cb)
    },
    emit(type: string, e: object) {
      for (const cb of [...(listeners.get(type) ?? [])]) cb(e as Event)
    },
    count(type: string) {
      return listeners.get(type)?.size ?? 0
    },
  }
}

describe('installPreInitCapture', () => {
  it('buffers pre-ready errors and replays them in order once Sentry is ready', () => {
    const target = fakeTarget()
    let ready: ((s: SentryLike) => void) | undefined
    const captured: unknown[] = []
    installPreInitCapture({
      target,
      kickLoad: () => {},
      onReady: (cb) => { ready = cb },
    })
    target.emit('error', { error: new Error('first') })
    target.emit('unhandledrejection', { reason: 'second' })
    expect(captured).toEqual([])

    ready!({ captureException: (e) => captured.push(e) })
    expect(captured.map((e) => (e instanceof Error ? e.message : e))).toEqual([
      'first',
      'second',
    ])
  })

  it('removes its listeners inside the ready callback so post-ready errors are never double-reported', () => {
    const target = fakeTarget()
    let ready: ((s: SentryLike) => void) | undefined
    const captured: unknown[] = []
    installPreInitCapture({ target, kickLoad: () => {}, onReady: (cb) => { ready = cb } })

    expect(target.count('error')).toBe(1)
    expect(target.count('unhandledrejection')).toBe(1)

    ready!({ captureException: (e) => captured.push(e) })
    expect(target.count('error')).toBe(0)
    expect(target.count('unhandledrejection')).toBe(0)

    // An error after ready is Sentry globalHandlers' job — nothing buffered here.
    target.emit('error', { error: new Error('late') })
    expect(captured).toEqual([])
  })

  it('kicks the SDK load on the first buffered error instead of waiting for idle', () => {
    const target = fakeTarget()
    const kickLoad = vi.fn()
    installPreInitCapture({ target, kickLoad, onReady: () => {} })
    target.emit('error', { error: new Error('boom') })
    expect(kickLoad).toHaveBeenCalledTimes(1)
    target.emit('unhandledrejection', { reason: 'again' })
    expect(kickLoad).toHaveBeenCalledTimes(2)
  })

  it('falls back to the event message when no error object is present (cross-origin "Script error.")', () => {
    const target = fakeTarget()
    let ready: ((s: SentryLike) => void) | undefined
    const captured: unknown[] = []
    installPreInitCapture({ target, kickLoad: () => {}, onReady: (cb) => { ready = cb } })
    target.emit('error', { message: 'Script error.' })
    ready!({ captureException: (e) => captured.push(e) })
    expect(captured).toEqual(['Script error.'])
  })
})
