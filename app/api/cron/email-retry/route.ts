// app/api/cron/email-retry/route.ts
//
// Vercel-Cron worker for the per-recipient email retry queue (#2288). The notifier fan-outs (notifyAdmins, notifySupervisors, the website-leads
// dispatch) count "at least one recipient accepted" as the email leg done; each recipient whose own send FAILED was parked in
// public.email_retry_queue by lib/notifications/email-retry.ts. Every 15 minutes: delete the expired rows (older than 24 h: the original failure
// is already in the Email Activity Log, so abandoning one only logs a count), then re-send up to 50 due rows oldest-first through sendEmail with
// the stored fields, the same log source/kind (the retry shows in the Email Activity Log) and the same Idempotency-Key (a retry inside the
// provider's 24 h window can never double-deliver).
//
//   accepted -> delivered_at stamped (#3172: the row stays, never retried again, until the expiry sweep, so a replay of the same keyed notice with
//               drifted content finds it and does not send a second copy; row deleted instead while the column is missing)
//   suppressed (throttle, master pause: deliberate drops) -> row deleted
//   failed -> attempts + 1, last_error, next_attempt_at from planEmailRetry (15 min -> 1 h -> 4 h; the day's quota out -> after the next
//             UTC midnight); a monthly-quota failure or the 4th failed attempt -> row deleted
//
// Before a stored body is released the recipient is re-checked (the kind's email gate in the registry; an active profile with email on, or for
// the website-lead kinds the lead audience as it stands now; for the other admin / supervisor notices the audience re-resolved by the notifier's
// OWN decision path from the context stored on the row: adminEmailAudienceIncludes / supervisorEmailAudienceIncludes): a recipient who is no longer
// in it gets the row dropped as suppressed; a cron-health copy is also dropped once its alert episode is over (the persisted alert state / last-alert
// stamp no longer match the episode stored on the row, #3165). A read that fails leaves the row queued; a row with no stored context cannot be checked and is dropped.
//
// Overlapping runs: a row is claimed by a conditional UPDATE that pushes next_attempt_at 10 minutes ahead of the CLAIM (only if it still holds the
// value this run read), so the second run finds nothing to update and skips the row. A run that dies mid-send leaves the row to come due again in
// 10 minutes. maxDuration (300 s) is shorter than the lease, and the loop stops claiming near it, so a lease always outlives its invocation.
//
// Per-row failures never throw (the run succeeded; the row is retried later): they mark the run degraded (non-paging amber, drill-through to
// the failed sends). Bearer auth, admin-client guard, heartbeat and outcome recording live in withCronHealth.

import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { emailRetry } from '@/lib/cron-health/registry'
import { sendEmail, type SendEmailArgs, type SendEmailResult } from '@/lib/notifications/email'
import { planEmailRetry } from '@/lib/notifications/email-retry'
import { getNotificationMetaStrict } from '@/lib/notifications/registry'
import { DIGEST_KEYS } from '@/lib/notifications/email-controls-meta'
import type { NotificationMetaRow } from '@/lib/notifications/registry-types'
import { readOptedOutUserIds } from '@/lib/notifications/kind-opt-out'
import { audienceTargetsForPreset, parseChannels } from '@/lib/cron-health/audiences'
import { isSnoozedUntil } from '@/lib/cron-health/settings'
import { audienceEmailsForKind } from '@/lib/notifications/email-recipients'
import { adminEmailAudienceIncludes, type AdminAudienceContext } from '@/lib/notifications/admin-notify'
import { supervisorEmailAudienceIncludes, type SupervisorAudienceContext } from '@/lib/notifications/supervisor-notify'
import { LeadRecipientsConfigError, recipientsFor, type LeadFunnel } from '@/lib/website-leads/recipients'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const BATCH_LIMIT = 50
const CLAIM_LEASE_MS = 10 * 60 * 1000
/** A held (snoozed) copy is re-checked at the snooze end or after this long, whichever is sooner: the snooze can be cleared or shortened meanwhile. */
const HOLD_RECHECK_MS = 60 * 60 * 1000
/** Stop claiming new rows this long before maxDuration so every claimed row finishes inside the invocation (its lease, 10 min, is longer still). */
const RUN_BUDGET_MS = 240 * 1000

// Kinds whose sender gates the email leg with digestCadenceGate but that the settings editor does not list as digests (DIGEST_KEYS): the
// worker must apply a cadence of 'off' to their queued copies too. Senders: ci-ops-digest, travel-flagged-digest, dar-not-filed-digest,
// dmc-drift-sweep (app/api/cron/*) and lib/doc201/backlog-digest-sweep.ts (the license off-screen digest).
const CADENCE_GATED_NOT_IN_DIGEST_KEYS = new Set([
  'admin:critical_incident.ops_digest', 'admin:travel.flagged_digest', 'admin:dar.not_filed_digest',
  'admin:manhour.dmc_snapshot_drift', 'admin:doc201.license_offscreen_digest',
])

/** The website-lead kinds: their recipients are the registry audience (or the env list), external mailboxes included, not profiles. */
const LEAD_FUNNEL_BY_KIND: Record<string, LeadFunnel> = { 'website.new_inquiry': 'inquiry', 'website.new_application': 'application' }

type QueueRow = {
  id: number
  to_email: string
  subject: string
  html: string
  from_email: string | null
  reply_to: string | string[] | null
  idempotency_key: string | null
  source: string
  kind: string
  resource_type: string | null
  resource_id: string | null
  audience_context: unknown
  attempts: number
  next_attempt_at: string
}

const THROTTLE_SOURCES = ['admin', 'personal', 'supervisor'] as const

function sendArgsFor(row: QueueRow): SendEmailArgs {
  const throttleSource = THROTTLE_SOURCES.find((s) => s === row.source)
  return {
    to: row.to_email,
    subject: row.subject,
    html: row.html,
    ...(row.from_email ? { from: row.from_email } : {}),
    ...(row.reply_to ? { replyTo: row.reply_to } : {}),
    ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}),
    log: { source: row.source, kind: row.kind, resourceType: row.resource_type ?? undefined, resourceId: row.resource_id ?? undefined },
    // Same per-recipient throttle as the original send: a newer notice of this kind that already reached the recipient wins (the stale retry
    // is then suppressed and dropped).
    ...(throttleSource ? { throttle: { source: throttleSource, kind: row.kind } } : {}),
  }
}

/** The delivered_at column is not in the schema yet (Postgres 42703, or PostgREST's schema-cache miss PGRST204 / a parse error naming it). */
function isMissingDeliveredColumn(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null
  if (!e) return false
  return e.code === '42703' || e.code === 'PGRST204' || /delivered_at/.test(e.message ?? '')
}

/** A fire copy of a snoozed job: keep the row, not due again until `until` (ISO, the snooze end). */
type Hold = { hold: true; until: string }

/** Is the recipient still among the people the notifier would email for this notice NOW? The queue row stores the per-call audience override and the
 *  per-event ids the sender resolved with (audience_context); the decision is the notifier's own (adminEmailAudienceIncludes /
 *  supervisorEmailAudienceIncludes: current registry plan, the stored context, the dispatcher's legacy / retain fallbacks). A row with no usable
 *  context cannot be checked: fail closed (false). A hold = not wanted right now but not stale either (a fire alert of a snoozed job): keep the row, due again at `until` (the snooze end). Throws when a read fails. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function stillInAudience(sbAny: any, row: QueueRow, personId: string, meta: NotificationMetaRow): Promise<boolean | Hold> {
  const stored = row.audience_context
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return false
  if (row.source === 'supervisor') {
    const sup = stored as Partial<SupervisorAudienceContext>
    if (typeof sup.detachmentId !== 'string' || !sup.detachmentId) return false
    return supervisorEmailAudienceIncludes(sbAny, row.kind, sup as SupervisorAudienceContext, personId)
  }
  const adm = stored as Partial<AdminAudienceContext>
  if (!adm.ctx || typeof adm.ctx !== 'object') return false
  // A cron-health copy: the watchdog applies the cron's CURRENT mute, channels and audience preset at each dispatch, so re-read them (a change after
  // the failure applies to the queued copy too; unset ⇒ enabled, both channels, the registry audience). The enabled / channels keys share the audience
  // key's cron.health.<key>.* namespace. A failed read throws: the row stays queued.
  if (typeof adm.audienceKey === 'string' && adm.audienceKey) {
    const ns = adm.audienceKey.replace(/\.audience$/, '')
    const episode = adm.episode && typeof adm.episode.state === 'string' && typeof adm.episode.lastAlertAt === 'string' ? adm.episode : null
    const { data, error } = await sbAny.from('app_settings').select('key, value').in('key', [adm.audienceKey, `${ns}.enabled`, `${ns}.channels`, `${ns}.alert_state`, `${ns}.last_alert_at`, `${ns}.snooze_until`])
    if (error) throw new Error('cron delivery setting read failed')
    const kv = new Map<string, string>((data ?? []).map((r: { key: string; value: string }) => [r.key, r.value]))
    if ((kv.get(`${ns}.enabled`) ?? 'true') !== 'true') return false
    // The episode the copy was queued for (#3165): once the job recovered or a newer alert pass began, the watchdog has moved the persisted alert
    // state / last-alert stamp on, and this copy is stale news. A row without episode fields (queued before this existed) keeps today's behaviour.
    // Dropped only on positive evidence that a later transition superseded the copy: the stored stamp is newer than the copy's, or equal with a different
    // state. A stored stamp older than the copy's, or missing, means the watchdog's state write never landed (it queues the copy first): the job may still
    // be failing and this is the only copy, so it stays eligible.
    if (episode) {
      const storedAt = Date.parse(kv.get(`${ns}.last_alert_at`) ?? '')
      const copyAt = Date.parse(episode.lastAlertAt)
      if (Number.isFinite(storedAt) && Number.isFinite(copyAt) && (storedAt > copyAt || (storedAt === copyAt && (kv.get(`${ns}.alert_state`) ?? 'ok') !== episode.state))) return false
    }
    const channels = parseChannels(kv.get(`${ns}.channels`))
    if (channels && !channels.includes('email')) return false
    // The watchdog stays silent for a snoozed job's fire alerts and lets the recovery notice through; a queued copy follows the same rule. It is held,
    // not dropped: the episode check above drops it once the job recovers or a newer alert pass begins.
    if (episode && episode.state !== 'ok' && isSnoozedUntil(kv.get(`${ns}.snooze_until`), Date.now())) return { hold: true, until: new Date(Date.parse(kv.get(`${ns}.snooze_until`) as string)).toISOString() }
    const override = audienceTargetsForPreset(kv.get(adm.audienceKey))
    return adminEmailAudienceIncludes(sbAny, meta, { ctx: adm.ctx, ...(override ? { audienceOverride: override } : {}) }, personId)
  }
  return adminEmailAudienceIncludes(sbAny, meta, adm as AdminAudienceContext, personId)
}

/** Is the stored copy still wanted? Re-read at send time (the body was queued up to 24 h ago): the registry kind must still email, and the
 *  recipient must still be on the list. Throws when a read fails (the caller leaves the row for the next run). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function stillWanted(sbAny: any, row: QueueRow): Promise<boolean | Hold> {
  if (row.source !== 'admin' && row.source !== 'supervisor') return true
  // Strict: a failed registry read must not look like a switched-off kind (it would drop the row).
  const meta = await getNotificationMetaStrict(row.source, row.kind)
  if (!meta.enabled || !Array.isArray(meta.channels) || !meta.channels.includes('email')) return false
  // A digest whose cadence was set to 'off' after it was queued: the sender treats 'off' as no email leg (digestCadenceGate), and the setting applies at once.
  // Cadence-gated kinds only: every other kind ignores the cadence column, so a queued one-off notice is still sent.
  const gatedKey = `${row.source}:${row.kind}`
  if ((DIGEST_KEYS.has(gatedKey) || CADENCE_GATED_NOT_IN_DIGEST_KEYS.has(gatedKey)) && meta.email_digest_cadence === 'off') return false

  const funnel = LEAD_FUNNEL_BY_KIND[row.kind]
  if (row.source === 'admin' && funnel) {
    // Same list the dispatcher uses now: the registry audience, else the env list (an unset env list means nobody is configured).
    // Only "no env list configured" means nobody is wanted; any other failure (registry, profile or preference read) propagates so the row stays.
    let current: string[]
    try {
      current = (await audienceEmailsForKind('admin', row.kind, 'website-leads', true)) ?? recipientsFor(funnel)
    } catch (e) {
      if (e instanceof LeadRecipientsConfigError) return false
      throw e
    }
    return current.some((e) => e.trim().toLowerCase() === row.to_email.trim().toLowerCase())
  }

  // pii-read: service-role — cron route: withCronHealth checks the cron secret and passes the service-role client
  const { data: people, error: pplError } = await sbAny.from('profiles').select('id, status').eq('email', row.to_email).limit(1)
  if (pplError) throw new Error('email-retry: recipient read failed')
  const person = (people ?? [])[0] as { id: string; status: string } | undefined
  if (!person || person.status !== 'active') return false
  // The audience the notice was sent for (a copy queued for someone who has since left it must not release its stored body).
  const inAudience = await stillInAudience(sbAny, row, person.id, meta)
  if (typeof inAudience === 'object') return inAudience
  if (!inAudience) return false
  const { data: prefs, error: prefError } = await sbAny.from('user_notification_preferences').select('channel_email').eq('user_id', person.id).limit(1)
  if (prefError) throw new Error('email-retry: preference read failed')
  if (((prefs ?? [])[0] as { channel_email?: boolean } | undefined)?.channel_email === false) return false
  // A personal switch-off of an OPTIONAL kind, as the senders honour it (a mandatory registry kind ignores it). Unknown = cannot tell: throw so
  // the row stays queued.
  if (!meta.mandatory) {
    const optOut = await readOptedOutUserIds(sbAny, [person.id], row.kind)
    if (!optOut.known) throw new Error('email-retry: opt-out read failed')
    if (optOut.ids.has(person.id)) return false
  }
  return true
}

export const GET = withCronHealth(emailRetry, async (sbAny) => {
  const startMs = Date.now()
  const nowIso = new Date(startMs).toISOString()

  // Feature flag off: nothing a retry could achieve, and re-enabling email later must not flush a stale backlog (same doctrine as
  // process-notification-emails). Drop the queue. A MISSING provider key in production is not a shutdown: sendEmail treats it as a retryable
  // failure, so the unexpired rows stay and the run is reported. The expiry purge runs first, so the 24 h retention holds through an outage.
  if (process.env.EMAIL_NOTIFICATIONS_ENABLED !== 'true') {
    const { data: dropped, error: dropError } = await sbAny.from('email_retry_queue').delete().gte('id', 0).select('id')
    if (dropError) throw new Error('email-retry: queue clear failed')
    const count = (dropped ?? []).length
    if (count > 0) console.log('[cron/email-retry] email disabled: cleared the queue', { count })
    return { skipped: true, reason: 'email_disabled', dropped: count }
  }
  // A delivered receipt (delivered_at set, #3172) expiring is routine cleanup, not an abandoned email: only pending rows count. While the column does
  // not exist yet the select must not name it, and nothing there is a receipt.
  const purge = (cols: string) => sbAny.from('email_retry_queue').delete().lt('expires_at', nowIso).select(cols)
  let { data: expired, error: expireError } = await purge('id, delivered_at')
  if (expireError && isMissingDeliveredColumn(expireError)) ({ data: expired, error: expireError } = await purge('id'))
  // Mid-body error-return converted to a throw (recorded as a failed run): returning it would record a success.
  if (expireError) throw new Error('email-retry: expiry purge failed')
  const expiredCount = ((expired ?? []) as { delivered_at?: string | null }[]).filter((r) => !r.delivered_at).length
  if (expiredCount > 0) console.log('[cron/email-retry] abandoned expired emails', { count: expiredCount })

  if (!process.env.RESEND_API_KEY && process.env.NODE_ENV === 'production') {
    console.error('[cron/email-retry] RESEND_API_KEY missing: queue left untouched')
    return { skipped: true, reason: 'provider_key_missing', expired: expiredCount, degraded: true, degraded_detail: 'RESEND_API_KEY is not set: queued email retries are waiting' }
  }

  // Pending rows only: a delivered row (delivered_at set, #3172) stays until expires_at so a replay of the same keyed notice finds it. While the
  // column does not exist yet (the deploy can land before the migration), the same read without that filter is today's behaviour.
  const readDue = (skipDelivered: boolean) => {
    let q = sbAny
      .from('email_retry_queue')
      .select('id, to_email, subject, html, from_email, reply_to, idempotency_key, source, kind, resource_type, resource_id, audience_context, attempts, next_attempt_at')
      .lte('next_attempt_at', nowIso)
    if (skipDelivered) q = q.is('delivered_at', null)
    return q.order('created_at', { ascending: true }).order('id', { ascending: true }).limit(BATCH_LIMIT)
  }
  let deliveredColumn = true
  let { data: dueData, error: dueError } = await readDue(true)
  if (dueError && isMissingDeliveredColumn(dueError)) {
    deliveredColumn = false
    ;({ data: dueData, error: dueError } = await readDue(false))
  }
  if (dueError) throw new Error('email-retry: due read failed')
  const due = (dueData ?? []) as QueueRow[]

  let sent = 0
  let suppressed = 0
  let retried = 0
  let abandoned = 0
  let failed = 0
  let claimedByOther = 0
  let deferred = 0
  let held = 0

  const deleteRow = async (id: number): Promise<boolean> => {
    const { error } = await sbAny.from('email_retry_queue').delete().eq('id', id)
    if (error) console.error('[cron/email-retry] row delete failed', { id, error })
    return !error
  }

  // The provider accepted the retry: keep the row, stamped delivered, until the expiry sweep (#3172). If the stamp cannot be written (the column is
  // not there yet, or the update failed) the row is deleted as before.
  const markDelivered = async (id: number): Promise<boolean> => {
    if (deliveredColumn) {
      const { error } = await sbAny.from('email_retry_queue').update({ delivered_at: new Date().toISOString() }).eq('id', id)
      if (!error) return true
      if (isMissingDeliveredColumn(error)) deliveredColumn = false
      else console.error('[cron/email-retry] delivered stamp failed', { id, error })
    }
    return deleteRow(id)
  }

  for (const row of due) {
    // Near the invocation limit: leave the rest for the next run (they are still due, nothing is lost).
    if (Date.now() - startMs > RUN_BUDGET_MS) { deferred++; continue }
    // Claim: succeeds only while the row still holds the next_attempt_at this run read (a concurrent run bumped it first otherwise).
    // The lease runs from the moment of the claim, so it always outlives this invocation (maxDuration < lease).
    const { data: claimed, error: claimError } = await sbAny
      .from('email_retry_queue')
      .update({ next_attempt_at: new Date(Date.now() + CLAIM_LEASE_MS).toISOString() })
      .eq('id', row.id)
      .eq('next_attempt_at', row.next_attempt_at)
      .select('id')
    if (claimError) { failed++; console.error('[cron/email-retry] claim failed', { id: row.id, error: claimError }); continue }
    if ((claimed ?? []).length === 0) { claimedByOther++; continue }

    try {
      const wanted = await stillWanted(sbAny, row)
      if (typeof wanted === 'object') {
        // Not due again until the snooze ends (at most HOLD_RECHECK_MS, so a cleared or shortened snooze is noticed): the claim lease alone lapses before the next run, and 50+ held rows would be re-read (oldest first) every
        // run, starving newer retries. expires_at still bounds the row.
        const { error: holdError } = await sbAny.from('email_retry_queue').update({ next_attempt_at: new Date(Math.min(Date.parse(wanted.until), Date.now() + HOLD_RECHECK_MS)).toISOString() }).eq('id', row.id)
        if (holdError) console.error('[cron/email-retry] hold reschedule failed', { id: row.id, error: holdError })
        held++
        continue
      }
      if (!wanted) {
        if (await deleteRow(row.id)) suppressed++
        else failed++
        continue
      }
    } catch (e) {
      // A read failed: the row stays (claimed, so it comes due again after the lease) and the run is reported.
      failed++
      console.error('[cron/email-retry] eligibility check failed', { id: row.id, kind: row.kind, error: e })
      continue
    }

    let result: SendEmailResult
    try {
      result = await sendEmail(sendArgsFor(row))
    } catch (e) {
      console.error('[cron/email-retry] send threw', { id: row.id, kind: row.kind, error: e })
      result = { ok: false, error: 'send threw' }
    }

    if (result.ok) {
      if (await markDelivered(row.id)) sent++
      else failed++
      continue
    }
    if (result.suppressed) {
      // A deliberate drop (throttle, master pause): never retried.
      if (await deleteRow(row.id)) suppressed++
      else failed++
      continue
    }

    const attempts = row.attempts + 1
    const plan = planEmailRetry(result.error, attempts, new Date())
    if (!plan.retry) {
      // Out of attempts, or the monthly provider quota is spent.
      if (await deleteRow(row.id)) abandoned++
      else failed++
      continue
    }
    const { error: updateError } = await sbAny
      .from('email_retry_queue')
      .update({ attempts, last_error: result.error.slice(0, 300), next_attempt_at: plan.at.toISOString() })
      .eq('id', row.id)
    if (updateError) {
      failed++
      console.error('[cron/email-retry] backoff update failed', { id: row.id, error: updateError })
      continue
    }
    retried++
  }

  // An abandoned row is an email that never went out: it stays visible as amber, like a retry that failed again.
  const failedSends = retried + failed + abandoned
  return {
    sent, suppressed, retried, abandoned, expired: expiredCount, failed, claimedByOther, deferred, held, total: due.length,
    // Nothing was due: a cheap no-op that must not drag the slow-run baseline toward zero.
    ...(due.length === 0 && expiredCount === 0 ? { skipped: true } : {}),
    ...(failedSends > 0
      ? { degraded: true, degraded_detail: `${failedSends} of ${sent + failedSends} queued email retr${sent + failedSends === 1 ? 'y' : 'ies'} failed again (backing off or abandoned)` }
      : {}),
  }
})
