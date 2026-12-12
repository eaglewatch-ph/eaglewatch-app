// The prescribed-hours baseline as the sound-off form and its server action
// see it. Pure — the numbers themselves come from public.prescribed_hours_matrix
// (which wraps prescribed_hours_for_shift, the same lookup the DTR trigger
// uses). Nothing here re-derives a baseline; it only picks and compares.
//
// Why this exists: `prescribed_hours` used to be computed from the guard's HOME
// detachment by an ad-hoc, shift-blind query and posted as a trusted hidden
// field, so a guard covering elsewhere had their overtime measured against the
// wrong store's contract (defect D3).

import type { ShiftKey } from './configured-shifts'

/** The two baselines carried on each detachment shipped to the form. */
export interface DetachmentPrescribed {
  prescribed_ds?: number | null
  prescribed_ns?: number | null
}

/** Baseline for the store + shift the guard actually picked, or null when
 *  either is unpicked or the store posts no IDOF for that shift. */
export function prescribedForPick(
  det: DetachmentPrescribed | null | undefined,
  shift: ShiftKey | '' | null | undefined,
): number | null {
  if (!det || (shift !== 'DS' && shift !== 'NS')) return null
  const v = shift === 'DS' ? det.prescribed_ds : det.prescribed_ns
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

export type Divergence = 'extension' | 'undertime' | 'none'

/** Which report — if any — a declared shift length calls for. Returns 'none'
 *  whenever the comparison cannot be made honestly: an unknown baseline
 *  abstains rather than inventing one, and a non-positive declared figure is
 *  not an undertime (it is a data-entry problem). */
export function classifyDivergence(
  actualHours: number | null | undefined,
  prescribedHours: number | null | undefined,
): Divergence {
  if (typeof prescribedHours !== 'number' || !Number.isFinite(prescribedHours)) return 'none'
  if (typeof actualHours !== 'number' || !Number.isFinite(actualHours)) return 'none'
  if (actualHours <= 0) return 'none'
  if (actualHours > prescribedHours) return 'extension'
  if (actualHours < prescribedHours) return 'undertime'
  return 'none'
}
