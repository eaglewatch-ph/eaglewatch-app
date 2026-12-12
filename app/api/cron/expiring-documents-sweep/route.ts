// app/api/cron/expiring-documents-sweep/route.ts
// Daily Vercel-Cron worker: fans out document-expiry reminders (4 alerts/doc:
// 3 configurable pre-expiry tiers + 1 expired alert), deduped via
// reminded_thresholds. Also fires the guard "My Documents" expiry nudge
// (aggregated per guard, 14-day cadence via guard_last_nudged_at — see
// lib/doc201/guard-nudge.ts). Inert until documents exist. Bearer auth,
// admin-client guard, heartbeat, and run-outcome recording live in
// withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { expiringDocumentsSweep } from '@/lib/cron-health/registry'
import { runDocumentReminderSweep } from '@/lib/employees/document-reminder-sweep'
import { runGuardDocNudge } from '@/lib/doc201/guard-nudge'
import { runLicenceNoticeSweep, type LicenceSweepResult } from '@/lib/doc201/licence-notice-sweep'
import { licenceSweepHealth } from '@/lib/doc201/licence-notice-health'
import {
  runResignationNotices,
  resignationNoticeHealth,
  runResignationOverdueMovements,
  resignationOverdueMovementHealth,
  type ResignationMovementNotInstalled,
  type ResignationMovementResult,
  type ResignationNoticeResult,
} from '@/lib/employees/resignation-notices'
import { todayPHT } from '@/lib/datetime/pht'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// The nudge loop below does ~1 insert + 1 update per eligible guard,
// sequentially, on top of the reminder sweep's own paginated reads — match
// the sibling crons' budget (coverage-health-refresh, accessibility-nudge,
// ddo-automation, experience-drain-watch, idof-paper-trail-nudge all set 300).
export const maxDuration = 300

// Shared wall-clock budget of the run (route maxDuration is 300 s): the licence sweep runs last and stops claiming at this deadline.
const ROUTE_BUDGET_MS = 240_000

export const GET = withCronHealth(expiringDocumentsSweep, async (sb) => {
  const routeStart = Date.now()
  const sweep = await runDocumentReminderSweep()
  // Nudge runs AFTER the sweep and never blocks it — a nudge failure must not
  // mark the whole reminder cron red for retry (the sweep already stamped).
  // It DOES mark the run `degraded` (lib/cron-health/outcome.ts: "a
  // SUCCESSFUL run that self-reported partial failure") so a total nudge
  // failure or partial per-guard failures surface on the Cron Health page
  // instead of reading identically to a quiet day with nothing to nudge.
  let nudge = { candidates: 0, nudgedGuards: 0, errors: 0 }
  let nudgeRunError: string | null = null
  try {
    nudge = await runGuardDocNudge()
  } catch (e) {
    console.error('[guard-doc-nudge] run failed', e)
    nudgeRunError = (e as Error)?.message ?? 'guard doc nudge run failed'
  }
  const nudgeDegraded = nudgeRunError != null || nudge.errors > 0
  // Security licence notices (PR 2): last, and never blocks the reminder sweep or the nudge. A failure only marks the run degraded.
  let licence: LicenceSweepResult | null = null
  let licenceErr: unknown = null
  try {
    licence = await runLicenceNoticeSweep(sb, { deadlineMs: routeStart + ROUTE_BUDGET_MS })
  } catch (e) {
    console.error('[doc201-licence-sweep] run failed', e)
    licenceErr = e
  }
  const licenceHealth = licenceSweepHealth(licence, licenceErr)
  // One PHT day for both Resignation stages (#2607): the filing stage and the reminder stage must agree on "today", or a run straddling midnight
  // would file for one day and remind for the next.
  const resignationToday = todayPHT()
  // Resignation filing (#2607 ruling f), BEFORE the reminders: files a pending Resignation movement for a guard whose letter's last day passed, so the
  // reminder run that follows sees (and names) that waiting movement. Never blocks anything: a throw only marks the run degraded; before the
  // activation migration the function does not exist and the answer is "not installed" (not degraded; degraded once the resignation_letter type is active).
  let movements: ResignationMovementResult | ResignationMovementNotInstalled | null = null
  let movementsErr: unknown = null
  try {
    movements = await runResignationOverdueMovements(sb, resignationToday)
  } catch (e) {
    console.error('[resignation-movements] run failed', e)
    movementsErr = e
  }
  const movementsHealth = resignationOverdueMovementHealth(movements, movementsErr)
  // Resignation-letter reminders (#2607): one SQL call after the licence sweep, never blocks anything above. A failed recipient or a filing with no HR
  // to tell only marks the run degraded.
  let resignation: ResignationNoticeResult | null = null
  let resignationErr: unknown = null
  try {
    resignation = await runResignationNotices(sb, resignationToday)
  } catch (e) {
    console.error('[resignation-notices] run failed', e)
    resignationErr = e
  }
  const resignationHealth = resignationNoticeHealth(resignation, resignationErr)
  // Licence duty block housekeeping (Task 7, F6): one bounded prune a day of the grant / note / superseded-ledger rows. Own try/catch: a failure
  // only logs a constant line and never changes the sweep result.
  try {
    const { error: pruneErr } = await sb.rpc('licence_posting_prune')
    if (pruneErr) console.error('[licence-posting-prune] failed')
  } catch {
    console.error('[licence-posting-prune] failed')
  }
  const problems = [
    ...(nudgeDegraded ? [nudgeRunError ?? `guard doc nudge: ${nudge.errors} guard(s) failed to notify/stamp`] : []),
    ...(licenceHealth.degraded_detail ? [licenceHealth.degraded_detail] : []),
    ...(movementsHealth.degraded_detail ? [movementsHealth.degraded_detail] : []),
    ...(resignationHealth.degraded_detail ? [resignationHealth.degraded_detail] : []),
  ]
  return {
    ...sweep,
    nudgeCandidates: nudge.candidates,
    nudgedGuards: nudge.nudgedGuards,
    nudgeErrors: nudge.errors,
    ...(licence ? {
      licenceRows: licence.rows, licenceMembers: licence.members, licenceInAppSent: licence.inAppSent, licenceEmailSent: licence.emailSent,
      licenceEmailRetry: licence.emailRetry, licenceErrors: licence.errors,
    } : {}),
    ...(movements && !('installed' in movements) ? {
      resignationFiled: movements.filed, resignationWithdrawn: movements.withdrawn, resignationCancelled: movements.cancelled, resignationMovementFailed: movements.failed,
    } : {}),
    ...(movementsHealth.detail ? { resignationMovementDetail: movementsHealth.detail } : {}),
    ...(resignation ? { resignationSent: resignation.sent, resignationFailed: resignation.failed, resignationNoHr: resignation.noHr } : {}),
    ...(problems.length > 0 ? { degraded: true, degraded_detail: problems.join('; ') } : {}),
  }
})
