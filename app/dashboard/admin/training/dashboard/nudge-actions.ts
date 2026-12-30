'use server'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { ROLE_CHECK_RETRY } from '@/lib/soundoff/soundoff-inspection-routes'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { notifySupervisors, type SupervisorNotifyResult } from '@/lib/notifications/supervisor-notify'
import { buildTrainingNudgeContent, buildTrainingBulkNudgeContent, type TrainingNudgeKind } from '@/lib/training/nudge-content'
import { selectInChunks } from '@/lib/supabase/chunked-in'

/** notifySupervisors can resolve having sent nothing (insert failed, kind switched off, everybody opted out). */
const wentOut = (r: SupervisorNotifyResult) => r.inAppWritten || r.emailSent

export async function nudgeTrainingSupervisor(
  employeeId: string,
  opts?: { kind?: TrainingNudgeKind },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const kind: TrainingNudgeKind = opts?.kind ?? 'onboarding'
  // requireSupervisorOrAdmin() proves the role (supervisors genuinely use this
  // action, so it stays); requireSectionEdit narrows the ADMIN half of that —
  // an admin restricted to read-only on training can still view but not nudge.
  const access = await requireSupervisorOrAdmin().catch(() => null)
  if (!access || (!access.isAdmin && !access.isSupervisor)) return { ok: false, error: 'Not authorised' }
  const sectionGate = await requireSectionEdit('training')
  if (!sectionGate.ok) return { ok: false, error: sectionGate.error }

  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: emp } = await (admin as any)
    .from('employees')
    .select('id, full_name, detachment_id')
    .eq('id', employeeId)
    .maybeSingle()
  if (!emp?.detachment_id) return { ok: false, error: 'Guard has no detachment' }
  // A failed scope read leaves detachmentIds [] because nothing was read: "could not verify" (retryable), never "not assigned" (#2672).
  if (!access.isAdmin && access.readFailed) return { ok: false, ...ROLE_CHECK_RETRY }
  if (!access.isAdmin && !access.detachmentIds.includes(emp.detachment_id)) {
    return { ok: false, error: 'Out of your scope' }
  }

  const r = await gate('training_nudge', `user:${access.userId}`, {
    userId: access.userId,
    resourceType: 'training_nudge',
  })
  if (!r.allowed) return { ok: false, error: rateLimitError(r, 'training_nudge').message }

  const content = buildTrainingNudgeContent(kind, emp.full_name ?? 'A guard')
  const sent = await notifySupervisors({
    allFailed: 'queue',
    type: content.type,
    priority: 'high',
    detachmentId: emp.detachment_id,
    title: content.title,
    body: content.body,
    payload: { employee_id: employeeId, source: 'nudge', nudge_kind: kind },
  }).then(wentOut).catch((e) => {
    console.error('[nudgeTrainingSupervisor] send failed', e)
    return false
  })
  if (!sent) return { ok: false, error: 'The notice was not sent. Try again; if it keeps failing, check the notification settings.' }

  return { ok: true }
}

export interface BulkNudgeResult {
  /** Guards covered by a notification that was actually sent. */
  guards: number
  /** Detachments notified — one message each, not one per guard. */
  detachments: number
  /** Guards dropped, with why (no detachment / outside a supervisor's scope / their site's notice did not go out). */
  skipped: number
}

/**
 * "Nudge all pending" — one notification per DETACHMENT covering all of that
 * detachment's pending guards.
 *
 * Why not loop `nudgeTrainingSupervisor`: the supervisor audience is resolved
 * from the detachment, so N guards at one site would deliver N near-identical
 * messages to the same person, and N calls would burn through
 * `training_nudge`'s 100/hr cap on a single legitimate click (the module chips
 * routinely show 200+ pending). Grouping fixes both: ~60 messages instead of
 * 235, each listing the site's own follow-up list, metered as ONE
 * `training_bulk_nudge` consumption.
 */
export async function bulkNudgeTrainingSupervisors(
  employeeIds: string[],
  opts?: { kind?: TrainingNudgeKind; moduleTitle?: string | null },
): Promise<{ ok: true; data: BulkNudgeResult } | { ok: false; error: string }> {
  const kind: TrainingNudgeKind = opts?.kind ?? 'onboarding'
  // See nudgeTrainingSupervisor for why this pairing and this section key.
  const access = await requireSupervisorOrAdmin().catch(() => null)
  if (!access || (!access.isAdmin && !access.isSupervisor)) return { ok: false, error: 'Not authorised' }
  const sectionGate = await requireSectionEdit('training')
  if (!sectionGate.ok) return { ok: false, error: sectionGate.error }

  const ids = [...new Set(employeeIds)].filter(Boolean)
  if (ids.length === 0) return { ok: false, error: 'No guards to nudge' }
  // A failed scope read would silently skip every guard below: say "try again" before the nudge is metered (#2672).
  if (!access.isAdmin && access.readFailed) return { ok: false, ...ROLE_CHECK_RETRY }

  const r = await gate('training_bulk_nudge', `user:${access.userId}`, {
    userId: access.userId,
    resourceType: 'training_bulk_nudge',
    metadata: { guards: ids.length },
  })
  if (!r.allowed) return { ok: false, error: rateLimitError(r, 'training_bulk_nudge').message }

  const admin = createAdminClient()
  // Chunked — the pending set can be hundreds of guards (CLAUDE.md: never 100+
  // UUIDs in .in()).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const emps = await selectInChunks<any>(ids, (chunk) => (admin as any)
    .from('employees').select('id, full_name, detachment_id').in('id', chunk))

  // Group by detachment, dropping guards we may not or cannot nudge.
  const byDetachment = new Map<string, string[]>()
  let skipped = 0
  for (const e of emps) {
    if (!e.detachment_id) { skipped++; continue }
    if (!access.isAdmin && !access.detachmentIds.includes(e.detachment_id)) { skipped++; continue }
    const arr = byDetachment.get(e.detachment_id)
    if (arr) arr.push(e.full_name ?? 'A guard')
    else byDetachment.set(e.detachment_id, [e.full_name ?? 'A guard'])
  }
  // An id with no employees row at all is still a guard we failed to nudge.
  skipped += ids.length - emps.length

  if (byDetachment.size === 0) {
    return { ok: false, error: 'None of those guards could be nudged (no detachment, or outside your scope)' }
  }

  let guards = 0
  let detachments = 0
  await Promise.all([...byDetachment.entries()].map(async ([detachmentId, fullNames]) => {
    const sorted = [...fullNames].sort((a, b) => a.localeCompare(b))
    const content = buildTrainingBulkNudgeContent(kind, { fullNames: sorted, moduleTitle: opts?.moduleTitle ?? null })
    try {
      const res = await notifySupervisors({
        allFailed: 'queue',
        type: content.type,
        priority: 'high',
        detachmentId,
        title: content.title,
        body: content.body,
        payload: {
          employee_ids: emps.filter((e) => e.detachment_id === detachmentId).map((e) => e.id),
          source: 'bulk_nudge',
          nudge_kind: kind,
          module_title: opts?.moduleTitle ?? null,
        },
      })
      if (wentOut(res)) {
        guards += sorted.length
        detachments += 1
      } else {
        skipped += sorted.length
      }
    } catch (e) {
      console.error('[bulkNudgeTrainingSupervisors] send failed', e)
      // One detachment's failure must not sink the rest — count its guards as
      // skipped so the caller reports an honest partial result rather than
      // claiming everyone was nudged.
      skipped += sorted.length
    }
  }))

  if (detachments === 0) return { ok: false, error: 'No notice was sent. Try again; if it keeps failing, check the notification settings.' }

  return { ok: true, data: { guards, detachments, skipped } }
}
