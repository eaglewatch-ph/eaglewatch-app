// app/api/cron/website-leads-dispatch/route.ts
//
// Vercel-Cron (*/5) instant lead-email dispatcher. Scan-and-stamp (mirrors
// process-notification-emails). Per funnel: SELECT un-stamped rows, send the
// instant email to the funnel's recipient list, stamp alert_emailed_at.
//
// Safety rails (spec §4): freshness window (≤60 min — older rows are stamped
// silently so a flag-flip or outage never floods stale "new lead!" mail; the
// digest still lists them); attempts cap (give up after 4); per-funnel registry
// kill-switch (enabled AND channels⊇email). SMS branch is dormant (no-op until
// configured) but claims alert_smsed_at BEFORE sending (see fireLeadSms). SMS is a SEPARATE channel
// from email (fireLeadSms below) — the email volume controls (fan-out cap,
// per-recipient throttle) are email-only scope and must not gate it, so it
// fires for every fresh lead regardless of whether that lead's email sent,
// was cap-suppressed, or was throttle-suppressed.
//
// Bearer auth, admin-client guard, heartbeat, and run-outcome recording live
// in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { websiteLeadsDispatch } from '@/lib/cron-health/registry'
import { recipientsFor, LeadRecipientsConfigError, type LeadFunnel } from '@/lib/website-leads/recipients'
import { instantLeadEmail, type InstantLead } from '@/lib/website-leads/emails'
import { deriveSource } from '@/lib/website-leads/types'
import { sendEmail, type SendEmailArgs } from '@/lib/notifications/email'
import { enqueueEmailRetry } from '@/lib/notifications/email-retry'
import { notificationIdempotencyKey } from '@/lib/notifications/idempotency'
import { blastOutcome } from '@/lib/notifications/outbox-outcome'
import { sendSms } from '@/lib/sms/send'
import { audienceEmailsForKind } from '@/lib/notifications/email-recipients'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { fanoutCapExceeded, logCappedBlast } from '@/lib/notifications/fanout-cap'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const FRESH_MS = 60 * 60 * 1000
const MAX_ATTEMPTS = 4
const BATCH = 50

const FUNNELS: { funnel: LeadFunnel; table: string; regKey: string; cols: string }[] = [
  { funnel: 'inquiry', table: 'website_inquiries', regKey: 'website.new_inquiry',
    cols: 'id, created_at, company, contact_person, num_guards, site_details, meta, alert_smsed_at' },
  { funnel: 'application', table: 'website_applications', regKey: 'website.new_application',
    cols: 'id, created_at, full_name, mobile, position, experience, meta, alert_smsed_at' },
]

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toInstantLead(funnel: LeadFunnel, r: any): InstantLead {
  const source = deriveSource(r.meta ?? null)
  return funnel === 'inquiry'
    ? { id: r.id, company: r.company, contactPerson: r.contact_person, numGuards: r.num_guards, detail: r.site_details, source }
    : { id: r.id, fullName: r.full_name, mobile: r.mobile, position: r.position, experience: r.experience, source }
}

export const GET = withCronHealth(websiteLeadsDispatch, async (sb) => {
  const emailEnabled = process.env.EMAIL_NOTIFICATIONS_ENABLED === 'true' && !!process.env.RESEND_API_KEY
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'
  const nowIso = new Date().toISOString()

  // Per-funnel email kill-switch from the registry. A registry outage is a run
  // failure (throw → recorded), not a silent skip.
  const { data: reg, error: regErr } = await sb.from('notification_registry').select('key, enabled, channels')
    .in('key', FUNNELS.map((f) => f.regKey))
  if (regErr) {
    console.error('[leads-dispatch] registry fetch failed', { error: regErr })
    throw new Error('registry unavailable')
  }
  const emailOn = (key: string) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const row = (reg ?? []).find((r: any) => r.key === key)
    return !!row && row.enabled === true && Array.isArray(row.channels) && row.channels.includes('email')
  }

  // SMS recipient (dormant unless set).
  const { data: smsSetting, error: smsSettingErr } = await sb.from('app_settings').select('value').eq('key', 'website_leads.sms_recipient').maybeSingle()
  if (smsSettingErr) console.warn('[leads-dispatch] sms recipient fetch failed', { error: smsSettingErr })
  const smsRecipient = ((smsSetting?.value as string | undefined) ?? '').trim()

  let sent = 0, stamped = 0, stale = 0, sms = 0, failed = 0, gaveUp = 0, capped = 0, suppressed = 0
  const missingEnvKeys: string[] = []

  // SMS is a separate channel from email — the email volume controls (cap,
  // throttle) are explicitly email-only scope (spec) and must never gate it.
  // Called ONCE per fresh lead on every email outcome (sent, partial with a
  // refused retry-queue insert, capped, suppressed, all sends unsuccessful) so
  // a busy or broken email day never silently drops the SMS ping too, and a
  // lead that later goes stale is not left without it. It has its own stamp:
  // a lead whose alert_smsed_at is already set is never texted again, however
  // often its email leg re-runs (#3117). The stamp is a CLAIM taken before the
  // send (UPDATE ... WHERE alert_smsed_at IS NULL, only a run that gets the row
  // back texts), so two overlapping runs cannot both text one lead (#139). A send
  // the provider definitely did not take (delivery 'not_sent') gives the claim
  // back. A send whose outcome is unknown (a lost reply, a provider 5xx) KEEPS
  // the claim and is never retried (#148): the text may already have gone out.
  // If a release is itself refused the lead stays claimed too (accepted: a
  // missed ping is cheaper than a double one; the digest still lists the lead).
  async function fireLeadSms(table: string, row: { id: string; alert_smsed_at?: string | null }, funnel: LeadFunnel, subject: string): Promise<void> {
    if (!smsRecipient || row.alert_smsed_at) return
    const { data: claimed, error: claimErr } = await sb.from(table).update({ alert_smsed_at: nowIso })
      .eq('id', row.id).is('alert_smsed_at', null).select('id')
    if (claimErr) { console.error('[leads-dispatch] sms stamp was refused', { id: row.id, error: claimErr }); return }
    if (!claimed || claimed.length === 0) return
    const smsRes = await sendSms({ to: smsRecipient, body: `New ${funnel}: ${subject}`.slice(0, 150) })
    if (!smsRes.ok && smsRes.delivery === 'unknown') {
      console.error('[leads-dispatch] sms outcome unknown — claim kept, not retried', { id: row.id })
      return
    }
    if (!smsRes.ok) {
      const { error: releaseErr } = await sb.from(table).update({ alert_smsed_at: null })
        .eq('id', row.id).eq('alert_smsed_at', nowIso)
      if (releaseErr) console.error('[leads-dispatch] sms claim release was refused', { id: row.id, error: releaseErr })
      return
    }
    sms++
  }

  for (const f of FUNNELS) {
    const { data: rows, error } = await sb.from(f.table).select(f.cols)
      .is('alert_emailed_at', null).order('created_at', { ascending: true }).limit(BATCH)
    if (error) { console.error('[leads-dispatch] select failed', { table: f.table, error }); continue }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const list = (rows ?? []) as any[]
    if (list.length === 0) continue

    // Disabled (global or per-funnel): stamp the batch so no backlog accrues.
    if (!emailEnabled || !emailOn(f.regKey)) {
      await sb.from(f.table).update({ alert_emailed_at: nowIso }).in('id', list.map((r) => r.id))
      stamped += list.length
      continue
    }

    // Registry-routed recipients (PR3); null → legacy env/default list.
    const registryEmails = await audienceEmailsForKind('admin', f.regKey, 'website-leads')
    // No env list and no registry audience: the leads are already saved, so keep them unstamped (they retry while
    // fresh) and report it like a failed send instead of throwing away the whole run.
    let funnelRecipients: string[]
    try {
      funnelRecipients = registryEmails ?? recipientsFor(f.funnel)
    } catch (error) {
      if (!(error instanceof LeadRecipientsConfigError)) throw error
      console.error('[leads-dispatch] recipients not configured — leads kept, email not sent', { funnel: f.funnel, envKey: error.envKey, leads: list.length })
      failed += list.length
      missingEnvKeys.push(error.envKey)
      continue
    }

    // Fan-out cap (PR4): recipients are identical for every lead in the funnel,
    // so the decision hoists — but each lead fire still stamps its own row and
    // logs one summary suppression row (cap semantics are per fire).
    const meta = await getNotificationMeta('admin', f.regKey)
    const funnelCapped = fanoutCapExceeded(meta.email_fanout_cap, funnelRecipients.length)

    for (const r of list) {
      const ageMs = Date.now() - new Date(r.created_at).getTime()
      if (ageMs > FRESH_MS) { // too stale to be "instant"
        await sb.from(f.table).update({ alert_emailed_at: nowIso }).eq('id', r.id)
        console.log('[leads-dispatch] stale skip', r.id)
        stale++; continue
      }
      const lead = toInstantLead(f.funnel, r)
      const { subject, html } = instantLeadEmail(f.funnel, lead, appUrl)
      const recipients = funnelRecipients
      if (funnelCapped) {
        // Deliberate suppression — stamp (mirrors the disabled-path stamping)
        // so a capped funnel never accrues a retry backlog. Email-only cap:
        // SMS still fires for this fresh lead (separate channel, PR scope).
        await logCappedBlast('admin', f.regKey, recipients.length, subject)
        await sb.from(f.table).update({ alert_emailed_at: nowIso }).eq('id', r.id)
        await fireLeadSms(f.table, r, f.funnel, subject)
        capped++; continue
      }
      const sendArgs: SendEmailArgs[] = recipients.map((to) => ({
        to, subject, html,
        // Stable per (lead, recipient, payload): a lost provider response or a re-run of this lead (an unstamped retry) can never deliver a second
        // copy to a recipient who already got one, and the email-retry queue reuses the key (#2288).
        idempotencyKey: notificationIdempotencyKey(`lead:${f.regKey}:${r.id}`, to, subject, html, to),
        // Log labels match the registry row (admin/f.regKey) so sent/failed/
        // suppressed rows all key consistently with the cap suppressions
        // above (logCappedBlast('admin', f.regKey, …)) and with the Settings
        // "held in 24h" badge (getSuppressedByKind keys off `${source}:${key}`
        // from the registry, i.e. `admin:website.new_inquiry` / `...new_application`).
        // Previously this logged source:'website', kind:'website.lead_instant'
        // — a different bucket the badge never looked at, so throttle
        // suppressions here were invisible on the Settings surface even
        // though cap suppressions (logged admin/f.regKey) were visible.
        log: { source: 'admin', kind: f.regKey, resourceType: f.table, resourceId: r.id },
        throttle: { source: 'admin', kind: f.regKey },
      }))
      const results = await Promise.all(sendArgs.map((a) => sendEmail(a)))
      // 3-way blast resolution (pure, tested): sent → stamp; suppressed
      // (every send a deliberate throttle drop) → stamp so it doesn't
      // head-of-line retry; failed → attempts/gaveUp retry path below.
      const outcome = blastOutcome(results)

      if (outcome === 'sent') {
        // Stamp-on-any-success is intentional (don't re-mail the good recipient),
        // but surface a partial bounce so it can be cross-checked in Resend logs.
        const failedCount = results.filter((x) => !x.ok).length
        if (failedCount > 0) console.warn('[leads-dispatch] partial send', { id: r.id, failedCount, recipientCount: recipients.length })
        // The lead is about to be stamped, after which the recipients whose own send failed would never be mailed again: park them for the
        // email-retry cron FIRST (#2288). Only on this partial branch: when EVERY send failed the lead's own attempts path below re-sends to all
        // recipients. A queued copy expires with the lead's instant window (an alert older than FRESH_MS is never sent: the digest covers it).
        const queuedOk = await Promise.all(results.map((x, i) => enqueueEmailRetry(sendArgs[i], x, { expiresAt: new Date(new Date(r.created_at).getTime() + FRESH_MS) })))
        if (queuedOk.some((ok) => !ok)) {
          // A failed queue insert leaves the lead unstamped so the next dispatch tries again; the per-recipient keys make the re-send to the
          // recipients who already got it a no-op at the provider.
          console.error('[leads-dispatch] retry queue insert failed — lead left unstamped', { id: r.id })
          failed++
          // The SMS is its own channel with its own stamp: it does not wait for the email retry.
          await fireLeadSms(f.table, r, f.funnel, subject)
          continue
        }
        await sb.from(f.table).update({ alert_emailed_at: nowIso }).eq('id', r.id)
        sent++
        // Dormant SMS ping (no-op until provider + recipient configured).
        await fireLeadSms(f.table, r, f.funnel, subject)
      } else if (outcome === 'suppressed') {
        await sb.from(f.table).update({ alert_emailed_at: nowIso }).eq('id', r.id)
        // 'suppressed' covers every deliberate drop sendEmail reports —
        // per-recipient throttle AND the master pause — so don't label it
        // "throttled" (a pause day would be misattributed in the summary).
        console.log('[leads-dispatch] all sends suppressed (throttle/pause) — stamped', r.id)
        // Email-only suppression: SMS still fires for this fresh lead (separate channel).
        await fireLeadSms(f.table, r, f.funnel, subject)
        suppressed++
      } else {
        console.error('[leads-dispatch] send failed', { id: r.id, error: results.find((x) => !x.ok && 'error' in x)?.error })
        // No email went out: the fresh lead is still texted (once, own stamp), since the email retries may never land before it goes stale.
        await fireLeadSms(f.table, r, f.funnel, subject)
        const attempts = Number((r.meta?.alert_email_attempts as number | undefined) ?? 0) + 1
        if (attempts >= MAX_ATTEMPTS) {
          console.error('[leads-dispatch] gave up after max attempts', { id: r.id })
          await sb.from(f.table).update({ alert_emailed_at: nowIso }).eq('id', r.id) // give up
          gaveUp++
        } else {
          await sb.from(f.table).update({ meta: { ...(r.meta ?? {}), alert_email_attempts: attempts } }).eq('id', r.id)
          failed++
        }
      }
    }
  }

  // A missing recipient env is a misconfiguration a green run would hide: mark the run degraded (amber on Cron Health).
  return {
    sent, stamped, stale, sms, failed, gaveUp, capped, suppressed,
    ...(missingEnvKeys.length > 0 ? { degraded: true, degraded_detail: `${missingEnvKeys.join(', ')} not set: lead e-mails not sent` } : {}),
  }
})
