// lib/monitoring/pre-init-buffer.ts
//
// Bounded FIFO buffer for errors thrown before the lazy Sentry SDK loads.
// Pure (no DOM, no Sentry imports) so it is unit-testable and adds nothing
// to the instrumentation-client entry beyond these few lines.
//
// The cap exists because the SDK load can fail outright (offline first
// visit, blocked network) — without a cap, an error-looping page would
// grow the buffer for the lifetime of the session.

export const PRE_INIT_BUFFER_CAP = 25

export type PreInitBuffer = {
  /** Add an item; silently dropped once the cap is reached. */
  push(item: unknown): void
  /** Return all items in insertion order and empty the buffer. */
  drain(): unknown[]
  size(): number
}

export function createPreInitBuffer(cap: number = PRE_INIT_BUFFER_CAP): PreInitBuffer {
  const items: unknown[] = []
  return {
    push(item) {
      if (items.length < cap) items.push(item)
    },
    drain() {
      return items.splice(0)
    },
    size() {
      return items.length
    },
  }
}
