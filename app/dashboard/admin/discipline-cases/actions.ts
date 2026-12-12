'use server'

import { retiredRefMessage } from '@/lib/storage/retired-ref-error'
import { requireDisciplineEditor } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { validateActionInput } from './lib/validate-action'
import { prefillIasFromDeviation } from '@/lib/ias/deviation-prefill'
import { formatBlotterCase } from '@/lib/ias/blotter'
import { todayPHT } from '@/lib/datetime/pht'
import { isPermanentOutStatus } from '@/lib/employee-statuses'

function isNextControlFlow(e: unknown): boolean {
  return !!e && typeof e === 'object' && 'digest' in e && String((e as any).digest).startsWith('NEXT_REDIRECT')
}

export type ActionResult = { ok: true; id?: string } | { ok: false; error: string }

/** Record the action taken on an IAS (Section C). Enum-validated; stamps the DO sign-off. */
export async function recordActionTaken(input: {
  iasId: string
  actionTaken: string
  suspensionDays: number | null
  rtbDate: string | null
}): Promise<ActionResult> {
  try {
    const gate = await requireDisciplineEditor()
    if (!gate.ok) return { ok: false, error: gate.error }
    const v = validateActionInput({ actionTaken: input.actionTaken, suspensionDays: input.suspensionDays })
    if (!v.ok) return { ok: false, error: v.error }

    const sb = createAdminClient() as any
    const { data: rec } = await sb.from('ias_records').select('id, voided_at, action_taken').eq('id', input.iasId).maybeSingle()
    if (!rec) return { ok: false, error: 'IAS record not found.' }
    if (rec.voided_at) return { ok: false, error: 'This IAS is voided — un-void it before recording an action.' }
    if (rec.action_taken) return { ok: false, error: 'An action is already recorded. Void and re-file to change it.' }

    const patch: Record<string, unknown> = {
      action_taken: input.actionTaken,
      suspension_no_days: input.suspensionDays ?? null,
      rtb_date: input.rtbDate ?? null,
      discipline_officer_id: gate.access.userId,
      discipline_officer_signed_at: new Date().toISOString(),
      updated_by: gate.access.userId,
    }
    const { error } = await sb.from('ias_records').update(patch).eq('id', input.iasId)
    if (error) return { ok: false, error: `Failed to record action: ${error.message}` }

    await logAuditEvent({
      action: AUDIT_ACTIONS.ias.recordAction, resourceType: 'ias_records', resourceId: input.iasId,
      metadata: { action_taken: input.actionTaken, suspension_no_days: input.suspensionDays ?? null },
    })
    return { ok: true }
  } catch (e) {
    if (isNextControlFlow(e)) throw e
    return { ok: false, error: e instanceof Error ? e.message : 'Unexpected error recording the action.' }
  }
}

export type BulkActionResult =
  | { ok: true; applied: number; skipped: { iasId: string; reason: string }[] }
  | { ok: false; error: string }

/** Record the SAME action on many IAS cases at once. Gates + validates once, then
 *  loops the existing recordActionTaken (which re-gates [React-cached], re-validates,
 *  and refuses voided / already-actioned cases — each refusal is captured as a skip,
 *  and each success writes its own audit row). Returns an {applied, skipped[]} summary. */
// Ceiling for one bulk "record action taken". Higher than the 200 used by the
// other bulk caps in the codebase — kept at the value this action already chose.
const BULK_ACTION_CAP = 500

export async function bulkRecordActionTaken(input: {
  iasIds: string[]
  actionTaken: string
  suspensionDays: number | null
  rtbDate: string | null
}): Promise<BulkActionResult> {
  try {
    const gate = await requireDisciplineEditor()
    if (!gate.ok) return { ok: false, error: gate.error }
    const v = validateActionInput({ actionTaken: input.actionTaken, suspensionDays: input.suspensionDays })
    if (!v.ok) return { ok: false, error: v.error }

    // Was `.slice(0, 500)`, which SILENTLY TRUNCATED: select 600 cases and 500
    // were updated while the result reported success for the batch, with the
    // other 100 neither applied nor listed as skipped — indistinguishable from
    // a completed run. The ceiling itself is kept at 500 (deliberately chosen
    // here; not the 200 used by other bulk caps), but going over it is now an
    // explicit error, which is how every peer cap behaves.
    const ids = [...new Set(input.iasIds)]
    if (ids.length > BULK_ACTION_CAP) {
      return {
        ok: false,
        error: `Too many selected (${ids.length}). Record an action on at most ${BULK_ACTION_CAP} cases at a time.`,
      }
    }
    let applied = 0
    const skipped: { iasId: string; reason: string }[] = []
    for (const iasId of ids) {
      const res = await recordActionTaken({
        iasId, actionTaken: input.actionTaken,
        suspensionDays: input.suspensionDays, rtbDate: input.rtbDate,
      })
      if (res.ok) applied++
      else skipped.push({ iasId, reason: res.error })
    }
    return { ok: true, applied, skipped }
  } catch (e) {
    if (isNextControlFlow(e)) throw e
    return { ok: false, error: e instanceof Error ? e.message : 'Unexpected error recording actions.' }
  }
}

const IAS_FILE_NOT_YOURS = 'That file was not uploaded by you. Upload it again, then save.'

/** Attach (or clear) the guard's uploaded written explanation (hard copy) on an IAS case. */
export async function setIasGuardExplanation(input: { iasId: string; url: string | null }): Promise<ActionResult> {
  try {
    const gate = await requireDisciplineEditor()
    if (!gate.ok) return { ok: false, error: gate.error }
    const url = input.url?.trim() || null

    const sb = createAdminClient() as any
    const { data: rec } = await sb.from('ias_records').select('id, voided_at, guard_explanation_url').eq('id', input.iasId).maybeSingle()
    if (!rec) return { ok: false, error: 'IAS record not found.' }
    if (rec.voided_at) return { ok: false, error: 'This IAS is voided — un-void it before changing the explanation.' }

    // The admin client bypasses the attachment trigger, so this action applies the SAME rule itself (movement_document_ref_owned_by, service role only):
    // a NEW reference must be a file the CALLER uploaded (ias/<own uid>/... in movement-documents, or - while the legacy switch is on - their own
    // discipline/ias_guard_explanation/ photo). Clearing, and re-saving the value already on the row, need no check. Never trust the caller-supplied string.
    if (url !== null && url !== rec.guard_explanation_url) {
      const { data: owned, error: ownErr } = await sb.rpc('movement_document_ref_owned_by', { p_ref: url, p_uid: gate.access.userId, p_scope: 'ias' })
      if (ownErr || owned !== true) return { ok: false, error: IAS_FILE_NOT_YOURS }
    }

    const { error } = await sb.from('ias_records')
      .update({ guard_explanation_url: url, updated_by: gate.access.userId })
      .eq('id', input.iasId)
    if (error) return { ok: false, error: retiredRefMessage(error) ?? `Failed to save the explanation: ${error.message}` }

    await logAuditEvent({
      action: AUDIT_ACTIONS.ias.attachExplanation, resourceType: 'ias_records', resourceId: input.iasId,
      metadata: { guard_explanation_url: url, change: url ? 'attached' : 'cleared' },
    })
    return { ok: true }
  } catch (e) {
    if (isNextControlFlow(e)) throw e
    return { ok: false, error: e instanceof Error ? e.message : 'Unexpected error saving the explanation.' }
  }
}

const IAS_NOT_LINKED = 'IAS filed but not linked — try again.'
const IAS_LINK_CONFLICT = 'This deviation is already linked to a different IAS case. Ask an admin to review it.'

/**
 * The ONE link step every path uses (newly created, pre-existing, race-adopted). The conditional UPDATE matches no row when
 * the deviation is already linked (and returns no error), so a zero-row or failed update reads the link back: ours = done
 * (another filer / a retry linked it), null = not linked (a retry repairs it), another id = conflict (never overwritten).
 */
async function reconcileDeviationLink(sb: any, deviationId: string, iasId: string): Promise<'linked' | 'unlinked' | 'conflict'> {
  const { data: updated, error } = await sb.from('deviation_actions')
    .update({ ias_record_id: iasId }).eq('id', deviationId).is('ias_record_id', null).select('id')
  if (!error && Array.isArray(updated) && updated.length > 0) return 'linked'
  const { data: cur, error: readErr } = await sb.from('deviation_actions').select('ias_record_id').eq('id', deviationId).maybeSingle()
  if (readErr || !cur) return 'unlinked'
  if (cur.ias_record_id === iasId) return 'linked'
  if (cur.ias_record_id == null) return 'unlinked'
  console.error('[ias] deviation link conflict', { recordId: deviationId, caseId: iasId, id: cur.ias_record_id })
  return 'conflict'
}

/** File a new IAS form from a flagged deviation_actions row; links the deviation. One case per deviation (source_type 'deviation_action'). */
export async function fileIasFromDeviation(input: { deviationActionId: string }): Promise<ActionResult> {
  try {
    const gate = await requireDisciplineEditor()
    if (!gate.ok) return { ok: false, error: gate.error }
    const sb = createAdminClient() as any

    const { data: dev } = await sb.from('deviation_actions')
      .select(`id, action_type, ias_record_id, guard_id, detachment_id, deviation_kind, deviation_category, reason, submitted_at,
               employees!guard_id(full_name, status), detachments!detachment_id(name)`)
      .eq('id', input.deviationActionId).maybeSingle()
    if (!dev) return { ok: false, error: 'Flagged deviation not found.' }
    if (dev.action_type !== 'for_discipline') return { ok: false, error: 'This deviation is not flagged for discipline.' }
    if (dev.ias_record_id) return { ok: false, error: 'An IAS form is already filed for this deviation.' }
    // ias_records.guard_id is NOT NULL; a deviation can have a null guard (employee deleted / unattached) — block with a clear message instead of a raw constraint error.
    if (!dev.guard_id) return { ok: false, error: 'This deviation has no linked guard — assign a guard before filing an IAS.' }

    const emp = Array.isArray(dev.employees) ? dev.employees[0] : dev.employees
    const det = Array.isArray(dev.detachments) ? dev.detachments[0] : dev.detachments
    if (isPermanentOutStatus(emp?.status)) return { ok: false, error: 'This guard is no longer active — an IAS cannot be filed for them.' }

    const settle = (r: 'linked' | 'unlinked' | 'conflict', id: string): ActionResult =>
      r === 'linked' ? { ok: true, id } : { ok: false, error: r === 'conflict' ? IAS_LINK_CONFLICT : IAS_NOT_LINKED }

    // A case already filed for this deviation (a retry after a failed link, or another filer): never mint a second one; repair the link.
    const findBySource = () => sb.from('ias_records').select('id')
      .eq('source_type', 'deviation_action').eq('source_id', input.deviationActionId).maybeSingle()
    const { data: existing, error: preErr } = await findBySource()
    if (preErr) return { ok: false, error: "Couldn't check for an existing IAS — try again." }
    if (existing?.id) return settle(await reconcileDeviationLink(sb, input.deviationActionId, existing.id), existing.id)

    const draft = prefillIasFromDeviation({
      guardId: dev.guard_id, detachmentId: dev.detachment_id,
      guardFullName: emp?.full_name ?? '—', detachmentName: det?.name ?? '—',
      deviationKind: dev.deviation_kind, deviationCategory: dev.deviation_category,
      reason: dev.reason, submittedAt: dev.submitted_at, deviationActionId: input.deviationActionId,
    })

    const { data: seqRow, error: seqErr } = await sb.rpc('next_ias_blotter_no')
    if (seqErr || seqRow == null) return { ok: false, error: "Couldn't reserve a blotter number — try again." }
    const blotter = formatBlotterCase(Number(todayPHT().slice(0, 4)), Number(seqRow))

    const { data: ins, error: insErr } = await sb.from('ias_records')
      .insert({ ...draft, filed_by: gate.access.userId, blotter_case_no: blotter })
      .select('id').single()
    if (insErr || !ins) {
      if (insErr?.code === '23505') {
        // Another filer minted the case first (unique index on the source): adopt the winner; this attempt's blotter number is a gap.
        console.error('[ias] deviation IAS race lost; blotter number unused', { recordId: input.deviationActionId, blotterNo: blotter })
        const { data: winner, error: winErr } = await findBySource()
        if (winErr || !winner?.id) return { ok: false, error: "Couldn't file the IAS — try again." }
        return settle(await reconcileDeviationLink(sb, input.deviationActionId, winner.id), winner.id)
      }
      console.error('[ias] deviation IAS insert failed; blotter number unused', { recordId: input.deviationActionId, blotterNo: blotter })
      return { ok: false, error: "Couldn't file the IAS — try again." }
    }

    // Creation is audited once, here — even if the link step below fails (the case exists); adoption never audits.
    await logAuditEvent({
      action: AUDIT_ACTIONS.ias.create, resourceType: 'ias_records', resourceId: ins.id,
      metadata: { from_deviation_action: input.deviationActionId, blotter },
    })
    return settle(await reconcileDeviationLink(sb, input.deviationActionId, ins.id), ins.id)
  } catch (e) {
    if (isNextControlFlow(e)) throw e
    console.error('[ias] file from deviation failed', { recordId: input.deviationActionId, error: e })
    return { ok: false, error: "Couldn't file the IAS — try again." }
  }
}
