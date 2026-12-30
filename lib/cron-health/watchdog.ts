import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { readCronHealth } from './read'
import { decideAlertAction, isReminderDue } from './dedup'
import type { AlertState, CronHealthReport } from './types'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { parseChannels, audienceTargetsForPreset } from './audiences'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { MONITORED_CRONS } from './registry'
import { partialFailureTextFor } from './run-result'
import { planEscalations, buildEscalationMessage, type EscalationRow } from './escalation'
import { parseEscalationHours, ESCALATION_HOURS_KEY, isSnoozedUntil } from './settings'
import { adminNoticeDelivered } from '@/lib/notifications/notice-delivered'
import { claimWatchdogPass } from './pass-claim'

const KIND = 'cron.health_alert'
const ESCALATION_KIND = 'cron.health_escalation'

/** The database (42883) or PostgREST (PGRST202, schema cache) says the function is not there: the migration has not been applied yet. */
function isMissingFunction(error: { code?: string; message?: string }): boolean {
  const message = error.message ?? ''
  return error.code === '42883' || error.code === 'PGRST202' || (/stamp_cron_escalations/.test(message) && /could not find|does not exist/i.test(message))
}

/** A fire/clear alert whose in-app copy was not written is retried ONCE (#2246c), in-app only after an accepted email, else on the job's current channel override: the episode is still consumed (no hourly spam),
 *  and this app_settings row remembers what to resend. It is reset ('') inside EVERY persisted transition's upsert, so it can never outlive the
 *  episode it was written in; it stores the `lastAlertAt` its own upsert wrote, and a retry runs only while that still matches. Alert text sits
 *  in an admin-only table (RLS), like the other cron-health keys. */
const alertRetryKey = (cronKey: string): string => `cron.health.alert_retry.${cronKey}`
type AlertRetry = {
  state: AlertState; priority: 'high' | 'medium'; title: string; body: string
  payload: Record<string, unknown>; lastAlertAt: string
  /** True only when an email was ACCEPTED for this alert: the retry is then in-app only; otherwise it follows the job's current channel override. */
  emailed: boolean
}
function parseAlertRetry(raw: string | undefined): AlertRetry | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<AlertRetry>
    if (typeof v?.state !== 'string' || typeof v.title !== 'string' || typeof v.body !== 'string' || typeof v.lastAlertAt !== 'string') return null
    return { state: v.state, priority: v.priority === 'medium' ? 'medium' : 'high', title: v.title, body: v.body, payload: v.payload ?? {}, lastAlertAt: v.lastAlertAt, emailed: v.emailed === true }
  } catch { return null }
}

/** The words and payload of a fire alert; the daily reminder of the same episode reuses them. */
function fireNotice(r: CronHealthReport): { title: string; body: string; payload: Record<string, unknown> } {
  // A run pg_cron recorded as succeeded that left guards unprocessed (#1998): consecutiveFailures is 0, so it gets its own words.
  const partial = r.verdict === 'failing' && r.consecutiveFailures < r.failStreak ? (r.partialFailure ?? null) : null
  const title =
    partial
      ? `${r.cron.label}: ${partialFailureTextFor(r.cron, partial)}`
      : r.verdict === 'failing'
      ? `${r.cron.label} runs keep failing (${r.consecutiveFailures}×)`
      : r.verdict === 'missing'
        ? `${r.cron.label} is not running`
        : `${r.cron.label} has stalled`
  const body =
    partial
      ? `The ${r.cron.label} job finished but ${partialFailureTextFor(r.cron, partial)}. Open Cron Health to investigate.`
      : r.verdict === 'failing'
      ? `The ${r.cron.label} job has failed ${r.consecutiveFailures} times in a row.${r.lastError ? ` Last error: ${r.lastError}.` : ''} Open Cron Health to investigate.`
      : r.verdict === 'missing'
        ? (r.scheduled === false
            ? `${r.cron.label} is disabled or unscheduled in pg_cron — it will not run. Open Cron Health to investigate.`
            : `${r.cron.label} has never run / has no recorded runs since it was added — check its schedule and route/job. Open Cron Health to investigate.`)
        : `The ${r.cron.label} job has stalled — ${r.detail}. Automation may be stopped. Open Cron Health to investigate.`
  const payload = { job: r.cron.key, verdict: r.verdict, consecutiveFailures: r.consecutiveFailures, lastError: r.lastError }
  return { title, body, payload }
}

type WatchdogSummary = { checked: number; fired: number; cleared: number; reminded: number; escalated: number; errors: string[]; skipped?: boolean }

/** One pass at a time (pass-claim.ts). The claim is taken BEFORE the health read, so the pass that runs reads fresh state.
 *  While another pass holds it, this one sends nothing, changes nothing and returns `skipped`. */
export async function runCronHealthWatchdog(supabase: SupabaseClient): Promise<WatchdogSummary> {
  const release = await claimWatchdogPass(supabase)
  if (!release) return { checked: 0, fired: 0, cleared: 0, reminded: 0, escalated: 0, errors: [], skipped: true }
  try {
    return await runPass(supabase)
  } finally {
    await release()
  }
}

/** Check every monitored cron and fire/clear `cron.health_alert`: one alert when an
 *  episode starts, then a daily reminder while it stays open (not muted or snoozed).
 *  Then run an escalation pass: unread `cron.health_alert` rows older than
 *  the global escalation window get ONE louder `cron.health_escalation` per job,
 *  and the original rows are stamped `escalated_at` so they never re-escalate.
 *  notifyAdmins self-gates on the registry `enabled` flag (master off ⇒ no-op)
 *  and emails the resolved audience service-role (works headless). Reminder rows never escalate. */
async function runPass(supabase: SupabaseClient): Promise<WatchdogSummary> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  const reports = await readCronHealth(supabase)

  // Stamp first_seen_at once per cron (grace anchor for the `missing` verdict).
  // ONE batched upsert with ignoreDuplicates — existing rows keep their original
  // value, so grace measures from first observation, not this run. Best-effort.
  try {
    const seedNow = new Date().toISOString()
    await sb.from('app_settings').upsert(
      reports.map((r) => ({ key: r.cron.firstSeenAtKey, value: seedNow })),
      { onConflict: 'key', ignoreDuplicates: true },
    )
  } catch (e) {
    console.error('[cron-health/watchdog] first_seen_at seed failed', e)
  }

  let fired = 0
  let cleared = 0
  let reminded = 0
  const errors: string[] = []

  for (const r of reports) {
    // Per-cron error boundary: one cron's failure must not abort the rest of the
    // (reusable, growing) registry — the whole run would otherwise 500 and skip
    // every later cron.
    try {
      const retryKey = alertRetryKey(r.cron.key)
      const { data: stateRows, error: stateErr } = await sb
        .from('app_settings')
        .select('key, value')
        .in('key', [r.cron.alertStateKey, r.cron.enabledKey, r.cron.channelsKey, r.cron.audienceKey, r.cron.snoozeUntilKey, r.cron.lastAlertAtKey, retryKey])
      // An unreadable state is UNKNOWN, not "ok": no alert, no retry, the retry marker untouched (the next pass reads again).
      if (stateErr) {
        console.error('[cron-health/watchdog] state read failed', { cronKey: r.cron.key, code: stateErr.code ?? 'unknown' })
        continue
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const kv = new Map<string, string>(((stateRows ?? []) as any[]).map((row) => [row.key, row.value]))
      const prev = ((kv.get(r.cron.alertStateKey) as AlertState) || 'ok') as AlertState
      // Per-cron mute: silence one noisy job without the master kill-switch. Default
      // unmuted. When muted we still persist newState below so un-muting doesn't
      // replay a stale episode; only the notifyAdmins call is skipped.
      const muted = (kv.get(r.cron.enabledKey) ?? 'true') !== 'true'
      const restrictChannels = parseChannels(kv.get(r.cron.channelsKey))
      const audienceOverride = audienceTargetsForPreset(kv.get(r.cron.audienceKey))
      // `degraded` never pages: map it to 'ok' BEFORE dedup so it clears an
      // open episode (the cron DID run) and can never fire or be persisted
      // as alert_state (AlertState stays 4-value).
      const alertVerdict = r.verdict === 'degraded' ? 'ok' : r.verdict
      // A reading that proves the failure but could not be read this pass (backlog / run result) is UNKNOWN, not healthy: it holds an open episode
      // (no "recovered", state untouched, so the escalation pass still sees it as open) instead of clearing it.
      const { action, newState } = decideAlertAction(prev, alertVerdict, { unreadable: r.causeUnreadable === true })
      const retry = parseAlertRetry(kv.get(retryKey))
      const retryMarkerPresent = (kv.get(retryKey) ?? '') !== ''
      if (action === 'none') {
        if (!retryMarkerPresent) {
          // Same episode, still unhealthy: a daily reminder until the job recovers, or is snoozed or muted.
          const nowMs = Date.now()
          if (muted || isSnoozedUntil(kv.get(r.cron.snoozeUntilKey), nowMs)) continue
          if (!isReminderDue({ verdict: alertVerdict, nowMs, lastAlertAt: kv.get(r.cron.lastAlertAtKey), lastRunAt: r.lastCronAt, staleHours: r.staleHours })) continue
          const nowIso = new Date(nowMs).toISOString()
          // Stamp first, send only if it landed: a persistent write problem can never turn this into an hourly resend.
          const { error: stampErr } = await sb.from('app_settings').upsert([
            { key: r.cron.lastAlertAtKey, value: nowIso, updated_at: nowIso },
            { key: r.cron.lastFiredAtKey, value: nowIso, updated_at: nowIso },
          ], { onConflict: 'key' })
          if (stampErr) {
            console.error('[cron-health/watchdog] reminder stamp write failed', { cronKey: r.cron.key, code: stampErr.code ?? 'unknown' })
            errors.push(r.cron.key)
            continue
          }
          const notice = fireNotice(r)
          try {
            // No in-app retry for a lost reminder: the next day's covers it.
            await notifyAdmins({
              allFailed: 'queue',
              type: KIND, priority: 'high', resourceType: 'cron',
              title: `Still not fixed: ${notice.title}`,
              body: `${notice.body} This is a daily reminder that repeats until the job recovers, or is snoozed or muted in Cron Health.`,
              payload: { ...notice.payload, reminder: true },
              restrictChannels,
              audienceOverride, audienceKey: r.cron.audienceKey,
              episode: { state: newState, lastAlertAt: nowIso },
            })
            reminded++
          } catch (e) {
            console.error('[cron-health/watchdog] reminder failed', { cronKey: r.cron.key, error: e })
          }
          continue
        }
        // Same episode, no transition: retry ONCE, in-app only. The marker is deleted first (and the retry skipped if that fails), so a
        // persistent write problem can never turn this into an hourly resend. A marker from another alert write, a muted job or a snoozed
        // fire episode is simply dropped.
        const { error: delErr } = await sb.from('app_settings').upsert({ key: retryKey, value: '', updated_at: new Date().toISOString() }, { onConflict: 'key' })
        if (delErr) {
          console.error('[cron-health/watchdog] alert retry marker reset failed', { cronKey: r.cron.key, code: delErr.code ?? 'unknown' })
          continue
        }
        const stillThisEpisode = !!retry && retry.state === prev && retry.lastAlertAt === kv.get(r.cron.lastAlertAtKey)
        const silenced = muted || (prev !== 'ok' && isSnoozedUntil(kv.get(r.cron.snoozeUntilKey), Date.now()))
        // An accepted email means an in-app-only resend, which the job's CURRENT override must still allow; with no accepted email the resend
        // follows that override as it stands now.
        const retryChannels = retry?.emailed ? (['in_app'] as ('in_app' | 'email')[]) : restrictChannels
        const channelAllowed = !retry?.emailed || !restrictChannels || restrictChannels.includes('in_app')
        if (stillThisEpisode && !silenced && channelAllowed && retry) {
          try {
            await notifyAdmins({
              allFailed: 'queue',
              type: KIND, priority: retry.priority, resourceType: 'cron', title: retry.title, body: retry.body, payload: retry.payload,
              restrictChannels: retryChannels, audienceOverride, audienceKey: r.cron.audienceKey,
              episode: { state: prev, lastAlertAt: retry.lastAlertAt },
            })
          } catch (e) {
            console.error('[cron-health/watchdog] alert retry failed', { cronKey: r.cron.key, error: e })
          }
        }
        continue
      }

      // Snoozed FIRES are skipped entirely — no notify AND no state persist, so
      // the episode is not consumed and the first pass after the snooze lapses
      // re-fires if the job is still unhealthy (snooze = defer, not mute).
      // Clears still flow: recovery news is useful mid-snooze, and skipping the
      // clear's persist would replay the episode on the next pass.
      if (action === 'fire' && isSnoozedUntil(kv.get(r.cron.snoozeUntilKey), Date.now())) continue

      // Notify is wrapped so a transient notify failure can NEVER skip the
      // state-persist below. Otherwise the same episode would re-fire every hour
      // (alert spam) — the dedup guarantee is "one fire per episode" (only the daily
      // reminder above repeats it), so the episode must be recorded as consumed even
      // if the notify attempt failed.
      // The one thing a lost in-app copy buys is a SINGLE in-app-only retry next pass (the retry marker below), never a re-fire.
      // Set when the alert's in-app copy was lost; the marker stays '' (atomic reset) otherwise.
      let retryMarker = ''
      const nowIso = new Date().toISOString()
      // The marker only helps when the in-app channel is in the cron's own channel override (else a retry could never write one).
      const inAppAllowed = !restrictChannels || restrictChannels.includes('in_app')
      const remember = (priority: 'high' | 'medium', title: string, body: string, payload: Record<string, unknown>, res: { inAppExpected: boolean; inAppRowId: string | null; emailSent: boolean } | null) => {
        if (inAppAllowed && (res === null || (res.inAppExpected && !res.inAppRowId))) {
          retryMarker = JSON.stringify({ state: newState, priority, title, body, payload, lastAlertAt: nowIso, emailed: res?.emailSent === true } satisfies AlertRetry)
        }
      }
      let alertText: { priority: 'high' | 'medium'; title: string; body: string; payload: Record<string, unknown> } | null = null
      try {
        if (!muted && action === 'fire') {
          const { title, body, payload } = fireNotice(r)
          alertText = { priority: 'high', title, body, payload }
          const res = await notifyAdmins({
            allFailed: 'queue',
            type: KIND, priority: 'high', resourceType: 'cron', title, body,
            payload,
            restrictChannels,
            audienceOverride, audienceKey: r.cron.audienceKey,
            episode: { state: newState, lastAlertAt: nowIso },
          })
          remember('high', title, body, payload, res)
          fired++
        } else if (!muted && action === 'clear') {
          const title = `✓ ${r.cron.label} recovered`
          const body = `The ${r.cron.label} job is healthy again.`
          const payload = { job: r.cron.key, recovered: true }
          alertText = { priority: 'medium', title, body, payload }
          const res = await notifyAdmins({
            allFailed: 'queue',
            type: KIND, priority: 'medium', resourceType: 'cron', title, body, payload,
            restrictChannels,
            audienceOverride, audienceKey: r.cron.audienceKey,
            episode: { state: newState, lastAlertAt: nowIso },
          })
          remember('medium', title, body, payload, res)
          cleared++
        }
      } catch (e) {
        console.error('[cron-health/watchdog] notifyAdmins failed', { cronKey: r.cron.key, error: e })
        // A throw: nobody can tell whether anything was delivered, so the retry is armed (a duplicate in-app row beats a lost alert).
        if (alertText) remember(alertText.priority, alertText.title, alertText.body, alertText.payload, null)
      }

      const stateUpserts = [
        { key: r.cron.alertStateKey, value: newState, updated_at: nowIso },
        { key: r.cron.lastAlertAtKey, value: nowIso, updated_at: nowIso },
        // Atomic with the transition: a marker never outlives its episode (it is '' unless THIS pass's alert lost its in-app copy).
        { key: retryKey, value: retryMarker, updated_at: nowIso },
      ]
      // Fire stamp for the page's "Last alert" column (reminders stamp it above). Muted fires consume
      // the episode but never notified — don't stamp those.
      if (action === 'fire' && !muted) {
        stateUpserts.push({ key: r.cron.lastFiredAtKey, value: nowIso, updated_at: nowIso })
      }
      const { error: writeErr } = await sb.from('app_settings').upsert(stateUpserts, { onConflict: 'key' })
      // Not fatal: the episode is not consumed, so the next pass re-evaluates it (and a queued copy of this alert is kept by the retry worker).
      if (writeErr) {
        console.error('[cron-health/watchdog] alert state write failed', { cronKey: r.cron.key, code: writeErr.code ?? 'unknown' })
        errors.push(r.cron.key)
      }
    } catch (e) {
      console.error('[cron-health/watchdog] error processing cron', { cronKey: r.cron.key, error: e })
      errors.push(r.cron.key)
    }
  }

  // ---- Escalation pass (item 9): stale UNACKNOWLEDGED alert rows go loud. ----
  // One escalation per job per pass; every candidate row gets escalated_at
  // stamped so a stale→failing double-fire can't re-escalate next hour.
  let escalated = 0
  try {
    const escalationMeta = await getNotificationMeta('admin', ESCALATION_KIND)
    if (escalationMeta.enabled) {
      const { data: hoursRow } = await sb
        .from('app_settings').select('value').eq('key', ESCALATION_HOURS_KEY).maybeSingle()
      const escalationHours = parseEscalationHours((hoursRow as { value?: string } | null)?.value)
      const nowMs = Date.now()
      const cutoffIso = new Date(nowMs - escalationHours * 3600_000).toISOString()
      const { data: staleRows } = await sb
        .from('admin_notifications')
        .select('id, created_at, payload')
        .eq('type', KIND)
        .eq('status', 'unread')
        // Daily reminders never escalate and are never stamped: left in, they would fill the row limit and hide newer alerts.
        .is('payload->>reminder', null)
        .lt('created_at', cutoffIso)
        .order('created_at', { ascending: true })
        .limit(100)
      const plans = planEscalations((staleRows ?? []) as EscalationRow[], nowMs, escalationHours)
      const cronByKey = new Map(MONITORED_CRONS.map((c) => [c.key, c]))
      for (const plan of plans) {
        try {
          const cron = cronByKey.get(plan.job)
          // Skip conditions (all skip WITHOUT stamping): a muted or snoozed
          // job was explicitly silenced — leaving the rows unstamped means
          // they re-qualify after unmute / snooze lapse — and a RECOVERED job
          // (alert_state 'ok') makes the unacknowledged fire row stale news,
          // not an active problem ("the job may still be broken" would be a
          // lie). Skip only on an EXPLICIT 'ok': a missing state key with a
          // live fire row is anomalous — respect the row and escalate. If the
          // job breaks again the state flips non-ok and the old
          // unacknowledged row escalates alongside the new episode, which is
          // correct. A job no longer in the registry still escalates (the
          // inbox row is real).
          if (cron) {
            const { data: silenceRows } = await sb
              .from('app_settings').select('key, value')
              .in('key', [cron.enabledKey, cron.snoozeUntilKey, cron.alertStateKey])
            const skv = new Map<string, string>(((silenceRows ?? []) as { key: string; value: string }[]).map((row) => [row.key, row.value]))
            if ((skv.get(cron.enabledKey) ?? 'true') !== 'true') continue
            if (isSnoozedUntil(skv.get(cron.snoozeUntilKey), nowMs)) continue
            if (skv.get(cron.alertStateKey) === 'ok') continue
          }
          let stampFailed = false
          const { title, body } = buildEscalationMessage({
            label: cron?.label ?? plan.job,
            firedAt: plan.oldestCreatedAt,
            escalationHours,
          })
          // Notify is kept separate from the stamp so a notify throw, or a
          // swallowed admin_notifications insert failure (checked on the result
          // below, #2208), skips the stamp and the rows retry next hour. The
          // fire/clear loop above deliberately differs: it consumes the episode
          // even when the notify failed, to avoid hourly alert spam.
          const res = await notifyAdmins({
            // The hourly pass re-sends only when the in-app row is missing AND no email went out; with the inbox row written, or an email-only channel,
            // every-send-failed still stamps escalated_at, so the [CRITICAL] email must be queued or it is lost. A queued copy reports emailSent, so the
            // stamp logic below stays consistent and nothing is sent twice.
            allFailed: 'queue',
            type: ESCALATION_KIND, priority: 'critical', resourceType: 'cron',
            // A failed stamp re-runs this pass: the same episode then shares one provider key, so the provider drops the repeat within its 24 h window.
            idempotencyBase: `${ESCALATION_KIND}:${plan.rowIds[0]}`,
            title, body,
            payload: { job: plan.job, escalated_from: plan.rowIds[0], original_created_at: plan.oldestCreatedAt },
          })
          // In-app row missing: when the [CRITICAL] email still went out the
          // escalation WAS delivered, so stamp anyway (else the hourly pass
          // re-sends the email forever) and only report it; with nothing
          // delivered, skip the stamp so the rows retry next hour.
          // An email-only escalation whose email nobody holds (#3196) is not delivered either.
          const inAppMissing = res.inAppExpected && !res.inAppRowId
          if (!adminNoticeDelivered(res) && !res.emailSent) throw new Error(inAppMissing ? 'cron_health_escalation: in-app notification was not written' : 'cron_health_escalation: email notification was not delivered')
          let jobFailed = inAppMissing
          const stampIso = new Date().toISOString()
          const stampedRows = ((staleRows ?? []) as EscalationRow[]).filter((row) => plan.rowIds.includes(row.id))
          // One statement stamps the whole group (all rows or none), so a partial failure cannot re-key the next pass's escalation (#3173).
          // While the function does not exist yet (the deploy can land before the migration) the per-row loop below is today's behaviour.
          const { error: rpcError } = await sb.rpc('stamp_cron_escalations', { p_ids: stampedRows.map((row) => row.id), p_stamp: stampIso })
          if (rpcError && isMissingFunction(rpcError)) {
            for (const row of stampedRows) {
              const { error: stampError } = await sb
                .from('admin_notifications')
                .update({ payload: { ...(row.payload ?? {}), escalated_at: stampIso } })
                .eq('id', row.id)
              if (stampError) {
                console.error('[cron-health/watchdog] escalation stamp failed', { cronKey: plan.job, code: stampError.code })
                jobFailed = true
                stampFailed = true
              }
            }
          } else if (rpcError) {
            console.error('[cron-health/watchdog] escalation stamp failed', { cronKey: plan.job, code: rpcError.code })
            jobFailed = true
            stampFailed = true
          }
          if (!stampFailed) escalated++
          if (jobFailed) errors.push(`escalation:${plan.job}`)
        } catch (e) {
          console.error('[cron-health/watchdog] escalation failed', { cronKey: plan.job, error: e })
          errors.push(`escalation:${plan.job}`)
        }
      }
    }
  } catch (e) {
    console.error('[cron-health/watchdog] escalation pass failed', e)
    errors.push('escalation:pass')
  }

  return { checked: reports.length, fired, cleared, reminded, escalated, errors }
}
