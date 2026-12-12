// app/dashboard/admin/manhour/manpower-deviation/_shared/drift-badge.tsx
//
// Shared amber "⚠ Drift" inline badge + tooltip constant.
// Imported by extension-config, undertime-config, and unmanned-config
// so the tooltip text and visual stay in sync across all three streams.

export const DRIFT_TOOLTIP =
  'Duty window ≠ authorized IDOF hours — this gap may be a paperwork mismatch, not a real shortage.'

/** Small inline amber pill displayed next to a row's shift/detachment label
 *  when its detachment has a duty-window ↔ IDOF drift. */
export function DriftBadge() {
  return (
    <span
      className="text-xs px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 font-medium shrink-0"
      title={DRIFT_TOOLTIP}
    >
      ⚠ Drift
    </span>
  )
}
