// lib/dashboard/pins-event.ts
//
// Cross-surface sync for "My Sites" pins (pattern: lib/guard-lang.ts
// CHANGE_EVENT). Every surface that WRITES a pin — the star on the detachment
// page, the Cmd-K palette's unpin — calls dispatchPinsChanged() after a
// successful write; every surface that SHOWS pins client-side (the star, the
// palette's cached Pinned list, the detachments map's cached My-Sites rows)
// subscribes with onPinsChanged() and updates or invalidates itself.
//
// A component that was unmounted when the change happened cannot hear the
// event, so a module-level version counter is bumped on every dispatch: a
// component that cached data at version N compares getPinsVersion() on mount
// and treats the cache as stale when it moved. The counter lives only in this
// browser tab's JS heap (reset by a full reload — which also drops every
// module cache that would need it).
//
// Client-safe: no server deps, SSR-safe (window guarded).

export const PINS_CHANGED_EVENT = 'eaglewatch:pins-changed'

export interface PinsChangedDetail {
  id: string
  pinned: boolean
}

let pinsVersion = 0

/** Monotonic count of pin changes dispatched in this tab. */
export function getPinsVersion(): number {
  return pinsVersion
}

export function dispatchPinsChanged(detail: PinsChangedDetail): void {
  pinsVersion += 1
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<PinsChangedDetail>(PINS_CHANGED_EVENT, { detail }))
}

/** Subscribe to pin changes. Returns the unsubscribe function. */
export function onPinsChanged(cb: (detail: PinsChangedDetail) => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const handler = (e: Event) => {
    const detail = (e as CustomEvent<PinsChangedDetail>).detail
    if (detail && typeof detail.id === 'string') cb(detail)
  }
  window.addEventListener(PINS_CHANGED_EVENT, handler)
  return () => window.removeEventListener(PINS_CHANGED_EVENT, handler)
}
