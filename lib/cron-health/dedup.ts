import type { AlertAction, AlertState } from './types'

/** Decide whether the watchdog should fire/clear/stay-silent given the last
 *  alerted state and the freshly-computed verdict. Fires once when an episode
 *  starts (an open one is only re-sent by the daily reminder, isReminderDue);
 *  clears on recovery; re-fires on a mode change (stale↔failing).
 *  `verdict` is AlertState (not CronVerdict): `degraded` never pages, so the
 *  watchdog maps it to 'ok' BEFORE calling here — it can never be an episode.
 *  `unreadable`: the reading that would prove the failure could not be read this
 *  pass (see CronHealthReport.causeUnreadable). An 'ok' verdict then proves nothing,
 *  so it HOLDS an open episode (no action, state unchanged) instead of clearing it. */
export function decideAlertAction(
  prevState: AlertState,
  verdict: AlertState,
  { unreadable = false }: { unreadable?: boolean } = {},
): { action: AlertAction; newState: AlertState } {
  if (verdict === 'ok') {
    if (prevState === 'ok') return { action: 'none', newState: 'ok' }
    return unreadable ? { action: 'none', newState: prevState } : { action: 'clear', newState: 'ok' }
  }
  return prevState === verdict
    ? { action: 'none', newState: verdict }
    : { action: 'fire', newState: verdict }
}

/** 30 minutes under a day, so the hourly pass keeps the reminder on the same clock hour instead of drifting an hour later each day. */
const REMINDER_AFTER_MS = 23.5 * 3600_000

/** Is the daily reminder of an open episode due? `lastAlertAt` is the last alert or reminder stamp (missing / unreadable = due).
 *  A `failing` job that has not run since that stamp is not reminded while its last run is still inside its `staleHours` window
 *  (a weekly or monthly job waiting for its next run); past the window it has stopped running and is reminded, because
 *  `failing` outranks `stale`. An unknown last run reminds. */
export function isReminderDue({ verdict, nowMs, lastAlertAt, lastRunAt, staleHours }: {
  verdict: AlertState
  nowMs: number
  lastAlertAt: string | undefined
  lastRunAt: string | null
  staleHours: number
}): boolean {
  if (verdict === 'ok') return false
  const alertedMs = Date.parse(lastAlertAt ?? '')
  if (!Number.isFinite(alertedMs)) return true
  if (nowMs - alertedMs < REMINDER_AFTER_MS) return false
  // Date.parse of an unknown run is NaN, which is never <= the stamp.
  const ranMs = Date.parse(lastRunAt ?? '')
  return !(verdict === 'failing' && ranMs <= alertedMs && nowMs - ranMs <= staleHours * 3600_000)
}
