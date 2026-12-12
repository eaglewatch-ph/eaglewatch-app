// lib/dmc/drift-summary.ts
// Pure helpers for the nightly DMC drift sweep. No DB and no server-only deps,
// so the cron route and unit tests can both call them.
import type { DriftReport } from './drift'

export type DriftState = 'in_sync' | 'drifted' | 'not_verifiable'

/** What a single document's check produced.
 *  - `checked`         — the diff ran; `report.hasDrift` decides the state.
 *  - `not_verifiable`  — STRUCTURAL: a >12h supplement, no snapshot rows, or a
 *                        snapshot row with a null guard_id. Re-running cannot
 *                        help, so the result is stamped and we move on.
 *  - `failed`          — TRANSIENT: a read errored. Different on purpose (see
 *                        summarizeDriftForRow). */
export type DriftOutcome =
  | { kind: 'checked'; report: DriftReport }
  | { kind: 'not_verifiable'; reason: string }
  | { kind: 'failed'; reason: string }

export type DriftColumns = {
  drift_state: DriftState
  drift_total_delta: number | null
  drift_guard_days: number | null
  drift_added: number | null
  drift_removed: number | null
  drift_error: string | null
  drift_checked_at: string
}

/** The columns to write for one outcome.
 *
 *  🚨 A `failed` outcome returns ONLY the error — no state and no
 *  `drift_checked_at`. The row therefore keeps its last known-good answer with
 *  a visibly ageing timestamp instead of a fresh lie, and because
 *  `drift_checked_at` did not advance it sorts to the front of the next run
 *  (the sweep orders by `drift_checked_at NULLS FIRST`). Retry is free. */
export function summarizeDriftForRow(
  outcome: DriftOutcome,
  now: string,
): DriftColumns | { drift_error: string } {
  if (outcome.kind === 'failed') return { drift_error: outcome.reason }

  if (outcome.kind === 'not_verifiable') {
    return {
      drift_state: 'not_verifiable',
      drift_total_delta: null,
      drift_guard_days: null,
      drift_added: null,
      drift_removed: null,
      drift_error: outcome.reason,
      drift_checked_at: now,
    }
  }

  const r = outcome.report
  return {
    // `hasDrift` is deliberately wider than `!inSync` — it also catches a
    // stored total disagreeing with per-date cells that all match.
    drift_state: r.hasDrift ? 'drifted' : 'in_sync',
    drift_total_delta: r.totalDelta,
    drift_guard_days: r.changedGuardDays,
    drift_added: r.addedGuards.length,
    drift_removed: r.removedGuards.length,
    drift_error: null,
    drift_checked_at: now,
  }
}

/** Order-independent fingerprint of the currently-drifted document set. */
export function driftFingerprint(driftedIds: string[]): string {
  return [...new Set(driftedIds)].sort().join(',')
}

export type DriftDigestDecision = { fire: boolean; fingerprint: string; newIds: string[] }

/** Fire only when the drifted set GAINS a member. A set that merely shrinks is
 *  good news and stays silent, but the cursor still advances so a chart that
 *  drifts again later re-alerts. */
export function decideDriftDigest(
  driftedIds: string[],
  lastFingerprint: string,
): DriftDigestDecision {
  const fingerprint = driftFingerprint(driftedIds)
  const known = new Set(lastFingerprint ? lastFingerprint.split(',') : [])
  const newIds = [...new Set(driftedIds)].filter((id) => !known.has(id)).sort()
  return { fire: newIds.length > 0, fingerprint, newIds }
}

/** Notification copy. Names up to 5 charts; the deep link rides the
 *  notification href, not inline text. */
export function buildDriftAlertMessage(
  newlyDrifted: Array<{ label: string; delta: number | null }>,
): { title: string; body: string } {
  const n = newlyDrifted.length
  const shown = newlyDrifted.slice(0, 5).map((d) => {
    const delta = d.delta == null ? '' : ` (${d.delta > 0 ? '+' : ''}${d.delta.toFixed(2)} hrs)`
    return `${d.label}${delta}`
  })
  const more = n - shown.length
  const list = shown.join(', ') + (more > 0 ? `, +${more} more` : '')
  return {
    title: `Signed DMC no longer matches the DTR: ${n} chart${n === 1 ? '' : 's'}`,
    body:
      `${n} signed Detachment Manhour Chart${n === 1 ? '' : 's'} no longer match${n === 1 ? 'es' : ''} ` +
      `the timekeeping behind ${n === 1 ? 'it' : 'them'}: ${list}. The client has already countersigned ` +
      `${n === 1 ? 'these numbers' : 'those numbers'}, so ${n === 1 ? 'it needs' : 'each one needs'} a ` +
      `decision — re-issue the chart, or accept the difference. Open the DMC dashboard to review.`,
  }
}
