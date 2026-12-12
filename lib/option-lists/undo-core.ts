import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import type { ChangeRow, ManagedResult, UndoOutcome } from './types'

/** A failed journal read is not "no such change": say so, and let the person retry. */
export const UNDO_CHECK_FAILED = 'Couldn’t check that change — try again.'
export const UNDO_FAILED = 'Couldn’t undo — try again.'

/**
 * The journal row's list and action. Callers authorise on THESE, never on client input.
 * `missing` (no such id) and `error` (the read itself failed) are different answers: a
 * transient database error must not be reported as "that change no longer exists".
 */
export async function readChangeHead(changeId: number): Promise<{ status: 'found'; listKey: string; action: string } | { status: 'missing' } | { status: 'error' }> {
  if (!Number.isSafeInteger(changeId) || changeId <= 0) return { status: 'missing' }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any)
    .from('option_list_changes').select('list_key, action').eq('id', changeId).maybeSingle()
  if (error) {
    console.error('[option-lists] readChangeHead failed', { changeId, code: error.code, error })
    return { status: 'error' }
  }
  if (!data) return { status: 'missing' }
  return { status: 'found', listKey: data.list_key, action: data.action }
}

/** The exclusive list lock gave up (lock_timeout): another change to the lists is still running. */
export const LOCK_TIMEOUT_SQLSTATE = '55P03'
export const LOCK_TIMEOUT_MESSAGE = 'Another change to this list is in progress — try again.'

export function undoErrorMessage(error: { message: string; hint?: string | null; code?: string | null }): string | null {
  const m = error.message ?? ''
  if (error.code === LOCK_TIMEOUT_SQLSTATE) return LOCK_TIMEOUT_MESSAGE
  if (m.includes('option_change_already_undone')) return 'That change was already undone.'
  if (m.includes('option_undo_blocked')) return `A newer change (#${error.hint ?? '?'}) to this entry must be undone first.`
  if (m.includes('option_undo_conflict')) return `Can’t undo: ${error.hint ?? 'the list has changed since.'}`
  if (m.includes('option_undo_unsupported')) return 'This kind of change can’t be undone.'
  if (m.includes('option_change_not_found')) return 'That change no longer exists — reload the page.'
  return null
}

type UndoRpc = {
  restored: Record<string, number>; restored_ids: Record<string, string[]>; skipped: unknown[]
  action: 'rename' | 'merge' | 'delete'; option_id: string | null; source_id: string | null
  from_label: string; to_label: string | null
}

export async function runUndo(changeId: number, actor: string | null): Promise<ManagedResult<UndoOutcome>> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any).rpc('option_list_undo', { p_change_id: changeId, p_actor: actor })
  if (error) {
    const known = undoErrorMessage(error)
    if (known) return { ok: false, error: known }
    console.error('[option-lists] option_list_undo failed', { changeId, code: error.code, error })
    return { ok: false, error: UNDO_FAILED }
  }
  const d = data as UndoRpc
  return {
    ok: true,
    action: d.action, fromLabel: d.from_label, toLabel: d.to_label, optionId: d.option_id, sourceId: d.source_id,
    restored: Object.values(d.restored ?? {}).reduce((n, v) => n + Number(v), 0),
    skipped: (d.skipped ?? []).length,
    restoredIds: d.restored_ids ?? {},
  }
}

type ChangeRpcRow = {
  id: number | string; action: ChangeRow['action']; from_label: string; to_label: string | null
  actor_name: string | null; total_affected: number | string; created_at: string
  undone_at: string | null; undone_by_name: string | null; undo_of: number | string | null; blocked_by: number | string | null
}
const num = (v: number | string | null) => (v == null ? null : Number(v))

export async function readRecentChanges(listKey: string): Promise<ChangeRow[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any).rpc('option_list_recent_changes', { p_list_key: listKey, p_limit: 20 })
  // Carry the RPC's code on the thrown error: callers log it (`errorCode`) without the message.
  if (error) throw Object.assign(new Error(`option_list_recent_changes(${listKey}): ${error.message}`), { code: error.code })
  return ((data ?? []) as ChangeRpcRow[]).map((r) => ({
    id: Number(r.id), action: r.action, fromLabel: r.from_label, toLabel: r.to_label, actorName: r.actor_name,
    totalAffected: Number(r.total_affected), createdAt: r.created_at, undoneAt: r.undone_at,
    undoneByName: r.undone_by_name, undoOf: num(r.undo_of), blockedBy: num(r.blocked_by),
  }))
}
