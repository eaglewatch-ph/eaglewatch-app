'use client'
// One definition of "is this tab visible", shared by every visibilitychange consumer that used to hand-roll it
// (lib/hooks/useDashboardRealtime.tsx, the two showcase realtime feeds, the supervisor inbox).

import { useEffect, useRef, useSyncExternalStore } from 'react'

export type PageVisibility = 'visible' | 'hidden'

const read = (): PageVisibility =>
  typeof document !== 'undefined' && document.visibilityState === 'visible' ? 'visible' : 'hidden'

/** For code that lives inside a useEffect and closes over effect-local state: add the listener, get the remover.
 *  Anything but 'visible' (hidden, legacy prerender) reports 'hidden', matching the old `=== 'visible'` / else split. */
export function onPageVisibilityChange(cb: (state: PageVisibility) => void): () => void {
  const onChange = () => cb(read())
  document.addEventListener('visibilitychange', onChange)
  return () => document.removeEventListener('visibilitychange', onChange)
}

const SERVER_SNAPSHOT: PageVisibility = 'visible'
const subscribe = (notify: () => void) => onPageVisibilityChange(notify)

/** Current visibility ('visible' on the server and for the first hydration render), plus optional change callbacks.
 *  The callbacks are read through a ref, so passing fresh inline closures every render never resubscribes. This hook
 *  re-renders its caller on every tab switch — code that must not (a context provider) uses onPageVisibilityChange. */
export function usePageVisible(onVisible?: () => void, onHidden?: () => void): PageVisibility {
  const ref = useRef({ onVisible, onHidden })
  useEffect(() => { ref.current = { onVisible, onHidden } }) // no deps: always the latest callbacks
  useEffect(() => onPageVisibilityChange((state) => {
    if (state === 'visible') ref.current.onVisible?.()
    else ref.current.onHidden?.()
  }), [])
  return useSyncExternalStore(subscribe, read, () => SERVER_SNAPSHOT)
}
