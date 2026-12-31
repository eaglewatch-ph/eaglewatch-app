// lib/soundoff/late-send.ts
//
// A sound-off saved on a phone without signal is dated by the database when it ARRIVES (an own filing must be stamped "now", migration
// 20270124110100: an earlier Start would pad paid hours). So a Start or Day-Off that arrives on a later Manila day would be recorded on
// the wrong day. Owner rule (2026-12-31, #761): it is not sent, and the person is told who files it for the day they meant.
// An End is never stopped for its day: it belongs to the day of the Start it closes.

import { phtDateOf } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

// Both are set by the offline replay handler only, afresh on every send.
/** Milliseconds between saving and sending, both read from the phone, so a phone clock that is simply wrong does not matter. Signed: negative = the clock moved back. */
export const SAVED_MS_AGO_FIELD = 'saved_ms_ago'
/** The phone's own save time (epoch ms): used only while it agrees with the age above. */
export const SAVED_AT_FIELD = 'saved_at'

/** How far the phone's readings may disagree before they are not believed. */
export const CLOCK_SLACK_MS = 60_000

/** When a queued submission was saved; `at` null = the phone's clock moved back, so the day is unknown. The whole value is null for an online filing. */
export type QueuedSave = { at: number | null } | null

function numberField(fd: FormData, name: string): number | null {
  const raw = fd.get(name)
  const n = typeof raw === 'string' && raw !== '' ? Number(raw) : NaN
  return Number.isFinite(n) ? n : null
}

/**
 * Read ONCE, with the clock as it was when the request arrived: `received - age` is at or a little after the true save time (the trip
 * counts as younger), so the phone's own save time wins when it is within the slack before that.
 */
export function queuedSave(fd: FormData, receivedMs: number): QueuedSave {
  const age = numberField(fd, SAVED_MS_AGO_FIELD)
  if (age === null) return null
  if (age < -CLOCK_SLACK_MS) return { at: null }
  const estimate = receivedMs - Math.max(0, age)
  const phone = numberField(fd, SAVED_AT_FIELD)
  const at = phone !== null && phone >= estimate - CLOCK_SLACK_MS && phone <= estimate ? phone : estimate
  return Number.isNaN(new Date(at).getTime()) ? null : { at }
}

/**
 * The refusal text for a queued Start / Day-Off saved on an earlier Manila day than `writeMs` (or on a day that cannot be told), else null.
 * Ask only after the client_submission_id lookup: a submission that already landed is a success, not a stopped one.
 */
export function lateSendRefusal(save: QueuedSave, type: string | null, filer: 'guard' | 'sa', writeMs: number): string | null {
  if (!save || (type !== 'start' && type !== 'day_off')) return null
  const what = type === 'day_off' ? 'Day-Off' : 'Start of Duty'
  if (save.at === null) {
    const who = filer === 'guard' ? 'ask your SA to file it for that day' : 'tell head office so they can add it for that day'
    return `Your phone's clock changed after this ${what} was saved, so we cannot tell which day it was. If it is for today, file it again now. Otherwise ${who}, then tap Discard.`
  }
  const saved = new Date(save.at)
  if (phtDateOf(saved.toISOString()) === phtDateOf(new Date(writeMs).toISOString())) return null
  const who = filer === 'guard' ? 'Ask your SA to file it for that day' : 'Tell head office so they can add it for that day'
  return `This ${what} was saved on ${formatPhtDateTime(saved, 'medium')} but only reached us today, so it was not recorded. ${who}, then tap Discard.`
}

/** A queued End with no open Start: most often its Start was stopped above, so it must not be told to file a Start now. */
export function queuedEndNoStartMessage(filer: 'guard' | 'sa'): string {
  const who = filer === 'guard' ? 'ask your SA to file the Start and End for that day' : 'tell head office so they can add the Start and End for that day'
  return `No open Start of Duty was found for this End of Duty. If its Start was not recorded, ${who}, then tap Discard. Do not file a new Start for it.`
}
