// lib/soundoff/late-send.ts
//
// A sound-off saved on a phone without signal is dated by the database when it ARRIVES (an own filing must be stamped "now", migration
// 20270124110100: an earlier Start would pad paid hours). So a Start or Day-Off that arrives on a later Manila day would be recorded on
// the wrong day. Owner rule (2026-12-31, #761): it is not sent, and the person is told who files it for the day they meant.
// An End is never stopped for its day: it belongs to the day of the Start it closes, so it never closes a Start from a later day.

import { phtDateOf } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

// Set by the offline replay handler only, afresh on every send.
/** Milliseconds between saving and sending, both read from the phone, so a phone clock that is simply wrong does not matter. Signed: negative = the clock moved back. */
export const SAVED_MS_AGO_FIELD = 'saved_ms_ago'

/** How far a save time may be off: the trip to the server and a small clock correction. */
export const CLOCK_SLACK_MS = 60_000

/** When a queued submission was saved; `at` null = the phone's clock moved back, so the day is unknown. The whole value is null for an online filing. */
export type QueuedSave = { at: number | null } | null

function numberField(fd: FormData, name: string): number | null {
  const raw = fd.get(name)
  const n = typeof raw === 'string' && raw !== '' ? Number(raw) : NaN
  return Number.isFinite(n) ? n : null
}

/**
 * Read ONCE, with the clock as it was when the request arrived: `at` = `received - age` is at or a little after the true save time (the
 * trip counts as younger), which lies within CLOCK_SLACK_MS before it.
 */
export function queuedSave(fd: FormData, receivedMs: number): QueuedSave {
  const age = numberField(fd, SAVED_MS_AGO_FIELD)
  if (age === null) return null
  if (age < -CLOCK_SLACK_MS) return { at: null }
  const at = receivedMs - Math.max(0, age)
  return Number.isNaN(new Date(at).getTime()) ? null : { at }
}

const phtDayOfMs = (ms: number) => phtDateOf(new Date(ms).toISOString())

/**
 * The refusal text for a queued Start / Day-Off saved on an earlier Manila day than `writeMs` (or on a day that cannot be told), else null.
 * Ask only after the client_submission_id lookup: a submission that already landed is a success, not a stopped one.
 */
export function lateSendRefusal(save: QueuedSave, type: string | null, filer: 'guard' | 'sa', writeMs: number): string | null {
  if (!save || (type !== 'start' && type !== 'day_off')) return null
  const what = type === 'day_off' ? 'Day-Off' : 'Start of Duty'
  const cannotTell = (why: string) => {
    const who = filer === 'guard' ? 'ask your SA to file it for that day' : 'tell head office so they can add it for that day'
    return `${why}, so we cannot tell which day it was. If it is for today, file it again now. Otherwise ${who}, then tap Discard.`
  }
  if (save.at === null) return cannotTell(`Your phone's clock changed after this ${what} was saved`)
  if (phtDayOfMs(save.at - CLOCK_SLACK_MS) !== phtDayOfMs(save.at)) return cannotTell(`This ${what} was saved close to midnight`)
  if (phtDayOfMs(save.at) === phtDayOfMs(writeMs)) return null
  const who = filer === 'guard' ? 'Ask your SA to file it for that day' : 'Tell head office so they can add it for that day'
  return `This ${what} was saved on ${formatPhtDateTime(new Date(save.at), 'medium')} but only reached us today, so it was not recorded. ${who}, then tap Discard.`
}

/**
 * A queued End saved on an earlier Manila day than a duty's Start cannot be that duty's End: a queued Start only lands on its own save
 * day, and a Start filed online comes before its End is saved. Filing it there would change that duty's paid hours (#761).
 */
export function endSavedBeforeStartDay(save: QueuedSave, startAt: string): boolean {
  return save !== null && save.at !== null && phtDayOfMs(save.at) < phtDateOf(startAt)
}

/** A queued End with no open Start: most often its Start was stopped above, so it must not be told to file a Start now. */
export function queuedEndNoStartMessage(filer: 'guard' | 'sa'): string {
  const who = filer === 'guard' ? 'ask your SA to file the Start and End for that day' : 'tell head office so they can add the Start and End for that day'
  return `No open Start of Duty was found for this End of Duty. If its Start was not recorded, ${who}, then tap Discard. Do not file a new Start for it.`
}
