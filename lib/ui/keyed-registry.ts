// lib/ui/keyed-registry.ts
//
// A keyed map that mounted components register into and a few readers
// subscribe to (useSyncExternalStore) — for a provider that sits ABOVE the
// page, like the shell breadcrumbs and the shortcut help screen.
//
// Why not plain useState in the provider: a page registers from an effect as
// it hydrates, while later parts of the same page are still streaming in.
// Provider state turns that registration into a new context value, React
// propagates a context change into every Suspense boundary it has not
// hydrated yet, and a boundary whose HTML has not arrived is then rendered
// from scratch on the client — while the server's copy, when it lands, stays
// parked in <div hidden id="S:N">. Every id on that part of the page then
// exists twice (Playwright: "resolved to 2 elements"). With a store, the
// provider's value never changes; only the subscribed readers re-render, and
// none of them sits above a streaming boundary.

export type KeyedRegistry<T> = {
  /** Add or replace `key`; `null` removes it. Notifies only on a real change. */
  set: (key: string, value: T | null) => void
  subscribe: (listener: () => void) => () => void
  /** Same object until the next change — safe as a useSyncExternalStore snapshot. */
  getSnapshot: () => Readonly<Record<string, T>>
}

const EMPTY: Readonly<Record<string, never>> = Object.freeze({})

/** Server render and hydration: nothing has registered yet (registrations run in effects). */
export function emptyRegistrySnapshot<T>(): Readonly<Record<string, T>> {
  return EMPTY
}

export function createKeyedRegistry<T>(): KeyedRegistry<T> {
  let entries: Readonly<Record<string, T>> = EMPTY
  const listeners = new Set<() => void>()
  return {
    set(key, value) {
      if (value === null) {
        if (!(key in entries)) return
        const next = { ...entries }
        delete next[key]
        entries = next
      } else {
        if (entries[key] === value) return
        entries = { ...entries, [key]: value }
      }
      for (const listener of [...listeners]) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: () => entries,
  }
}
