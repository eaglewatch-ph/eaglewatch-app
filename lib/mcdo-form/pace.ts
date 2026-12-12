// Backlog pace, per-run quota, new-lane caps and finish estimate (spec D3 / D16 / §5.5; plan
// Task 6). Pure: "now" and "today" are inputs, never read here. All days are PHT calendar days
// ("YYYY-MM-DD") via lib/datetime/pht (invariant 5); window times are PHT "HH:MM".
import { addDaysPHT, phtDateOf, phtDayBoundsUtc } from '@/lib/datetime/pht'

export type PaceSettings = {
  backlogEnabled: boolean
  backlogPaused: boolean
  aiPaused: boolean
  sendPaused: boolean
  /** When an admin gave "continue" for day 2+; null = still waiting. */
  continueAt: string | null
  ramp: { day1: number; days2to4: number; after: number }
  /** PHT "HH:MM", inclusive. */
  windowStart: string
  /** PHT "HH:MM", exclusive (a run at the end minute is blocked). */
  windowEnd: string
}

export type BacklogBlock =
  | 'switch_off'
  | 'paused'
  | 'ai_paused'
  | 'send_paused'
  | 'outside_window'
  | 'awaiting_continue'
  | 'daily_limit_reached'

const MS_PER_MIN = 60_000
const PHT_OFFSET_MS = 8 * 3600 * 1000

/** "HH:MM" → minutes after midnight. */
function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(':')
  return Number(h) * 60 + Number(m)
}

/** Milliseconds since PHT midnight of an ISO instant (fixed +8h, no DST). */
function msIntoPhtDay(nowIso: string): number {
  const t = new Date(nowIso).getTime() + PHT_OFFSET_MS
  return ((t % 86_400_000) + 86_400_000) % 86_400_000
}

/** GLOBAL backlog day number: distinct earlier PHT days with >= 1 backlog send, plus 1. */
export function backlogDayNumber(sendDaysPht: string[], todayPht: string): number {
  const earlier = new Set<string>()
  for (const d of sendDaysPht) if (d < todayPht) earlier.add(d)
  return earlier.size + 1
}

function dayQuota(ramp: PaceSettings['ramp'], dayNumber: number): number {
  if (dayNumber <= 1) return ramp.day1
  if (dayNumber <= 4) return ramp.days2to4
  return ramp.after
}

function switchBlock(s: PaceSettings): BacklogBlock | null {
  if (!s.backlogEnabled) return 'switch_off'
  if (s.backlogPaused) return 'paused'
  if (s.aiPaused) return 'ai_paused'
  if (s.sendPaused) return 'send_paused'
  return null
}

export function backlogAllowance(args: {
  nowIso: string
  s: PaceSettings
  sendDaysPht: string[]
  sentTodayBacklog: number
}): { allowed: number; blockedBy: BacklogBlock | null } {
  const { nowIso, s, sendDaysPht, sentTodayBacklog } = args
  const blocked = (b: BacklogBlock) => ({ allowed: 0, blockedBy: b })

  const sw = switchBlock(s)
  if (sw) return blocked(sw)

  const minute = Math.floor(msIntoPhtDay(nowIso) / MS_PER_MIN)
  if (minute < minutesOf(s.windowStart) || minute >= minutesOf(s.windowEnd)) return blocked('outside_window')

  const dayNumber = backlogDayNumber(sendDaysPht, phtDateOf(nowIso))
  if (dayNumber >= 2 && s.continueAt === null) return blocked('awaiting_continue')

  const left = dayQuota(s.ramp, dayNumber) - sentTodayBacklog
  if (left <= 0) return blocked('daily_limit_reached')
  return { allowed: left, blockedBy: null }
}

/**
 * How many backlog rows one run may send so the day's remainder spreads over the runs left in
 * the window: ceil(remainingToday / runsLeft), at most `maxPerRun`. 0 when nothing is left or the
 * window end has passed.
 */
export function perRunQuota(args: {
  remainingToday: number
  nowIso: string
  windowEnd: string
  cadenceMinutes: number
  maxPerRun: number
}): number {
  const { remainingToday, nowIso, windowEnd, cadenceMinutes, maxPerRun } = args
  if (remainingToday <= 0) return 0
  const minutesLeft = (minutesOf(windowEnd) * MS_PER_MIN - msIntoPhtDay(nowIso)) / MS_PER_MIN
  if (minutesLeft <= 0) return 0
  const runsLeft = Math.max(1, Math.ceil(minutesLeft / Math.max(1, cadenceMinutes)))
  return Math.min(maxPerRun, Math.ceil(remainingToday / runsLeft), remainingToday)
}

/**
 * New-lane safety caps (D16): `capRun` per run, `capDay` per PHT day. `capHit` names the cap that
 * leaves nothing to send (the day cap wins when both are used up); null while some allowance remains.
 */
export function newLaneAllowance(args: {
  sentThisRun: number
  sentTodayNew: number
  capRun: number
  capDay: number
}): { allowed: number; capHit: 'run' | 'day' | null } {
  const runLeft = Math.max(0, args.capRun - args.sentThisRun)
  const dayLeft = Math.max(0, args.capDay - args.sentTodayNew)
  const allowed = Math.min(runLeft, dayLeft)
  if (allowed > 0) return { allowed, capHit: null }
  return { allowed: 0, capHit: dayLeft === 0 ? 'day' : 'run' }
}

/** Longest simulation: ten years of backlog days (a zero ramp never finishes: no_capacity). */
const MAX_ESTIMATE_DAYS = 3660

/**
 * Finish date if "continue" is given every day from now on (a null `continueAt` is not a block
 * here). Today's remaining allowance is the day's number minus what was already sent today.
 */
export function estimateFinish(args: {
  remaining: number
  s: PaceSettings
  sendDaysPht: string[]
  sentTodayBacklog: number
  todayPht: string
}): { finishDatePht: string | null; daysLeft: number | null; blockedBy: string | null } {
  const { remaining, s, sendDaysPht, sentTodayBacklog, todayPht } = args
  const sw = switchBlock(s)
  if (sw) return { finishDatePht: null, daysLeft: null, blockedBy: sw }
  if (remaining <= 0) return { finishDatePht: todayPht, daysLeft: 0, blockedBy: null }

  let left = remaining
  const firstDay = backlogDayNumber(sendDaysPht, todayPht)
  for (let i = 0; i < MAX_ESTIMATE_DAYS; i++) {
    const quota = dayQuota(s.ramp, firstDay + i)
    left -= Math.max(0, i === 0 ? quota - sentTodayBacklog : quota)
    if (left <= 0) return { finishDatePht: addDaysPHT(todayPht, i), daysLeft: i, blockedBy: null }
  }
  return { finishDatePht: null, daysLeft: null, blockedBy: 'no_capacity' }
}

// ---- stalled check (shared by the sender watchdog and the progress banner) ---------------------------------------------

/** The new lane sends at any hour: a sendable row waiting longer than this is stalled. */
export const STALLED_NEW_MS = 30 * MS_PER_MIN

/** Longest span walked day by day; anything older counts as this many days (far past any stall threshold). */
const MAX_WINDOW_WALK_DAYS = 400

/**
 * Milliseconds of sending-window time between two instants: each PHT day contributes its [windowStart, windowEnd)
 * overlap with [fromMs, toMs]. 0 for a reversed range or a window that does not start before it ends.
 */
export function windowMsBetween(fromMs: number, toMs: number, windowStart: string, windowEnd: string): number {
  const startMin = minutesOf(windowStart)
  const endMin = minutesOf(windowEnd)
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs || !(endMin > startMin)) return 0
  let day = phtDateOf(new Date(fromMs).toISOString())
  const lastDay = phtDateOf(new Date(toMs).toISOString())
  let total = 0
  for (let i = 0; i < MAX_WINDOW_WALK_DAYS && day <= lastDay; i++) {
    const midnight = Date.parse(phtDayBoundsUtc(day).gteUtc)
    const lo = Math.max(fromMs, midnight + startMin * MS_PER_MIN)
    const hi = Math.min(toMs, midnight + endMin * MS_PER_MIN)
    if (hi > lo) total += hi - lo
    day = addDaysPHT(day, 1)
  }
  return total
}

export type StalledLane = 'new' | 'backlog'

/**
 * Which lanes look stalled. NEW: sends at any hour, so a sendable row waiting over 30 minutes. BACKLOG: sends only inside the
 * PHT window and only when nothing blocks it (backlogBlockedBy null = in the window, switched on, not paused, not awaiting
 * "continue", daily allowance left), so "untouched" is measured in window time: stalled after one full window-day of sending
 * time with no progress. The progress clock is the latest of the oldest sendable row's updated_at, the last backlog send and
 * the admin's "continue". An AI or send pause stops both lanes from being called stalled.
 */
export function stalledLanes(args: {
  nowMs: number
  s: PaceSettings
  newEnabled: boolean
  /** ready_at of the oldest sendable (queued, ready, not backing off) new-lane row; null = none. */
  oldestNewReadyAt: string | null
  /** updated_at of the oldest sendable backlog row; null = none. */
  oldestBacklogTouchedAt: string | null
  lastBacklogSentAt: string | null
  /** backlogAllowance(...).blockedBy for nowMs. */
  backlogBlockedBy: BacklogBlock | null
}): StalledLane[] {
  const { nowMs, s } = args
  const out: StalledLane[] = []
  if (s.sendPaused || s.aiPaused) return out

  if (args.newEnabled && args.oldestNewReadyAt) {
    const ready = Date.parse(args.oldestNewReadyAt)
    if (Number.isFinite(ready) && nowMs - ready > STALLED_NEW_MS) out.push('new')
  }

  if (s.backlogEnabled && !s.backlogPaused && args.backlogBlockedBy === null && args.oldestBacklogTouchedAt) {
    const marks = [args.oldestBacklogTouchedAt, args.lastBacklogSentAt, s.continueAt]
      .map((v) => (v ? Date.parse(v) : NaN))
      .filter(Number.isFinite)
    if (marks.length) {
      const idleMs = windowMsBetween(Math.max(...marks), nowMs, s.windowStart, s.windowEnd)
      const windowDayMs = (minutesOf(s.windowEnd) - minutesOf(s.windowStart)) * MS_PER_MIN
      if (windowDayMs > 0 && idleMs >= windowDayMs) out.push('backlog')
    }
  }
  return out
}
