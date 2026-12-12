'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdmin, getAuthUser } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { sameOptionLabel, validateOptionLabel } from '@/lib/option-lists/registry'
import { activeAccountGateTail, chargeUserWrite } from '@/lib/option-lists/gate-core'
import { failureMessage, rethrowNextRedirect } from '@/lib/option-lists/failure'
import { readChangeHead, runUndo, readRecentChanges, LOCK_TIMEOUT_SQLSTATE, LOCK_TIMEOUT_MESSAGE, UNDO_CHECK_FAILED } from '@/lib/option-lists/undo-core'
import type { ManagedResult, CreateOutcome, RenameOutcome, DeleteOutcome, UndoOutcome, ChangeRow, ManagedOption } from '@/lib/option-lists/types'
import { labelWriteError, NCT_LABEL_LOCKED_MESSAGE } from './label-errors'
import { tagWriteError, actionFailure, TAG_SAVE_FAILED, TAG_NOT_FOUND, MERGE_BOTH_LABELS } from './tag-errors'
import { loadNctLabelOptions } from './load-label-options'
import { errorCode } from '@/lib/deployment-stats/schema-errors'
import { REHIRE_CLEARANCE_LABEL, resolveRehireLabelId } from '@/lib/awol/rehire-flag'

const LIST_PATH = '/dashboard/admin/non-conforming-tags'

export async function createNonConformingTag(
  _prevState: { error?: string },
  formData: FormData,
): Promise<{ error?: string }> {
  try {
    // requireAdmin() is the role-check; requireSectionEdit is the CLASSIFICATION
    // axis on top of it — neither is sufficient alone (requireSectionEdit passes
    // every non-admin through, requireAdmin() admits a read-only-on-HR admin).
    // Key is 'human-resources': /dashboard/admin/non-conforming-tags is a
    // registered urlPrefix of the human-resources section, not its own section.
    await requireAdmin()
    const gate = await requireSectionEdit('human-resources')
    if (!gate.ok) return { error: gate.error }
    // One unit of the per-user write limit (bulk: one unit per call, not per row), after the auth checks so a refused caller is never charged.
    const charged = await chargeUserWrite(await getAuthUser())
    if (!charged.ok) return { error: charged.error }
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { error: 'Not authenticated' }

    const employee_id = String(formData.get('employee_id') ?? '').trim()
    const label_id = String(formData.get('label_id') ?? '').trim()
    if (!employee_id || !label_id) return { error: 'Employee and label are required' }

    const target_date = String(formData.get('target_date') ?? '').trim() || null
    const action_taken = String(formData.get('action_taken') ?? '').trim() || null
    const person_responsible = String(formData.get('person_responsible') ?? '').trim() || null
    const remarks = String(formData.get('remarks') ?? '').trim() || null
    const blocks_assignment_orders = formData.get('blocks_assignment_orders') === 'on'

    const { error } = await (supabase as any).from('non_conforming_tags').insert({
      employee_id, label_id, target_date, action_taken, person_responsible,
      remarks, blocks_assignment_orders, tagged_by: user.id,
    })
    if (error) return { error: tagWriteError(error) }

    revalidatePath(LIST_PATH)
    revalidatePath(`/dashboard/admin/human-resources/employees/${employee_id}`)
    redirect(`/dashboard/admin/human-resources/employees/${employee_id}`)
  } catch (e: any) {
    rethrowNextRedirect(e)
    return { error: actionFailure(e, 'createNonConformingTag', TAG_SAVE_FAILED) }
  }
  return {}
}

export async function updateNonConformingTag(
  id: string,
  _prevState: { error?: string },
  formData: FormData,
): Promise<{ error?: string }> {
  try {
    // See createNonConformingTag for why this pairing and this section key.
    await requireAdmin()
    const gate = await requireSectionEdit('human-resources')
    if (!gate.ok) return { error: gate.error }
    // One unit of the per-user write limit (bulk: one per call), after the auth checks so a refused caller is never charged.
    const charged = await chargeUserWrite(await getAuthUser())
    if (!charged.ok) return { error: charged.error }
    const supabase = await createClient()

    const label_id = String(formData.get('label_id') ?? '').trim()
    if (!label_id) return { error: 'Label is required' }

    const target_date = String(formData.get('target_date') ?? '').trim() || null
    const action_taken = String(formData.get('action_taken') ?? '').trim() || null
    const person_responsible = String(formData.get('person_responsible') ?? '').trim() || null
    const remarks = String(formData.get('remarks') ?? '').trim() || null
    const blocks_assignment_orders = formData.get('blocks_assignment_orders') === 'on'

    const { data: row, error: fetchErr } = await (supabase as any)
      .from('non_conforming_tags').select('employee_id').eq('id', id).single()
    if (fetchErr) return { error: tagWriteError(fetchErr) }
    if (!row) return { error: TAG_NOT_FOUND }

    const { error } = await (supabase as any).from('non_conforming_tags').update({
      label_id, target_date, action_taken, person_responsible, remarks, blocks_assignment_orders,
    }).eq('id', id)
    if (error) return { error: tagWriteError(error) }

    revalidatePath(LIST_PATH)
    revalidatePath(`/dashboard/admin/non-conforming-tags/${id}`)
    revalidatePath(`/dashboard/admin/human-resources/employees/${row.employee_id}`)
    redirect(`/dashboard/admin/non-conforming-tags/${id}`)
  } catch (e: any) {
    rethrowNextRedirect(e)
    return { error: actionFailure(e, 'updateNonConformingTag', TAG_SAVE_FAILED) }
  }
  return {}
}

export async function resolveNonConformingTag(
  id: string,
): Promise<{ ok: true } | { error: string }> {
  try {
    // See createNonConformingTag for why this pairing and this section key.
    await requireAdmin()
    const gate = await requireSectionEdit('human-resources')
    if (!gate.ok) return { error: gate.error }
    // One unit of the per-user write limit (bulk: one per call), after the auth checks so a refused caller is never charged.
    const charged = await chargeUserWrite(await getAuthUser())
    if (!charged.ok) return { error: charged.error }
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { error: 'Not authenticated' }

    const { error } = await (supabase as any)
      .from('non_conforming_tags')
      .update({ resolved_at: new Date().toISOString(), resolved_by: user.id })
      .eq('id', id)
      .is('resolved_at', null)
    if (error) return { error: tagWriteError(error) }
    // resolve/reopen/delete/bulk/labels: no revalidatePath — every caller router.refresh()es (one render per click).
    return { ok: true }
  } catch (e: any) {
    rethrowNextRedirect(e)
    return { error: actionFailure(e, 'resolveNonConformingTag', TAG_SAVE_FAILED) }
  }
}

export async function reopenNonConformingTag(
  id: string,
): Promise<{ ok: true } | { error: string }> {
  try {
    // See createNonConformingTag for why this pairing and this section key.
    await requireAdmin()
    const gate = await requireSectionEdit('human-resources')
    if (!gate.ok) return { error: gate.error }
    // One unit of the per-user write limit (bulk: one per call), after the auth checks so a refused caller is never charged.
    const charged = await chargeUserWrite(await getAuthUser())
    if (!charged.ok) return { error: charged.error }
    const supabase = await createClient()
    const { error } = await (supabase as any)
      .from('non_conforming_tags')
      .update({ resolved_at: null, resolved_by: null })
      .eq('id', id)
    if (error) return { error: tagWriteError(error) }
    return { ok: true }
  } catch (e: any) {
    rethrowNextRedirect(e)
    return { error: actionFailure(e, 'reopenNonConformingTag', TAG_SAVE_FAILED) }
  }
}

export async function deleteNonConformingTag(
  id: string,
): Promise<{ ok: true } | { error: string }> {
  try {
    // See createNonConformingTag for why this pairing and this section key.
    await requireAdmin()
    const gate = await requireSectionEdit('human-resources')
    if (!gate.ok) return { error: gate.error }
    // One unit of the per-user write limit (bulk: one per call), after the auth checks so a refused caller is never charged.
    const charged = await chargeUserWrite(await getAuthUser())
    if (!charged.ok) return { error: charged.error }
    const supabase = await createClient()
    const { error } = await (supabase as any).from('non_conforming_tags').delete().eq('id', id)
    if (error) return { error: tagWriteError(error) }
    return { ok: true }
  } catch (e: any) {
    rethrowNextRedirect(e)
    return { error: actionFailure(e, 'deleteNonConformingTag', TAG_SAVE_FAILED) }
  }
}

export async function resolveNonConformingTagsBulk(
  ids: string[],
): Promise<{ ok: true; affected: number } | { error: string }> {
  try {
    // See createNonConformingTag for why this pairing and this section key.
    await requireAdmin()
    const gate = await requireSectionEdit('human-resources')
    if (!gate.ok) return { error: gate.error }
    // One unit of the per-user write limit (bulk: one per call), after the auth checks so a refused caller is never charged.
    const charged = await chargeUserWrite(await getAuthUser())
    if (!charged.ok) return { error: charged.error }
    if (!Array.isArray(ids) || ids.length === 0) return { error: 'No tags selected' }
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { error: 'Not authenticated' }

    const { error, count } = await (supabase as any)
      .from('non_conforming_tags')
      .update({ resolved_at: new Date().toISOString(), resolved_by: user.id }, { count: 'exact' })
      .in('id', ids)
      .is('resolved_at', null)
    if (error) return { error: tagWriteError(error) }
    return { ok: true, affected: count ?? 0 }
  } catch (e: any) {
    rethrowNextRedirect(e)
    return { error: actionFailure(e, 'resolveNonConformingTagsBulk', TAG_SAVE_FAILED) }
  }
}

export async function deleteNonConformingTagsBulk(
  ids: string[],
): Promise<{ ok: true; affected: number } | { error: string }> {
  try {
    // See createNonConformingTag for why this pairing and this section key.
    await requireAdmin()
    const gate = await requireSectionEdit('human-resources')
    if (!gate.ok) return { error: gate.error }
    // One unit of the per-user write limit (bulk: one per call), after the auth checks so a refused caller is never charged.
    const charged = await chargeUserWrite(await getAuthUser())
    if (!charged.ok) return { error: charged.error }
    if (!Array.isArray(ids) || ids.length === 0) return { error: 'No tags selected' }
    const supabase = await createClient()
    const { error, count } = await (supabase as any)
      .from('non_conforming_tags')
      .delete({ count: 'exact' })
      .in('id', ids)
    if (error) return { error: tagWriteError(error) }
    return { ok: true, affected: count ?? 0 }
  } catch (e: any) {
    rethrowNextRedirect(e)
    return { error: actionFailure(e, 'deleteNonConformingTagsBulk', TAG_SAVE_FAILED) }
  }
}

// =========================================================================
// Label CRUD
// =========================================================================

// The label's current text, for the rename/delete audit rows. `missing`: no such row.
// `error`: the read failed (logged here) — the caller still writes but skips the audit
// row, because the trail must never say `{ label: null }` for a label that existed.
type LabelRead = { status: 'found'; label: string } | { status: 'missing' } | { status: 'error' }
async function readLabel(supabase: Awaited<ReturnType<typeof createClient>>, id: string): Promise<LabelRead> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).from('non_conforming_tag_labels').select('label').eq('id', id).maybeSingle()
  if (error) {
    console.error('[nct-labels] could not read the label before writing; its audit row is skipped', { code: error.code })
    return { status: 'error' }
  }
  const label = (data as { label?: string } | null)?.label
  return label == null ? { status: 'missing' } : { status: 'found', label }
}

export async function createLabel(input: { label: string; sort_order?: number }): Promise<{ ok: true } | { error: string }> {
  try {
    // See createNonConformingTag for why this pairing and this section key.
    await requireAdmin()
    const gate = await requireSectionEdit('human-resources')
    if (!gate.ok) return { error: gate.error }
    // One unit of the per-user write limit, after the auth checks so a refused caller is never charged.
    const charged = await chargeUserWrite(await getAuthUser())
    if (!charged.ok) return { error: charged.error }
    // Normalises, rejects empty, enforces the 300-code-point cap (no DB cap here).
    const v = validateOptionLabel(input.label ?? '')
    if (!v.ok) return { error: v.error }
    const label = v.label
    const sort_order = Number.isFinite(input.sort_order) ? input.sort_order! : 0
    const supabase = await createClient()
    // Assumes the admin ALL policy: the session client can insert AND read the new id back (.select().single()); a narrower insert-only policy would make this return no row.
    const { data, error } = await (supabase as any).from('non_conforming_tag_labels').insert({ label, sort_order }).select('id').single()
    if (error) return { error: labelWriteError(error) }
    await logAuditEvent({ action: AUDIT_ACTIONS.nct_label.create, resourceType: 'nct_label', resourceId: (data as { id?: string } | null)?.id, metadata: { label } })
    return { ok: true }
  } catch (e: any) {
    rethrowNextRedirect(e)
    return { error: actionFailure(e, 'createLabel', SAVE_LABEL_FAILED) }
  }
}

export async function updateLabel(input: {
  id: string
  label?: string
  sort_order?: number
  active?: boolean
}): Promise<{ ok: true } | { error: string }> {
  try {
    // See createNonConformingTag for why this pairing and this section key.
    await requireAdmin()
    const gate = await requireSectionEdit('human-resources')
    if (!gate.ok) return { error: gate.error }
    // One unit of the per-user write limit, after the auth checks so a refused caller is never charged.
    const charged = await chargeUserWrite(await getAuthUser())
    if (!charged.ok) return { error: charged.error }
    if (!input.id) return { error: 'id required' }
    const patch: Record<string, unknown> = {}
    if (input.label !== undefined) {
      const v = validateOptionLabel(input.label)
      if (!v.ok) return { error: v.error }
      patch.label = v.label
    }
    if (input.sort_order !== undefined) patch.sort_order = input.sort_order
    if (input.active !== undefined) patch.active = input.active
    if (Object.keys(patch).length === 0) return { error: 'No changes' }
    const supabase = await createClient()
    const from = patch.label === undefined ? null : await readLabel(supabase, input.id)
    const { error } = await (supabase as any).from('non_conforming_tag_labels').update(patch).eq('id', input.id)
    if (error) return { error: labelWriteError(error) }
    if (from?.status === 'found' && from.label !== patch.label) {
      await logAuditEvent({ action: AUDIT_ACTIONS.nct_label.rename, resourceType: 'nct_label', resourceId: input.id, metadata: { from: from.label, to: patch.label } })
    }
    return { ok: true }
  } catch (e: any) {
    rethrowNextRedirect(e)
    return { error: actionFailure(e, 'updateLabel', SAVE_LABEL_FAILED) }
  }
}

export async function deleteLabel(id: string): Promise<{ ok: true } | { error: string }> {
  try {
    // See createNonConformingTag for why this pairing and this section key.
    await requireAdmin()
    const gate = await requireSectionEdit('human-resources')
    if (!gate.ok) return { error: gate.error }
    // One unit of the per-user write limit, after the auth checks so a refused caller is never charged.
    const charged = await chargeUserWrite(await getAuthUser())
    if (!charged.ok) return { error: charged.error }
    const supabase = await createClient()
    const current = await readLabel(supabase, id)
    // Already gone (another tab, a double click): nothing to delete, nothing to log.
    if (current.status === 'missing') return { error: 'That label was already removed — reload the page.' }
    const { error } = await (supabase as any).from('non_conforming_tag_labels').delete().eq('id', id)
    // Locked system label (trigger) / tags still reference it (FK) / anything else.
    if (error) return { error: labelWriteError(error) }
    if (current.status === 'found') {
      await logAuditEvent({ action: AUDIT_ACTIONS.nct_label.delete, resourceType: 'nct_label', resourceId: id, metadata: { label: current.label } })
    }
    return { ok: true }
  } catch (e: any) {
    rethrowNextRedirect(e)
    return { error: actionFailure(e, 'deleteLabel', SAVE_LABEL_FAILED) }
  }
}

// =========================================================================
// Inline label actions — the tag form's picker (NctLabelCombobox)
// =========================================================================
// Same gate on every one: requireAdmin + requireSectionEdit('human-resources') (see createNonConformingTag),
// then an ACTIVE account (the merge/undo run on the service key, which bypasses RLS's is_active_user()).
// Writes and undo also charge one unit of the per-user rate limit, after the auth gate, like
// createRehireClearanceTag. No revalidatePath: the picker updates its own options (see CLAUDE.md).

type NctGate = { ok: true; actor: string | null } | { ok: false; error: string }
const SAVE_LABEL_FAILED = 'Couldn’t save the label — try again.'
const LABEL_GONE = 'That label was already changed or removed — reload the page.'
const CHANGE_GONE = 'That change no longer exists — reload the page.'
const LABELS_LOAD_FAILED = 'Couldn’t load the labels — try again.'
const CHANGES_LOAD_FAILED = 'Couldn’t load the recent changes — try again.'
const turnedOff = (label: string) => `“${label}” exists but is turned off — turn it back on under Labels.`

async function gateNctLabels(charge: boolean): Promise<NctGate> {
  // See createNonConformingTag for why this pairing and this section key. The role + section checks stay HERE so
  // lint:authz sees a same-file gate; the shared tail (active account -> rate gate for writes -> actor) is gate-core.
  await requireAdmin()
  const gate = await requireSectionEdit('human-resources')
  if (!gate.ok) return { ok: false, error: gate.error }
  return activeAccountGateTail(charge)
}

/** The catch of every inline action: a redirect is rethrown, a gate denial passes through, anything else is generic copy (raw error logged). */
function inlineFailure(e: unknown, what: string): { ok: false; error: string } {
  return { ok: false, error: failureMessage(e, what, SAVE_LABEL_FAILED, '[nct-labels] inline action failed') }
}

type LabelRow = { id: string; label: string; active: boolean; system_key: string | null; sort_order: number }
type Candidates = { ok: true; rows: LabelRow[] } | { ok: false; error: string }

// EVERY label (active or not): matching must see the inactive ones too, or an "add" would bounce off the unique index.
async function readCandidates(supabase: Awaited<ReturnType<typeof createClient>>): Promise<Candidates> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).from('non_conforming_tag_labels').select('id, label, active, system_key, sort_order')
  if (error) {
    console.error('[nct-labels] could not read the labels', { code: error.code })
    return { ok: false, error: SAVE_LABEL_FAILED }
  }
  return { ok: true, rows: (data ?? []) as LabelRow[] }
}

/** The option a result carries. `locked` only when keyed, so the picker never offers Rename/Delete on a system label. */
function optionOf(r: LabelRow, count?: number): ManagedOption {
  return { id: r.id, label: r.label, ...(count === undefined ? {} : { count }), ...(r.system_key != null ? { locked: true } : {}), sortOrder: Number(r.sort_order) }
}

/** The merge RPC's errors, mapped to copy a person can act on. `null`: merge_same_row — the caller treats it as a no-op. `merge_target_inactive`: the target was turned off after the action's read. */
function mergeRpcError(error: { code?: string; message?: string }, targetLabel: string): string | null {
  const message = error.message ?? ''
  if (message.includes('merge_target_inactive')) return turnedOff(targetLabel)
  if (error.code === LOCK_TIMEOUT_SQLSTATE) return LOCK_TIMEOUT_MESSAGE
  if (message.includes('nct_label_locked')) return NCT_LABEL_LOCKED_MESSAGE
  if (error.code === '23505') return MERGE_BOTH_LABELS   // the one-open-Pending-Resignation-tag index: a guard has both labels
  if (message.includes('option_not_found') || error.code === 'P0002') return LABEL_GONE
  if (message.includes('merge_same_row') || error.code === '22023') return null
  return labelWriteError(error)   // unmapped: logs the raw error, returns the generic copy
}

async function countTags(supabase: Awaited<ReturnType<typeof createClient>>, labelId: string): Promise<number | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count, error } = await (supabase as any).from('non_conforming_tags').select('id', { count: 'exact', head: true }).eq('label_id', labelId)
  if (error) {
    console.error('[nct-labels] could not count the tags using a label', { code: error.code })
    return null
  }
  return Number(count ?? 0)
}

export async function createLabelInline(label: string): Promise<ManagedResult<CreateOutcome>> {
  try {
    const gate = await gateNctLabels(true)
    if (!gate.ok) return gate
    const v = validateOptionLabel(label ?? '')
    if (!v.ok) return v
    const supabase = await createClient()

    const resolved = (rows: LabelRow[]): ManagedResult<CreateOutcome> | null => {
      const match = rows.find((r) => sameOptionLabel(r.label, v.label))
      if (!match) return null
      if (!match.active) return { ok: false, error: turnedOff(match.label) }
      return { ok: true, option: optionOf(match, 0), created: false, viaAlias: false }
    }

    const first = await readCandidates(supabase)
    if (!first.ok) return first
    const hit = resolved(first.rows)
    if (hit) return hit

    // Assumes the admin ALL policy: the session client can insert AND read the new id back (.select().single()); a narrower insert-only policy would make this return no row.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).from('non_conforming_tag_labels').insert({ label: v.label, sort_order: 0 }).select('id').single()
    if (error) {
      if (error.code === '23505') {
        // Lost a race with another tab: the winner is the answer.
        const again = await readCandidates(supabase)
        if (again.ok) {
          const won = resolved(again.rows)
          if (won) return won
        }
      }
      return { ok: false, error: labelWriteError(error) }
    }
    const id = (data as { id?: string } | null)?.id as string
    await logAuditEvent({ action: AUDIT_ACTIONS.nct_label.create, resourceType: 'nct_label', resourceId: id, metadata: { label: v.label } })
    return { ok: true, option: { id, label: v.label, count: 0, sortOrder: 0 }, created: true, viaAlias: false }
  } catch (e) {
    return inlineFailure(e, 'createLabelInline')
  }
}

export async function renameLabelInline(id: string, label: string): Promise<ManagedResult<RenameOutcome>> {
  try {
    const gate = await gateNctLabels(true)
    if (!gate.ok) return gate
    const v = validateOptionLabel(label ?? '')
    if (!v.ok) return v
    const supabase = await createClient()
    const all = await readCandidates(supabase)
    if (!all.ok) return all

    const source = all.rows.find((r) => r.id === id)
    if (!source) return { ok: false, error: LABEL_GONE }
    // The lock is checked here first; the nct_label_guard trigger backs it up.
    if (source.system_key != null) return { ok: false, error: NCT_LABEL_LOCKED_MESSAGE }
    if (source.label === v.label) {
      return { ok: true, option: optionOf(source), merged: false, from: source.label, affected: 0, changeId: null }
    }

    const target = all.rows.find((r) => r.id !== id && sameOptionLabel(r.label, v.label))
    if (target) {
      // Renaming onto a turned-off label would quietly move tags onto a label the picker hides.
      if (!target.active) return { ok: false, error: turnedOff(target.label) }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, error } = await (createAdminClient() as any).rpc('nct_label_merge', { p_source: id, p_target: target.id, p_actor: gate.actor })
      if (error) {
        const message = mergeRpcError(error, target.label)
        if (message === null) return { ok: true, option: optionOf(source), merged: false, from: source.label, affected: 0, changeId: null }
        return { ok: false, error: message }
      }
      const d = data as { moved: number | string; change_id: number | string | null }
      const moved = Number(d.moved)
      await logAuditEvent({
        action: AUDIT_ACTIONS.nct_label.merge, resourceType: 'nct_label', resourceId: target.id,
        metadata: { from: source.label, to: target.label, source_id: id, target_id: target.id, moved },
      })
      return { ok: true, option: optionOf(target), merged: true, from: source.label, affected: moved, changeId: d.change_id == null ? null : Number(d.change_id) }
    }

    // A plain rename keeps the id, so no tag moves: nothing to journal (changeId null), and the update touches the label only.
    // .select('id'): an update that matched no row (removed in between) is not a success.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: updated, error } = await (supabase as any).from('non_conforming_tag_labels').update({ label: v.label }).eq('id', id).select('id')
    if (error) return { ok: false, error: labelWriteError(error) }
    if (!updated?.length) return { ok: false, error: LABEL_GONE }
    const used = await countTags(supabase, id)
    await logAuditEvent({ action: AUDIT_ACTIONS.nct_label.rename, resourceType: 'nct_label', resourceId: id, metadata: { from: source.label, to: v.label } })
    return { ok: true, option: { ...optionOf(source), label: v.label }, merged: false, from: source.label, affected: used ?? 0, changeId: null }
  } catch (e) {
    return inlineFailure(e, 'renameLabelInline')
  }
}

export async function deleteLabelInline(id: string): Promise<ManagedResult<DeleteOutcome>> {
  try {
    const gate = await gateNctLabels(true)
    if (!gate.ok) return gate
    const supabase = await createClient()
    const current = await readLabel(supabase, id)
    if (current.status === 'missing') return { ok: false, error: LABEL_GONE }
    // Attempt the delete: the FK decides whether tags still use it. No count-then-delete, so a tag created in
    // between can never be orphaned.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any).from('non_conforming_tag_labels').delete().eq('id', id)
    if (error) {
      if (error.code === '23503') {
        const usage = await countTags(supabase, id)
        if (usage !== null && usage > 0) return { ok: true, deleted: false, usage }
      }
      return { ok: false, error: labelWriteError(error) }   // locked (trigger), or anything else
    }
    if (current.status === 'found') {
      await logAuditEvent({ action: AUDIT_ACTIONS.nct_label.delete, resourceType: 'nct_label', resourceId: id, metadata: { label: current.label } })
    }
    // Not journalled: a delete only succeeds when no tag uses the label, so there is nothing to put back.
    return { ok: true, deleted: true, changeId: null }
  } catch (e) {
    return inlineFailure(e, 'deleteLabelInline')
  }
}

/**
 * Undo one journalled tag-label change (a merge; the toast's Undo and the Labels page's Recent changes). The list is read
 * from the JOURNAL ROW, never taken from the client: an id that belongs to another list (a store type, a city) is
 * refused as "no longer exists" before the RPC, so it cannot be undone through this action's gate.
 */
export async function undoNctLabelChange(changeId: number): Promise<ManagedResult<UndoOutcome>> {
  try {
    const gate = await gateNctLabels(true)
    if (!gate.ok) return gate
    const head = await readChangeHead(changeId)
    if (head.status === 'error') return { ok: false, error: UNDO_CHECK_FAILED }
    if (head.status !== 'found' || head.listKey !== 'nct_label') return { ok: false, error: CHANGE_GONE }
    const r = await runUndo(changeId, gate.actor)
    if (r.ok) {
      await logAuditEvent({
        action: AUDIT_ACTIONS.nct_label.undo, resourceType: 'option_list_change', resourceId: String(changeId),
        metadata: { list: 'nct_label', undone: r.action, from: r.fromLabel, to: r.toLabel, restored: r.restored, skipped: r.skipped },
      })
    }
    return r
  } catch (e) {
    return inlineFailure(e, 'undoNctLabelChange')
  }
}

/** The Recent changes dialog (the picker's and the Labels page's). Names who changed what, so editors only. */
export async function fetchNctLabelChanges(): Promise<ManagedResult<{ changes: ChangeRow[] }>> {
  try {
    const gate = await gateNctLabels(false)
    if (!gate.ok) return gate
    try {
      return { ok: true, changes: await readRecentChanges('nct_label') }
    } catch (e) {
      console.error('[nct-labels] fetchNctLabelChanges failed', { code: errorCode(e) })
      return { ok: false, error: CHANGES_LOAD_FAILED }
    }
  } catch (e) {
    return inlineFailure(e, 'fetchNctLabelChanges')
  }
}

/** Re-reads the picker's options after an undo re-created or relabelled entries. */
export async function fetchNctLabelOptions(): Promise<ManagedResult<{ options: ManagedOption[] }>> {
  try {
    const gate = await gateNctLabels(false)
    if (!gate.ok) return gate
    const { options, degraded } = await loadNctLabelOptions()
    return degraded ? { ok: false, error: LABELS_LOAD_FAILED } : { ok: true, options }
  } catch (e) {
    return inlineFailure(e, 'fetchNctLabelOptions')
  }
}

/** One-click blocking clearance tag from the rehire-flag surfaces (PR12).
 *  Deliberately NOT createNonConformingTag — that action redirects to the
 *  profile, which would kill the AO modal flow. Idempotent: an existing
 *  UNRESOLVED rehire-label tag short-circuits to alreadyExisted. */
export async function createRehireClearanceTag(
  employeeId: string,
  opts: { remarks: string },
): Promise<{ ok: true; tagId: string; alreadyExisted: boolean } | { error: string }> {
  try {
    // requireAdmin first — requireSectionEdit alone deliberately lets
    // NON-admin roles through (its classification gate only narrows admins).
    await requireAdmin()
    const gateRes = await requireSectionEdit('human-resources')
    if (!gateRes.ok) return { error: gateRes.error }
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { error: 'Not authenticated' }
    const limit = await rateGate('default_server_action', `user:${user.id}`, { userId: user.id })
    if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

    if (!employeeId) return { error: 'Missing employee.' }
    const labelId = await resolveRehireLabelId(supabase)
    if (!labelId) {
      return { error: `Seed label missing — recreate '${REHIRE_CLEARANCE_LABEL}' under Non-Conforming Tags → Labels.` }
    }

    // Idempotence: unresolved BLOCKING rehire tag already present → adopt
    // it. A non-blocking unresolved rehire-label tag (e.g. created via the
    // generic NC form) must NOT short-circuit here — adopting it would flip
    // the panel to "Blocking clearance tag on file" while has_blocking_tag
    // stays false, a misleading all-clear-that-isn't. Fall through to the
    // insert below so a real blocking tag gets created.
    const { data: existing } = await (supabase as any)
      .from('non_conforming_tags')
      .select('id')
      .eq('employee_id', employeeId)
      .eq('label_id', labelId)
      .is('resolved_at', null)
      .eq('blocks_assignment_orders', true)
      .limit(1)
      .maybeSingle()
    if (existing?.id) return { ok: true, tagId: existing.id, alreadyExisted: true }

    const { data: inserted, error } = await (supabase as any)
      .from('non_conforming_tags')
      .insert({
        employee_id: employeeId,
        label_id: labelId,
        target_date: null,
        action_taken: null,
        person_responsible: null,
        remarks: opts.remarks || null,
        blocks_assignment_orders: true,
        tagged_by: user.id,
      })
      .select('id')
      .single()
    if (error) return { error: tagWriteError(error) }

    void logAuditEvent({
      action: 'nc_tag.create',
      actor: { id: user.id },
      resourceType: 'non_conforming_tag',
      resourceId: inserted.id,
      metadata: { source: 'rehire_flag', employee_id: employeeId },
    })

    revalidatePath(LIST_PATH)
    revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
    return { ok: true, tagId: inserted.id, alreadyExisted: false }
  } catch (e: any) {
    rethrowNextRedirect(e)
    return { error: actionFailure(e, 'createRehireClearanceTag', TAG_SAVE_FAILED) }
  }
}
