// lib/dashboard/health/cards/dar-flexible-pool.ts
// DAR Flexible Pool card — PURE half (§3.8). The async compute lives in
// dar-flexible-pool-compute.ts because it imports listDarRows → lib/supabase/
// server → next/headers, which must never enter the vitest import graph
// (same split convention as lib/guard-requests/decision-support-pure.ts).
//
// Coverage rows pass through the canonical isCovering gate (invariant #13 —
// never read dar_supervisor_coverage windows raw).

import { isCovering, type CoverageRow } from '@/lib/dar/coverage'
import type { MismatchKind } from '@/lib/dar/pool-mismatch'
import type { DarFlexiblePoolData, DarCoverageItem } from '../types'

export type CoverageRowWithNames = CoverageRow & {
  supervisor_name: string | null
  detachment_name: string | null
}

/** Projection of DarDashboardRow — just the mismatch fields the card needs. */
export type MismatchProjection = {
  detachment_id: string
  mismatch_ds: MismatchKind | null
  mismatch_ns: MismatchKind | null
}

export const MAX_COVERAGE_ITEMS = 5

export function buildDarFlexiblePool(
  coverageRows: CoverageRowWithNames[],
  darRows: MismatchProjection[],
  today: string,
): Omit<DarFlexiblePoolData, 'asOfMs' | 'unavailable'> {
  const active = coverageRows.filter(r => isCovering(r, today))

  const supervisorsCovering = new Set(active.map(r => r.covering_employee_id)).size
  const detachmentsCovered = new Set(active.map(r => r.detachment_id)).size

  const coverageItems: DarCoverageItem[] = [...active]
    .sort((a, b) => a.covering_until.localeCompare(b.covering_until))
    .slice(0, MAX_COVERAGE_ITEMS)
    .map(r => ({
      id: r.id,
      supervisorName: r.supervisor_name ?? '(unknown)',
      detachmentName: r.detachment_name ?? '(unknown)',
      until: r.covering_until,
    }))

  const isMismatch = (k: MismatchKind | null) => k !== null && k !== 'match'
  const mismatchCount = darRows.filter(
    r => isMismatch(r.mismatch_ds) || isMismatch(r.mismatch_ns),
  ).length

  return {
    supervisorsCovering,
    detachmentsCovered,
    coverageItems,
    coverageTotal: active.length,
    mismatchCount,
    enrolledCount: darRows.length,
  }
}
