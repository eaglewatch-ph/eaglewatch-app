'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin, getAuthUser } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { sameOptionLabel, validateOptionLabel } from '@/lib/option-lists/registry'
import { activeAccountGateTail, chargeUserWrite } from '@/lib/option-lists/gate-core'
import { failureMessage } from '@/lib/option-lists/failure'
import { readChangeHead, runUndo, readRecentChanges, LOCK_TIMEOUT_SQLSTATE, LOCK_TIMEOUT_MESSAGE, UNDO_CHECK_FAILED } from '@/lib/option-lists/undo-core'
import type { ManagedResult, CreateOutcome, RenameOutcome, DeleteOutcome, UndoOutcome, ChangeRow, ManagedOption } from '@/lib/option-lists/types'
import { storeTypeWriteError, STORE_TYPE_SAVE_FAILED } from './store-type-errors'
import { loadStoreTypeOptions } from './load-store-type-options'

const PATH = '/dashboard/admin/master-lists/store-types'

type Result = Promise<{ ok: true } | { error: string }>

// Data errors (duplicate name, still in use) are RETURNED, not thrown: Next.js
// replaces a thrown server-action message with a generic one in production
// builds, so the reason would never reach the person. Gate denials still throw.

// The type's current name, for the rename/delete audit rows. `missing`: no such row.
// `error`: the read failed (logged here) — the caller still writes but skips the audit
// row, because the trail must never say `{ name: null }` for a type that existed.
type NameRead = { status: 'found'; name: string } | { status: 'missing' } | { status: 'error' }
async function readName(supabase: Awaited<ReturnType<typeof createClient>>, id: string): Promise<NameRead> {
  const { data, error } = await supabase.from('store_types').select('name').eq('id', id).maybeSingle()
  if (error) {
    console.error('[store-types] could not read the name before writing; its audit row is skipped', error)
    return { status: 'error' }
  }
  const name = (data as { name?: string } | null)?.name
  return name == null ? { status: 'missing' } : { status: 'found', name }
}

export async function addStoreType(formData: FormData): Result {
  await requireAdmin()
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) throw new Error(gate.error)
  // One unit of the per-user write limit, after the auth checks so a refused caller is never charged.
  const charged = await chargeUserWrite(await getAuthUser())
  if (!charged.ok) return { error: charged.error }
  // Normalises, rejects empty, enforces the 300-code-point cap (no DB cap here).
  const v = validateOptionLabel((formData.get('name') as string) ?? '')
  if (!v.ok) return { error: v.error }
  const name = v.label
  const client_id = (formData.get('client_id') as string) || null
  const supabase = await createClient()
  // Assumes the admin ALL policy: the session client can insert AND read the new id back (.select().single()); a narrower insert-only policy would make this return no row.
  const { data, error } = await supabase.from('store_types').insert({ name, client_id }).select('id').single()
  if (error) return { error: storeTypeWriteError(error, 'add') }
  await logAuditEvent({ action: AUDIT_ACTIONS.store_type.create, resourceType: 'store_type', resourceId: (data as { id?: string } | null)?.id, metadata: { name } })
  revalidatePath(PATH)
  return { ok: true }
}

export async function updateStoreType(id: string, formData: FormData): Result {
  await requireAdmin()
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) throw new Error(gate.error)
  // One unit of the per-user write limit, after the auth checks so a refused caller is never charged.
  const charged = await chargeUserWrite(await getAuthUser())
  if (!charged.ok) return { error: charged.error }
  // Normalises, rejects empty, enforces the 300-code-point cap (no DB cap here).
  const v = validateOptionLabel((formData.get('name') as string) ?? '')
  if (!v.ok) return { error: v.error }
  const name = v.label
  const client_id = (formData.get('client_id') as string) || null
  const supabase = await createClient()
  const from = await readName(supabase, id)
  // .select('id'): an update that matched no row (removed in between) is not a success.
  const { data: updated, error } = await supabase.from('store_types').update({ name, client_id }).eq('id', id).select('id')
  if (error) return { error: storeTypeWriteError(error, 'update') }
  if (!updated?.length) return { error: TYPE_GONE }
  if (from.status === 'found' && from.name !== name) {
    await logAuditEvent({ action: AUDIT_ACTIONS.store_type.rename, resourceType: 'store_type', resourceId: id, metadata: { from: from.name, to: name } })
  }
  revalidatePath(PATH)
  return { ok: true }
}

export async function deleteStoreType(id: string): Result {
  await requireAdmin()
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) throw new Error(gate.error)
  // One unit of the per-user write limit, after the auth checks so a refused caller is never charged.
  const charged = await chargeUserWrite(await getAuthUser())
  if (!charged.ok) return { error: charged.error }
  const supabase = await createClient()
  const current = await readName(supabase, id)
  // Already gone (another tab, a double click): nothing to delete, nothing to log.
  if (current.status === 'missing') return { error: 'That store type was already removed — reload the page.' }
  const name = current.status === 'found' ? current.name : undefined
  const { error } = await supabase.from('store_types').delete().eq('id', id)
  if (error) {
    if (error.code === '23503') {
      // stores.store_type_id is ON DELETE RESTRICT: say how many stores still use it.
      const { count } = await supabase.from('stores').select('id', { count: 'exact', head: true }).eq('store_type_id', id)
      return { error: storeTypeWriteError(error, 'delete', { name, usage: count ?? undefined }) }
    }
    return { error: storeTypeWriteError(error, 'delete') }
  }
  if (name !== undefined) {
    await logAuditEvent({ action: AUDIT_ACTIONS.store_type.delete, resourceType: 'store_type', resourceId: id, metadata: { name } })
  }
  revalidatePath(PATH)
  return { ok: true }
}

// =========================================================================
// Inline store-type actions — the store form's picker (StoreTypeCombobox)
// =========================================================================
// Same gate on every one: requireAdmin + requireSectionEdit('master-lists'), then an ACTIVE account (the merge/undo
// run on the service key, which bypasses RLS's is_active_user()). Writes and undo also charge one unit of the
// per-user rate limit, after the auth gate. No revalidatePath: the picker updates its own options (see CLAUDE.md).

type TypeGate = { ok: true; actor: string | null } | { ok: false; error: string }
const TYPE_GONE = 'That store type was already changed or removed — reload the page.'
const CHANGE_GONE = 'That change no longer exists — reload the page.'
const TYPES_LOAD_FAILED = 'Couldn’t load the store types — try again.'
const CHANGES_LOAD_FAILED = 'Couldn’t load the recent changes — try again.'

async function gateStoreTypes(charge: boolean): Promise<TypeGate> {
  // Role + section checks stay in THIS file so lint:authz sees a same-file gate; the shared tail (active account ->
  // rate gate for writes -> actor) is lib/option-lists/gate-core.
  await requireAdmin()
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) return { ok: false, error: gate.error }
  return activeAccountGateTail(charge)
}

/** The catch of every inline action: a redirect is rethrown, a gate denial passes through, anything else is generic copy (raw error logged). */
function inlineFailure(e: unknown, what: string): { ok: false; error: string } {
  return { ok: false, error: failureMessage(e, what, STORE_TYPE_SAVE_FAILED, '[store-types] inline action failed') }
}

type TypeRow = { id: string; name: string }
type Candidates = { ok: true; rows: TypeRow[] } | { ok: false; error: string }

// EVERY store type: matching must see them all, or an "add" would bounce off the case-insensitive unique index.
async function readCandidates(supabase: Awaited<ReturnType<typeof createClient>>): Promise<Candidates> {
  const { data, error } = await supabase.from('store_types').select('id, name')
  if (error) {
    console.error('[store-types] could not read the store types', error)
    return { ok: false, error: STORE_TYPE_SAVE_FAILED }
  }
  return { ok: true, rows: (data ?? []) as TypeRow[] }
}

/** The merge RPC's errors, mapped to copy a person can act on. `null`: merge_same_row — the caller treats it as a no-op. */
function mergeRpcError(error: { code?: string; message?: string }): string | null {
  const message = error.message ?? ''
  if (error.code === LOCK_TIMEOUT_SQLSTATE) return LOCK_TIMEOUT_MESSAGE
  if (message.includes('option_not_found') || error.code === 'P0002') return TYPE_GONE
  if (message.includes('merge_same_row') || error.code === '22023') return null
  return storeTypeWriteError(error, 'update')   // unmapped: logs the raw error, returns the generic copy
}

async function countStores(supabase: Awaited<ReturnType<typeof createClient>>, typeId: string): Promise<number | null> {
  const { count, error } = await supabase.from('stores').select('id', { count: 'exact', head: true }).eq('store_type_id', typeId)
  if (error) {
    console.error('[store-types] could not count the stores using a type', error)
    return null
  }
  return Number(count ?? 0)
}

/**
 * The stores a merge moved, from its journal row. The store form follows the merge only for a store named here: another
 * person may have moved its store elsewhere first. A failed read names none, so the form keeps the old type and its save
 * is refused rather than written over someone's change.
 */
async function readMergedStoreIds(changeId: number): Promise<string[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any).from('option_list_changes').select('affected_rows').eq('id', changeId).maybeSingle()
  if (error) {
    console.error('[store-types] could not read which stores the merge moved', { changeId, code: error.code, error })
    return []
  }
  return ((data?.affected_rows?.stores ?? []) as { id: string }[]).map((r) => r.id)
}

export async function createStoreTypeInline(name: string): Promise<ManagedResult<CreateOutcome>> {
  try {
    const gate = await gateStoreTypes(true)
    if (!gate.ok) return gate
    const v = validateOptionLabel(name ?? '')
    if (!v.ok) return v
    const supabase = await createClient()

    const resolved = (rows: TypeRow[]): ManagedResult<CreateOutcome> | null => {
      const match = rows.find((r) => sameOptionLabel(r.name, v.label))
      return match ? { ok: true, option: { id: match.id, label: match.name, count: 0 }, created: false, viaAlias: false } : null
    }

    const first = await readCandidates(supabase)
    if (!first.ok) return first
    const hit = resolved(first.rows)
    if (hit) return hit

    // Admin ALL policies let the session client insert and read back the new id; nothing here depends on a narrower policy.
    const { data, error } = await supabase.from('store_types').insert({ name: v.label, client_id: null }).select('id').single()
    if (error) {
      if (error.code === '23505') {
        // Lost a race with another tab: the winner is the answer.
        const again = await readCandidates(supabase)
        if (again.ok) {
          const won = resolved(again.rows)
          if (won) return won
        }
      }
      return { ok: false, error: storeTypeWriteError(error, 'add') }
    }
    const id = (data as { id?: string } | null)?.id as string
    await logAuditEvent({ action: AUDIT_ACTIONS.store_type.create, resourceType: 'store_type', resourceId: id, metadata: { name: v.label } })
    return { ok: true, option: { id, label: v.label, count: 0 }, created: true, viaAlias: false }
  } catch (e) {
    return inlineFailure(e, 'createStoreTypeInline')
  }
}

/** `movedStoreIds`: on a merge, the stores it moved. */
export async function renameStoreTypeInline(id: string, name: string): Promise<ManagedResult<RenameOutcome & { movedStoreIds?: string[] }>> {
  try {
    const gate = await gateStoreTypes(true)
    if (!gate.ok) return gate
    const v = validateOptionLabel(name ?? '')
    if (!v.ok) return v
    const supabase = await createClient()
    const all = await readCandidates(supabase)
    if (!all.ok) return all

    const source = all.rows.find((r) => r.id === id)
    if (!source) return { ok: false, error: TYPE_GONE }
    const same = (): ManagedResult<RenameOutcome> => ({ ok: true, option: { id: source.id, label: source.name }, merged: false, from: source.name, affected: 0, changeId: null })
    if (source.name === v.label) return same()

    // store_types has no `active` column, so any case/space-insensitive match is a merge target.
    const target = all.rows.find((r) => r.id !== id && sameOptionLabel(r.name, v.label))
    if (target) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, error } = await (createAdminClient() as any).rpc('store_type_merge', { p_source: id, p_target: target.id, p_actor: gate.actor })
      if (error) {
        const message = mergeRpcError(error)
        return message === null ? same() : { ok: false, error: message }
      }
      const d = data as { moved: number | string; change_id: number | string | null }
      const moved = Number(d.moved)
      await logAuditEvent({
        action: AUDIT_ACTIONS.store_type.merge, resourceType: 'store_type', resourceId: target.id,
        metadata: { from: source.name, to: target.name, source_id: id, target_id: target.id, moved },
      })
      const changeId = d.change_id == null ? null : Number(d.change_id)
      const movedStoreIds = changeId === null ? [] : await readMergedStoreIds(changeId)
      return { ok: true, option: { id: target.id, label: target.name }, merged: true, from: source.name, affected: moved, changeId, movedStoreIds }
    }

    // A plain rename keeps the id, so no store moves: nothing to journal (changeId null). The payload is the name ALONE:
    // updateStoreType writes client_id from its form, and a rename here must never touch it.
    // .select('id'): an update that matched no row (removed in between) is not a success.
    const { data: updated, error } = await supabase.from('store_types').update({ name: v.label }).eq('id', id).select('id')
    if (error) return { ok: false, error: storeTypeWriteError(error, 'update') }
    if (!updated?.length) return { ok: false, error: TYPE_GONE }
    const used = await countStores(supabase, id)
    await logAuditEvent({ action: AUDIT_ACTIONS.store_type.rename, resourceType: 'store_type', resourceId: id, metadata: { from: source.name, to: v.label } })
    return { ok: true, option: { id, label: v.label }, merged: false, from: source.name, affected: used ?? 0, changeId: null }
  } catch (e) {
    return inlineFailure(e, 'renameStoreTypeInline')
  }
}

export async function deleteStoreTypeInline(id: string): Promise<ManagedResult<DeleteOutcome>> {
  try {
    const gate = await gateStoreTypes(true)
    if (!gate.ok) return gate
    const supabase = await createClient()
    const current = await readName(supabase, id)
    if (current.status === 'missing') return { ok: false, error: TYPE_GONE }
    const name = current.status === 'found' ? current.name : undefined
    // Attempt the delete: the FK (stores.store_type_id ON DELETE RESTRICT) decides whether stores still use it. No
    // count-then-delete, so a store created in between can never be orphaned.
    const { error } = await supabase.from('store_types').delete().eq('id', id)
    if (error) {
      if (error.code === '23503') {
        const usage = await countStores(supabase, id)
        if (usage !== null && usage > 0) return { ok: true, deleted: false, usage }
        return { ok: false, error: storeTypeWriteError(error, 'delete', { name }) }
      }
      return { ok: false, error: storeTypeWriteError(error, 'delete') }
    }
    if (name !== undefined) {
      await logAuditEvent({ action: AUDIT_ACTIONS.store_type.delete, resourceType: 'store_type', resourceId: id, metadata: { name } })
    }
    // Not journalled: a delete only succeeds when no store uses the type, so there is nothing to put back.
    return { ok: true, deleted: true, changeId: null }
  } catch (e) {
    return inlineFailure(e, 'deleteStoreTypeInline')
  }
}

/**
 * Undo one journalled store-type change (a merge; the toast's Undo and the Store Types page's Recent changes). The list
 * is read from the JOURNAL ROW, never taken from the client: an id that belongs to another list (a tag label, a city) is
 * refused as "no longer exists" before the RPC, so it cannot be undone through this action's gate.
 */
export async function undoStoreTypeChange(changeId: number): Promise<ManagedResult<UndoOutcome>> {
  try {
    const gate = await gateStoreTypes(true)
    if (!gate.ok) return gate
    const head = await readChangeHead(changeId)
    if (head.status === 'error') return { ok: false, error: UNDO_CHECK_FAILED }
    if (head.status !== 'found' || head.listKey !== 'store_type') return { ok: false, error: CHANGE_GONE }
    const r = await runUndo(changeId, gate.actor)
    if (r.ok) {
      await logAuditEvent({
        action: AUDIT_ACTIONS.store_type.undo, resourceType: 'option_list_change', resourceId: String(changeId),
        metadata: { list: 'store_type', undone: r.action, from: r.fromLabel, to: r.toLabel, restored: r.restored, skipped: r.skipped },
      })
    }
    return r
  } catch (e) {
    return inlineFailure(e, 'undoStoreTypeChange')
  }
}

/** The Recent changes dialog (the picker's and the Store Types page's). Names who changed what, so editors only. */
export async function fetchStoreTypeChanges(): Promise<ManagedResult<{ changes: ChangeRow[] }>> {
  try {
    const gate = await gateStoreTypes(false)
    if (!gate.ok) return gate
    try {
      return { ok: true, changes: await readRecentChanges('store_type') }
    } catch (e) {
      console.error('[store-types] fetchStoreTypeChanges failed', e)
      return { ok: false, error: CHANGES_LOAD_FAILED }
    }
  } catch (e) {
    return inlineFailure(e, 'fetchStoreTypeChanges')
  }
}

/** Re-reads the picker's options after an undo re-created or relabelled entries. */
export async function fetchStoreTypeOptions(): Promise<ManagedResult<{ options: ManagedOption[] }>> {
  try {
    const gate = await gateStoreTypes(false)
    if (!gate.ok) return gate
    const { options, degraded } = await loadStoreTypeOptions()
    return degraded ? { ok: false, error: TYPES_LOAD_FAILED } : { ok: true, options }
  } catch (e) {
    return inlineFailure(e, 'fetchStoreTypeOptions')
  }
}
