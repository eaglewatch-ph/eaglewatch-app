// lib/dmc/soundoff-slots.ts
//
// Which sound-offs a DTR / DMC grid cell links to. ONE helper for the three grids
// (McDonald's DTR, Planet Sports DTR, supervisors-portal DMC), which used to carry three
// copies of an inline `guard | pht10(submitted_at)` map.
//
// A cell is (guard, work date, detachment):
//   * work date is the ANCHORED date the DTR cell itself uses (SQL soundoff_work_date /
//     `anchorAt`, lib/soundoff/edit-lock): a start or day-off is its own PHT date, an End is the PHT date
//     of the open Start it closes — so a night shift ending on D+1 sits in D's cell with its
//     Start, exactly like its dtr_entries row. The old own-date key put that End in D+1's
//     cell, where it opened the card of a day the guard did not work.
//   * detachment keeps a cell to its OWN store's sound-offs. Two stores on one day is no
//     longer allowed to be filed (lib/soundoff/one-store-per-day), but older rows exist, and a
//     cell must never open another store's sound-off under this store's period lock.
//
// Feed it the rows the grid loaded (read over `soundoffFetchWindow`, a little wider than the period)
// and `anchorRows` from `loadSoundoffAnchorRows`: the same guards' sound-offs at EVERY detachment, because the
// Start an End closes may sit at another store. The work date comes from the one resolver,
// `soundoffWorkDates` (lib/dmc/soundoffs-by-guard-date.ts); anchor rows only feed it and never land in a cell.
// A closing End filed after the window comes from `loadLateClosingEnds`; to show it, the grid adds it to the rows it
// loaded through `loadShownLateEnds` (the viewer's own read).
// Pure, no I/O; server-side only (anchorAt lives in edit-lock, which imports server code).

import { soundoffWorkDates, type WorkDateAnchor } from '@/lib/dmc/soundoffs-by-guard-date'
import type { DmcCellSoundoffIds } from '@/lib/dmc/cell-types'

export type SlotSoundoff = {
  id: string
  guard_id: string
  detachment_id: string
  type: string
  submitted_at: string
}

export type SoundoffSlot<T extends SlotSoundoff = SlotSoundoff> = {
  start: T | null
  end: T | null
  day_off: T | null
}

export const soundoffSlotKey = (guardId: string, workDate: string, detachmentId: string): string =>
  `${guardId}|${workDate}|${detachmentId}`

/** (guard | anchored work date | detachment) -> that cell's start / end / day-off. The latest
 *  row of a type wins when a cell holds two (a DS and an NS start at one store). `anchorRows`: see the header. */
export function buildSoundoffSlots<T extends SlotSoundoff>(
  soundoffs: T[],
  anchorRows: readonly WorkDateAnchor[] = [],
): Map<string, SoundoffSlot<T>> {
  // anchorAt (inside soundoffWorkDates) is the SQL rule: a closing End is STRICTLY later than its Start, decided by
  // timestamps, so tied backfills pair like soundoff_work_date.
  const workDates = soundoffWorkDates(soundoffs, anchorRows)
  const rows = [...soundoffs].sort((a, b) => Date.parse(a.submitted_at) - Date.parse(b.submitted_at))
  const slots = new Map<string, SoundoffSlot<T>>()
  for (const s of rows) {
    const key = soundoffSlotKey(s.guard_id, workDates.get(s.id)!, s.detachment_id)
    const slot = slots.get(key) ?? { start: null, end: null, day_off: null }
    if (s.type === 'start') slot.start = s
    else if (s.type === 'end') slot.end = s
    else if (s.type === 'day_off') slot.day_off = s
    slots.set(key, slot)
  }
  return slots
}

/** The ids a grid cell carries (ids only — the details load on click). */
export function slotSoundoffIds<T extends SlotSoundoff>(
  slots: Map<string, SoundoffSlot<T>>,
  guardId: string,
  workDate: string,
  detachmentId: string,
): DmcCellSoundoffIds {
  const slot = slots.get(soundoffSlotKey(guardId, workDate, detachmentId))
  return { start: slot?.start?.id ?? null, end: slot?.end?.id ?? null, dayOff: slot?.day_off?.id ?? null }
}
