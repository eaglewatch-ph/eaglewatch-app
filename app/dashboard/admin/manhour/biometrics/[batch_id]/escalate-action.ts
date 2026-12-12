// app/dashboard/admin/manhour/biometrics/[batch_id]/escalate-action.ts
'use server'

import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent, resolveAuditContext, AUDIT_ACTIONS } from '@/lib/audit-log'
import { isAdminRole } from '@/lib/roles'
import { prefillIASFromViolation } from '@/lib/biometrics/escalate-to-ias'
import { formatBlotterCase } from '@/lib/ias/blotter'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

type Result = { ok: true; iasId: string } | { ok: false; error: string }

export async function createIASFromBioViolation(violationId: string): Promise<Result> {
  // requireAdmin() is the role-check; requireSectionEdit is the CLASSIFICATION
  // axis on top of it. Neither is sufficient alone — requireSectionEdit returns
  // { ok: true } for every non-admin, and requireAdmin() admits an admin whose
  // classification is read-only here. Key is 'manhour' — the only caller sits
  // under /dashboard/admin/manhour/biometrics/[batch_id].
  await requireAdmin()
  const gate = await requireSectionEdit('manhour')
  if (!gate.ok) return { ok: false, error: gate.error }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }

  // The audit context the link function records (ip, user agent, role), resolved BEFORE a draft is filed: a failed session read is 'anonymous', which the
  // function refuses, so refuse first (nothing filed, retriable).
  const { actor, ip, userAgent } = await resolveAuditContext()
  const actorRole = actor.role ?? 'system'
  if (!isAdminRole([actorRole]) || actor.id !== user.id) return { ok: false, error: 'Not authenticated.' }
  const audit = { actor_email: actor.email ?? null, actor_role: actorRole, ip, user_agent: userAgent }

  const admin = createAdminClient() as any
  // The violation's link and its case in ONE request (a PostgREST embed on the ias_id FK, #3335): two requests let a void cleanup and an unvoid land between them
  // and return a case that was never live while linked. A link is success only while the embedded case is not voided (R7-B3).
  type LinkRow = { ias_id: string | null; status: string; ias_records: { id: string; blotter_case_no: string | null; voided_at: string | null } | null }
  const readLink = async () => {
    const { data, error } = await admin
      .from('biometric_violations')
      .select('ias_id, status, ias_records!ias_id(id, blotter_case_no, voided_at)')
      .eq('id', violationId)
      .maybeSingle()
    // gone: the read worked and the violation does not exist (deleted, R8-B3); failed: it could not be read, or it does not exist
    return { row: data as LinkRow | null, failed: !!error || !data, gone: !error && !data }
  }
  // The refusal when another live case already names this violation: nothing more is filed, linked or voided of anyone else's. It names THAT case's blotter number
  // (never the number a rejected draft burned); a failed read says the check failed (R9-B3). A lookup that works and finds NO live case for this violation means
  // the 23505 was something else (ias_records.blotter_case_no is unique on its own): a retryable filing failure, as single-post-recon/escalate-actions.ts (R8-B4).
  const refuseExistingCase = async (knownBlotter?: string | null): Promise<Result> => {
    let blotter = knownBlotter
    if (blotter === undefined) {
      const { data: live, error: liveErr } = await admin
        .from('ias_records')
        .select('blotter_case_no')
        .eq('source_type', 'biometric_violation')
        .eq('source_id', violationId)
        .is('voided_at', null)
        .maybeSingle()
      // A failed lookup proves nothing about a live case: retryable, never the active-case sentence (R9-B3).
      if (liveErr) return { ok: false, error: 'Could not check for an existing IAS case. Go back to the batch queue and try again.' }
      if (!live) return { ok: false, error: 'Failed to create IAS draft: the case number was already in use. Go back to the batch queue and try again.' }
      blotter = (live.blotter_case_no as string | null | undefined) ?? null
    }
    return { ok: false, error: `This violation already has an active IAS case${blotter ? ` (${blotter})` : ''}. Open that case instead of escalating again.` }
  }

  const { data: v } = await (supabase as any)
    .from('biometric_violations')
    .select(`
      id, guard_id, detachment_id, work_date, shift, violation_type, violation_data, ias_id, status,
      employees!guard_id(full_name),
      detachments!detachment_id(name)
    `)
    .eq('id', violationId)
    .maybeSingle()
  if (!v) return { ok: false, error: 'Violation not found.' }
  if (v.ias_id) {
    // Idempotent — already escalated, but only to a LIVE case. A violation that still points at a VOIDED case is what a failed cleanup leaves behind (the
    // auto-void below, or voidIas, voided the case and then could not reset the violation): answering "ok" with that closed case would end the escalation for good.
    const NOT_CHECKED = 'This violation points to an IAS case that could not be checked. Go back to the batch queue and try again.'
    const linked = await readLink()
    if (linked.failed || (linked.row!.ias_id && !linked.row!.ias_records)) return { ok: false, error: NOT_CHECKED }
    if (linked.row!.ias_id && !linked.row!.ias_records!.voided_at) return { ok: true, iasId: linked.row!.ias_id }
    if (linked.row!.ias_id) {
      const oldCase = linked.row!.ias_id
      // Reset it through reset_biometric_violation_voided_link (service role, as the signed-in reviewer: the function refuses one who may no longer edit Manhour, R6-B4): it locks the
      // case row, so an unvoid that lands first is not undone, and it changes only a row still 'escalated' to THAT case, so a non-escalated status ('exempt') is never
      // overwritten. It returns the rows it changed.
      const NOT_RESET = 'This violation points to an IAS case that was voided, and it could not be reset to pending. Go back to the batch queue and try again.'
      let resetN = 0
      if (linked.row!.status === 'escalated') {
        const { data: n, error: resetErr } = await admin.rpc('reset_biometric_violation_voided_link', { p_violation_id: violationId, p_ias_id: oldCase, p_actor: user.id })
        if (resetErr) return { ok: false, error: NOT_RESET }
        resetN = Number(n)
      }
      if (resetN !== 1) {
        // Nothing was reset (the case was reopened, or the violation changed under us): file NOTHING. Read the violation as it is now: linked to a live case is the
        // idempotent answer, anything else is a violation that is no longer pending.
        const now = await readLink()
        if (now.failed) {
          return { ok: false, error: 'This violation could not be re-checked. Go back to the batch queue and try again.' }
        }
        if (now.row!.ias_id) {
          if (!now.row!.ias_records) return { ok: false, error: NOT_CHECKED }
          if (!now.row!.ias_records.voided_at) return { ok: true, iasId: now.row!.ias_id }
        }
        return { ok: false, error: 'This violation is no longer pending (a site merge or another reviewer may have resolved it). Go back to the batch queue to check it.' }
      }
      v.ias_id = null
      v.status = 'pending'
    } else {
      // The link was cleared (a void cleanup) after the first read: decide on the row as it is now.
      v.ias_id = null
      v.status = linked.row!.status
    }
  }
  // Only a pending violation escalates (the queue offers Escalate on no other). Refuse before a blotter number
  // is allocated or a draft filed: this page files on every load, so a refused row must not file again.
  if (v.status !== 'pending') {
    return { ok: false, error: 'This violation is no longer pending (a site merge or another reviewer may have resolved it). Go back to the batch queue to check it.' }
  }

  const draft = prefillIASFromViolation({
    violation: v as any,
    guardFullName: v.employees?.full_name ?? '[Unknown guard]',
    detachmentName: v.detachments?.name ?? '[Unknown detachment]',
  })

  // Allocate blotter sequence via the canonical RPC and format the case number.
  // Service-role client: next_ias_blotter_no gates only on is_active_user() and
  // no longer carries the `authenticated` grant, so a signed-in guard can't burn
  // IAS blotter numbers by POSTing the RPC. requireAdmin() + requireSectionEdit
  // ('manhour') at the top of this action are the authorization.
  const { data: blotterSeq, error: blotterErr } = await (createAdminClient() as any).rpc('next_ias_blotter_no')
  if (blotterErr) return { ok: false, error: `Failed to allocate blotter: ${blotterErr.message}` }
  const blotterNo = formatBlotterCase(Number(getRequestTodayPHT().slice(0, 4)), Number(blotterSeq))

  // Insert ias_records row. ias_records has no `status` column — workflow
  // state is tracked via signature timestamps. filed_by is NOT NULL.
  const { data: ias, error: iasErr } = await (supabase as any)
    .from('ias_records')
    .insert({
      blotter_case_no: blotterNo,
      guard_id: draft.guard_id,
      detachment_id: draft.detachment_id,
      filed_by: user.id,
      deviation: draft.deviation,
      time_observed: draft.time_observed,
      incident_who: draft.incident_who,
      incident_what: draft.incident_what,
      incident_where: draft.incident_where,
      incident_when: draft.incident_when,
      incident_why: draft.incident_why,
      source_type: 'biometric_violation',
      source_id: violationId,
    })
    .select('id')
    .single()
  // ias_records_biometric_source_live_uniq allows ONE live case per violation (23505 = another live case already names it: an old case a discipline editor reopened, or a
  // concurrent escalation). That case is REFUSED, never adopted (owner decision 12-09): nothing more is filed, linked or voided, and the reviewer is pointed at it.
  if (iasErr?.code === '23505') return refuseExistingCase()
  if (iasErr || !ias) return { ok: false, error: `Failed to create IAS draft: ${iasErr?.message}` }

  // Link the violation to the IAS row (biometric_violations has a status column). The biometric.escalate_to_ias audit event is
  // written by the database in the link's own transaction (trigger on biometric_violations.ias_id), never here: an app-side
  // row was lost whenever the link's response or the verification read failed. The link is one database function so the request's ip and
  // user agent (which a trigger cannot see) go with the call.
  // The draft is already saved, so a link that fails or matches no row (another reviewer escalated first, or a
  // site merge moved or changed the violation) must not look like success: the draft is voided, never left orphaned.
  // The function links only a violation whose `ias_id is null` (the first of two concurrent escalations wins; the loser changes no
  // row) and whose `status = 'pending'` (a review decision committed since the read above, an exemption leaves ias_id null, is not
  // overwritten), and returns how many rows it changed.
  // The function is service-role only (no session can pick the ip, user agent or actor a row records) and checks that p_actor may edit Manhour;
  // it links only a case filed for this violation, for the same guard.
  const { data: linkedRows, error: linkErr } = await admin.rpc('link_biometric_violation_ias', {
    p_violation_id: violationId,
    p_ias_id: ias.id,
    p_actor: user.id,
    p_audit: audit,
  })
  if (linkErr || linkedRows !== 1) {
    // Neither an error nor a zero-row answer is proof the link failed: it may have committed with only its response lost. Read the violation WITH its case in one
    // request before deciding (R7-B1).
    const again = await readLink()
    // A failed read proves nothing: the link may have committed, so voiding now could leave an escalated violation pointing at a voided case.
    if (again.failed && !again.gone) {
      return {
        ok: false,
        error: `The IAS draft ${blotterNo} was filed, but it could not be confirmed whether it was linked to this violation, so it was NOT voided. Check the case ${blotterNo} and this violation: void the case by hand in IAS if the violation is not linked to it. Then go back to the batch queue.`,
      }
    }
    // The violation no longer exists (deleted while the draft was being filed): nothing can link to it, so this draft alone is voided below (R8-B3).
    const row = again.gone ? null : again.row!
    if (row && row.ias_id === ias.id) {
      if (!row.ias_records) {
        return { ok: false, error: `The IAS draft ${blotterNo} was filed, but this violation's link to it could not be checked, so it was NOT voided. Check the case ${blotterNo} and this violation. Then go back to the batch queue.` }
      }
      // linked to THIS draft and the draft is live: the link landed, never void it.
      if (!row.ias_records.voided_at) return { ok: true, iasId: ias.id }
      // linked to THIS draft but the draft is voided (an editor voided it, and its cleanup failed): never void it again or clear the link here, an editor may have reopened it
      // since the re-read. Reset through the case-locked function, as the first read does: it acts only while the case is still voided (R9-B2).
      let resetN = 0
      if (row.status === 'escalated') {
        const { data: n, error: resetErr } = await admin.rpc('reset_biometric_violation_voided_link', { p_violation_id: violationId, p_ias_id: ias.id, p_actor: user.id })
        if (resetErr) return { ok: false, error: `The IAS draft ${blotterNo} was voided and this violation could not be reset to pending. Go back to the batch queue and try again.` }
        resetN = Number(n)
      }
      if (resetN === 1) return { ok: false, error: 'The IAS draft just filed was voided by another reviewer, and this violation is pending again. Go back to the batch queue and try again.' }
      const now = await readLink()
      if (now.failed) return { ok: false, error: 'This violation could not be re-checked. Go back to the batch queue and try again.' }
      if (now.row!.ias_id) {
        if (!now.row!.ias_records) return { ok: false, error: `The IAS draft ${blotterNo} was filed, but this violation's link to it could not be checked. Check the case ${blotterNo} and this violation. Then go back to the batch queue.` }
        if (!now.row!.ias_records.voided_at) return { ok: true, iasId: now.row!.ias_id }
      }
      return { ok: false, error: 'This violation is no longer pending (a site merge or another reviewer may have resolved it). Go back to the batch queue to check it.' }
    }
    // Another LIVE case holds the link: this draft is ours, so it alone is voided, and the reviewer is pointed at that case.
    const otherLive = row && row.ias_id && row.ias_id !== ias.id && row.ias_records && !row.ias_records.voided_at ? row.ias_records : null
    const reason = linkErr ? 'link failed' : 'violation already escalated or changed'
    // Service-role client, like voidIas: the reviewer's session is not what voids a case. Only a still-live draft is voided: one a discipline editor already voided keeps
    // its voided_at / voided_by / void_reason (R8-B2); the cleanup below still runs for it.
    const { data: voidedRows, error: voidErr } = await admin
      .from('ias_records')
      .update({ voided_at: new Date().toISOString(), voided_by: user.id, void_reason: `Auto-voided: biometric escalation ${reason}` })
      .eq('id', ias.id)
      .is('voided_at', null)
      .select('id')
    // 0 rows changed: someone else already voided it, so this reviewer logs no void (R9-B1).
    const voidedByUs = Array.isArray(voidedRows) && voidedRows.length > 0
    // The cleanup voidIas runs after a void (lib/ias/correction-actions.ts): a violation that points at the voided draft (a link that committed after the
    // re-read above) goes back to pending, never stays escalated to a closed case. Best-effort, after the void, like voidIas.
    let cleanupErr: unknown = null
    if (!voidErr) {
      const { error } = await admin
        .from('biometric_violations')
        .update({ ias_id: null, status: 'pending' })
        .eq('ias_id', ias.id)
      cleanupErr = error
    }
    if (voidErr || voidedByUs) {
      await logAuditEvent({
        action: AUDIT_ACTIONS.ias.void,
        resourceType: 'ias_records',
        resourceId: ias.id,
        metadata: { reason, source_type: 'biometric_violation', violation_id: violationId, void_failed: !!voidErr, cleanup_failed: !!cleanupErr },
      })
    }
    if (voidErr) {
      return {
        ok: false,
        error: `The IAS draft ${blotterNo} was filed but not linked to this violation, and voiding it failed. That case is still open: it must be voided by hand in IAS. Then go back to the batch queue.`,
      }
    }
    if (!row) return { ok: false, error: 'Violation not found.' }
    if (otherLive) return refuseExistingCase(otherLive.blotter_case_no)
    return {
      ok: false,
      error: linkErr
        ? 'The IAS draft could not be linked to this violation and was cancelled. Go back to the batch queue and try again.'
        : 'This violation was already escalated or has changed (another reviewer or a site merge got there first), so the IAS draft just filed was cancelled. Go back to the batch queue to check it.',
    }
  }

  return { ok: true, iasId: ias.id }
}
