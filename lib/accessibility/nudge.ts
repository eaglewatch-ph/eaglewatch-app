// Service-role nudge core for overdue accessibility reports (management-reorg PR4).
// Callable with NO session (the weekly cron) or a session admin client (manual
// bulk / per-row). Mirrors lib/discipline/nudge-core.ts. Three channels:
// guard email + guard in-app + one grouped supervisor digest per detachment.
import 'server-only'
import { selectInChunks, selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { sendEmail } from '@/lib/notifications/email'
import { buildEmailContent } from '@/lib/notifications/templates'
import { logEmailSend } from '@/lib/notifications/email-log'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { isKindDisabled, resolveDispatch, type DispatchEmailPolicy } from '@/lib/notifications/dispatch'
import { fanoutCapExceeded, logCappedBlast } from '@/lib/notifications/fanout-cap'
import {
  NUDGE_KIND, DIGEST_KIND, isOverdue, daysOverdue, partitionNudges,
  groupByDetachment, digestCopy, latestByRecipient,
  type NudgeCandidate, type NudgeSkip,
} from './overdue'
import { fetchEmployeesByUserIds } from './resolve'
import { isAdminRole } from '@/lib/roles'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyClient = any

export type NudgeCoreResult = { applied: number; skipped: NudgeSkip[]; failed: number }

export type NudgeCandidateProfile = {
  id: string
  email: string
  full_name: string | null
  roles: string[] | null
  last_accessibility_at: string | null
}

/**
 * Which profiles a nudge run may target. Admins are never nudged.
 *
 * `requireOverdue` defaults to true for the Accessibility overdue queue. The
 * Travel Grades tab passes false: a guard whose travel claim is flagged should
 * be asked to re-confirm regardless of where they sit in the 15-day cycle.
 */
export function selectNudgeTargets(
  profiles: NudgeCandidateProfile[],
  nowMs: number,
  requireOverdue: boolean,
): NudgeCandidateProfile[] {
  return profiles
    .filter((p) => !isAdminRole(p.roles))
    .filter((p) => (requireOverdue ? isOverdue(p.last_accessibility_at, nowMs) : true))
}

/** Re-derives overdue targets (admin-excluded), applies the 24h throttle, fans out
 *  all three channels. `userIds='all'` = every overdue non-admin; an array narrows. */
export async function runAccessibilityNudge(sb: AnyClient, input: {
  userIds: string[] | 'all'
  actorUserId: string | null
  source: 'row' | 'bulk' | 'cron'
  /** Default true — only nudge guards past the 15-day cycle. Travel Grades
   *  passes false to ask a flagged guard to re-confirm out of cycle. */
  requireOverdue?: boolean
}): Promise<NudgeCoreResult> {
  const now = Date.now()
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? ''

  // Narrow the fetch to the requested ids when a subset is given (single-row /
  // bulk-selected nudge) — the JS-side isOverdue + admin-exclusion below still
  // re-derives (defense in depth). A page of 100 guards across sections can pass
  // 100+ ids, so the subset read is chunked and fails loud (a failed chunk must
  // surface as an error, never as "0 applied"). Empty subset -> no rows.
  const profBase = () => sb
    // pii-read: service-role — nudge actions (after their gate) and the cron route pass the service-role client
    .from('profiles')
    .select('id, email, full_name, roles, last_accessibility_at')
    .eq('status', 'active')
  let profs: unknown[] | null
  if (input.userIds === 'all') {
    // Paged past PostgREST's 1,000-row cap (same read as loader.ts); throws on a failed page.
    profs = await fetchAllRows<unknown>(() => profBase())
  } else {
    profs = await selectInChunksStrict(input.userIds, (chunk) => profBase().in('id', chunk))
  }
  let targets = selectNudgeTargets(
    (profs ?? []) as NudgeCandidateProfile[],
    now,
    input.requireOverdue !== false,
  )
  if (input.userIds !== 'all') {
    const want = new Set(input.userIds)
    targets = targets.filter((p) => want.has(p.id))
  }
  if (targets.length === 0) return { applied: 0, skipped: [], failed: 0 }

  // Registry off-switch (Notification Settings). When disabled: go silent but
  // report every candidate as skipped so the manual Nudge buttons show WHY.
  if (await isKindDisabled('personal', NUDGE_KIND)) {
    return {
      applied: 0, failed: 0,
      skipped: targets.map((t) => ({
        id: t.id,
        reason: 'Disabled in Notification Settings',
        label: t.full_name ?? t.email,
      })),
    }
  }

  const ids = targets.map((t) => t.id)
  const byId = new Map(targets.map((t) => [t.id, t]))

  const sinceIso = new Date(now - 24 * 3_600_000).toISOString()
  const [recentRows, empByUser] = await Promise.all([
    selectInChunks(ids, (chunk) =>
      sb.from('notifications').select('recipient_id, created_at')
        .eq('kind', NUDGE_KIND).gte('created_at', sinceIso).in('recipient_id', chunk)),
    fetchEmployeesByUserIds(sb, ids),
  ])
  const lastNudged = latestByRecipient(recentRows as Array<{ recipient_id: string; created_at: string }>)

  // Guard-centric: a guard's linked accounts (shared employee row —
  // fetchEmployeesByUserIds maps them to the SAME LinkedEmployee object)
  // collapse into ONE candidate. The in-app + email fan-out below still
  // reaches every account, but the guard is nudged/throttled/counted once.
  const memberIdsByGroup = new Map<string, string[]>()
  for (const t of targets) {
    const key = empByUser.get(t.id)?.id ?? `profile:${t.id}`
    const list = memberIdsByGroup.get(key)
    if (list) list.push(t.id)
    else memberIdsByGroup.set(key, [t.id])
  }
  const candidates: NudgeCandidate[] = Array.from(memberIdsByGroup.values()).map((memberIds) => {
    const emp = empByUser.get(memberIds[0])
    const repId = memberIds.find((id) => id === emp?.primary_user_id) ?? memberIds[0]
    const rep = byId.get(repId)!
    const nudgedIsos = memberIds
      .map((id) => lastNudged.get(id))
      .filter((v): v is string => !!v)
      .sort()
    return {
      userId: repId,
      allUserIds: memberIds,
      label: emp?.full_name ?? rep.full_name ?? rep.email,
      lastNudgedIso: nudgedIsos.at(-1) ?? null,
    }
  })
  const { send, skipped } = partitionNudges(candidates, now)

  let failed = 0
  if (send.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows: any[] = []
    // The kind's email policy (channels/cap) — constant across candidates, so
    // capture it off the first non-skip dispatch for the email leg below.
    let emailPolicy: DispatchEmailPolicy | null = null
    for (const c of send) {
      const t = byId.get(c.userId)!
      const emp = empByUser.get(c.userId)
      // Registry-routed per candidate (getNotificationMeta is React cache()'d, so this
      // is cheap; a contextual-only audience like [subject_guard] does no extra DB work).
      const dispatch = await resolveDispatch(
        'personal', NUDGE_KIND, { subjectGuardUserId: c.userId }, 'accessibility',
      )
      // 'skip' is a dispatch-contract backstop: the isKindDisabled early-return
      // above already owns "disabled" (same cached meta read).
      if (dispatch.mode === 'skip') break   // globally disabled — no candidate will pass
      emailPolicy = dispatch
      const ids = dispatch.mode === 'registry' ? dispatch.recipientIds : (c.allUserIds ?? [c.userId])
      for (const uid of ids) {
        rows.push({
          recipient_id: uid, kind: NUDGE_KIND,
          related_guard_id: emp?.id ?? null,
          related_detachment_id: emp?.detachment_id ?? null,
          payload: { days_overdue: daysOverdue(t.last_accessibility_at, now), guard_name: c.label },
        })
      }
    }
    if (rows.length > 0) {
      const { error: insErr } = await sb.from('notifications').insert(rows)
      if (insErr) throw new Error('Failed to write nudges: ' + insErr.message)
    }

    // Channel gate (registry): only email when the kind's registry channels
    // include 'email' — surfaced by resolveDispatch above, no extra meta read.
    const blast = send.reduce((n, c) => n + (c.allUserIds ?? [c.userId]).length, 0)
    const emailCapped = fanoutCapExceeded(emailPolicy?.emailFanoutCap, blast)
    if (emailCapped) void logCappedBlast('personal', NUDGE_KIND, blast)
    if (
      process.env.EMAIL_NOTIFICATIONS_ENABLED === 'true' &&
      emailPolicy?.channels.includes('email') && !emailCapped
    ) {
      // Email every linked account — the guard owns all of the inboxes and we
      // can't know which one they actually read.
      await Promise.all(send.flatMap((c) => (c.allUserIds ?? [c.userId]).map(async (uid) => {
        const t = byId.get(uid)!
        if (!t.email) {
          void logEmailSend({ to: `(user ${uid})`, source: 'personal', kind: NUDGE_KIND, status: 'suppressed', reason: 'no_address' })
          return
        }
        const days = daysOverdue(t.last_accessibility_at, now)
        const { subject, html } = buildEmailContent(
          NUDGE_KIND,
          { days_overdue: days },
          // Synthetic request shape — only guard_full_name is read by the (future)
          // accessibility template; the rest satisfy EmailTemplateRequest's required
          // fields. Mirrors the synthetic shape in lib/deployment-soundoff/notifications.ts.
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          { id: uid, guard_full_name: c.label } as any,
          `${appUrl}/accessibility/new`, uid, appUrl,
        )
        const res = await sendEmail({
          to: t.email, subject, html,
          log: { source: 'personal', kind: NUDGE_KIND, resourceType: 'profiles', resourceId: uid },
          throttle: { source: 'personal', kind: NUDGE_KIND },
        }).catch(() => ({ ok: false as const, error: 'send failed' }))
        if (!res.ok) failed++
      })))
    }

    const grouped = groupByDetachment(send.map((c) => ({
      detachmentId: empByUser.get(c.userId)?.detachment_id ?? null,
      guardName: c.label,
    })))
    // Parallel fan-out — a bulk "Nudge all overdue" can touch hundreds of
    // detachments; serializing them would risk a serverless timeout.
    await Promise.all(Array.from(grouped, ([detachmentId, guards]) => {
      const names = guards.map((g) => g.guardName)
      const { title, body } = digestCopy(names)
      return notifySupervisors({
        allFailed: 'queue',
        // Only the weekly cron is carried by the morning summary; a manual nudge stays immediate.
        ...(input.source === 'cron' ? { inboxVia: 'daily-summary' as const } : {}),
        type: DIGEST_KIND, priority: 'low', detachmentId, title, body,
        payload: { guard_names: names, count: names.length },
      }).catch((e) => console.error('[accessibility/nudge] digest failed', { detachmentId, error: e }))
    }))
  }

  void logAuditEvent({
    action: AUDIT_ACTIONS.accessibility.nudge,
    resourceType: 'profiles',
    actor: input.actorUserId ? { id: input.actorUserId } : { role: 'system' },
    metadata: { applied: send.length, skipped: skipped.length, failed, source: input.source },
  }).catch(() => {})

  return { applied: send.length, skipped, failed }
}
