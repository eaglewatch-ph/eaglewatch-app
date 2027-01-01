import 'server-only'
import { planAudience } from '@/lib/notifications/audience'
import { resolveAudience } from '@/lib/notifications/resolve-audience'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { getNotificationMeta } from '@/lib/notifications/registry'
import type { AudienceTarget } from '@/lib/notifications/registry-types'
import { sendEmail } from '@/lib/notifications/email'
import { logEmailSend } from '@/lib/notifications/email-log'
import { fanoutCapExceeded, logCappedBlast } from '@/lib/notifications/fanout-cap'
import type { EmailContent } from '@/lib/notifications/templates'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { isStalled } from '@/lib/dashboard/anomalies/rules/stalled-discipline'
import { canNudge, DISCIPLINE_NUDGE_THROTTLE_HOURS, SYSTEM_NUDGER_LABEL } from '@/app/dashboard/admin/discipline-cases/lib/nudge-throttle'

export const NUDGE_KIND = 'discipline.stalled_case_nudge'
export const ESCALATION_KIND = 'discipline.stalled_case_escalation'
export const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'

/** Active discipline audience for a nudge (admins + managers with `discipline`) — the
 *  legacy computation, also the registry audience once route_via_registry flips on. */
const NUDGE_TARGETS: AudienceTarget[] = [
  { t: 'class_admin', c: 'discipline' },
  { t: 'class_manager', c: 'discipline' },
]
/** Escalation audience — discipline managers + global department managers. */
const ESCALATION_TARGETS: AudienceTarget[] = [
  { t: 'class_manager', c: 'discipline' },
  { t: 'department_manager_global' },
]

/** A row's kind in the discipline_case_nudges log. */
export type NudgeLogKind = 'nudge' | 'auto_nudge' | 'escalation'

export type NudgeCaseFacts = {
  iasId: string
  guardName: string | null
  blotter: string | null
  guardId: string | null
  detachmentId: string | null
}

/** In-app side of one nudge: validate (stalled/voided/actioned/cooldown), insert one
 *  `notifications` row per recipientId, log to discipline_case_nudges. NO email.
 *  actorUserId null → a cron/system row (nudged_by NULL, actor label SYSTEM_NUDGER_LABEL).
 *  kind drives cadence idempotency (default 'nudge'). */
export async function nudgeCaseCore(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any,
  args: {
    iasId: string
    recipientIds: string[]
    actorUserId: string | null
    actorName: string
    nowISO: string
    today: string
    kind?: NudgeLogKind
  },
): Promise<{ ok: true; facts: NudgeCaseFacts } | { ok: false; reason: string }> {
  const { data: rec } = await sb
    .from('ias_records')
    .select('id, guard_id, detachment_id, filed_at, action_taken, voided_at, blotter_case_no, employees!guard_id(full_name)')
    .eq('id', args.iasId)
    .maybeSingle()
  if (!rec) return { ok: false, reason: 'IAS record not found.' }
  if (rec.voided_at) return { ok: false, reason: 'This case is voided.' }
  if (rec.action_taken) return { ok: false, reason: 'This case already has an action recorded.' }
  if (!isStalled(rec.filed_at, rec.action_taken, args.today)) {
    return { ok: false, reason: 'This case is not stalled yet (a case only stalls after 2 days with no action).' }
  }

  const { data: last } = await sb
    .from('discipline_case_nudges')
    .select('nudged_at')
    .eq('ias_record_id', args.iasId)
    .order('nudged_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (!canNudge(last?.nudged_at ?? null, args.nowISO)) {
    return { ok: false, reason: `Already nudged in the last ${DISCIPLINE_NUDGE_THROTTLE_HOURS}h.` }
  }

  const emp = Array.isArray(rec.employees) ? rec.employees[0] : rec.employees
  const guardName = emp?.full_name ?? null

  const rows = args.recipientIds.map((uid: string) => ({
    recipient_id: uid,
    kind: NUDGE_KIND,
    related_guard_id: rec.guard_id ?? null,
    related_detachment_id: rec.detachment_id ?? null,
    payload: {
      ias_record_id: rec.id,
      actor_user_id: args.actorUserId,
      actor_full_name: args.actorName,
      guard_name: guardName,
      blotter: rec.blotter_case_no ?? null,
    },
  }))
  const { error: insErr } = await sb.from('notifications').insert(rows)
  if (insErr) return { ok: false, reason: `Failed to notify: ${insErr.message}` }

  await sb.from('discipline_case_nudges').insert({
    ias_record_id: rec.id,
    guard_id: rec.guard_id ?? null,
    detachment_id: rec.detachment_id ?? null,
    nudged_by: args.actorUserId,
    nudged_at: args.nowISO,
    kind: args.kind ?? 'nudge',
  })

  return {
    ok: true,
    facts: { iasId: rec.id, guardName, blotter: rec.blotter_case_no ?? null, guardId: rec.guard_id ?? null, detachmentId: rec.detachment_id ?? null },
  }
}

/** Escalation twin: insert escalation `notifications` rows + log a kind='escalation'
 *  row (nudged_by NULL). Idempotency (one escalation per case) is enforced by the
 *  caller's hasEscalationRow guard; this just writes. Facts are passed in (the caller
 *  already selected the stalled case) to avoid a re-read. */
export async function escalateCaseCore(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any,
  args: { facts: NudgeCaseFacts; recipientIds: string[]; nowISO: string },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const f = args.facts
  const rows = args.recipientIds.map((uid) => ({
    recipient_id: uid,
    kind: ESCALATION_KIND,
    related_guard_id: f.guardId,
    related_detachment_id: f.detachmentId,
    payload: { ias_record_id: f.iasId, guard_name: f.guardName, blotter: f.blotter },
  }))
  const { error: insErr } = await sb.from('notifications').insert(rows)
  if (insErr) return { ok: false, reason: `Failed to notify: ${insErr.message}` }

  await sb.from('discipline_case_nudges').insert({
    ias_record_id: f.iasId,
    guard_id: f.guardId,
    detachment_id: f.detachmentId,
    nudged_by: null,
    nudged_at: args.nowISO,
    kind: 'escalation',
  })
  return { ok: true }
}

/** Email each recipient (chunked profiles + channel_email prefs; skip no-address /
 *  opted-out). Best-effort — swallows all errors so it never fails the caller.
 *  kind + resourceId feed the email_send_log context. */
export async function emailDisciplineRecipients(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any,
  recipientIds: string[],
  build: (recipientId: string) => EmailContent,
  opts: { kind: string; resourceId?: string },
): Promise<void> {
  try {
    if (recipientIds.length === 0) return
    // Self-gating on the registry channels (not just at the call sites) — an
    // exported email helper must not depend on every future caller remembering
    // the check. getNotificationMeta is TTL-memoized, so this is a cache hit
    // when the caller already checked.
    const meta = await getNotificationMeta('personal', opts.kind)
    if (!meta.enabled || !meta.channels.includes('email')) return
    if (fanoutCapExceeded(meta.email_fanout_cap, recipientIds.length)) {
      void logCappedBlast('personal', opts.kind, recipientIds.length)
      return
    }
    const people = await selectInChunks<{ id: string; email: string | null }>(
      recipientIds,
      // pii-read: service-role — nudge actions (after their gate) and the automation run pass the service-role client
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
        void logEmailSend({ to: `(user ${p.id})`, source: 'personal', kind: opts.kind, status: 'suppressed', reason: 'no_address' })
        continue
      }
      if ((prefByUser.get(p.id) ?? true) === false) continue
      targets.push({ id: p.id, email: p.email })
    }
    await Promise.all(
      targets.map((t) => {
        const { subject, html } = build(t.id)
        return sendEmail({ to: t.email, subject, html, log: { source: 'personal', kind: opts.kind, resourceType: 'ias_records', resourceId: opts.resourceId }, throttle: { source: 'personal', kind: opts.kind } })
          .catch((err) => { console.error('[emailDisciplineRecipients] email failed', { recipientId: t.id, kind: opts.kind, error: err }); return { ok: false as const, error: 'send failed' } })
      }),
    )
  } catch (e) {
    console.error('[emailDisciplineRecipients] fan-out failed', e)
  }
}

/** Active discipline audience for a nudge (admins + managers with `discipline`).
 *  Registry-routed: consults the Settings toggle + (once flipped) the registry
 *  audience, falling back to the legacy computation in 'legacy' mode. */
export async function resolveDisciplineRecipients(): Promise<string[]> {
  const d = await resolveDispatch('personal', NUDGE_KIND, {}, 'discipline')
  // 'skip' is a dispatch-contract backstop — callers already gate on
  // meta.enabled before resolving recipients (same cached meta read).
  if (d.mode === 'skip') return []
  if (d.mode === 'registry') return d.recipientIds
  return resolveAudience(planAudience(NUDGE_TARGETS), {})
}

/** Escalation audience — discipline managers + global department managers.
 *  Registry-routed; see resolveDisciplineRecipients. */
export async function resolveEscalationRecipients(): Promise<string[]> {
  const d = await resolveDispatch('personal', ESCALATION_KIND, {}, 'discipline')
  if (d.mode === 'skip') return []
  if (d.mode === 'registry') return d.recipientIds
  return resolveAudience(planAudience(ESCALATION_TARGETS), {})
}

export { SYSTEM_NUDGER_LABEL }
