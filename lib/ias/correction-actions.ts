// lib/ias/correction-actions.ts
'use server'

import { createAdminClient } from '@/lib/supabase/admin'
import { requireDisciplineEditor } from '@/lib/admin-rbac/access'
import { logAuditEvent, resolveAuditContext, AUDIT_ACTIONS } from '@/lib/audit-log'
import { planVoidCleanup } from '@/lib/ias/void-cleanup'
import { gateIasIncidentEdit } from '@/lib/reports/filing-gates'
import { IAS_NARRATIVE_FIELDS } from '@/lib/ai-grammar/config'
import { recordFilingBestEffort, iasRef, type RecordFilingDecision } from '@/lib/ai-grammar/record-filing'

const EDITABLE_FIELDS = [
  'deviation', 'incident_who', 'incident_what', 'incident_where', 'incident_when', 'incident_why', 'time_observed',
] as const
type EditableField = (typeof EDITABLE_FIELDS)[number]
export type IasEditFields = Partial<Record<EditableField, string | null>>

export type CorrectionResult =
  | { ok: true; warning?: string; alreadyVoided?: boolean }
  | { ok: false; error: string }

function isNextControlFlow(e: unknown): boolean {
  if (!e || typeof e !== 'object' || !('digest' in e)) return false
  const d = (e as { digest?: unknown }).digest
  return typeof d === 'string' && (d.startsWith('NEXT_REDIRECT') || d === 'NEXT_NOT_FOUND')
}

// The source cleanup behind a FIRST void (idempotent: every query is keyed by this case id). Never throws on a query error; the caller still reports it.
async function reopenSource(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any,
  rec: { source_type: string | null; parent_movement_id: string | null },
  iasId: string,
): Promise<{ cleanupError: string | null; warning: string | undefined }> {
  const plan = planVoidCleanup(rec)
  let cleanupError: string | null = null
  if (plan.kind === 'single_post') {
    const { error } = await sb.from('single_post_recon_escalations').delete().eq('ias_id', iasId)
    if (error) cleanupError = error.message
  } else if (plan.kind === 'biometric') {
    // Only a violation still escalated to this case goes back to pending; one a reviewer decided meanwhile (exempt, acknowledged) keeps that decision and loses just the link.
    const reset = await sb.from('biometric_violations').update({ ias_id: null, status: 'pending' }).eq('ias_id', iasId).eq('status', 'escalated')
    if (reset.error) cleanupError = reset.error.message
    // Never an escalated row: if the reset above failed, that row must keep its link or no retry can find it again (R2-B1).
    const unlink = await sb.from('biometric_violations').update({ ias_id: null }).eq('ias_id', iasId).neq('status', 'escalated')
    if (unlink.error) cleanupError ??= unlink.error.message
  } else if (plan.kind === 'rbtd') {
    const { error } = await sb.from('guard_movement_reports').update({ rbtd_ias_record_id: null }).eq('rbtd_ias_record_id', iasId)
    if (error) cleanupError = error.message
  }
  const warning = cleanupError
    ? 'IAS voided, but its source flag could not be reopened automatically — please review it manually.'
    : plan.kind === 'rbtd'
      ? plan.warn
      : undefined
  return { cleanupError, warning }
}

const NOTHING_TO_REOPEN = 'Nothing to re-open: no source flag is still linked to this case.'
const READ_FAILED = 'Could not read the IAS record. Please try again.'
const NOT_VOIDED = 'This IAS is not voided.'
const RESTORED_MEANWHILE = 'This IAS was restored meanwhile — nothing was changed.'
const NOT_DISCIPLINE_STAFF = 'Only Discipline staff can void or edit IAS records.'
const RETRY_FAILED = 'Could not re-open the source flag. Please try again.'

// Cleanup retry for an IAS that is already voided (a void whose cleanup failed, or "Re-open source flag"). The IAS itself is not touched.
// One database function does the whole retry in a single transaction (#3273 R1-B1, R1-B4): it locks the case row and cleans up only while the case is still
// voided (an Un-void that committed after our read is respected), and writes the ias_record.void audit row itself, only when a row changed. It is service-role
// only, so it is called through the admin client with the signed-in editor's id and the audit context read here (the biometrics publish's pattern).
async function retrySourceCleanup(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any,
  rec: { source_type: string | null; parent_movement_id: string | null },
  iasId: string,
  actorId: string,
  notVoidedError: string,
  reason?: string,
): Promise<CorrectionResult> {
  const { actor, ip, userAgent } = await resolveAuditContext()
  // A failed session read gives no actor id: refuse before the call. The function ignores actor_role (it derives the role from the actor's profile).
  if (actor.id !== actorId) return { ok: false, error: RETRY_FAILED }
  const audit = { actor_email: actor.email ?? null, actor_role: actor.role ?? 'system', ip, user_agent: userAgent }
  const { data, error } = await sb.rpc('retry_ias_void_source_cleanup', { p_ias_id: iasId, p_actor: actorId, p_audit: audit, p_reason: reason ?? null })
  // 42501: the database found the editor's Discipline right gone since requireDisciplineEditor ran (R2-B3): the gate's own text.
  if (error?.code === '42501') return { ok: false, error: NOT_DISCIPLINE_STAFF }
  if (error || typeof data !== 'number') return { ok: false, error: RETRY_FAILED }
  // -1: the case is not voided (restored by an Un-void after our read) or gone; 0: voided, nothing linked. Different answers (R2-B2).
  if (data === -1) return { ok: false, error: notVoidedError }
  if (data === 0) return { ok: true, alreadyVoided: true, warning: NOTHING_TO_REOPEN }
  const plan = planVoidCleanup(rec)
  return { ok: true, alreadyVoided: true, warning: plan.kind === 'rbtd' ? plan.warn : undefined }
}

export async function voidIas(input: { iasId: string; reason: string }): Promise<CorrectionResult> {
  try {
    const gate = await requireDisciplineEditor()
    if (!gate.ok) return { ok: false, error: gate.error }
    const reason = input.reason?.trim()
    if (!reason) return { ok: false, error: 'A reason is required to void an IAS.' }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = createAdminClient() as any
    const { data: rec, error: rErr } = await sb
      .from('ias_records')
      .select('id, source_type, parent_movement_id, voided_at')
      .eq('id', input.iasId).maybeSingle()
    if (rErr) return { ok: false, error: READ_FAILED }
    if (!rec) return { ok: false, error: 'IAS record not found.' }
    // A second void re-runs the source cleanup: a first attempt whose cleanup failed left the source pointing at this case, and nothing else retries it.
    if (rec.voided_at) return retrySourceCleanup(sb, rec, input.iasId, gate.access.userId, RESTORED_MEANWHILE, reason)

    const { error: vErr } = await sb.from('ias_records')
      .update({ voided_at: new Date().toISOString(), voided_by: gate.access.userId, void_reason: reason })
      .eq('id', input.iasId)
    if (vErr) return { ok: false, error: `Failed to void: ${vErr.message}` }

    // Re-open the source (best-effort: the IAS is already voided; surface a warning if cleanup fails).
    const { cleanupError, warning } = await reopenSource(sb, rec, input.iasId)

    await logAuditEvent({
      action: AUDIT_ACTIONS.ias.void, resourceType: 'ias_records', resourceId: input.iasId,
      metadata: { reason, source_type: rec.source_type ?? null, cleanup_error: cleanupError },
    })
    return { ok: true, warning }
  } catch (e) {
    if (isNextControlFlow(e)) throw e
    return { ok: false, error: e instanceof Error ? e.message : 'Unexpected error voiding the IAS.' }
  }
}

export async function reopenVoidedSource(input: { iasId: string }): Promise<CorrectionResult> {
  try {
    const gate = await requireDisciplineEditor()
    if (!gate.ok) return { ok: false, error: gate.error }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = createAdminClient() as any
    const { data: rec, error: rErr } = await sb
      .from('ias_records')
      .select('id, source_type, parent_movement_id, voided_at')
      .eq('id', input.iasId).maybeSingle()
    if (rErr) return { ok: false, error: READ_FAILED }
    if (!rec) return { ok: false, error: 'IAS record not found.' }
    if (!rec.voided_at) return { ok: false, error: NOT_VOIDED }
    return await retrySourceCleanup(sb, rec, input.iasId, gate.access.userId, NOT_VOIDED)
  } catch (e) {
    if (isNextControlFlow(e)) throw e
    return { ok: false, error: 'Unexpected error re-opening the source flag.' }
  }
}

export async function unvoidIas(input: { iasId: string; reason: string }): Promise<CorrectionResult> {
  try {
    const gate = await requireDisciplineEditor()
    if (!gate.ok) return { ok: false, error: gate.error }
    const reason = input.reason?.trim()
    if (!reason) return { ok: false, error: 'A reason is required to un-void an IAS.' }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = createAdminClient() as any
    const { data: rec } = await sb
      .from('ias_records')
      .select('id, guard_id, source_type, incident_when, voided_at')
      .eq('id', input.iasId).maybeSingle()
    if (!rec) return { ok: false, error: 'IAS record not found.' }
    if (!rec.voided_at) return { ok: false, error: 'This IAS is not voided.' }

    // Block if a replacement active IAS already covers the same scope (deterministic, fields on ias_records).
    let dupQuery = sb.from('ias_records').select('id', { count: 'exact', head: true })
      .neq('id', input.iasId)
      .is('voided_at', null)
      .eq('guard_id', rec.guard_id)
    dupQuery = rec.source_type == null ? dupQuery.is('source_type', null) : dupQuery.eq('source_type', rec.source_type)
    dupQuery = rec.incident_when == null ? dupQuery.is('incident_when', null) : dupQuery.eq('incident_when', rec.incident_when)
    const { count: dup } = await dupQuery
    const NEWER_ACTIVE = 'A newer active case already covers this — resolve that one before un-voiding.'
    if ((dup ?? 0) > 0) {
      return { ok: false, error: NEWER_ACTIVE }
    }

    const { error: uErr } = await sb.from('ias_records')
      .update({ voided_at: null, voided_by: null, void_reason: null }).eq('id', input.iasId)
    // 23505: the app check above can race a new escalation; ias_records_biometric_source_live_uniq (one live case per violation) refuses the second live case.
    if (uErr?.code === '23505') return { ok: false, error: NEWER_ACTIVE }
    if (uErr) return { ok: false, error: `Failed to un-void: ${uErr.message}` }

    await logAuditEvent({
      action: AUDIT_ACTIONS.ias.unvoid, resourceType: 'ias_records', resourceId: input.iasId,
      metadata: { reason },
    })
    return { ok: true }
  } catch (e) {
    if (isNextControlFlow(e)) throw e
    return { ok: false, error: e instanceof Error ? e.message : 'Unexpected error un-voiding the IAS.' }
  }
}

export async function editIasIncident(
  input: { iasId: string; fields: IasEditFields; reason: string },
  // Filing-time AI grammar provenance (spec §17.5.3). Optional: absent ⇒ no
  // recorder call. Validated by recordFilingBestEffort.
  grammar?: { token: string; decisions: RecordFilingDecision[] },
): Promise<CorrectionResult> {
  try {
    // Original order, unchanged: auth -> reason -> record lookup. The leading
    // requireDisciplineEditor() keeps an unauthorized caller on the auth denial
    // even with an empty reason.
    const auth = await requireDisciplineEditor()
    if (!auth.ok) return { ok: false, error: auth.error }
    const reason = input.reason?.trim()
    if (!reason) return { ok: false, error: 'A reason is required to edit an IAS.' }
    // The gate re-runs requireDisciplineEditor (React cache()'d access snapshot,
    // same result) then the record lookup (not found / voided / DO-signed) — the
    // checks this action used inline, now shared with checkFilingGrammar.
    const gate = await gateIasIncidentEdit(input.iasId)
    if (!gate.ok) return { ok: false, error: gate.error }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = createAdminClient() as any
    const patch: Record<string, string | null> = { updated_by: gate.access.userId }
    for (const k of EDITABLE_FIELDS) {
      if (k in input.fields) patch[k] = input.fields[k] ?? null
    }
    const changed = Object.keys(patch).filter((k) => k !== 'updated_by')
    if (changed.length === 0) return { ok: false, error: 'Nothing to update.' }

    const { error: eErr } = await sb.from('ias_records').update(patch).eq('id', input.iasId)
    if (eErr) return { ok: false, error: `Failed to edit: ${eErr.message}` }

    await logAuditEvent({
      action: AUDIT_ACTIONS.ias.edit, resourceType: 'ias_records', resourceId: input.iasId,
      metadata: { reason, changed_fields: changed },
    })

    // Best-effort, never throws, never changes the return. `saved` is the patch
    // this action just wrote, narrative fields only.
    if (grammar) {
      const saved: Record<string, string | null> = {}
      for (const k of IAS_NARRATIVE_FIELDS) if (k in patch) saved[k] = patch[k]
      await recordFilingBestEffort({
        kind: 'ias', surface: 'ias-edit', actor: gate.access.userId, token: grammar.token,
        target: { reportRef: iasRef(input.iasId) }, saved, decisions: grammar.decisions,
      })
    }

    return { ok: true }
  } catch (e) {
    if (isNextControlFlow(e)) throw e
    return { ok: false, error: e instanceof Error ? e.message : 'Unexpected error editing the IAS.' }
  }
}
