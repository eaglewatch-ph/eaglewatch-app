// Which shifts a detachment actually posts, derived from its explicit duty
// windows (`duty_ds_start/end`, `duty_ns_start/end`).
//
// Why this exists: the sound-off shift picker is a bare DS/NS radio pair with
// no default, so the guard classifies their own duty by feel. At a store whose
// only post is an evening one (McDo Zabarte: a single NIGHT post running
// 2PM–12AM) "2PM" reads as daytime, and 162 sound-offs across three months
// were filed DS at a store with no day post at all — dragging 79 DTR rows /
// 824 hrs into the wrong shift column on the DMC and Manpower surfaces.
// Labelling each radio with the store's real window, defaulting to the sole
// configured shift, and warning on a shift the store doesn't post makes that
// misfile visible at the moment of filing.
//
// NOTE ON AUTHORITY: the authoritative authorized headcount is IDOF, not these
// columns (CLAUDE.md invariant #3). These windows are the right input *here*
// anyway — the picker needs a cheap per-detachment signal across the whole
// active list (~630 rows), and the window is what the guard recognises ("2PM
// to 12AM") in a way a DOW-keyed signed IDOF ledger is not. This drives a
// LABEL and a SOFT NUDGE only; nothing here blocks a submission or feeds
// billing.

import { formatTime12 } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

export type ShiftKey = 'DS' | 'NS'

export interface DetachmentDutyWindows {
  duty_ds_start?: string | null
  duty_ds_end?: string | null
  duty_ns_start?: string | null
  duty_ns_end?: string | null
}

/** The start/end pair for one shift, or nulls when the store doesn't post it. */
export function windowForShift(
  det: DetachmentDutyWindows | null | undefined,
  shift: ShiftKey,
): { start: string | null; end: string | null } {
  if (!det) return { start: null, end: null }
  return shift === 'DS'
    ? { start: det.duty_ds_start ?? null, end: det.duty_ds_end ?? null }
    : { start: det.duty_ns_start ?? null, end: det.duty_ns_end ?? null }
}

/** A shift counts as configured only with BOTH ends of the window set — a
 *  half-filled window can't be rendered and is too weak to nudge on. */
export function hasConfiguredShift(
  det: DetachmentDutyWindows | null | undefined,
  shift: ShiftKey,
): boolean {
  const { start, end } = windowForShift(det, shift)
  return start != null && end != null
}

/** Every shift this store posts, in DS→NS order. */
export function configuredShifts(det: DetachmentDutyWindows | null | undefined): ShiftKey[] {
  const out: ShiftKey[] = []
  if (hasConfiguredShift(det, 'DS')) out.push('DS')
  if (hasConfiguredShift(det, 'NS')) out.push('NS')
  return out
}

/** The store's ONLY shift, when it posts exactly one — the safe default for
 *  the picker. Null for a two-shift store (genuinely ambiguous) and for a
 *  store with no windows set (nothing to suggest). */
export function soleConfiguredShift(
  det: DetachmentDutyWindows | null | undefined,
): ShiftKey | null {
  const shifts = configuredShifts(det)
  return shifts.length === 1 ? shifts[0] : null
}

/** "2PM–12AM" for a configured shift; null when the store doesn't post it. */
export function formatShiftWindow(
  det: DetachmentDutyWindows | null | undefined,
  shift: ShiftKey,
): string | null {
  if (!hasConfiguredShift(det, shift)) return null
  const { start, end } = windowForShift(det, shift)
  return `${formatTime12(start)}–${formatTime12(end)}`
}

/** True when the guard picked a shift this store has no post for — and the
 *  store has at least one window on file, so "no post" is a real statement
 *  rather than an unconfigured store we know nothing about. */
export function isUnpostedShift(
  det: DetachmentDutyWindows | null | undefined,
  shift: ShiftKey | '' | null | undefined,
): boolean {
  if (!shift) return false
  if (configuredShifts(det).length === 0) return false
  return !hasConfiguredShift(det, shift)
}
