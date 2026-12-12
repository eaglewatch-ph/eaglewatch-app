'use client'

import { useCallback, useState } from 'react'

// Editable drafts that follow the server per field, without remounting the form.
//
// A form seeded once from server props goes stale when router.refresh() brings new values, and keying it
// on the row (a remount) throws away every unsaved draft and the keyboard focus with it. This keeps ONE
// draft per field and reconciles it when the server's values or concurrency token change:
//   - a field whose draft still equals the PREVIOUS server value is not dirty: it takes the new value;
//   - a dirty field keeps the user's draft;
//   - after armReseed() (a stale-conflict return) the NEXT server config re-seeds every field, so the
//     inputs show the other writer's values rather than drafts built on an out-of-date row.
// Reconciled during render ("adjusting state when a prop changes"), not in an effect, so there is never a
// frame that shows the old values. Values are compared by content (JSON), so a refresh that re-sends equal
// values, as new objects, changes nothing.
type State<T> = { server: T; token: unknown; draft: T; reseed: boolean }

const same = (x: unknown, y: unknown) => Object.is(x, y) || JSON.stringify(x) === JSON.stringify(y)

export function useServerDrafts<T extends Record<string, unknown>>(server: T, token: unknown = null) {
  const [state, setState] = useState<State<T>>(() => ({ server, token, draft: server, reseed: false }))

  let current = state
  if (state.token !== token || !(Object.keys(server) as Array<keyof T>).every((k) => same(state.server[k], server[k]))) {
    const draft = { ...server }
    for (const k of Object.keys(server) as Array<keyof T>) {
      draft[k] = state.reseed || same(state.draft[k], state.server[k]) ? server[k] : state.draft[k]
    }
    current = { server, token, draft, reseed: false }
    setState(current)
  }

  const setField = useCallback(<K extends keyof T>(key: K, value: T[K]) => {
    setState((prev) => ({ ...prev, draft: { ...prev.draft, [key]: value } }))
  }, [])
  const armReseed = useCallback(() => {
    setState((prev) => (prev.reseed ? prev : { ...prev, reseed: true }))
  }, [])

  return { draft: current.draft, setField, armReseed }
}
