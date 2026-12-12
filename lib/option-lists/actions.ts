'use server'

import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { isActiveAccount } from './active'
import { activeAccountGateTail } from './gate-core'
import { OPTION_LISTS, OPTION_LABEL_MAX, isOptionListKey, validateOptionLabel, type OptionListKey } from './registry'
import { computeOptionListPerms, optionListSections } from './perms-core'
import { loadOptionListWithUsage } from './load'
import { readChangeHead, runUndo, readRecentChanges, LOCK_TIMEOUT_SQLSTATE, LOCK_TIMEOUT_MESSAGE, UNDO_CHECK_FAILED } from './undo-core'
import type { ManagedResult, CreateOutcome, RenameOutcome, DeleteOutcome, ManagedOption, OptionListPerms, UndoOutcome, ChangeRow } from './types'

type Gate = { ok: true; listKey: OptionListKey; perms: OptionListPerms; actor: string | null } | { ok: false; error: string }

// Local gate (lint:authz resolves same-file helpers). Every export below runs on
// the SERVICE key, which bypasses RLS's is_active_user(), so the account must be
// active NOW (see active.ts; the check, the rate gate and the actor id are the
// shared tail in gate-core.ts, run after the section checks). ADD: edit on ANY of the list's add-sections.
// MANAGE (rename/merge/delete): edit on ALL of its manage-sections, because a
// city rename rewrites detachments, employees and reports.
// `charge`: a WRITE action also spends one unit of the per-user rate limit, after
// the auth gate (so a caller who is refused is never charged), exactly as
// createRehireClearanceTag does.
// `deniedError`: replaces the message for a PERMISSION denial only (the undo path
// uses one generic string so a refusal does not reveal what the id refers to).
async function gateOptionList(listKey: unknown, mode: 'add' | 'manage' | 'read', charge = false, deniedError?: string): Promise<Gate> {
  if (!isOptionListKey(listKey)) return { ok: false, error: 'Unknown list.' }
  const cfg = OPTION_LISTS[listKey]
  const results = await Promise.all(optionListSections(listKey).map(async (s) => ({ s, r: await requireAdminSectionEdit(s, `change ${cfg.nounPlural}`) })))
  const perms = computeOptionListPerms(listKey, (s) => results.find((x) => x.s === s)?.r.ok === true)
  const pass = mode === 'manage' ? perms.canManage : perms.canAdd
  if (!pass) {
    const denied = results.find((x) => !x.r.ok)?.r
    return { ok: false, error: deniedError ?? (denied && !denied.ok ? denied.error : 'Not allowed.') }
  }
  // Active account -> rate gate (writes) -> actor: the tail shared with the tag-label and store-type gates.
  const tail = await activeAccountGateTail(charge)
  if (!tail.ok) return tail
  return { ok: true, listKey, perms, actor: tail.actor }
}

const SAVE_FAILED = 'Couldn’t save the list change — try again.'

function friendly(error: { message: string; hint?: string | null; code?: string | null }): string {
  const message = error.message ?? ''
  if (error.code === LOCK_TIMEOUT_SQLSTATE) return LOCK_TIMEOUT_MESSAGE
  if (message.includes('option_label_reserved')) {
    return `That name is an old spelling of “${error.hint ?? 'another entry'}”, so saved forms still use it. Merge into “${error.hint ?? 'that entry'}” instead, or choose another name.`
  }
  if (message.includes('option_label_empty')) return 'Enter a name.'
  if (message.includes('option_label_too_long')) return `Keep it to ${OPTION_LABEL_MAX} characters or fewer.`
  if (message.includes('option_not_found')) return 'That entry was already changed or removed — reload the page.'
  if (message.includes('option_list_unknown')) return 'Unknown list.'
  // Unmapped: never show the database's own text. Log it, say something a person can act on.
  console.error('[option-lists] list write failed', error)
  return SAVE_FAILED
}

export async function addOptionListValue(listKey: OptionListKey, label: string): Promise<ManagedResult<CreateOutcome>> {
  const gate = await gateOptionList(listKey, 'add', true)
  if (!gate.ok) return gate
  const v = validateOptionLabel(label)
  if (!v.ok) return v
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any).rpc('option_list_ensure', { p_list_key: gate.listKey, p_label: v.label, p_actor: gate.actor })
  if (error) return { ok: false, error: friendly(error) }
  const row = ((data ?? []) as { id: string; label: string; created: boolean; via_alias: boolean }[])[0]
  if (!row) return { ok: false, error: 'Couldn’t save the list change.' }
  if (row.created) {
    await logAuditEvent({ action: AUDIT_ACTIONS.option_list.create, resourceType: 'option_list_value', resourceId: row.id, metadata: { list: gate.listKey, label: row.label } })
  }
  return { ok: true, option: { id: row.id, label: row.label, count: 0 }, created: row.created, viaAlias: row.via_alias }
}

export async function renameOptionListValue(listKey: OptionListKey, id: string, newLabel: string): Promise<ManagedResult<RenameOutcome>> {
  const gate = await gateOptionList(listKey, 'manage', true)
  if (!gate.ok) return gate
  const v = validateOptionLabel(newLabel)
  if (!v.ok) return v
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any).rpc('option_list_rename', { p_list_key: gate.listKey, p_id: id, p_new_label: v.label, p_actor: gate.actor })
  if (error) return { ok: false, error: friendly(error) }
  const d = data as { merged: boolean; id: string; label: string; from: string; counts: Record<string, number>; affected: number; change_id: number | null }
  // A no-op rename (same label, nothing journalled) is not an event: no audit row.
  if (d.change_id != null) {
    await logAuditEvent({
      action: d.merged ? AUDIT_ACTIONS.option_list.merge : AUDIT_ACTIONS.option_list.rename,
      resourceType: 'option_list_value', resourceId: d.id,
      metadata: { list: gate.listKey, from: d.from, to: d.label, source_id: id, counts: d.counts, affected: Number(d.affected) },
    })
  }
  return { ok: true, option: { id: d.id, label: d.label }, merged: d.merged, from: d.from, affected: Number(d.affected),
    changeId: d.change_id == null ? null : Number(d.change_id) }
}

export async function deleteOptionListValue(listKey: OptionListKey, id: string): Promise<ManagedResult<DeleteOutcome>> {
  const gate = await gateOptionList(listKey, 'manage', true)
  if (!gate.ok) return gate
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any).rpc('option_list_delete', { p_list_key: gate.listKey, p_id: id, p_actor: gate.actor })
  if (error) return { ok: false, error: friendly(error) }
  const d = data as { deleted: boolean; usage: number; label: string; change_id: number | null }
  if (!d.deleted) return { ok: true, deleted: false, usage: Number(d.usage) }
  await logAuditEvent({ action: AUDIT_ACTIONS.option_list.delete, resourceType: 'option_list_value', resourceId: id, metadata: { list: gate.listKey, label: d.label } })
  return { ok: true, deleted: true, changeId: d.change_id == null ? null : Number(d.change_id) }
}

/** Lazy load for forms mounted on demand (offense, uniform item). Editors only. */
export async function fetchOptionList(listKey: OptionListKey): Promise<ManagedResult<{ options: ManagedOption[]; perms: OptionListPerms }>> {
  const gate = await gateOptionList(listKey, 'read')
  if (!gate.ok) return gate
  try {
    return { ok: true, options: await loadOptionListWithUsage(gate.listKey), perms: gate.perms }
  } catch (e) {
    console.error('[option-lists] fetchOptionList failed', { listKey: gate.listKey, error: e })
    return { ok: false, error: 'Couldn’t load the list — try again.' }
  }
}

/**
 * Undo one journalled change (the toast's Undo and the Recent changes dialog).
 * The list is read from the JOURNAL ROW, never taken from the client, and the
 * caller must be able to MANAGE that list. Tag-label and store-type changes are
 * gated by their own pages (Tasks 9, 10), so they are refused here.
 */
const UNDO_REFUSED = 'That change can’t be undone from here — reload the page.'

export async function undoOptionListChange(changeId: number): Promise<ManagedResult<UndoOutcome>> {
  if (!(await isActiveAccount())) return { ok: false, error: 'Your account is not active.' }
  // ONE generic refusal for "no such change", "not an option-list change" and
  // "you may not manage that list": the journal read happens before any admin gate,
  // so distinct answers would let any active account probe which ids exist and what
  // kind they are.
  const refused: { ok: false; error: string } = { ok: false, error: UNDO_REFUSED }
  const head = await readChangeHead(changeId)
  // A failed read is retryable and says nothing about the id, so it can be told apart safely.
  if (head.status === 'error') return { ok: false, error: UNDO_CHECK_FAILED }
  if (head.status !== 'found' || !isOptionListKey(head.listKey)) return refused
  const gate = await gateOptionList(head.listKey, 'manage', true, UNDO_REFUSED)
  if (!gate.ok) return gate
  const r = await runUndo(changeId, gate.actor)
  if (r.ok) {
    await logAuditEvent({ action: AUDIT_ACTIONS.option_list.undo, resourceType: 'option_list_change', resourceId: String(changeId),
      metadata: { list: gate.listKey, undone: r.action, from: r.fromLabel, to: r.toLabel, restored: r.restored, skipped: r.skipped } })
  }
  return r
}

/** The Recent changes dialog. Managers only: it names who changed what. */
export async function fetchOptionListChanges(listKey: OptionListKey): Promise<ManagedResult<{ changes: ChangeRow[] }>> {
  const gate = await gateOptionList(listKey, 'manage')
  if (!gate.ok) return gate
  try {
    return { ok: true, changes: await readRecentChanges(gate.listKey) }
  } catch (e) {
    console.error('[option-lists] fetchOptionListChanges failed', { listKey: gate.listKey, error: e })
    return { ok: false, error: 'Couldn’t load the recent changes — try again.' }
  }
}
