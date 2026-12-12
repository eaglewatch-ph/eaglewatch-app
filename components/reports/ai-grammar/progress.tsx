'use client'
// Shared progress primitives for the AI grammar surfaces (panel, filing step): an indeterminate
// "AI is checking" bar and an elapsed-seconds counter.
//
// CLOCK RULE (CLAUDE.md invariant 5): no client file reads the clock. The elapsed counter is driven
// by ONE module-level ticker that only COUNTS its own 1 s intervals — `tick` is a plain integer,
// never a timestamp — so N mounted panels share a single interval, and an inactive panel (null
// token) subscribes to nothing.
import { useCallback, useState, useSyncExternalStore } from 'react'
import { cn } from '@/lib/utils'

/** After this many seconds a check is "slow": surfaces may add a calm "still working" line. */
export const SLOW_AFTER_SECONDS = 20

let tick = 0
const subscribers = new Set<() => void>()
let timer: ReturnType<typeof setInterval> | null = null

/** Subscribe to the shared 1 s ticker. The interval runs only while at least one subscriber exists;
 *  `tick` keeps its value when it stops, so a later subscriber starts from the same count. */
export function subscribeTick(cb: () => void): () => void {
  subscribers.add(cb)
  if (timer === null) {
    timer = setInterval(() => {
      tick += 1
      for (const s of [...subscribers]) s()
    }, 1000)
  }
  return () => {
    subscribers.delete(cb)
    if (subscribers.size === 0 && timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }
}

/** The ticker's current count (tests; `useElapsedSeconds` reads it through useSyncExternalStore). */
export function getTick(): number {
  return tick
}

const noop = () => {}

/** Whole seconds since `token` became the current non-null value (0 while `token` is null). A new
 *  token restarts the count. */
export function useElapsedSeconds(token: string | null): number {
  const active = token !== null
  const subscribe = useCallback((cb: () => void) => (active ? subscribeTick(cb) : noop), [active])
  const now = useSyncExternalStore(subscribe, getTick, () => 0)
  // The start mark is taken by adjusting state during render (React's documented pattern for
  // "reset state when a prop changes"): no effect, no ref read in render, no clock.
  const [start, setStart] = useState({ token, at: now })
  if (start.token !== token) setStart({ token, at: now })
  if (token === null || start.token !== token) return 0
  return Math.max(0, now - start.at)
}

/** Indeterminate bar: "working, no idea how long". No aria-valuenow/min/max on purpose — a progressbar
 *  without them is announced as indeterminate. Under prefers-reduced-motion the bar is still and
 *  full-width (Tailwind variants only; no JS matchMedia, which would mismatch on hydration). */
export function AiCheckingBar({ compact = false, label = 'AI is checking the wording' }: { compact?: boolean; label?: string }) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      data-ai-checking-bar
      className={cn('relative w-full overflow-hidden rounded-full bg-violet-100', compact ? 'h-1' : 'h-1.5')}
    >
      <div className="absolute inset-y-0 left-0 w-1/3 rounded-full bg-violet-500 motion-safe:animate-ai-indeterminate motion-reduce:w-full motion-reduce:animate-none motion-reduce:bg-violet-300" />
    </div>
  )
}

/** "12s" once at least a second has passed. Callers must NEVER render this inside a live region
 *  (role=status / aria-live): it changes every second and would be announced every second. */
export function ElapsedSeconds({ seconds }: { seconds: number }) {
  if (seconds < 1) return null
  return <span className="tabular-nums text-xs text-gray-500" data-ai-elapsed>{seconds}s</span>
}
