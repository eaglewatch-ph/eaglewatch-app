import type { AlertAction, AlertState } from './types'

/** Decide whether the watchdog should fire/clear/stay-silent given the last
 *  alerted state and the freshly-computed verdict. Fires once per episode;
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
