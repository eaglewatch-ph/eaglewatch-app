// lib/deployment-soundoff/overlay.ts
//
// Guard-keyed "open arrival" overlay. The guard's stored status stays on_duty;
// this is a DISPLAY-ONLY derived layer used by the masterlist / profile /
// deployment surfaces to show "awaiting sound-off" / "overdue". One source of
// truth: it reuses getArrivalObligations + the pure deriveArrivalState engine,
// so it can never drift from the monitor.

import {
  getArrivalObligations,
  compareArrivalUrgency,
  type ArrivalObligationRow,
} from './read'
import type { ArrivalOverlay } from './overlay-display'

// The overlay's shape and the pure redeployment rule live in overlay-display.ts (client-safe); re-exported so server importers are unchanged.
export { computeIsRedeployment, type ArrivalOverlay } from './overlay-display'

/**
 * Pure: reduce obligation rows to ONE overlay per guard. Drops confirmed rows;
 * when a guard has more than one open obligation, keeps the most urgent via the
 * shared compareArrivalUrgency (overdue beats pending; earliest deadline wins).
 */
export function reduceOpenObligationsToOverlay(
  rows: ArrivalObligationRow[],
): Map<string, ArrivalOverlay> {
  const mostUrgentByGuard = new Map<string, ArrivalObligationRow>()
  for (const r of rows) {
    if (r.status.state !== 'pending' && r.status.state !== 'overdue') continue
    const cur = mostUrgentByGuard.get(r.guardId)
    // compareArrivalUrgency(a, b) < 0  =>  a is more urgent than b.
    if (!cur || compareArrivalUrgency(r, cur) < 0) mostUrgentByGuard.set(r.guardId, r)
  }

  const out = new Map<string, ArrivalOverlay>()
  for (const [guardId, r] of mostUrgentByGuard) {
    out.set(guardId, {
      state: r.status.state as 'pending' | 'overdue',
      detachmentId: r.detachmentId,
      detachmentName: r.detachmentName,
      shift: r.shift,
      effectiveDate: r.effectiveDate,
      deadline: r.status.deadline,
    })
  }
  return out
}

/**
 * Load OPEN arrival obligations and reduce to one overlay per guard.
 * Optionally narrow to `guardIds` (e.g. just the guards on the current
 * masterlist page). Gating + scope are enforced inside getArrivalObligations
 * — it returns no rows when the global kill-switch is off or no detachment is
 * enabled, so this returns an empty map in those cases.
 *
 * Scope pushdown (audit Tier-2 item 9c — the guard-movement page paid an
 * app-wide obligation load + derive for a handful of paginated rows):
 * `opts.detachmentIds` narrows the underlying AO query to those detachments,
 * and a single-guard `guardIds` uses the query's native guardId filter.
 * `guardIds` still trims the derived rows in JS afterwards either way.
 *
 * A failed read returns an empty map (no chips): the overlay is advisory, so a read failure must never take the host page down.
 */
export async function getOpenArrivalOverlay(
  guardIds?: string[],
  opts?: { detachmentIds?: string[] | null },
): Promise<Map<string, ArrivalOverlay>> {
  let rows: ArrivalObligationRow[]
  try {
    const res = await getArrivalObligations({
      detachmentIds: opts?.detachmentIds ?? null,
      guardId: guardIds && guardIds.length === 1 ? guardIds[0] : undefined,
    })
    rows = res.rows
  } catch (e) {
    // The reader throws on a failed read. This chip is advisory: show no chip rather than take the host page down.
    console.error('[arrival-overlay] read failed', e)
    return new Map()
  }
  const scoped =
    guardIds && guardIds.length > 0
      ? rows.filter((r) => guardIds.includes(r.guardId))
      : rows
  return reduceOpenObligationsToOverlay(scoped)
}
