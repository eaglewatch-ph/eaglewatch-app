'use client'

import { useEffect, useState } from 'react'
import type { StoreFacts, TerritoryRollup } from '@/lib/sa-territories/types'

/**
 * What a server promise settles to; null until then. Resolved in an effect, never with use(): a proposal switch is a
 * transition, and suspending on the new promise would hold the whole page back. The previous answer stays until the new
 * one arrives, and a superseded promise is ignored. `failed` must be a stable value.
 */
function useSettled<T>(promise: Promise<T> | undefined, failed: T): T | null {
  const [value, setValue] = useState<T | null>(null)
  useEffect(() => {
    if (!promise) return
    let stale = false
    // Two arguments, not .catch(): a promise passed from the server only promises `then`.
    promise.then(
      (next) => {
        if (!stale) setValue(() => next)
      },
      () => {
        if (!stale) setValue(() => failed)
      },
    )
    return () => {
      stale = true
    }
  }, [promise, failed])
  return value
}

const ROLLUP_FAILED: TerritoryRollup = { ok: false }

/** The roll-up (hours, guards). */
export const useRollup = (promise: Promise<TerritoryRollup> | undefined) => useSettled(promise, ROLLUP_FAILED)

/** The whole read of the store facts was lost: which stores it covered is unknown. */
export const FACTS_FAILED: StoreFacts = { scope: 'own', storeIds: [], lastInspection: { ok: false }, soundoffsToday: { ok: false } }

/** Last inspection and today's sound-offs per store; undefined when the page sends none. */
export function useStoreFacts(promise: Promise<StoreFacts> | undefined): StoreFacts | null | undefined {
  const facts = useSettled(promise, FACTS_FAILED)
  return promise ? facts : undefined
}
