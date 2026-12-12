// Masterlist "Drift" column badge. Plain presentational markup (no hooks) — safe
// inside the client table config. Matches the drift visual language: yellow for
// drift (like DutyHoursBadge), green "✓ In sync" (like InSyncChip), "—" otherwise.
import type { DriftCell } from '@/lib/detachments/drift'

export default function DriftBadge({ cell }: { cell: DriftCell }) {
  if (cell.status === 'drift') {
    return (
      <span
        title={cell.tooltip ?? undefined}
        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-semibold bg-yellow-300 text-yellow-900 whitespace-nowrap"
      >
        <span aria-hidden>⚠</span> Drift
      </span>
    )
  }
  if (cell.status === 'in_sync') {
    return (
      <span
        title="Duty windows match the signed IDOF"
        className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600 whitespace-nowrap"
      >
        <span aria-hidden>✓</span> In sync
      </span>
    )
  }
  return <span className="text-gray-300">—</span>
}
