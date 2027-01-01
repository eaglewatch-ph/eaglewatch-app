import 'server-only'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { sendEmail } from '@/lib/notifications/email'
import { logEmailSend } from '@/lib/notifications/email-log'
import { fanoutCapExceeded, logCappedBlast } from '@/lib/notifications/fanout-cap'
import type { EmailContent } from '@/lib/notifications/templates'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { CI_NUDGE_THROTTLE_HOURS } from './nudge-throttle'

export const CI_NUDGE_KIND = 'critical_incident.nudge'
export const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'

export type CiNudgeFacts = {
  incidentId: string
  ref: string | null
  type: string | null
  site: string | null
}

/** What ci_commit_owner_nudge answers when it refuses (the case changed between our read and its lock, or a nudge landed first). */
const COMMIT_REFUSALS: Record<string, string> = {
  gone: 'Incident not found.',
  resolved: 'Only unresolved incidents can be nudged.',
  changed: 'The owner of this incident changed just now. Refresh the page and nudge again.',
  cooldown: `Already nudged in the last ${CI_NUDGE_THROTTLE_HOURS}h.`,
}

export type CiNudgeCoreResult =
  | { ok: true; facts: CiNudgeFacts; recipientIds: string[] }
  | { ok: false; error: string }

/** In-app side of one nudge: validate (visible, unresolved, someone active to nudge), then commit one `notifications` row for that
 *  person and the ci_owner_nudges log row in one transaction (ci_commit_owner_nudge, which also enforces the cooldown). NO email.
 *  The recipient is the case owner (assigned_to), else the filer (submitted_by). `sb` is the service-role client; the caller has already gated the actor as an admin. */
export async function nudgeCiOwnerCore(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any,
  args: { incidentId: string; actorUserId: string; actorName: string; nowISO: string },
): Promise<CiNudgeCoreResult> {
  const { data: inc, error: incErr } = await sb
    .from('sa_critical_incidents')
    .select('id, incident_ref, incident_type, risk_category, status, assigned_to, submitted_by, detachments(name)')
    .eq('id', args.incidentId)
    .is('deleted_at', null)
    .maybeSingle()
  if (incErr) {
    console.error('[ci-nudge] incident read failed', { id: args.incidentId, error: incErr })
    return { ok: false, error: 'Could not load the incident. Please try again.' }
  }
  if (!inc) return { ok: false, error: 'Incident not found.' }
  if (inc.status !== 'unresolved') return { ok: false, error: 'Only unresolved incidents can be nudged.' }

  // Owner first; the filer only when nobody owns the case. An owner whose login is no longer active is not silently swapped for the filer.
  const candidate: string | null = inc.assigned_to ?? inc.submitted_by ?? null
  let recipientId: string | null = null
  if (candidate) {
    const { data: person, error: personErr } = await sb.from('profiles').select('id, status').eq('id', candidate).maybeSingle()
    if (personErr) {
      console.error('[ci-nudge] recipient read failed', { id: args.incidentId, error: personErr })
      return { ok: false, error: 'Could not look up who to nudge. Please try again.' }
    }
    if (person?.status === 'active') recipientId = person.id
  }
  if (!recipientId) {
    if (inc.assigned_to) {
      return { ok: false, error: 'The owner of this incident no longer has an active account. Reassign the case, then nudge the new owner.' }
    }
    return { ok: false, error: 'There is nobody to nudge: this incident has no active owner, and no active person who filed it.' }
  }

  // The registry is consulted for the on/off switch only. WHO is reminded is fixed here (the owner, else the filer): an audience edited in
  // Notification Settings must never swap the person, or the log would name someone who never got the reminder.
  const d = await resolveDispatch('personal', CI_NUDGE_KIND, { assigneeUserId: recipientId }, 'critical-incident')
  if (d.mode === 'skip') return { ok: false, error: 'Owner nudges are currently turned off in Notification Settings.' }

  const site = (Array.isArray(inc.detachments) ? inc.detachments[0] : inc.detachments)?.name ?? null
  const payload = {
    ciId: inc.id,
    ref: inc.incident_ref ?? null,
    type: inc.incident_type ?? null,
    risk: inc.risk_category ?? null,
    site,
    actor_user_id: args.actorUserId,
    actor_full_name: args.actorName,
  }
  // One database step decides and commits the nudge: it locks the incident, re-checks it (still unresolved, same owner, outside the
  // cooldown) and writes the notification and the log row together. Concurrent admins are serialized there, and a failed commit sends
  // nothing, so the caller emails only after a 'won' outcome.
  const { data: committed, error: commitErr } = await sb.rpc('ci_commit_owner_nudge', {
    p_incident_id: inc.id,
    p_nudged_by: args.actorUserId,
    p_recipient_id: recipientId,
    p_cooldown_hours: CI_NUDGE_THROTTLE_HOURS,
    p_kind: CI_NUDGE_KIND,
    p_payload: payload,
  })
  if (commitErr) {
    console.error('[ci-nudge] commit failed', { id: args.incidentId, error: commitErr })
    return { ok: false, error: 'Could not send the nudge. Please try again.' }
  }
  const outcome: string | undefined = (Array.isArray(committed) ? committed[0] : committed)?.outcome
  if (outcome !== 'won') return { ok: false, error: COMMIT_REFUSALS[outcome ?? ''] ?? 'Could not send the nudge. Please try again.' }

  return { ok: true, facts: { incidentId: inc.id, ref: inc.incident_ref ?? null, type: inc.incident_type ?? null, site }, recipientIds: [recipientId] }
}

/** Email each recipient (profiles + channel_email prefs; skip no-address / opted-out). Best-effort: swallows every error so a mail
 *  problem never fails a nudge that already landed in-app. Same shape as emailDisciplineRecipients. */
export async function emailCiNudgeRecipients(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any,
  recipientIds: string[],
  build: (recipientId: string) => EmailContent,
  opts: { resourceId: string },
): Promise<void> {
  try {
    if (recipientIds.length === 0) return
    // Self-gating on the registry channels, so no future caller has to remember the check (a cache hit when the action already read it).
    const meta = await getNotificationMeta('personal', CI_NUDGE_KIND)
    if (!meta.enabled || !meta.channels.includes('email')) return
    if (fanoutCapExceeded(meta.email_fanout_cap, recipientIds.length)) {
      void logCappedBlast('personal', CI_NUDGE_KIND, recipientIds.length)
      return
    }
    const people = await selectInChunks<{ id: string; email: string | null }>(
      recipientIds,
      // pii-read: service-role — the nudge action passes createAdminClient() after its gate
      (chunk) => sb.from('profiles').select('id, email').in('id', chunk),
    )
    const prefs = await selectInChunks<{ user_id: string; channel_email: boolean }>(
      recipientIds,
      (chunk) => sb.from('user_notification_preferences').select('user_id, channel_email').in('user_id', chunk),
    )
    const prefByUser = new Map<string, boolean>(prefs.map((p) => [p.user_id, p.channel_email]))
    const targets: { id: string; email: string }[] = []
    for (const p of people) {
      if (!p.email) {
        void logEmailSend({ to: `(user ${p.id})`, source: 'personal', kind: CI_NUDGE_KIND, status: 'suppressed', reason: 'no_address' })
        continue
      }
      if ((prefByUser.get(p.id) ?? true) === false) continue
      targets.push({ id: p.id, email: p.email })
    }
    await Promise.all(
      targets.map((t) => {
        const { subject, html } = build(t.id)
        return sendEmail({
          to: t.email, subject, html,
          log: { source: 'personal', kind: CI_NUDGE_KIND, resourceType: 'sa_critical_incident', resourceId: opts.resourceId },
          throttle: { source: 'personal', kind: CI_NUDGE_KIND },
        }).catch((err) => { console.error('[emailCiNudgeRecipients] email failed', { recipientId: t.id, error: err }); return { ok: false as const, error: 'send failed' } })
      }),
    )
  } catch (e) {
    console.error('[emailCiNudgeRecipients] fan-out failed', e)
  }
}
