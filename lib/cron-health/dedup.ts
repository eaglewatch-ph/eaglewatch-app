import type { AlertAction, AlertState } from './types'

/** Decide whether the watchdog should fire/clear/stay-silent given the last
 *  alerted state and the freshly-computed verdict. Fires once per episode;
 *  clears on recovery; re-fires on a mode change (stale↔failing).
 *  `verdict` is AlertState (not CronVerdict): `degraded` never pages, so the
 *  watchdog maps it to 'ok' BEFORE calling here — it can never be an episode. */
export function decideAlertAction(
  prevState: AlertState,
  verdict: AlertState,
): { action: AlertAction; newState: AlertState } {
  if (verdict === 'ok') {
    return prevState === 'ok'
      ? { action: 'none', newState: 'ok' }
      : { action: 'clear', newState: 'ok' }
  }
  return prevState === verdict
    ? { action: 'none', newState: verdict }
    : { action: 'fire', newState: verdict }
}
