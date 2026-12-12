// lib/doc201/movement.ts
// Movement Summary reconciliation math for the admin Expiring Files Overview.
// Pure — no Supabase. Inputs are the two most recent COMMITTED batches'
// stats.totalExpiredActiveScope plus the latest batch's event rows (slim).
//
// leftScope is the reconciliation residual (PR1 stored no left-scope stat):
//   leftScope = prevTotal + newlyExpired + backlogAdded − renewedCleared − currentTotal
// It is normally guards LEAVING active scope (terminal / departed), but as a
// residual it absorbs ANY expired-total change not captured by the three
// tracked event kinds — including terminal guards RE-ENTERING active scope
// with an untouched already-expired record (no event is generated, so
// currentTotal rises unaccounted) and out-of-pipeline record edits — and it
// CAN therefore be negative. The last reconciliation row's label is
// sign-aware for that case.
// renewedCleared counts renewals that actually moved a doc out of the expired
// set (old expiry past at import date AND new expiry not past) — a renewal
// that lands on another past date leaves the expired total unchanged, so
// counting it would unbalance the reconciliation.

export interface MovementEventSlim {
  employeeId: string
  kind: 'renewed' | 'newly_expired' | 'new_record'
  oldExpiry: string | null
  newExpiry: string | null
}

export interface MovementReconciliationRow {
  label: string
  /** Signed delta this row applies; null for the baseline row. */
  delta: number | null
  /** Running expired total after applying this row. */
  running: number
}

export interface MovementSummary {
  prevTotal: number
  currentTotal: number
  netChange: number
  renewedDocs: number
  renewedGuards: number
  renewedClearedDocs: number
  newlyExpiredDocs: number
  newlyExpiredGuards: number
  backlogDocs: number
  backlogGuards: number
  /** Reconciliation residual — usually guards that left active scope, but absorbs any untracked expired-total change (re-entries, out-of-pipeline edits) and can be negative. */
  leftScope: number
  reconciliation: MovementReconciliationRow[]
}

export function computeMovementSummary(
  prev: { totalExpired: number },
  curr: { totalExpired: number },
  latestBatchEvents: MovementEventSlim[],
  importDate: string, // YYYY-MM-DD (batch file_date, else PHT date of imported_at)
): MovementSummary {
  const renewed = latestBatchEvents.filter((e) => e.kind === 'renewed')
  const newlyExpired = latestBatchEvents.filter((e) => e.kind === 'newly_expired')
  const backlog = latestBatchEvents.filter(
    (e) => e.kind === 'new_record' && e.newExpiry != null && e.newExpiry < importDate,
  )
  const renewedCleared = renewed.filter(
    (e) => e.oldExpiry != null && e.oldExpiry < importDate && e.newExpiry != null && e.newExpiry >= importDate,
  )
  const distinct = (evs: MovementEventSlim[]) => new Set(evs.map((e) => e.employeeId)).size

  const leftScope =
    prev.totalExpired + newlyExpired.length + backlog.length - renewedCleared.length - curr.totalExpired

  let running = prev.totalExpired
  const reconciliation: MovementReconciliationRow[] = [
    { label: 'Expired total at previous import', delta: null, running },
  ]
  const push = (label: string, delta: number) => {
    running += delta
    reconciliation.push({ label, delta, running })
  }
  push('Newly expired since previous import', +newlyExpired.length)
  push('Backlog added (new guards / new records already expired)', +backlog.length)
  push('Renewed out of the expired set', -renewedCleared.length)
  push(
    leftScope >= 0
      ? 'Left active scope (terminal / departed guards)'
      : 'Re-entered scope / other adjustments',
    -leftScope,
  )

  return {
    prevTotal: prev.totalExpired,
    currentTotal: curr.totalExpired,
    netChange: curr.totalExpired - prev.totalExpired,
    renewedDocs: renewed.length,
    renewedGuards: distinct(renewed),
    renewedClearedDocs: renewedCleared.length,
    newlyExpiredDocs: newlyExpired.length,
    newlyExpiredGuards: distinct(newlyExpired),
    backlogDocs: backlog.length,
    backlogGuards: distinct(backlog),
    leftScope,
    reconciliation,
  }
}
