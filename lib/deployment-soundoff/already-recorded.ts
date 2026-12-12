// lib/deployment-soundoff/already-recorded.ts
//
// An assignment order holds at most one live arrival (unique partial index
// deployment_soundoffs_one_live_per_movement). When a second submission finds
// one, recordDeploymentSoundoff answers ok with `alreadyRecorded` instead of
// inserting; these helpers word that answer for the guard form, the relay
// modals and the offline queue. Client-safe (record.ts is 'use server', so it
// can only export async functions).

import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export type ArrivalRecordedBy = 'you' | 'guard' | 'supervisor' | 'admin'

export type AlreadyRecordedArrival = {
  soundedOffAt: string
  recordedBy: ArrivalRecordedBy
}

/** Who recorded the existing arrival, from the viewer's point of view. */
export function arrivalRecordedBy(
  row: { recorded_by: string | null; recorded_by_role: string | null },
  viewerUserId: string,
): ArrivalRecordedBy {
  if (row.recorded_by && row.recorded_by === viewerUserId) return 'you'
  if (row.recorded_by_role === 'supervisor') return 'supervisor'
  if (row.recorded_by_role === 'admin') return 'admin'
  return 'guard'
}

const BY_LABEL: Record<ArrivalRecordedBy, string> = {
  you: 'by you',
  guard: 'by the guard',
  supervisor: 'by a supervisor',
  admin: 'by an admin',
}

/** "Arrival already recorded on 30 Sept 2026, 7:42 am by a supervisor." */
export function alreadyRecordedMessage(a: AlreadyRecordedArrival): string {
  const at = Number.isNaN(Date.parse(a.soundedOffAt))
    ? ''
    : ` on ${formatPhtDateTime(new Date(a.soundedOffAt), 'medium')}`
  return `Arrival already recorded${at} ${BY_LABEL[a.recordedBy]}.`
}

/**
 * Wording for a bulk relay's outcome. `close` is true only when every selected
 * AO got a fresh arrival — otherwise the modal stays open so the supervisor
 * sees which part didn't land (failed, or already had an arrival).
 */
export function bulkArrivalSummary(r: {
  recorded: number
  alreadyRecorded: number
  failed: number
  errors: string[]
}): { tone: 'error' | 'info'; text: string; close: false } | { close: true } {
  const already = r.alreadyRecorded > 0
    ? ` ${r.alreadyRecorded} already had an arrival — not recorded again.`
    : ''
  if (r.failed > 0) {
    const why = r.errors.length ? `: ${r.errors.join('; ')}` : ''
    return { tone: 'error', text: `Recorded ${r.recorded}, ${r.failed} failed${why}.${already}`, close: false }
  }
  if (r.alreadyRecorded > 0) {
    return { tone: 'info', text: `Recorded ${r.recorded}.${already}`, close: false }
  }
  return { close: true }
}
