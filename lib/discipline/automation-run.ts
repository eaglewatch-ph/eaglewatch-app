import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { isStalled } from '@/lib/dashboard/anomalies/rules/stalled-discipline'
import { THRESHOLDS } from '@/lib/dashboard/anomalies/thresholds'
import { addDaysPHT } from '@/lib/datetime/pht'
import {
  buildDisciplineNudgeDigestEmail, buildDisciplineEscalationDigestEmail,
} from '@/lib/notifications/templates'
import {
  nudgeCaseCore, escalateCaseCore, emailDisciplineRecipients,
  resolveDisciplineRecipients, resolveEscalationRecipients,
  NUDGE_KIND, ESCALATION_KIND, APP_URL, SYSTEM_NUDGER_LABEL, type NudgeCaseFacts,
} from '@/lib/discipline/nudge-core'
import {
  getDisciplineAutonudgeSettings, getDisciplineEscalationDays,
} from '@/lib/discipline/settings'
import { daysSince, shouldAutoNudge, shouldEscalate } from '@/lib/discipline/automation'

/** Cap per run (safety; stalled counts are normally well under this). */
const MAX_PER_RUN = 200

export type DisciplineAutonudgeOutcome = {
  today: string
  dryRun: boolean
  autonudge: {
    enabled: boolean
    registryEnabled: boolean
    stalledConsidered: number
    eligible: number
    nudged: number
    recipients: number
  }
  escalation: {
    registryEnabled: boolean
    eligible: number
    escalated: number
    recipients: number
  }
}

type Candidate = NudgeCaseFacts & { filedAt: string | null }
type History = { hasAutoNudge: boolean; autoNudgedAt: string | null; hasEscalation: boolean }

/** Run (or dry-run) the daily discipline auto-nudge + escalation.
 *  dryRun:true computes every gate + count WITHOUT writing rows or sending email. */
export async function runDisciplineAutonudge(
  supabase: SupabaseClient,
  opts: { today: string; dryRun: boolean },
): Promise<DisciplineAutonudgeOutcome> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  const { today, dryRun } = opts

  const [{ enabled, days: autonudgeDays }, escalationDays, nudgeMeta, escMeta] = await Promise.all([
    getDisciplineAutonudgeSettings(supabase),
    getDisciplineEscalationDays(supabase),
    getNotificationMeta('personal', NUDGE_KIND),
    getNotificationMeta('personal', ESCALATION_KIND),
  ])

  // Shared candidate set: every open stalled case (same query the anomaly rule uses).
  const cutoff = addDaysPHT(today, -THRESHOLDS.stalledDisciplineDays)
  const { data: rows } = await sb
    .from('ias_records')
    .select('id, guard_id, detachment_id, filed_at, blotter_case_no, action_taken, voided_at, employees!guard_id(full_name)')
    .is('action_taken', null)
    .is('voided_at', null)
    .lt('filed_at', cutoff + 'T00:00:00+08:00')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const candidates: Candidate[] = ((rows ?? []) as any[])
    .filter((r) => isStalled(r.filed_at, r.action_taken, today))
    .map((r) => {
      const emp = Array.isArray(r.employees) ? r.employees[0] : r.employees
      return {
        iasId: r.id as string,
        guardName: emp?.full_name ?? null,
        blotter: r.blotter_case_no ?? null,
        guardId: r.guard_id ?? null,
        detachmentId: r.detachment_id ?? null,
        filedAt: r.filed_at ?? null,
      }
    })

  // Per-case history (auto_nudge / escalation rows) in one chunked pass.
  const hist = new Map<string, History>()
  if (candidates.length > 0) {
    const logs = await selectInChunks<{ ias_record_id: string; kind: string; nudged_at: string }>(
      candidates.map((c) => c.iasId),
      (chunk) => sb.from('discipline_case_nudges').select('ias_record_id, kind, nudged_at').in('ias_record_id', chunk),
    )
    for (const c of candidates) hist.set(c.iasId, { hasAutoNudge: false, autoNudgedAt: null, hasEscalation: false })
    for (const l of logs) {
      const h = hist.get(l.ias_record_id)
      if (!h) continue
      if (l.kind === 'auto_nudge') {
        h.hasAutoNudge = true
        if (!h.autoNudgedAt || l.nudged_at > h.autoNudgedAt) h.autoNudgedAt = l.nudged_at
      } else if (l.kind === 'escalation') {
        h.hasEscalation = true
      }
    }
  }

  const nowISO = new Date().toISOString()

  // ── Auto-nudge pass ────────────────────────────────────────────────────────
  const autonudgeActive = enabled && nudgeMeta.enabled
  const eligibleNudge = autonudgeActive
    ? candidates.filter((c) => {
        const h = hist.get(c.iasId)!
        const filedDaysAgo = c.filedAt ? daysSince(c.filedAt.slice(0, 10), today) : 0
        return shouldAutoNudge({ filedDaysAgo, autonudgeDays, hasAutoNudgeRow: h.hasAutoNudge })
      }).slice(0, MAX_PER_RUN)
    : []

  let nudgeRecipientIds: string[] = []
  const appliedNudge: NudgeCaseFacts[] = []
  if (!dryRun && eligibleNudge.length > 0) {
    nudgeRecipientIds = await resolveDisciplineRecipients()
    if (nudgeRecipientIds.length > 0) {
      for (const c of eligibleNudge) {
        const res = await nudgeCaseCore(sb, {
          iasId: c.iasId, recipientIds: nudgeRecipientIds,
          actorUserId: null, actorName: SYSTEM_NUDGER_LABEL, nowISO, today, kind: 'auto_nudge',
        })
        if (res.ok) appliedNudge.push(res.facts)
      }
      if (nudgeMeta.channels.includes('email') && appliedNudge.length > 0) {
        await emailDisciplineRecipients(
          sb, nudgeRecipientIds,
          (rid) => buildDisciplineNudgeDigestEmail(
            appliedNudge.map((f) => ({ guardName: f.guardName, blotter: f.blotter })),
            { appUrl: APP_URL, recipientId: rid, actorName: SYSTEM_NUDGER_LABEL },
          ),
          { kind: NUDGE_KIND },
        )
      }
    }
  }

  // ── Escalation pass ────────────────────────────────────────────────────────
  // A case auto-nudged THIS run has autoNudgedAt=today → daysSince=0 < escalationDays,
  // so it never escalates the same run (history was read before the nudge pass).
  // Gated by the SAME `enabled` master toggle as the nudge pass (the Settings toggle
  // owns the whole feature) AND the escalation registry kill-switch — so turning the
  // toggle off halts escalations of already-auto-nudged cases too, matching the UI copy.
  const eligibleEsc = enabled && escMeta.enabled
    ? candidates.filter((c) => {
        const h = hist.get(c.iasId)!
        if (!h.hasAutoNudge || !h.autoNudgedAt) return false
        const autoNudgedDaysAgo = daysSince(h.autoNudgedAt.slice(0, 10), today)
        return shouldEscalate({ autoNudgedDaysAgo, escalationDays, hasEscalationRow: h.hasEscalation, stillStalled: true })
      }).slice(0, MAX_PER_RUN)
    : []

  let escRecipientIds: string[] = []
  const appliedEsc: NudgeCaseFacts[] = []
  if (!dryRun && eligibleEsc.length > 0) {
    escRecipientIds = await resolveEscalationRecipients()
    if (escRecipientIds.length > 0) {
      for (const c of eligibleEsc) {
        const res = await escalateCaseCore(sb, { facts: c, recipientIds: escRecipientIds, nowISO })
        if (res.ok) appliedEsc.push(c)
      }
      if (escMeta.channels.includes('email') && appliedEsc.length > 0) {
        await emailDisciplineRecipients(
          sb, escRecipientIds,
          (rid) => buildDisciplineEscalationDigestEmail(
            appliedEsc.map((f) => ({ guardName: f.guardName, blotter: f.blotter })),
            { appUrl: APP_URL, recipientId: rid },
          ),
          { kind: ESCALATION_KIND },
        )
      }
    }
  }

  return {
    today, dryRun,
    autonudge: {
      enabled, registryEnabled: nudgeMeta.enabled,
      stalledConsidered: candidates.length,
      eligible: eligibleNudge.length,
      nudged: dryRun ? eligibleNudge.length : appliedNudge.length,
      recipients: nudgeRecipientIds.length,
    },
    escalation: {
      registryEnabled: escMeta.enabled,
      eligible: eligibleEsc.length,
      escalated: dryRun ? eligibleEsc.length : appliedEsc.length,
      recipients: escRecipientIds.length,
    },
  }
}
