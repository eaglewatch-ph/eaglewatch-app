'use client'

// Shared by the Active and Resolved notice screens. After a save, the page re-reads its rows through safeRefresh. When the reachability probe
// answers 'unreachable' nothing is refreshed, the row transition ends, and the stale row's old action (say "Mark delivered" after a saved
// return) would be clickable again on data that no longer matches the server. So the screen holds its row actions locked from that moment until
// the next rows prop arrives (the refresh landing, however late: the toast's Retry, the `online` retry or the settler).

import { useState } from 'react'
import type { SafeRefreshResult } from '@/lib/ui/safe-refresh'

export function useAwaitFreshRows<T>(rows: T[]): {
  /** True while the rows on screen are the ones a save was made against and no newer ones have arrived. */
  awaitingFresh: boolean
  /** Call with a safeRefresh result after a successful save: 'unreachable' (no refresh happened) starts the hold. */
  noteRefreshResult: (result: SafeRefreshResult | void) => void
} {
  // The `rows` array a save was made against. Each router.refresh() hands the client a NEW array, so identity alone says "fresh rows have landed".
  const [staleRows, setStaleRows] = useState<T[] | null>(null)
  return {
    awaitingFresh: staleRows !== null && staleRows === rows,
    // `rows` here is the one this render's closure was built from: if fresh rows already arrived, it no longer matches and nothing locks.
    noteRefreshResult: (result) => { if (result === 'unreachable') setStaleRows(rows) },
  }
}
