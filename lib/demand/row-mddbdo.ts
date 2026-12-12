// What a Demand-chart row shows for its Work-Rest Ratio and judges its MDDBDO against (pure, shared with DemandTable).
//
// A pooled row's MDDBDO is computed with the K the snapshot STAMPED (combineAtoms: a single atom uses its own K), which
// can differ from today's cluster ratio on a past date. ClusterRow.mddbdo_k carries that effective K so the displayed
// ratio and the verdict colour agree with the number beside them. A LEGACY row has no mddbdo_k (undefined) and keeps
// reading the live cluster ratio, exactly as before.
import type { ClusterRow } from './types'

function parseK(ratio: string | null | undefined): number | null {
  if (!ratio) return null
  const k = Number(ratio.split(':')[0])
  return Number.isFinite(k) && k > 0 ? k : null
}

/** The K this row's MDDBDO was computed with (null = none). */
export function rowMddbdoK(row: Pick<ClusterRow, 'cluster' | 'mddbdo_k'>): number | null {
  return row.mddbdo_k !== undefined ? row.mddbdo_k : parseK(row.cluster.workRestRatio)
}

/** The Work-Rest Ratio text to display: the live text for a legacy row, "<K>:1" for a stamped pool (null = show a dash). */
export function rowRatioLabel(row: Pick<ClusterRow, 'cluster' | 'mddbdo_k'>): string | null {
  if (row.mddbdo_k === undefined) return row.cluster.workRestRatio
  if (row.mddbdo_k === null) return null
  return parseK(row.cluster.workRestRatio) === row.mddbdo_k ? row.cluster.workRestRatio : `${row.mddbdo_k}:1`
}

// Colour rule for theoretical MDDBDO: green <= K, amber <= K + 0.5, red > K + 0.5.
export function mddbdoVerdictClass(row: Pick<ClusterRow, 'cluster' | 'mddbdo_k' | 'theoretical_mddbdo'>): string {
  const v = row.theoretical_mddbdo
  const k = rowMddbdoK(row)
  if (v === null || k === null) return 'text-gray-400'
  if (v <= k) return 'text-emerald-700 font-semibold'
  if (v <= k + 0.5) return 'text-amber-700 font-semibold'
  return 'text-red-600 font-semibold'
}
