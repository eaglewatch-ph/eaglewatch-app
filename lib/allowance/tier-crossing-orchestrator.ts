// Orchestration for tier-crossing detection around IDOF writes:
//
//   const snapshot = await snapshotStandards(supabase, detachmentId)
//   // … perform the IDOF mutation …
//   await notifyAfterIDOFWrite(supabase, detachmentId, snapshot,
//                              { kind: 'create' | 'update' | 'delete', detachmentName })
//
// Each helper is wrapped in try/catch so a notification failure cannot
// poison the calling action's happy path — IDOF writes must succeed
// even if Supabase email or the notify pipeline is degraded.

import { computeAllowanceForWrite } from './compute'
import { findTierCrossings, type SupervisorStandardSnapshot } from './tier-crossing'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { factsToPayload } from '@/lib/notifications/facts'
import { formatAllowance } from './format'

/** ONE pool/tier/rates load (E-P3) for the written detachment's rows plus — after a write on a live sub — its main's rows. Rows that are
 *  "counted on main" carry no Standard of their own (the main's row is judged on the pool), so they are left out of the snapshot. */
async function standardsFor(detachmentId: string) {
  const { rows, mainId, mainName } = await computeAllowanceForWrite(detachmentId)
  const snapshot: SupervisorStandardSnapshot[] = rows
    .filter((r) => r.pool?.kind !== 'counted-on-main')
    .map((r) => ({ detachment_id: r.detachment_id, employee_id: r.employee_id, full_name: r.full_name, standard: r.standard }))
  return { snapshot, mainId, mainName }
}

export async function snapshotStandards(
  _supabase: unknown,
  detachmentId: string,
): Promise<SupervisorStandardSnapshot[]> {
  try {
    return (await standardsFor(detachmentId)).snapshot
  } catch (error) {
    console.error('[allowance-tier] snapshot failed', { detachmentId, error })
    return []   // never break the IDOF flow on snapshot failure
  }
}

interface NotifyContext {
  detachmentName?: string | null
  op: 'create' | 'update' | 'delete'
}

export async function notifyAfterIDOFWrite(
  _supabase: unknown,
  detachmentId: string,
  before: SupervisorStandardSnapshot[],
  ctx: NotifyContext,
): Promise<void> {
  try {
    const { snapshot: after, mainId, mainName } = await standardsFor(detachmentId)

    const crossings = findTierCrossings(before, after)
    if (crossings.length === 0) return

    const opLabel = ctx.op === 'delete' ? 'deletion' : ctx.op === 'create' ? 'new entry' : 'edit'
    const detLabel = ctx.detachmentName ? `: ${ctx.detachmentName}` : ''

    // A crossing on ANOTHER detachment is the pooled main's supervisor (the write was on one of its subs): name it.
    const bullets = crossings
      .map((c) => {
        const suffix = c.detachment_id && c.detachment_id !== detachmentId ? ` (${c.detachment_id === mainId ? mainName : 'main detachment'})` : ''
        return `• ${c.full_name}${suffix}: ${formatAllowance(c.old_standard)} → ${formatAllowance(c.new_standard)}`
      })
      .join('\n')
    const poolClause = crossings.some((c) => c.detachment_id && c.detachment_id !== detachmentId)
      ? " (the main detachment's supervisors are judged on the whole pool)"
      : ''

    await notifyAdmins({
      allFailed: 'queue',
      type: 'allowance_tier_crossed',
      priority: 'medium',
      detachmentId,
      resourceType: 'detachment_supervisor_allowance',
      title: `Tier change after IDOF ${opLabel}${detLabel}`,
      body:
        `${crossings.length} supervisor${crossings.length === 1 ? '' : 's'} crossed a tier ` +
        `because the headcount changed${poolClause}. Review the Supervisors tab — stored Client / Agency amounts are unchanged, ` +
        `so Excess / Lacking has shifted by the difference.\n${bullets}`,
      payload: {
        op: ctx.op,
        crossings: crossings.map((c) => ({
          detachment_id: c.detachment_id,
          employee_id: c.employee_id,
          full_name: c.full_name,
          old_standard: c.old_standard,
          new_standard: c.new_standard,
        })),
        ...factsToPayload({ detachmentId, detachmentName: ctx.detachmentName ?? undefined, reason: `Tier change after IDOF ${opLabel}` }),
      },
    })
  } catch (e) {
    console.error('[notifyAfterIDOFWrite] failed:', e)
  }
}
