// app/api/cron/website-leads-digest/route.ts
//
// Vercel-Cron (Mon & Thu 00:00 UTC = 08:00 PHT) leads digest. Per funnel:
// fetch ALL rows (low-volume manual funnel), buildLeadDigest over the window
// (last_digest_at → now; first run → now-4d), email the funnel's list when
// non-empty, advance last_digest_at once. Skips a funnel with no activity.
//
// Idempotency note: unlike the dispatch route (per-row alert_emailed_at guard),
// this route uses a shared last_digest_at cursor. It relies on Vercel Cron's
// at-most-one-concurrent-invocation guarantee; two overlapping runs would read
// the same `since` and double-send. Acceptable for a twice-weekly job.
//
// Bearer auth, admin-client guard, heartbeat, and run-outcome recording live
// in withCronHealth. Per-funnel fetch/send errors are NOT throws — they land
// in `summary` and block the cursor advance via `outcomes` (partial-failure
// stays ok at the cron-health layer; delivery is the Email Activity Log's
// concern — spec design decision #4).
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { websiteLeadsDigest } from '@/lib/cron-health/registry'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { recipientsFor, LeadRecipientsConfigError, type LeadFunnel } from '@/lib/website-leads/recipients'
import { buildLeadDigest, type DigestRow } from '@/lib/website-leads/digest'
import { digestEmail } from '@/lib/website-leads/emails'
import { deriveSource, type StatusHistoryEntry } from '@/lib/website-leads/types'
import { sendEmail } from '@/lib/notifications/email'
import { audienceEmailsForKind } from '@/lib/notifications/email-recipients'
import { fanoutCapExceeded, logCappedBlast } from '@/lib/notifications/fanout-cap'
import { digestCadenceGate, releaseDigestCadence } from '@/lib/notifications/digest-cadence'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const STALE_DAYS = 7
const FIRST_RUN_LOOKBACK_DAYS = 4
const LAST_KEY = 'website_leads.last_digest_at'

const FUNNELS: {
  funnel: LeadFunnel; table: string; positive: string[]; negative: string[]; cols: string; regKey: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  label: (r: any) => string; sub: (r: any) => string | null
}[] = [
  { funnel: 'inquiry', table: 'website_inquiries', positive: ['won'], negative: ['lost'],
    regKey: 'website.new_inquiry',
    cols: 'id, created_at, status, company, contact_person, num_guards, site_details, meta',
    label: (r) => r.company || 'Unknown company',
    sub: (r) => [r.contact_person, r.num_guards != null ? `${r.num_guards} guards` : null].filter(Boolean).join(' · ') || null },
  { funnel: 'application', table: 'website_applications', positive: ['hired'], negative: ['rejected'],
    regKey: 'website.new_application',
    cols: 'id, created_at, status, full_name, mobile, position, experience, meta',
    label: (r) => r.full_name || 'Applicant',
    sub: (r) => [r.position, r.experience].filter(Boolean).join(' · ') || null },
]

function fmtPHT(d: Date): string {
  return d.toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium' })
}

export const GET = withCronHealth(websiteLeadsDigest, async (sb) => {
  const emailEnabled = process.env.EMAIL_NOTIFICATIONS_ENABLED === 'true' && !!process.env.RESEND_API_KEY
  // Honor the digest kill-switch + the registry Email channel toggle (panel's Email switch).
  const { data: digestReg } = await sb.from('notification_registry').select('enabled, channels, email_fanout_cap').eq('source', 'admin').eq('key', 'website.leads_digest').maybeSingle()
  const digestOn = !!digestReg && digestReg.enabled === true
    && Array.isArray(digestReg.channels) && digestReg.channels.includes('email')
  if (!emailEnabled || !digestOn) {
    return { skipped: true, reason: !emailEnabled ? 'email_disabled' : 'digest_disabled' }
  }

  const now = new Date()

  // Digest cadence dial (owner-tunable, PR4 §per-kind digest cadence):
  // evaluated ONCE for the whole run, before the funnel loop. Both funnels
  // (inquiry + application) share this single registry kind
  // ('website.leads_digest'), so gating per-funnel would let funnel 1 burn
  // funnel 2's claim in the same run — the exact per-recipient-throttle bug
  // that was removed from the per-send call below (see its comment).
  // 'off' behaves like this digest's existing disabled/stamp path: advance
  // the cursor so a deliberate off can never backlog. 'held' behaves like a
  // fully-unsent run: skip WITHOUT advancing the cursor, so the full window
  // resends once the cadence next allows it.
  const gate = await digestCadenceGate('admin', 'website.leads_digest')
  if (!gate.send) {
    if (gate.reason === 'off') {
      await sb.from('app_settings').upsert({ key: LAST_KEY, value: now.toISOString() }, { onConflict: 'key' })
      return { skipped: true, reason: 'cadence_off' }
    }
    return { skipped: true, reason: 'cadence_held' }
  }

  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'

  const { data: lastRow } = await sb.from('app_settings').select('value').eq('key', LAST_KEY).maybeSingle()
  const lastRaw = ((lastRow?.value as string | undefined) ?? '').trim()
  const since = lastRaw ? new Date(lastRaw) : new Date(now.getTime() - FIRST_RUN_LOOKBACK_DAYS * 86400000)

  const summary: Record<string, unknown> = {}
  const outcomes: Array<'empty' | 'sent' | 'unsent' | 'error'> = []
  const missingEnvKeys: string[] = []
  for (const f of FUNNELS) {
    // fetchAllRows pages past the 1000-row cap so the digest covers every row
    // in the funnel (was silently truncated at 1000).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let rows: any[]
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      rows = await fetchAllRows<any>(() => sb.from(f.table).select(f.cols).order('id'))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } catch (error: any) {
      console.error('[leads-digest] select failed', { table: f.table, error }); summary[f.funnel] = 'error'; outcomes.push('error'); continue
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const digestRows: DigestRow[] = (rows as any[]).map((r) => ({
      id: r.id, createdAt: r.created_at, status: r.status,
      statusHistory: (Array.isArray(r.meta?.status_history) ? r.meta.status_history : []) as StatusHistoryEntry[],
      label: f.label(r), sub: f.sub(r) ?? deriveSource(r.meta ?? null),
    }))
    const digest = buildLeadDigest(digestRows, {
      since, now, staleDays: STALE_DAYS, positive: new Set(f.positive), negative: new Set(f.negative),
    })
    if (digest.isEmpty) { summary[f.funnel] = 'empty'; outcomes.push('empty'); continue }

    const { subject, html } = digestEmail(f.funnel, digest, appUrl, { since: fmtPHT(since), now: fmtPHT(now) })
    // Digest recipients borrow the instant kind's audience (the digest row
    // itself stays the on/off + channels switch — checked above). null → legacy.
    const registryEmails = await audienceEmailsForKind('admin', f.regKey, 'website-leads')
    // No env list and no registry audience: hold the window cursor like a failed send, so the full backlog goes out
    // once the env is set.
    let recipients: string[]
    try {
      recipients = registryEmails ?? recipientsFor(f.funnel)
    } catch (error) {
      if (!(error instanceof LeadRecipientsConfigError)) throw error
      console.error('[leads-digest] recipients not configured — digest held', { funnel: f.funnel, envKey: error.envKey })
      summary[f.funnel] = 'no_recipients'; outcomes.push('unsent'); missingEnvKeys.push(error.envKey); continue
    }
    // Fan-out cap (PR4): a capped digest HOLDS the window (pushes 'unsent', the
    // same outcome that blocks the cursor advance below) — it must never be
    // treated like 'empty'. Advancing on a capped run would permanently drop
    // every lead in that window from every future digest (nobody ever sees
    // them once the cursor moves past). Once the cap is raised or the
    // audience trimmed, the full backlog sends on the next run. The 'capped'
    // summary entry + the logCappedBlast row make the held state visible on
    // the Settings surface instead of silently vanishing.
    // Cap deliberately reuses the digestReg row fetched above (the route needs
    // that direct select for enabled/channels anyway) rather than re-reading
    // via getNotificationMeta.
    if (fanoutCapExceeded(digestReg?.email_fanout_cap, recipients.length)) {
      await logCappedBlast('admin', 'website.leads_digest', recipients.length, subject)
      summary[f.funnel] = 'capped'; outcomes.push('unsent'); continue
    }
    const results = await Promise.all(recipients.map((to: string) =>
      sendEmail({
        to, subject, html,
        log: { source: 'admin', kind: 'website.leads_digest' },
        // No `throttle` here (removed — was a review finding): both funnels
        // share this single registry kind ('website.leads_digest'), so a
        // per-recipient throttle claim taken by funnel 1's send would burn
        // funnel 2's claim for the SAME recipient in the SAME run — funnel 2
        // then sees okCount 0 → 'unsent' → its cursor freezes forever, while
        // funnel 1 quietly duplicates every run. The digest's cadence is
        // already governed by its cron schedule (Mon & Thu) plus the window
        // cursor above; a send-time throttle can't work when two independent
        // callers share one kind. Keep the fan-out cap (still per-funnel-safe
        // — it reads the count, not a shared claim).
      })))
    const okCount = results.filter((r) => r.ok).length
    // A digest whose sends all failed stays 'unsent' → holds the window
    // cursor → retries next run and sends the FULL backlog once sends recover.
    // That's asymmetric with dispatch's stamp-and-drop ON PURPOSE: dispatch
    // has per-row alert_emailed_at idempotency (a dropped row is one lead),
    // the digest has one shared cursor (a dropped window is every lead in
    // it). Don't "fix" the asymmetry. (No throttle can suppress the digest —
    // the throttle arg was deliberately removed above.)
    outcomes.push(okCount > 0 ? 'sent' : 'unsent')
    // positive/negative are funnel-neutral (inquiry: won/lost; application: hired/rejected).
    summary[f.funnel] = { sent: okCount, recipients: recipients.length,
      new: digest.newLeads.length, positive: digest.won.length, negative: digest.lost.length, stale: digest.stale.length }
  }

  // Advance the window only when every funnel was empty or delivered at least one successful send.
  const advance = outcomes.every((o) => o === 'empty' || o === 'sent')
  if (advance) {
    await sb.from('app_settings').upsert({ key: LAST_KEY, value: now.toISOString() }, { onConflict: 'key' })
  } else if (!outcomes.includes('sent')) {
    // The run holds the window cursor and NO funnel delivered (a funnel with no recipients, over the fan-out cap, with every send unsuccessful, or with a
    // read error): the cadence claim taken by the gate above must not be burned too, or the next run reads 'cadence_held' (recorded ok) while nothing was
    // sent (#2382). Once for the run: both funnels share this kind. A no-op when no cadence is set. When one funnel did deliver, the slot stays claimed:
    // releasing it would let the next run send that funnel's digest again inside the cadence window.
    await releaseDigestCadence('admin', 'website.leads_digest')
  }

  // A missing recipient env is a misconfiguration a green run would hide: mark the run degraded (amber on Cron Health).
  return {
    since: since.toISOString(), now: now.toISOString(), summary, advanced: advance,
    ...(missingEnvKeys.length > 0 ? { degraded: true, degraded_detail: `${missingEnvKeys.join(', ')} not set: lead digest held` } : {}),
  }
})
