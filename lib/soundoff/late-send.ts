// lib/soundoff/late-send.ts
//
// A sound-off saved on a phone without signal is dated by the database when it ARRIVES (an own filing must be stamped "now", migration
// 20270124110100: an earlier Start would pad paid hours). So a Start or Day-Off that arrives on a later Manila day would be recorded on
// the wrong day. Owner rule (2026-12-31, #761): it is not sent, and the person is told who files it for the day they meant.
// An End is never stopped: it belongs to the day of the Start it closes.

import { phtDateOf } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

/** Set by the offline replay handler only: milliseconds between saving and sending, both read from the phone, so a phone clock that is simply wrong does not matter. */
export const SAVED_MS_AGO_FIELD = 'saved_ms_ago'

/**
 * The refusal text for a queued Start / Day-Off saved on an earlier Manila day, else null (also for an online filing, which sends no age).
 * Ask only after the client_submission_id lookup: a submission that already landed is a success, not a stopped one.
 */
export function lateSendRefusal(fd: FormData, type: string | null, filer: 'guard' | 'sa', nowMs: number): string | null {
  if (type !== 'start' && type !== 'day_off') return null
  const raw = fd.get(SAVED_MS_AGO_FIELD)
  const ago = typeof raw === 'string' && raw !== '' ? Number(raw) : NaN
  if (!Number.isFinite(ago) || ago <= 0) return null
  const saved = new Date(nowMs - ago)
  if (Number.isNaN(saved.getTime()) || phtDateOf(saved.toISOString()) === phtDateOf(new Date(nowMs).toISOString())) return null
  const what = type === 'day_off' ? 'Day-Off' : 'Start of Duty'
  const who = filer === 'guard' ? 'Ask your SA to file it for that day' : 'Tell head office so they can add it for that day'
  return `This ${what} was saved on ${formatPhtDateTime(saved, 'medium')} but only reached us today, so it was not recorded. ${who}, then tap Discard.`
}
