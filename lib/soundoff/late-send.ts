// lib/soundoff/late-send.ts
//
// A sound-off saved on a phone without signal is dated by the database when it ARRIVES (an own filing must be stamped "now", migration
// 20270124110100: an earlier Start would pad paid hours). So a Start or Day-Off that arrives on a later Manila day would be recorded on
// the wrong day. Owner rule (2026-12-31, #761): it is not sent, and the person is told who files it for the day they meant.
// An End is never stopped for its day: it belongs to the day of the Start it closes. When nothing says which Start that is, the person is
// asked; it is never guessed (#761, #789).

import { isNoonPhtAnchor, phtDateOf } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

// Set by the offline replay handler only, afresh on every send.
/** Milliseconds between saving and sending, both read from the phone, so a phone clock that is simply wrong does not matter. Signed: negative = the clock moved back. */
export const SAVED_MS_AGO_FIELD = 'saved_ms_ago'

/**
 * The clientSubmissionId of the Start queued before an End on the same phone, empty when there is none (lib/offline/queue.ts adds it at
 * enqueue; absent from an older app, or when the queue could not be read). Phone text: compare only, never log.
 */
export const QUEUED_START_FIELD = 'queued_start_submission'

/** How far back the phone's clock may move before a save time counts as unknown. */
export const CLOCK_SLACK_MS = 60_000

/**
 * How late a computed save time may read. The errors add up: a clock correction (up to CLOCK_SLACK_MS) plus the trip to the server (the
 * offline runner stops waiting after HANDLER_TIMEOUT_MS, lib/offline/run-queue.ts: 120 s). So a save this close after Manila midnight
 * may be from the day before, and one this close after a Start was filed may be from before it.
 */
const SAVE_TIME_MARGIN_MS = 5 * 60_000

/** When a queued submission was saved; `at` null = the phone's clock moved back, so the day is unknown. The whole value is null for an online filing. */
export type QueuedSave = { at: number | null } | null

function numberField(fd: FormData, name: string): number | null {
  const raw = fd.get(name)
  const n = typeof raw === 'string' && raw !== '' ? Number(raw) : NaN
  return Number.isFinite(n) ? n : null
}

/**
 * Read ONCE, with the clock as it was when the request arrived: `at` = `received - age` is at or a little after the true save time (the
 * trip counts as younger, and so does a clock set back by less than CLOCK_SLACK_MS).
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
  if (phtDayOfMs(save.at - SAVE_TIME_MARGIN_MS) !== phtDayOfMs(save.at)) return cannotTell(`This ${what} was saved close to midnight`)
  if (phtDayOfMs(save.at) === phtDayOfMs(writeMs)) return null
  const who = filer === 'guard' ? 'Ask your SA to file it for that day' : 'Tell head office so they can add it for that day'
  return `This ${what} was saved on ${formatPhtDateTime(new Date(save.at), 'medium')} but only reached us today, so it was not recorded. ${who}, then tap Discard.`
}

/**
 * Is this Start the one an End belongs to? 'unclear' is never guessed from the times: the person is asked.
 *  - 'proven': the form named it, or it is the Start queued before this End on the phone.
 *  - 'other': the form named another Start.
 *  - 'by_time': saved SAVE_TIME_MARGIN_MS or more after it was filed. A noon-stamped staff backfill does not count: noon is not when it was filed.
 *  - 'unclear': everything else, an online End that names no Start included.
 */
export type EndClaim = 'proven' | 'by_time' | 'other' | 'unclear'
export function endClaim(fd: FormData, save: QueuedSave, start: { id: string; submitted_at: string; client_submission_id?: string | null }): EndClaim {
  const named = String(fd.get('expected_start_id') ?? '').trim().toLowerCase()
  if (named === start.id.toLowerCase() || isQueuedStartOf(fd, start.client_submission_id)) return 'proven'
  if (named) return 'other'
  const savedAfter = save !== null && save.at !== null && save.at - SAVE_TIME_MARGIN_MS >= Date.parse(start.submitted_at)
  return savedAfter && !isNoonPhtAnchor(start.submitted_at) ? 'by_time' : 'unclear'
}

/** The `error` beside `confirm_start`, for a page loaded before it could ask the question. */
export function unclearEndMessage(startedAt: string): string {
  return `We could not tell whether this End of Duty is for your open duty that started on ${formatPhtDateTime(new Date(startedAt), 'medium')}, so it was not saved. Please open this page again and file your End of Duty again.`
}

/** Is the Start with this client_submission_id the one queued before this End on the phone? */
export function isQueuedStartOf(fd: FormData, startSubmissionId: string | null | undefined): boolean {
  return !!startSubmissionId && fd.get(QUEUED_START_FIELD) === startSubmissionId
}

/** A queued End with no open Start: most often its Start was stopped above, so it must not be told to file a Start now. */
export function queuedEndNoStartMessage(filer: 'guard' | 'sa'): string {
  const who = filer === 'guard' ? 'ask your SA to file the Start and End for that day' : 'tell head office so they can add the Start and End for that day'
  return `No open Start of Duty was found for this End of Duty. If its Start was not recorded, ${who}, then tap Discard. Do not file a new Start for it.`
}
