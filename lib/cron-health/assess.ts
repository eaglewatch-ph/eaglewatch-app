import type { AssessInput, CronVerdict } from './types'

/** Pure health assessor. Precedence:
 *  1. An authoritatively-unscheduled pg_cron job is `missing` regardless of history.
 *  2. A never-run cron is `ok` during a grace window (= its own stale window,
 *     measured from first-seen) then `missing`. Grace absent (first-seen null) ⇒ ok.
 *  3. Otherwise failing beats stale: a fires-but-throws job keeps a fresh heartbeat
 *     while its failure counter climbs; a job that stops entirely goes stale.
 *  3b. A reported partial failure (the newest run's own result) is `failing`: `degraded` would never page.
 *  4. A degraded self-report is the weakest non-ok signal — only reported when
 *     the cron is otherwise healthy (missing/failing/stale all beat it). */
export function assessCronHealth(input: AssessInput): CronVerdict {
  const {
    nowMs, lastCronAtMs, consecutiveFailures, staleHours, failStreak,
    firstSeenAtMs = null, scheduled = null, degraded = false, partialFailure = false,
  } = input
  if (scheduled === false) return 'missing' // pg_cron disabled/absent (authoritative)
  if (lastCronAtMs == null) {
    if (firstSeenAtMs != null && nowMs - firstSeenAtMs > staleHours * 3600_000) return 'missing'
    return 'ok' // never alarm before the first run / while within grace
  }
  if (partialFailure) return 'failing' // succeeded for pg_cron but left guards unprocessed (#1998): beats stale, after missing/never-ran
  if (consecutiveFailures >= failStreak) return 'failing'
  if (nowMs - lastCronAtMs > staleHours * 3600_000) return 'stale'
  if (degraded) return 'degraded'
  return 'ok'
}
