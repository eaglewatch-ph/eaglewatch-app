// app/api/cron/ci-ops-digest/route.ts
//
// Vercel cron, 23:00 UTC = 07:00 PHT. Calls ci_stats_now with the service role
// (the same function the board renders — the email and the page cannot disagree),
// sends the admin digest through the registry kind `critical_incident.ops_digest`
// and one personal digest per owner (`critical_incident.owner_digest`). Returns
// { skipped: true } when nothing is outstanding so the duration baseline stays honest.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { ciOpsDigest } from '@/lib/cron-health/registry'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { digestCadenceGate, releaseCadenceWhenNoEmail } from '@/lib/notifications/digest-cadence'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { sendEmail } from '@/lib/notifications/email'
import { escapeHtml, renderBodyLines } from '@/lib/notifications/email-body-lines'
import { buildOpsDigest, buildOwnerDigests } from '@/lib/critical-incidents/ops-digest'
import { loadCiTargets } from '@/lib/ci-stats/targets'
import { todayPHT } from '@/lib/datetime/pht'
import type { CiStatsNow } from '@/lib/ci-stats/types'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// Matches the three closest siblings (discipline-stalled-nudge, guard-fatigue-digest,
// sa-payroll-period-digest) rather than the 120s this route started with — the
// per-owner loop below makes network calls per owner (a profile lookup, a
// throttle claim, sendEmail's fetchResendWithRetry) with no hard cap on the
// number of distinct case owners, same shape as those three.
export const maxDuration = 300
const ADMIN_KIND = 'critical_incident.ops_digest'
const OWNER_KIND = 'critical_incident.owner_digest'

export const GET = withCronHealth(ciOpsDigest, async (sb) => {
  const { data: reg } = await sb.from('notification_registry').select('enabled').eq('source', 'admin').eq('key', ADMIN_KIND).maybeSingle()
  if (!reg || reg.enabled !== true) return { skipped: true, reason: 'disabled' }
  const targets = await loadCiTargets()
  const { data, error } = await sb.rpc('ci_stats_now', { p: { targets } })
  if (error) throw new Error(`ci_stats_now failed: ${error.message}`)
  const now = data as CiStatsNow
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'
  const digest = buildOpsDigest(now, appUrl)
  if (!digest) return { skipped: true, reason: 'nothing outstanding', open: now.tiles.open }

  const gate = await digestCadenceGate('admin', ADMIN_KIND)
  // allFailed: the next daily run skips entirely when nothing is outstanding, so a released slot may never re-send; queue the digest instead
  // (the queued copy keeps the cadence slot held).
  const res = await notifyAdmins({ allFailed: 'queue', type: ADMIN_KIND, priority: 'high', title: digest.title, body: digest.body,
    payload: { open: now.tiles.open, past_target: now.tiles.past_target, awaiting_email: now.tiles.awaiting_email, cctv_outstanding: now.tiles.cctv_outstanding },
    restrictChannels: gate.send ? undefined : ['in_app'],
    // Stable per PHT day (#1995): a same-day retry after the released slot reuses each recipient's provider key.
    idempotencyBase: `${ADMIN_KIND}:${todayPHT()}` })
  // The gate claimed the cadence slot BEFORE the send: give it back when no email went out (kind disabled, 0 recipients, every send failed),
  // so a retry can still email (#1996). NOT when notifyAdmins threw: an email may already have left, so the slot stays held.
  await releaseCadenceWhenNoEmail('admin', ADMIN_KIND, gate, res)

  let ownersNotified = 0, ownersSkipped = 0, ownerErrors = 0, emailsSent = 0, emailsFailed = 0, ownersInactive = 0, ownersOptedOut = 0
  const owners = buildOwnerDigests(now, appUrl)
  const meta = await getNotificationMeta('personal', OWNER_KIND)
  // 🚨 Recipient eligibility, resolved ONCE for the whole run (Codex review
  // 2026-09-11, findings 2 and 3). Three independent filters, all of which this
  // route previously skipped:
  //
  //  1. ACTIVE. `sb` is the service role, so nothing below is gated by RLS, and
  //     resolveAudience() applies its `status = 'active'` filter ONLY to the
  //     role-based branch — a contextual target like `assignee` is added raw
  //     (lib/notifications/resolve-audience.ts). An owner who is deactivated
  //     while their cases stay open therefore kept receiving the site, type,
  //     risk and blockers of incidents RLS would refuse to show them.
  //     resolveAudience is fixed too, but this filter must ALSO live here: when
  //     the audience resolves empty, resolveDispatch falls back to
  //     `mode: 'legacy'` and this route emails `[o.ownerId]` raw — so a fix in
  //     resolveAudience alone is defeated by its own empty-audience floor.
  //  2. PREFS. `critical_incident.owner_digest` is in OPTIONAL_NOTIFICATIONS
  //     ("informational recap, opt-out-able"), so `prefs[kind] === false` must
  //     suppress it. Explicit false = off; missing row or missing key = on —
  //     the same reading fanOutNotifications uses.
  //  3. EMAIL CHANNEL. `channel_email === false` suppresses the email while
  //     leaving the in-app copy, matching admin-notify / supervisor-notify.
  const ownerIds = [...new Set(owners.map((o) => o.ownerId))]
  const [eligibleRes, prefsRes] = await Promise.all([
    // pii-read: service-role — cron route: withCronHealth checks the cron secret and passes the service-role client
    sb.from('profiles').select('id, email').eq('status', 'active').in('id', ownerIds),
    sb.from('user_notification_preferences').select('user_id, prefs, channel_email').in('user_id', ownerIds),
  ])
  // 🚨 supabase-js RESOLVES on error — it does not throw. Without this check a
  // failed eligibility read (an outage, a grant change, a network failure that
  // comes back as { error, status: 0 }) leaves emailByUser EMPTY, every owner
  // fails mayReceive(), all of them are counted as `ownersInactive` and skipped,
  // and the run is recorded OK. That is the "outage indistinguishable from a
  // quiet day" shape CLAUDE.md warns about, and this eligibility read introduced
  // it — the per-owner profile lookup it replaced at least failed inside the
  // per-owner try/catch and counted ownerErrors. Caught by the Fable review gate.
  // This route runs inside withCronHealth, so throwing marks the run FAILED and
  // leaves it to be retried, which is the correct outcome for "I could not
  // determine who may be notified".
  if (eligibleRes.error) throw new Error(`ci-ops-digest: could not read owner eligibility — refusing to decide who may be notified: ${eligibleRes.error.message ?? eligibleRes.error}`)
  // The prefs read fails OPEN by design (a missing row or key already means "on",
  // matching fanOutNotifications), so an outage here over-notifies rather than
  // silently under-notifying. That is the safer direction, but it must still be
  // visible rather than invented — it is surfaced in degraded_detail below.
  const prefsUnavailable = Boolean(prefsRes.error)
  if (prefsUnavailable) console.error('[ci-ops-digest] preference read failed; treating every owner as opted IN', prefsRes.error)
  const emailByUser = new Map<string, string | null>()
  for (const r of ((eligibleRes.data ?? []) as { id: string; email: string | null }[])) emailByUser.set(r.id, r.email)
  const prefsByUser = new Map<string, { prefs: Record<string, boolean> | null; channel_email: boolean | null }>()
  for (const r of ((prefsRes.data ?? []) as { user_id: string; prefs: Record<string, boolean> | null; channel_email: boolean | null }[])) {
    prefsByUser.set(r.user_id, { prefs: r.prefs, channel_email: r.channel_email })
  }
  /** Active AND not opted out of this kind. Unknown id = inactive (absent from
   *  the active-profile read), which is the safe direction for a digest. */
  const mayReceive = (id: string) => emailByUser.has(id) && prefsByUser.get(id)?.prefs?.[OWNER_KIND] !== false
  const mayEmail = (id: string) => mayReceive(id) && prefsByUser.get(id)?.channel_email !== false
  // Same PHT calendar day for every owner in this run — the in-app dedupe key
  // below (coordinator review: quality item 1) is (recipient, digest_date).
  const digestDate = todayPHT()
  for (const o of owners) {
    try {
      // Dispatcher name is the FEATURE ('critical-incident'), not the cron key —
      // DispatcherName is a closed union and 'ci-ops-digest' is not a member (D18a).
      const dispatch = await resolveDispatch('personal', OWNER_KIND, { assigneeUserId: o.ownerId }, 'critical-incident')
      if (dispatch.mode === 'skip') continue
      // The legacy arm is NOT a safe default here: resolveDispatch returns it
      // both when the kind is unrouted AND when the resolved audience was empty,
      // and its fallback recipient is the raw owner id with no eligibility test.
      const resolved: string[] = dispatch.mode === 'registry' ? dispatch.recipientIds : [o.ownerId]
      const recipientIds = resolved.filter(mayReceive)
      if (recipientIds.length === 0) {
        // Distinguish the two reasons so the cron's own output says which —
        // "nobody eligible" and "everyone opted out" need different follow-up.
        if (resolved.some((id) => !emailByUser.has(id))) ownersInactive += 1
        else ownersOptedOut += 1
        continue
      }
      const { error: insErr } = await sb.from('notifications').insert(recipientIds.map((rid: string) => ({ recipient_id: rid, kind: OWNER_KIND, payload: { caseIds: o.caseIds, summary: o.summary, digest_date: digestDate } })))
      // 🚨 THE IN-APP DEDUPE IS NOT AN EMAIL DEDUPE (Codex review 2026-09-11,
      // finding 4). notifications_ci_owner_digest_dedupe_idx (20260907240000,
      // APPLIED) makes a same-day re-run hit 23505 on (recipient_id,
      // digest_date). This used to `continue` there — which is right for the
      // in-app copy and WRONG for the email: if the first run inserted the
      // notification and then the send failed, the retry that exists precisely
      // to recover it skipped the email entirely and the day's digest was lost
      // silently. So a duplicate insert now falls THROUGH to the email attempt.
      // The email has its own independent dedupe — email_throttle_seconds for
      // this kind — which returns { suppressed: 'throttled' } rather than
      // re-sending, so a genuine double-invoke still cannot double-send.
      let alreadyHadInApp = false
      if (insErr) {
        if ((insErr as { code?: string }).code === '23505') { ownersSkipped += 1; alreadyHadInApp = true }
        else throw insErr
      }
      if (meta.channels.includes('email') && process.env.EMAIL_NOTIFICATIONS_ENABLED === 'true') {
        // Emails come from the eligibility read above — one batched query for the
        // whole run rather than one per owner, and already filtered to ACTIVE
        // profiles, so a deactivated owner cannot be emailed from here.
        for (const rid of recipientIds) {
          const p = { id: rid, email: emailByUser.get(rid) ?? null }
          if (!p.email || !mayEmail(rid)) continue
          // escapeHtml/renderBodyLines (lib/notifications/email-body-lines.ts) —
          // o.summary and o.body carry site/type/owner_name/ref, which are
          // interpolated raw nowhere else this kind's email touches (coordinator
          // review: quality item 2). email_throttle_seconds is set for this kind
          // by the same migration as the in-app dedupe above — a second,
          // independent guard against a duplicate send on a same-day re-run.
          const res = await sendEmail({
            to: p.email, subject: `Your critical incident cases — ${o.summary}`,
            html: `<p>${escapeHtml(o.summary)}.</p><div>${renderBodyLines(o.body)}</div>`,
            log: { source: 'personal', kind: OWNER_KIND, resourceType: 'sa_critical_incident' },
            throttle: { source: 'personal', kind: OWNER_KIND },
          })
          // sendEmail RESOLVES on failure, it does not throw — so the result has
          // to be read or a provider outage is indistinguishable from a quiet
          // day. `suppressed` ('throttled' / 'paused') is a DELIBERATE non-send
          // and is not a failure; anything else with ok:false is.
          if (res.ok) emailsSent += 1
          else if (!res.suppressed) {
            emailsFailed += 1
            console.error('[ci-ops-digest] owner email failed', rid, res.error)
          }
        }
      }
      ownersNotified += alreadyHadInApp ? 0 : 1
    } catch (e) { ownerErrors += 1; console.error('[ci-ops-digest] owner digest failed', { ownerId: o.ownerId, error: e }) }
  }
  // A failed SEND is now degraded in its own right. Before this, the only
  // degraded signal was a thrown error, so a run that inserted every
  // notification and delivered no email at all reported a clean success.
  const degradedDetail = [
    ownerErrors ? `${ownerErrors} owner digest(s) failed` : '',
    emailsFailed ? `${emailsFailed} owner email(s) failed to send` : '',
    prefsUnavailable ? 'notification preferences were unreadable — every owner was treated as opted in' : '',
  ].filter(Boolean).join('; ')
  return {
    open: now.tiles.open, pastTarget: now.tiles.past_target, awaitingEmail: now.tiles.awaiting_email, cctvOutstanding: now.tiles.cctv_outstanding,
    ownersNotified, ownersSkipped, emailsSent, emailsFailed, ownersInactive, ownersOptedOut,
    ...(degradedDetail ? { degraded: true, degraded_detail: degradedDetail } : {}),
  }
})
