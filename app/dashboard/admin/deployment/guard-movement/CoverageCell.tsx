// Shared "Coverage" column cell for Guard Movement tables (Out Guards · Queue ·
// Borrowed) and the Out Guards phone cards. Shows the live Relievers + MDDBDO
// figures and one Lacking / Excess / Complete pill (RelieverCoverageCell), under
// a "Pool · <main>" label when the figures are a sub-detachment's pool's.
// Display-only (no 'use client' — pure JSX off plain data), imported into client
// tables so it opens no new Server→Client boundary.
//
// Renders nothing when there are no figures — unless `explainBlank` (Out Guards
// only): then the cell says WHY there are none, so a blank is never a mystery.
// Queue / Borrowed rows the page never computed stay blank.

import RelieverCoverageCell, { hasRelieverFigures } from './RelieverCoverageCell'
import type { PoolFigures } from '@/lib/demand/relievers'

export default function CoverageCell({
  relievers,
  pooledWith,
  explainBlank = false,
  hasDetachment = true,
}: {
  relievers?: PoolFigures | null
  // Main-detachment name when the row's detachment is a sub: the figures are then the POOL's
  // (admin-only surface, spec §6.2/§8), so they are labelled — never an unlabelled per-sub verdict.
  pooledWith?: string | null
  /** Out Guards only: say why there are no figures instead of rendering nothing. */
  explainBlank?: boolean
  /** Whether the row has a home detachment (only read with `explainBlank`). */
  hasDetachment?: boolean
}) {
  if (!hasRelieverFigures(relievers)) {
    if (!explainBlank) return null
    return (
      <div className="text-xs text-gray-600">
        {hasDetachment
          ? 'No staffing plan (IDOF) for this post, so no coverage figures'
          : 'No detachment assigned, so no coverage figures'}
      </div>
    )
  }

  return (
    <div className="space-y-1 leading-tight">
      {pooledWith && (
        <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-500">Pool · {pooledWith}</div>
      )}
      <RelieverCoverageCell result={relievers} />
    </div>
  )
}
