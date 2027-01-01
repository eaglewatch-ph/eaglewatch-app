'use client'

import { useEffect, useState } from 'react'
import type { TerritoryRollup } from '@/lib/sa-territories/types'

/**
 * The roll-up (hours, guards) once it arrives; null until then. Resolved in an effect, never with use(): a proposal switch is
 * a transition, and suspending on the new promise would hold the whole page back. The previous numbers stay until the new
 * ones arrive, and a superseded promise is ignored.
 */
export function useRollup(promise: Promise<TerritoryRollup> | undefined): TerritoryRollup | null {
  const [rollup, setRollup] = useState<TerritoryRollup | null>(null)
  useEffect(() => {
    if (!promise) return
    let stale = false
    // Two arguments, not .catch(): a promise passed from the server only promises `then`.
    promise.then(
      (next) => {
        if (!stale) setRollup(next)
      },
      () => {
        if (!stale) setRollup({ ok: false })
      },
    )
    return () => {
      stale = true
    }
  }, [promise])
  return rollup
}
