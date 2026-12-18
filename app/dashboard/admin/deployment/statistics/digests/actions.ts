'use server'

// app/dashboard/admin/deployment/statistics/digests/actions.ts
// "Email me last week's digest now" (PR 5b, Task 13, P19): the stored Monday email(s) of the latest completed week, sent ONLY to the
// caller's own profile address. There is no argument on purpose: the button can never mail a digest to anyone else.
//   Scopes  owner for a super admin, else the manager's department scopes (`mineScopes`, the same "Mine" the page lists).
//   Week    the Monday on or before today (PHT) minus 7 days. The copy is `ensureDigestWeek`'s: the stored row, or, when the week is absent
//           and the Sunday gate passes, the freeze the cron would make (service-role client, after the caller is authorized). Before the
//           gate passes it freezes nothing and answers with the refusal text.
//   Sends   the frozen subject/HTML unchanged, the frozen attachment only when the weeks row says 'attached' (as the cron). No idempotency
//           key and no `deployment_stat_digest_sends` row: this is an intended extra copy, not the weekly send or a retry of it.
// Every scope's row is resolved BEFORE the first email, so a scope that cannot be prepared sends nothing at all. Partial success after that
// (one scope's send fails): the answer is ok with the scopes that went out, the throttle slot is kept (mail did leave), and the failure is
// logged; if NO scope went out the slot is given back. One press per caller per 10 minutes (claimEmailThrottle) and at most stats_email_self per hour (gate, after the authorization); a denial throws (h13);
// failures answer with fixed texts, never exception or provider text (h14, h34).

import { requireAdminSection } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { mondayOfWeekPHT } from '@/lib/datetime/pht'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { readAttachmentDecision } from '@/lib/deployment-stats/digest-attachment'
import { mineScopes } from '@/lib/deployment-stats/past-digests'
import { digestWeek, type DigestScope } from '@/lib/deployment-stats/weekly-digest'
import {
  DEPARTMENT_DIGEST_KIND, DIGEST_KIND, ensureDigestWeek, type DigestWeekRow,
} from '@/lib/deployment-stats/weekly-digest-send'
import { sendEmail, type SendEmailResult } from '@/lib/notifications/email'
import { claimEmailThrottle, releaseEmailThrottle, throttleClaimKey } from '@/lib/notifications/email-throttle'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'

const EMAIL_KIND = 'deployment_stats.digest_send_now'
const RESOURCE_TYPE = 'deployment_stat_digest_weeks'
const COOLDOWN_SECONDS = 10 * 60

const TEXT = {
  notReady: "Last week's numbers are not ready yet: Sunday has not been computed.",
  notSetUp: 'Digests are not set up yet.',
  cooldown: 'You asked for a copy a moment ago. Try again in a few minutes.',
  noAddress: 'Your account has no email address.',
  paused: 'Email sending is paused right now.',
  held: "Today's share of the daily email allowance for routine emails like this digest is used up (the rest is kept for more important emails), so it was not sent. It resets at 8:00 AM Philippine time.",
  failed: "Couldn't send the digest. Try again in a minute.",
} as const

export type SendMyDigestNowResult = { ok: true; data: { sent: DigestScope[] } } | { error: string }

export async function sendMyDigestNow(): Promise<SendMyDigestNowResult> {
  const access = await requireAdminSection('deployment')
  // Before any read: requireAdminSection also admits a classified non-admin.
  if (!access.isAdmin) throw new Error('Only admins can email the weekly digest.')
  const scopes = mineScopes(access)
  if (scopes.length === 0) throw new Error('Only super admins and department managers receive the weekly digest.')

  // Per-user wall (stats_email_self) after the authorization and before any read, claim or send: a refusal sends and claims nothing.
  const limit = await gate('stats_email_self', `user:${access.userId}`, { userId: access.userId, resourceType: RESOURCE_TYPE })
  if (!limit.allowed) return { error: rateLimitError(limit, 'stats_email_self').message }

  // Cheap checks first (no address, no claim): the week, then the caller's own address.
  const week = digestWeek(mondayOfWeekPHT(getRequestTodayPHT()))
  if (!week) {
    console.error('[deployment-stats] send digest now: no week')
    return { error: TEXT.failed }
  }
  const sb = await createClient()
  const { data: profile, error: profileErr } = await sb.from('profiles').select('email').eq('id', access.userId).maybeSingle()
  if (profileErr) {
    console.error('[deployment-stats] send digest now: profile read failed', profileErr)
    return { error: TEXT.failed }
  }
  const to = (profile as { email: string | null } | null)?.email?.trim()
  if (!to) return { error: TEXT.noAddress }

  const claimKey = throttleClaimKey('admin', EMAIL_KIND, to)
  if (!(await claimEmailThrottle(claimKey, COOLDOWN_SECONDS))) return { error: TEXT.cooldown }
  // From here every path that sends nothing hands the slot back, so a failed attempt does not lock the caller out for 10 minutes.
  const fail = async (error: string) => {
    await releaseEmailThrottle(claimKey)
    return { error }
  }

  try {
    const admin = createAdminClient()
    const now = new Date(getRequestNow())

    // 1. Resolve every scope's frozen row first (the first call freezes all six; the others read). Nothing is sent unless all resolve.
    const rows: { scope: DigestScope; row: DigestWeekRow }[] = []
    for (const scope of scopes) {
      const snap = await ensureDigestWeek(admin, week, scope, now)
      if ('row' in snap) {
        rows.push({ scope, row: snap.row })
        continue
      }
      if ('skipped' in snap) return fail(snap.skipped === 'schema_missing' ? TEXT.notSetUp : TEXT.notReady)
      // 'read', 'attachment_read' and anything added later: one fixed text.
      console.error('[deployment-stats] send digest now: snapshot unavailable')
      return fail(TEXT.failed)
    }

    // 2. The frozen PDF, read once, only when a row promises it.
    let pdf: { filename: string; content: string } | null = null
    if (rows.some((r) => r.row.attachment === 'attached')) {
      const stored = await readAttachmentDecision(admin, week.weekStart)
      if (!stored || !('status' in stored) || stored.status !== 'attached') {
        console.error('[deployment-stats] send digest now: attachment bytes unavailable')
        return fail(TEXT.failed)
      }
      pdf = { filename: stored.filename, content: stored.contentBase64 }
    }

    // 3. Send each scope's stored copy to the caller.
    const sent: DigestScope[] = []
    let paused = false
    let held = false
    for (const { scope, row } of rows) {
      let result: SendEmailResult
      try {
        result = await sendEmail({
          to,
          subject: row.subject,
          html: row.html,
          ...(row.attachment === 'attached' && pdf ? { attachments: [pdf] } : {}),
          log: { source: 'admin', kind: scope === 'owner' ? DIGEST_KIND : DEPARTMENT_DIGEST_KIND, resourceType: RESOURCE_TYPE, resourceId: `${week.weekStart}:${scope}` },
        })
      } catch (e) {
        console.error('[deployment-stats] send digest now: send threw', e)
        continue
      }
      if (!result.ok) {
        console.error('[deployment-stats] send digest now: send failed', { suppressed: result.suppressed ?? null })
        if (result.suppressed === 'paused' || result.suppressed === 'email_disabled') paused = true
        if (result.suppressed === 'daily_reserve') held = true
        continue
      }
      sent.push(scope)
      void logAuditEvent({
        action: AUDIT_ACTIONS.deployment_stats.digest_resend,
        resourceType: RESOURCE_TYPE,
        resourceId: `${week.weekStart}:${scope}`,
        metadata: { week: week.weekStart, scope },
      }).catch(() => {})
    }

    if (sent.length === 0) return fail(paused ? TEXT.paused : held ? TEXT.held : TEXT.failed)
    return { ok: true, data: { sent } }
  } catch (e) {
    // Includes a missing service-role key; an authorization denial never gets here (it threw above).
    console.error('[deployment-stats] send digest now: failed', e)
    return fail(TEXT.failed)
  }
}
