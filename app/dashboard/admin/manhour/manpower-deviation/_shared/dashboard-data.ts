// app/dashboard/admin/manhour/manpower-deviation/_shared/dashboard-data.ts
//
// Server-safe types + pure helpers used by both:
//   - page.tsx ?type=all branch (server) — builds the data shapes + sorts
//   - AllStreamsDashboard.tsx (client) — consumes the same shapes
//
// Lives outside AllStreamsDashboard.tsx because that file is 'use client'
// and Next 15 forbids server code from calling functions exported by
// client modules ("Attempted to call X from the server but X is on the
// client"). The dashboard component re-exports these for ergonomic
// single-import callers if needed.

export type StreamSummary = {
  stream: 'extensions' | 'undertime' | 'unmanned'
  label: string
  pendingCount: number
  oldestPendingDays: number | null
  approvedThisWeek: number
}

/** Agency-wide duty-window ↔ IDOF drift summary for the dashboard.
 *  Matches the anomaly card count: one entry per drifting (detachment, shift).
 *  Computed server-side via loadDriftingStores; 0 when unavailable. */
export type DashboardDriftData = {
  /** Count of drifting store-shifts (= anomaly card count for consistency). */
  driftCount: number
}

export type UrgentRow = {
  id: string
  stream: 'extensions' | 'undertime' | 'unmanned'
  daysPending: number
  /** Primary line — "Detachment · Guard". Used as title. */
  label: string
  /** Optional second line — formatted time range with date + duration.
   *  Computed server-side via lib/deviation/format-time-range.ts. */
  subtitle?: string
  /** Optional third line — the guard's reason text (extension/undertime
   *  only). Null/undefined for unmanned (no per-row reason field). */
  reason?: string | null
}

/** Pure sort by daysPending DESC, take first N. Returns a new array. */
export function sortUrgent(rows: UrgentRow[], limit: number): UrgentRow[] {
  return rows.slice().sort((a, b) => b.daysPending - a.daysPending).slice(0, limit)
}
