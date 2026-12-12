// lib/monitoring/pre-init-capture.ts
//
// Temporary pre-init error capture: buffers uncaught errors/rejections until
// the lazy Sentry SDK is ready, then removes itself and replays the buffer.
//
// Why teardown happens inside the ready callback (NOT on the idle timer):
// the SDK can be loaded EARLY by app/global-error.tsx (a render crash before
// the idle callback fires). Tying teardown to "Sentry became ready" — by
// whoever triggered the load — closes the window where Sentry's own
// globalHandlers and these listeners were BOTH attached, which double-
// reported any error thrown between an early init and the idle-time flush.
// (Sentry's default `dedupe` integration only drops back-to-back duplicates,
// so it did not reliably cover that window.)
//
// The `target` / `kickLoad` / `onReady` indirection exists so the teardown
// and replay-order semantics are unit-testable without jsdom event quirks
// (jsdom has no PromiseRejectionEvent constructor).

import { createPreInitBuffer } from './pre-init-buffer'

type ErrorEventLike = { error?: unknown; message?: string }
type RejectionEventLike = { reason?: unknown }

export type CaptureTarget = {
  addEventListener(type: string, cb: (e: Event) => void): void
  removeEventListener(type: string, cb: (e: Event) => void): void
}

export function installPreInitCapture(opts: {
  target: CaptureTarget
  /** Begin (or retry) loading the SDK — called on every buffered error. */
  kickLoad: () => void
  /** Register a callback fired exactly once, when the SDK has initialized. */
  onReady: (cb: (sentry: { captureException(e: unknown): unknown }) => void) => void
}): void {
  const { target, kickLoad, onReady } = opts
  const buffer = createPreInitBuffer()

  const onError = (e: Event) => {
    const ee = e as unknown as ErrorEventLike
    buffer.push(ee.error ?? ee.message)
    // An uncaught error is the strongest possible signal that we need the
    // SDK *now* — don't wait for the idle callback (the tab may be closed
    // before it fires, losing the event).
    kickLoad()
  }
  const onRejection = (e: Event) => {
    buffer.push((e as unknown as RejectionEventLike).reason)
    kickLoad()
  }

  target.addEventListener('error', onError)
  target.addEventListener('unhandledrejection', onRejection)

  onReady((sentry) => {
    target.removeEventListener('error', onError)
    target.removeEventListener('unhandledrejection', onRejection)
    for (const err of buffer.drain()) sentry.captureException(err)
  })
}
