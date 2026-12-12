// Shared labels and badge styles for deviation kinds. Kept outside the
// dashboard component so other pages (e.g. the per-employee deviation page)
// can reuse them without dragging in client-only React code.

export type AttendanceKind = 'unmanned' | 'late_start' | 'missing_end' | 'seven_day' | 'two_off'
export type UirKind = 'lacking' | 'for_revision' | 'rejected'
export type InspectionKind = 'haircut' | 'uniform' | 'bearing' | 'attitude' | 'logbook' | 'sec_procedures'

export const ATTENDANCE_LABELS: Record<AttendanceKind, string> = {
  unmanned: 'Unmanned post',
  late_start: 'Late start',
  missing_end: 'No end-of-duty',
  seven_day: '7th-day duty',
  two_off: '2 consecutive day-off',
}
export const UIR_LABELS: Record<UirKind, string> = {
  lacking: 'Lacking',
  for_revision: 'For revision',
  rejected: 'Rejected',
}
/**
 * Row-level badge text for a UIR "lacking" row, so the reason shows without the Detail column (off-screen on phones).
 * `UIR_LABELS.lacking` stays "Lacking" for the kind filter chips and legend (kind-level, not row-level).
 */
export function uirLackingLabel(uirCount: number | null): string {
  if (uirCount === null || uirCount === 0) return 'No UIR'
  if (uirCount === 1) return '1 of 2 UIRs'
  return 'Lacking'
}
/** Chip tooltip for the kind-level "Lacking" filter: what the threshold means, in duty-day terms. */
export const UIR_LACKING_TOOLTIP = 'Fewer than 2 UIRs on a duty day'
export const INSPECTION_LABELS: Record<InspectionKind, string> = {
  haircut: 'Haircut / facial hair',
  uniform: 'Uniform & paraphernalia',
  bearing: 'Guard appearance < 3',
  attitude: 'Attitude < 3',
  logbook: 'Logbook checking < 3',
  sec_procedures: 'Security procedures < 3',
}

export const KIND_BADGE_CLASSES: Record<string, string> = {
  unmanned: 'bg-red-100 text-red-700 border-red-300',
  late_start: 'bg-amber-100 text-amber-700 border-amber-300',
  missing_end: 'bg-orange-100 text-orange-700 border-orange-300',
  seven_day: 'bg-purple-100 text-purple-700 border-purple-300',
  two_off: 'bg-sky-100 text-sky-700 border-sky-300',
  lacking: 'bg-amber-100 text-amber-700 border-amber-300',
  for_revision: 'bg-blue-100 text-blue-700 border-blue-300',
  rejected: 'bg-red-100 text-red-700 border-red-300',
  haircut: 'bg-pink-100 text-pink-700 border-pink-300',
  uniform: 'bg-indigo-100 text-indigo-700 border-indigo-300',
  bearing: 'bg-orange-100 text-orange-700 border-orange-300',
  attitude: 'bg-amber-100 text-amber-700 border-amber-300',
  logbook: 'bg-yellow-100 text-yellow-700 border-yellow-300',
  sec_procedures: 'bg-red-100 text-red-700 border-red-300',
}
