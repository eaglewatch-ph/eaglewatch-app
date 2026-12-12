// lib/website-leads/undo.ts — pure eligibility rules for "take back the last
// status change". No IO, no Supabase — unit-tested, and shared by the server
// action (authoritative) and the drawer button (which only decides what to
// render). Mirrors the split in lib/website-leads/transitions.ts.
//
// Why this exists: both funnels are strictly forward-only (see
// INQUIRY_ALLOWED / APPLICATION_ALLOWED), so a misclick on a quick-action
// button — "Start screening", "Mark contacted" — was a one-way door that
// needed a DB edit to reverse. Undo is a bounded escape hatch, deliberately
// NOT a backwards edge in the state machine: it reverses the most recent
// change only, briefly, for the admin who made it.

import type { StatusHistoryEntry } from './types'
import { INQUIRY_TAXONOMY, APPLICATION_TAXONOMY } from './types'
import { INQUIRY_ALLOWED, APPLICATION_ALLOWED, type ApplicationStatus } from './transitions'
import { MILESTONE_STATUSES } from './applicant-comms-content'

export type LeadTable = 'website_inquiries' | 'website_applications'

/** How long after a status change it can still be taken back. */
export const UNDO_WINDOW_MS = 24 * 60 * 60 * 1000

export type UndoDecision =
  | {
      ok: true
      /** The status to restore — the `from` of the change being taken back. */
      to: string
      /** The status being taken back, i.e. the row's current one. */
      from: string
      /** True when the applicant was already emailed/SMSed about `from`.
       *  Undo restores the pipeline; it can't unsend that. */
      applicantWasNotified: boolean
      /** Milliseconds left in the window — drives the countdown on the button
       *  so the option visibly expires instead of vanishing unannounced. */
      msLeft: number
    }
  | { ok: false; reason: string }

export type UndoInput = {
  table: LeadTable
  /** The lead's current status. */
  status: string
  history: StatusHistoryEntry[]
  /** A real detachment / employee already exists off the back of this lead
   *  (meta.converted / meta.hired_employee_id). */
  converted: boolean
  viewerId: string | null
  /** Super Admin / Dept Manager — may take back another admin's change. */
  canOverride: boolean
  nowMs: number
}

export function decideUndo(i: UndoInput): UndoDecision {
  const last = i.history[i.history.length - 1]
  if (!last) return { ok: false, reason: 'No status change to take back yet.' }

  // No undo-of-a-correction: otherwise two clicks toggle the lead forever and
  // the history becomes noise. Move it forward again the normal way instead.
  if (last.rewind) return { ok: false, reason: 'The last change was a rewind.' }
  if (last.undo) return { ok: false, reason: 'The last change was already an undo.' }

  // The row moved by some path that didn't append history (or a concurrent
  // write landed). Reversing to `last.from` would be guesswork.
  if (last.to !== i.status) {
    return { ok: false, reason: 'Lead is no longer in the expected state — refresh and try again.' }
  }

  // Hard stop: reversing the pipeline while a detachment / employee exists on
  // the back of it would leave the two out of sync, and undo can't repair the
  // other side.
  if (i.converted) {
    return {
      ok: false,
      reason:
        i.table === 'website_inquiries'
          ? 'This inquiry was already converted to a detachment — undo that first.'
          : 'This applicant was already onboarded as an employee — undo that first.',
    }
  }

  const known = i.table === 'website_inquiries' ? INQUIRY_ALLOWED : APPLICATION_ALLOWED
  if (!Object.prototype.hasOwnProperty.call(known, last.from)) {
    return { ok: false, reason: `Previous status "${last.from}" is not a status this pipeline has.` }
  }

  const at = Date.parse(last.at)
  if (!Number.isFinite(at)) {
    return { ok: false, reason: 'The last status change has no readable timestamp.' }
  }
  if (i.nowMs - at > UNDO_WINDOW_MS) {
    return { ok: false, reason: 'The 24-hour window to take this back has passed.' }
  }

  if (!i.canOverride && (i.viewerId == null || last.actor !== i.viewerId)) {
    return { ok: false, reason: 'Only the admin who made the change can take it back.' }
  }

  return {
    ok: true,
    to: last.from,
    from: last.to,
    applicantWasNotified:
      i.table === 'website_applications' && MILESTONE_STATUSES.has(last.to as ApplicationStatus),
    msLeft: Math.max(0, at + UNDO_WINDOW_MS - i.nowMs),
  }
}

/** "3h left" / "45m left" / "under a minute left" — coarse on purpose: the
 *  countdown is a render-time snapshot, so a ticking seconds display would be
 *  wrong the moment it painted. */
export function formatUndoWindowLeft(msLeft: number): string {
  if (msLeft <= 0) return 'expired'
  const mins = Math.floor(msLeft / 60_000)
  if (mins < 1) return 'under a minute left'
  if (mins < 60) return `${mins}m left`
  const hours = Math.floor(mins / 60)
  const rem = mins % 60
  if (hours < 6 && rem > 0) return `${hours}h ${rem}m left`
  return `${hours}h left`
}

// ── Rewind (Super Admin / Dept Manager) ────────────────────────────────────
//
// Undo is one step, briefly. Rewind is the wider tool for the same tier that
// can already edit and delete a lead: step back to ANY earlier status the lead
// has actually held, with no time limit. Kept separate from the state machine
// and from undo so the ordinary path stays forward-only and narrow.

const TAXONOMY_ORDER: Record<LeadTable, string[]> = {
  website_inquiries: INQUIRY_TAXONOMY.map((t) => t.id),
  website_applications: APPLICATION_TAXONOMY.map((t) => t.id),
}

/**
 * Earlier statuses this lead has actually held, most recent first.
 *
 * "Earlier" is by pipeline order, not by position in the history — otherwise a
 * lead that had already been undone once would be offered a *forward* jump
 * dressed up as a rewind.
 */
export function rewindTargets(
  table: LeadTable,
  currentStatus: string,
  history: StatusHistoryEntry[],
): string[] {
  const order = TAXONOMY_ORDER[table]
  const currentIdx = order.indexOf(currentStatus)
  if (currentIdx < 0) return []

  const held: string[] = []
  for (const e of history) {
    for (const s of [e.from, e.to]) if (!held.includes(s)) held.push(s)
  }

  return held
    .filter((s) => {
      const idx = order.indexOf(s)
      return idx >= 0 && idx < currentIdx
    })
    .sort((a, b) => order.indexOf(b) - order.indexOf(a))
}

export type RewindDecision =
  | { ok: true; to: string; applicantWasNotified: boolean }
  | { ok: false; reason: string }

export function decideRewind(i: {
  table: LeadTable
  status: string
  to: string
  history: StatusHistoryEntry[]
  converted: boolean
  canManage: boolean
}): RewindDecision {
  if (!i.canManage) {
    return { ok: false, reason: 'Only a Super Admin or Department Manager can rewind a lead.' }
  }
  if (i.converted) {
    return {
      ok: false,
      reason:
        i.table === 'website_inquiries'
          ? 'This inquiry was already converted to a detachment — undo that first.'
          : 'This applicant was already onboarded as an employee — undo that first.',
    }
  }
  if (i.to === i.status) return { ok: false, reason: 'That is the status it is already in.' }
  if (!rewindTargets(i.table, i.status, i.history).includes(i.to)) {
    return { ok: false, reason: `This lead has not been in "${i.to}" before ${i.status}.` }
  }
  return {
    ok: true,
    to: i.to,
    applicantWasNotified:
      i.table === 'website_applications' && MILESTONE_STATUSES.has(i.status as ApplicationStatus),
  }
}
