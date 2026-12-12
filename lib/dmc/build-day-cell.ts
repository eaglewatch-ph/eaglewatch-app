// lib/dmc/build-day-cell.ts
//
// The one DTR / DMC grid cell, built from a dtr_entries row. Was an identical 20-line literal in
// each of the three grid pages (McDonald's DTR, Planet Sports DTR, supervisors-portal DMC); shared so
// the cell shape — and what it is allowed to weigh — has one definition and one test
// (lib/dmc/__tests__/grid-payload-size.test.ts). Pure; the sound-off ids come from
// lib/dmc/soundoff-slots, and the details are loaded for the clicked cell only.

import type { DmcCellSoundoffIds, DmcDayCell } from '@/lib/dmc/cell-types'
import { cellSource } from '@/lib/dmc/dar-source'

/** The dtr_entries columns a cell reads. */
export type DmcCellEntry = {
  id: string
  store_id: string | null
  time_in: string | null
  time_out: string | null
  hours_worked: number | null
  hours_rendered: number | null
  is_extension: boolean
  status: string
  shift: string | null
  confirmed_at: string | null
  confirmed_by: string | null
  manually_edited_at: string | null
  manually_edited_by: string | null
  updated_at: string | null
  edit_reason_code: string | null
  edit_reason_detail: string | null
  flag_type: string | null
  source: string | null
  /** Set by lib/dmc/home-store-dayoffs.ts on a no-post Day-Off placed under its home store's site. */
  homeStoreReadOnly?: boolean
}

/**
 * The revision token of a dtr_entries row: its updated_at as epoch MICROseconds (Postgres precision; ~1.8e15, inside 2^53, so a plain number).
 * Epoch ms would call two writes in one millisecond the same revision. One definition for the grid cell and the confirm action; the
 * fraction is read off the text and padded, so the same instant gives the same token whichever loader's format delivered it.
 */
export function dtrRowRevision(updatedAt: string | null | undefined): number | null {
  if (!updatedAt) return null
  const ms = Date.parse(updatedAt)
  if (Number.isNaN(ms)) return null
  const sub = /\.(\d+)/.exec(updatedAt)?.[1].padEnd(6, '0').slice(3, 6) ?? '000'
  return ms * 1000 + Number(sub)
}

export function buildDmcDayCell(
  e: DmcCellEntry,
  soundoffIds: DmcCellSoundoffIds,
  nameByUserId: Map<string, string>,
): NonNullable<DmcDayCell> {
  return {
    entryId: e.id,
    storeId: e.store_id,
    timeIn: e.time_in,
    timeOut: e.time_out,
    hours: e.hours_rendered ?? e.hours_worked,
    isExtension: e.is_extension,
    status: e.status,
    shift: e.shift,
    confirmed: !!e.confirmed_at,
    edited: !!e.manually_edited_at,
    editReasonCode: e.edit_reason_code,
    editReasonDetail: e.edit_reason_detail,
    editedByName: e.manually_edited_by ? nameByUserId.get(e.manually_edited_by) ?? null : null,
    editedAt: e.manually_edited_at,
    rev: dtrRowRevision(e.updated_at),
    confirmedByName: e.confirmed_by ? nameByUserId.get(e.confirmed_by) ?? null : null,
    confirmedAt: e.confirmed_at,
    flagType: e.flag_type,
    source: cellSource(e.source, !!e.manually_edited_at),
    darConflict: null,
    soundoffIds,
    ...(e.homeStoreReadOnly ? { readOnly: true as const } : {}),
  }
}
