// lib/accessibility/address-check/status.ts
//
// The supervisor-check status of one accessibility update, as words (the Submissions column and its filter) and the 7-day rule's TypeScript twin.
// Pure: the caller passes the clock (a request's one `now`), never read here.
import { FLAG_REASON_LABELS, HOW_CHECKED_LABELS, RULING_LABELS, type CheckStatus, type FlagReason, type HowChecked, type Ruling } from './types'

/** 7 days: the same length as SQL _aac_overdue. */
export const OVERDUE_AFTER_MS = 7 * 24 * 60 * 60 * 1000

/** The one 7-day rule (SQL `_aac_overdue`): the update is overdue once 7 days have passed since the LATER of its submission and the go-live.
 *  No go-live yet (null) means the clock has not started: never overdue. Exactly 7 days is overdue; a millisecond less is not. */
export function isOverdue(submittedAt: string, liveSince: string | null, now: number | string | Date): boolean {
  if (liveSince === null) return false
  const sub = Date.parse(submittedAt)
  const live = Date.parse(liveSince)
  const at = now instanceof Date ? now.getTime() : typeof now === 'string' ? Date.parse(now) : now
  if (Number.isNaN(sub) || Number.isNaN(live) || Number.isNaN(at)) return false
  return Math.max(sub, live) + OVERDUE_AFTER_MS <= at
}

/** What `accessibility_address_check_labels` returns for one report. */
export type CheckLabelRow = {
  status: CheckStatus
  submittedAt: string
  decidedByName: string | null
  howChecked: HowChecked | null
}

/** The words for one update: "Confirmed by <name> · <how>", Flagged, Waiting, "Unconfirmed > 7 days", Carried, Superseded, HR ruled, Case open;
 *  "—" for an update with no check (filed before the check started). Only a waiting check can be overdue. */
export function checkStatusLabel(row: CheckLabelRow | null, liveSince: string | null, now: number | string | Date): string {
  if (!row) return '—'
  switch (row.status) {
    case 'waiting':
      return isOverdue(row.submittedAt, liveSince, now) ? 'Unconfirmed > 7 days' : 'Waiting'
    case 'confirmed': {
      const how = row.howChecked ? HOW_CHECKED_LABELS[row.howChecked] : null
      const by = row.decidedByName ? `Confirmed by ${row.decidedByName}` : 'Confirmed'
      return how ? `${by} · ${how}` : by
    }
    case 'flagged': return 'Flagged'
    case 'carried': return 'Carried'
    case 'superseded': return 'Superseded'
    case 'hr_ruled': return 'HR ruled'
    case 'case_open': return 'Case open'
    default: return '—'
  }
}

export type CheckTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral'

/** The chip tone for a status word. Overdue and flagged ask for a look; confirmed and ruled are done. */
export function checkStatusTone(row: CheckLabelRow | null, liveSince: string | null, now: number | string | Date): CheckTone {
  if (!row) return 'neutral'
  switch (row.status) {
    case 'waiting': return isOverdue(row.submittedAt, liveSince, now) ? 'warning' : 'neutral'
    case 'confirmed':
    case 'hr_ruled': return 'success'
    case 'flagged':
    case 'case_open': return 'danger'
    default: return 'neutral'
  }
}

export type HistoryEvent = {
  id: number
  at: string
  event: string
  actorName: string | null
  how: HowChecked | null
  reason: FlagReason | null
  ruling: Ruling | null
}

/** One plain-English line for an event in a guard's address history (no address, no note). */
export function historyLine(e: HistoryEvent): string {
  const who = e.actorName ?? 'Someone'
  const how = e.how ? ` · ${HOW_CHECKED_LABELS[e.how]}` : ''
  switch (e.event) {
    case 'carried': return 'Matched the confirmed address, so it was carried over'
    case 'superseded': return 'Replaced by a newer update'
    case 'confirmed': return `Confirmed by ${who}${how}`
    case 'flagged': return `Flagged by ${who}${e.reason ? ` (${FLAG_REASON_LABELS[e.reason]})` : ''}${how}`
    case 'reflagged': return `Flagged again by ${who}${e.reason ? ` (${FLAG_REASON_LABELS[e.reason]})` : ''}${how}`
    case 'unflagged': return `Flag withdrawn by ${who}${how}`
    case 'hr_confirmed': return `Confirmed by HR (${who})`
    case 'ruled': return `HR ruled (${who})${e.ruling ? `: ${RULING_LABELS[e.ruling].toLowerCase()}` : ''}`
    case 'case_open_update': return 'Sent while HR was reviewing, so the address was left as it is'
    default: return 'Address check updated'
  }
}
