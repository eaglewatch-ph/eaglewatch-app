import 'server-only'

/**
 * A per-process console.error throttle for hot public paths (share pages are
 * hit by anyone holding a link; a settings outage must not log once per page
 * view). One window per tag; suppressed repeats are counted and reported on the
 * next log so the volume is still visible.
 */
export function createThrottledLogger(intervalMs: number, now: () => number = Date.now) {
  const state = new Map<string, { last: number; suppressed: number }>()
  return (tag: string, ...detail: unknown[]) => {
    const t = now()
    const s = state.get(tag)
    if (s && t - s.last < intervalMs) { s.suppressed++; return }
    const suppressed = s?.suppressed ?? 0
    state.set(tag, { last: t, suppressed: 0 })
    // log-args-ok: `tag` is the caller's constant '[share-link] …' string (every call site passes a literal); detail strings are dropped by scrubLog.
    if (suppressed > 0) console.error(tag, ...detail, { suppressed })
    // log-args-ok: same constant `tag` as the line above.
    else console.error(tag, ...detail)
  }
}
