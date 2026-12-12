// lib/ui/value-store.ts
//
// A one-value store for a provider that sits ABOVE the page and derives its
// value from state that changes after mount (fetched counts, groups reporting
// from effects). Publishing that value as the context value would change it
// above the page's still-dehydrated Suspense boundaries; React then
// client-renders those boundaries and every id on the page exists twice
// (#1452; same reasoning as lib/ui/keyed-registry.ts, #1387). Instead the
// context carries this store, which never changes; readers subscribe with
// useSyncExternalStore (useStoreValue) and re-render alone.

import { useSyncExternalStore } from 'react'

export type ValueStore<T> = {
  subscribe: (listener: () => void) => () => void
  /** Same object until the next real change — safe as a useSyncExternalStore snapshot. */
  getSnapshot: () => T
  /** What the server rendered (the value from the initial props): the snapshot hydration must match. */
  getServerSnapshot: () => T
  /** Replace the value; listeners run only when `isEqual` says it really changed. */
  set: (next: T) => void
}

export function shallowEqual<T extends object>(a: T, b: T): boolean {
  const ka = Object.keys(a) as (keyof T)[]
  return ka.length === Object.keys(b).length && ka.every((k) => Object.is(a[k], b[k]))
}

export function createValueStore<T>(initial: T, isEqual: (a: T, b: T) => boolean = Object.is): ValueStore<T> {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    getSnapshot: () => snapshot,
    getServerSnapshot: () => initial,
    set(next) {
      if (isEqual(snapshot, next)) return
      snapshot = next
      for (const l of [...listeners]) l()
    },
  }
}

export function useStoreValue<T>(store: ValueStore<T>): T {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot)
}
