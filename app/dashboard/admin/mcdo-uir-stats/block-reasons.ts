// Why each lane is not sending right now, in words for the admin (plan Task 13: "pause/continue/resume with the block reason").
// Pure: "now" arrives as data. Mirrors the order of the sender's own checks (lib/mcdo-form/pace.ts switchBlock / backlogAllowance).
import type { BlockReason, SettingsView } from './types'

const PHT_OFFSET_MS = 8 * 3600 * 1000

function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(':')
  return Number(h) * 60 + Number(m)
}

/** PHT minutes after midnight for an epoch instant (fixed +8 h, no DST). */
function phtMinute(nowMs: number): number {
  const t = nowMs + PHT_OFFSET_MS
  return Math.floor((((t % 86_400_000) + 86_400_000) % 86_400_000) / 60_000)
}

export function blockReasons(args: {
  settings: SettingsView
  production: boolean
  formChanged: boolean
  nowMs: number
  backlogDayNumber: number
  backlogSentToday: number
  backlogDailyLimit: number
  newSentToday: number
  newCapDay: number
}): BlockReason[] {
  const { settings: s, nowMs } = args
  const out: BlockReason[] = []
  const add = (lane: BlockReason['lane'], text: string) => out.push({ lane, text })

  if (!args.production) add('all', 'This is not the live site: nothing is sent to McDo from here.')
  if (args.formChanged) add('all', "McDo's form changed since it was approved. Approve the new version below.")
  if (s.sendPausedAt) add('all', `Sending is stopped${s.sendPausedReasonText ? ` (${s.sendPausedReasonText})` : ''}. Resume it once the cause is dealt with.`)
  if (s.aiPausedAt) add('all', `The AI tidy-up is paused${s.aiPausedReasonText ? ` (${s.aiPausedReasonText})` : ''}. Nothing is sent untidied.`)
  if (s.backoffUntil && Date.parse(s.backoffUntil) > nowMs) add('all', "McDo's form asked us to slow down; sending is backing off for a short while.")

  if (!s.backlogEnabled) add('backlog', 'The backlog switch is off.')
  else {
    if (s.backlogPaused) add('backlog', 'The backlog is paused by an admin.')
    if (args.backlogDayNumber >= 2 && s.continueAt === null) add('backlog', `Backlog day ${args.backlogDayNumber} is waiting for you to press Continue.`)
    const minute = phtMinute(nowMs)
    if (minute < minutesOf(s.pace.windowStart) || minute >= minutesOf(s.pace.windowEnd)) {
      add('backlog', `Outside the send window (${s.pace.windowStart} to ${s.pace.windowEnd} PHT).`)
    } else if (args.backlogDailyLimit > 0 && args.backlogSentToday >= args.backlogDailyLimit) {
      add('backlog', `Today's backlog limit of ${args.backlogDailyLimit} has been sent.`)
    }
  }

  if (!s.newEnabled) add('new', 'The new-reports switch is off.')
  else if (args.newCapDay > 0 && args.newSentToday >= args.newCapDay) add('new', `Today's safety limit of ${args.newCapDay} new reports has been reached.`)
  return out
}
