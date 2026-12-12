'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { gate as rateLimitGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { formatBlotterCase } from '@/lib/ias/blotter'
import { logAuditEvent } from '@/lib/audit-log'
import { requireDisciplineEditor, requireDisciplineViewer } from '@/lib/admin-rbac/access'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import type { IasRecord, IasRecordDraft } from '@/lib/ias/types'
import { phtLocalToIso, todayPHT } from '@/lib/datetime/pht'
import { IAS_NARRATIVE_FIELDS } from '@/lib/ai-grammar/config'
import { recordFilingBestEffort, iasRef, type RecordFilingDecision } from '@/lib/ai-grammar/record-filing'

// What the action's OWN write persisted for each narrative field it touched —
// never the client's decisions[].finalText. Keys are the bare field names (IAS
// segments carry no row key).
function savedNarrative(persisted: Record<string, unknown>): Record<string, string | null> {
  const saved: Record<string, string | null> = {}
  for (const field of IAS_NARRATIVE_FIELDS) {
    if (field in persisted) saved[field] = (persisted[field] as string | null | undefined) ?? null
  }
  return saved
}

export async function saveIasRecord(
  draft: IasRecordDraft & {
    commander_signed_at?: string | null
    discipline_officer_sign?: boolean | null  // client sets to true when DO confirms
  },
  existingId: string | null,
  // Filing-time AI grammar provenance (spec §17.5.3). Optional: absent ⇒ no
  // extra DB work and no recorder call. Validated by recordFilingBestEffort.
  grammar?: { token: string; decisions: RecordFilingDecision[] },
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  // Baseline gate — everything below this line was reachable by ANY signed-in
  // session. `auth.getUser()` answers "is somebody signed in", never "may this
  // person do this", and the requireDisciplineEditor() call further down only
  // fires when Section C is touched — so a caller who simply omitted the C
  // fields could INSERT a new IAS record (minting a real blotter case number
  // off next_ias_blotter_no) or UPDATE any existing one by id, and could read
  // back the parent-acknowledgment row on the way. RLS does not backstop this:
  // ias_records_insert / _update are PERMISSIVE `{public}` policies whose only
  // predicate is `filed_by = auth.uid()`, verified live by impersonation.
  //
  // The gate is DEPLOYMENT, not discipline: the section key follows the
  // CALLING PAGE, not the table being written (the #890 ruling). The one
  // caller is forms/rbtd/IasFormSheet.tsx under /dashboard/admin/deployment,
  // where a deployment admin legitimately fills Sections A/B and signs the
  // commander acknowledgment — hoisting requireDisciplineEditor() to the top
  // would gate the whole action on Section-C authority and break that flow.
  // requireAdminSectionEdit pairs the classification axis with the explicit
  // isAdmin assert, because requireSectionEdit alone returns ok for every
  // non-admin (lib/admin-rbac/require.ts:33).
  const gate = await requireAdminSectionEdit('deployment', 'file or edit an IAS record')
  if (!gate.ok) return { ok: false, error: gate.error }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // A create BURNS A BLOTTER NUMBER (next_ias_blotter_no) — a scarce sequential
  // resource that cannot be reclaimed, so a runaway client would leave permanent
  // gaps in the blotter. Capped per user, tightly.
  const rlRes = await rateLimitGate('ias_record_save', `user:${user.id}`, {
    userId: user.id, resourceType: 'ias_records', resourceId: existingId ?? 'new',
  })
  if (!rlRes.allowed) return { ok: false, error: rateLimitError(rlRes, 'ias_record_save').message }

  // Determine whether any Section C fields are being touched.
  const cFieldsTouched =
    draft.action_taken !== undefined ||
    draft.suspension_no_days !== undefined ||
    draft.suspension_duration !== undefined ||
    draft.rtb_date !== undefined ||
    draft.ask_to_resign !== undefined ||
    draft.discipline_officer_sign === true

  // Classification gate — server-side authoritative check before any C write.
  // Layers ON TOP of the deployment gate above: filing Sections A/B needs
  // deployment-edit, filling Section C needs discipline-edit as well.
  // Admits super_admin, department_manager, the legacy discipline_officer role,
  // and admins carrying the `discipline` classification (the PR1 migration target).
  if (cFieldsTouched) {
    const disciplineGate = await requireDisciplineEditor()
    if (!disciplineGate.ok) {
      return { ok: false, error: 'Only Discipline staff can edit Section C.' }
    }
  }

  // Strip the UI-only flag before persisting.
  const { discipline_officer_sign, ...rest } = draft

  // `incident_when` / `time_observed` are timestamptz columns fed by
  // <input type="datetime-local">, which posts a bare PHT wall-clock
  // ("YYYY-MM-DDTHH:mm"). Anchor to +08:00 here — an unlabelled value is read
  // as UTC, i.e. 8h late. `phtLocalToIso` is idempotent, so a value that
  // already names its zone (a reloaded record, or an escalation draft built as
  // `…T00:00:00+08:00`) passes through untouched. Only rewrite keys the caller
  // actually sent, so a partial patch still leaves the others alone.
  const persistedDraft: Record<string, unknown> = { ...rest }
  for (const key of ['incident_when', 'time_observed'] as const) {
    if (key in persistedDraft) persistedDraft[key] = phtLocalToIso(persistedDraft[key] as string | null)
  }

  if (existingId) {
    // Acknowledgment-freeze guard: refuse mutations once the parent movement
    // is acknowledged. Brainstorm §10.2 — discipline evidence must be immutable
    // post-acknowledgment.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: parent } = await (supabase as any)
      .from('ias_records')
      .select('parent_movement_id, guard_movement_reports!parent_movement_id(review_status)')
      .eq('id', existingId)
      .maybeSingle()
    const parentStatus = parent?.guard_movement_reports?.review_status
    if (parentStatus === 'acknowledged') {
      return { ok: false, error: 'IAS is frozen — parent RBTD already acknowledged' }
    }

    const update: Record<string, unknown> = {
      ...persistedDraft,
      updated_at: new Date().toISOString(),
    }
    if (cFieldsTouched && discipline_officer_sign === true) {
      update.discipline_officer_id = user.id
      update.discipline_officer_signed_at = new Date().toISOString()
    }

    // Only when grammar is present, ask for the updated rows back so a zero-row
    // UPDATE (ias_records_update RLS: active AND admin/discipline_officer) is
    // never recorded as saved. Without grammar the exact same UPDATE runs.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updateQuery = (supabase as any)
      .from('ias_records')
      .update(update)
      .eq('id', existingId)
    const { data: updatedRows, error } = grammar
      ? await updateQuery.select('id')
      : await updateQuery
    if (error) return { ok: false, error: error.message }

    await logAuditEvent({
      action: 'ias_record.update',
      resourceType: 'ias_records',
      resourceId: existingId,
    })

    if (cFieldsTouched) {
      await logAuditEvent({
        action: 'ias_record.discipline_action',
        resourceType: 'ias_records',
        resourceId: existingId,
        metadata: {
          action_taken: draft.action_taken ?? null,
          discipline_officer_signed: discipline_officer_sign === true,
        },
      })
    }

    // Best-effort, never throws, never changes the return. Update-branch id is known.
    // Skipped when RLS made the UPDATE a 0-row no-op (nothing was saved).
    if (grammar && Array.isArray(updatedRows) && updatedRows.length > 0) {
      await recordFilingBestEffort({
        kind: 'ias', surface: 'ias-save', actor: user.id, token: grammar.token,
        target: { reportRef: iasRef(existingId) }, saved: savedNarrative(persistedDraft), decisions: grammar.decisions,
      })
    }

    return { ok: true, id: existingId }
  }

  // New record: mint a race-safe blotter case number via the SECURITY DEFINER RPC.
  // Migration 20260526123000_ias_blotter_next_rpc.sql provides next_ias_blotter_no().
  // Service-role client: the RPC gates only on is_active_user() and no longer
  // carries the `authenticated` grant. requireAdminSectionEdit('deployment')
  // at the top of this action is the authorization.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: seqRow, error: seqError } = await (createAdminClient() as any).rpc('next_ias_blotter_no')
  if (seqError || seqRow == null) {
    return { ok: false, error: `Failed to mint blotter sequence: ${seqError?.message ?? 'no value'}` }
  }
  const seq = Number(seqRow)
  const year = Number(todayPHT().slice(0, 4))
  const blotter = formatBlotterCase(year, seq)

  const insertPayload: Record<string, unknown> = {
    ...persistedDraft,
    filed_by: user.id,
    blotter_case_no: blotter,
  }
  if (cFieldsTouched && discipline_officer_sign === true) {
    insertPayload.discipline_officer_id = user.id
    insertPayload.discipline_officer_signed_at = new Date().toISOString()
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('ias_records')
    .insert(insertPayload)
    .select('id')
    .single()
  if (error) return { ok: false, error: error.message }

  await logAuditEvent({
    action: 'ias_record.create',
    resourceType: 'ias_records',
    resourceId: data.id,
    metadata: { blotter_case_no: blotter },
  })

  if (cFieldsTouched) {
    await logAuditEvent({
      action: 'ias_record.discipline_action',
      resourceType: 'ias_records',
      resourceId: data.id,
      metadata: {
        action_taken: draft.action_taken ?? null,
        discipline_officer_signed: discipline_officer_sign === true,
      },
    })
  }

  if (grammar) {
    await recordFilingBestEffort({
      kind: 'ias', surface: 'ias-save', actor: user.id, token: grammar.token,
      target: { reportRef: iasRef(data.id) }, saved: savedNarrative(persistedDraft), decisions: grammar.decisions,
    })
  }

  return { ok: true, id: data.id }
}

export async function getIasRecord(id: string): Promise<IasRecord | null> {
  // The read-side counterpart of saveIasRecord's requireDisciplineEditor above.
  // This had no check of any kind: a `select('*')` on ias_records by client-
  // supplied id, so any signed-in account — a plain guard included — could read
  // any disciplinary record in the org (narrative, action taken, suspension
  // days, RTB date, ask-to-resign, blotter case number, DO signer).
  //
  // Denial returns null rather than an error so the existence of the record is
  // not disclosed either; every caller already handles the null (the record may
  // genuinely not exist yet while an RBTD form is being drafted).
  const gate = await requireDisciplineViewer()
  if (!gate.ok) return null

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('ias_records')
    .select('*')
    .eq('id', id)
    .maybeSingle()
  return data ?? null
}
