'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

/** How many times a payload that disagrees with our own newest write is answered with another refresh
 *  before the server is trusted anyway (a third party may really have changed the value). */
export const STALE_REFRESH_LIMIT = 3

/**
 * A server-rendered value this component also writes (a group's name, its reliever), painted from the
 * action's result and then confirmed by `router.refresh()`.
 *
 * Without this, any RSC payload overwrote the local value. A refresh started by an EARLIER write (Save)
 * is rendered before a LATER one (Clear) committed, and when its payload lands after the later write
 * painted it re-showed the old value with nothing left to correct it (#1601). Rule: the newest local
 * write wins until the server shows that same value. A payload that disagrees is stale, so it is not
 * painted and one more refresh is asked for (which reads the database after the write). After
 * STALE_REFRESH_LIMIT such answers the server value is accepted: that is a real change by someone else.
 *
 * A matching payload does not disarm us while an earlier write's refresh may still be on its way: every write
 * owes one payload, each payload received pays one back (the corrective refresh replaces the stale one it answers),
 * and only when nothing is owed does the server value rule again. So a confirming payload followed by an older,
 * late one is still caught. The router may also drop a superseded refresh, so an owed payload can never come: once a
 * payload matching the newest write has arrived, a later mismatch gets ONE corrective refresh (enough to catch an older
 * late payload), after which the server value is accepted as a change by someone else.
 *
 * `payload` is the server-rendered object the value came from. It changes with every payload, so a
 * corrective refresh that returns the same value as the stale one is still observed.
 */
export function useWriteWins<T>(
  serverValue: T,
  key: unknown,
  payload: unknown,
  refresh: () => void,
): [T, (written: T) => void] {
  const [value, setValue] = useState<T>(serverValue)
  const expected = useRef<{ value: T; stale: number; owed: number; confirmed: boolean } | null>(null)
  const lastKey = useRef(key)
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh

  useEffect(() => {
    if (lastKey.current !== key) { lastKey.current = key; expected.current = null }   // another group: nothing of ours applies
    const mine = expected.current
    if (mine) {
      if (serverValue !== mine.value) {
        if (mine.stale < (mine.confirmed ? 1 : STALE_REFRESH_LIMIT)) {
          mine.stale += 1
          refreshRef.current()   // keep painting our write; ask for a payload rendered after it
          return
        }
      } else if (--mine.owed > 0) {
        mine.confirmed = true
        mine.stale = 0
        return   // matched, but an older write's refresh is still due: stay armed
      }
    }
    expected.current = null
    setValue(serverValue)
  }, [serverValue, key, payload])

  const write = useCallback((written: T) => {
    expected.current = { value: written, stale: 0, owed: (expected.current?.owed ?? 0) + 1, confirmed: false }
    setValue(written)
  }, [])

  return [value, write]
}
