// Shared visual vocabulary of the SA payroll hour grid — the colour of each
// event source, a plain-language name for it, and the two "nothing logged"
// shades. The admin review grid and its legend read from here so a swatch can
// never drift from the cell it describes. (The SA's own PayrollGrid keeps a
// private copy for now; it can adopt this module when it picks up the legend.)

import type { CellSource } from './grid-builder'

export const SOURCE_COLOR: Record<CellSource, string> = {
  override:       'bg-purple-50 text-purple-900',
  inspection_sp:  'bg-blue-50 text-blue-900',
  inspection_det: 'bg-indigo-50 text-indigo-900',
  other_activity: 'bg-amber-50 text-amber-900',
  incident:       'bg-red-50 text-red-900',
  soundoff:       'bg-emerald-50 text-emerald-900',
  coverup:        'bg-amber-100 text-amber-900',
  dayoff:         'bg-gray-100 text-gray-500',
}

/** Legend wording, in the order the legend shows them. */
export const SOURCE_LEGEND: ReadonlyArray<{ source: CellSource; label: string }> = [
  { source: 'soundoff',       label: 'Sound-off' },
  { source: 'inspection_sp',  label: 'Single-post inspection' },
  { source: 'inspection_det', label: 'Detachment inspection' },
  { source: 'other_activity', label: 'Other activity' },
  { source: 'incident',       label: 'Critical incident' },
  { source: 'coverup',        label: 'Cover-up guard duty' },
  { source: 'dayoff',         label: 'Day off' },
  { source: 'override',       label: 'Edited by the SA' },
]

/** What a click opens, for link accessible names ("Open sound-off …"). */
export const SOURCE_RECORD_NOUN: Record<CellSource, string> = {
  override:       'override',
  inspection_sp:  'inspection',
  inspection_det: 'detachment inspection',
  other_activity: 'other activity',
  incident:       'critical incident',
  soundoff:       'sound-off',
  coverup:        'cover-up DTR',
  dayoff:         'day-off sound-off',
}

/** An on-duty hour with nothing logged in it. */
export const ON_DUTY_EMPTY_CLASS = 'bg-emerald-50/60 text-gray-400'
/** An off-duty hour. */
export const OFF_DUTY_CLASS = 'bg-white text-gray-400'
