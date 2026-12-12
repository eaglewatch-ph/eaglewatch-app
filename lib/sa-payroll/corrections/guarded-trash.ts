// lib/sa-payroll/corrections/guarded-trash.ts  (SERVER-ONLY: service-role RPC + reads)
//
// The one write path for "move these sound-offs to Trash" that must respect payroll: the guarded RPC
// trash_sa_soundoffs_guarded (service_role only; migration C). It takes the per-SA lock, refuses an admin who is
// the SA, checks the caller's fingerprint, and refuses ANY affected period that is already submitted — for admins
// too (the old softDeleteSoundoffs path let an admin trash inside a settled period). All-or-nothing: a reply of
// `trashed` means every id was trashed.
//
// Statuses: trashed{count,windows} | forbidden | own_record | invalid{detail} | conflict | submitted_window{periods}.
// Anything else — or a malformed reply, or an RPC error — is `unavailable` (fail closed). The retry policy
// (exactly one retry, only on a deadlock) lives in callRpc (commit.ts).
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { callRpc, type CommitOutcome } from './commit'

export type GuardedTrashArgs = {
  actorId: string
  saId: string
  ids: string[]
  /** The instant set T: every id's submitted_at plus whatever else picks the windows (see mergeInstants). */
  ts: string[]
  expectedFingerprint: string
  reason: string
}

export function commitGuardedTrash(admin: SupabaseClient, a: GuardedTrashArgs): Promise<CommitOutcome> {
  return callRpc(admin, 'trash_sa_soundoffs_guarded', 'trashed', {
    p_actor: a.actorId, p_sa_id: a.saId, p_ids: a.ids, p_ts: a.ts,
    p_expected_fingerprint: a.expectedFingerprint, p_reason: a.reason,
  })
}

/** An `unavailable` commit is AMBIGUOUS (the reply may have been lost after the RPC committed). Re-read the target rows,
 *  strictly: 'done' = every id exists, is trashed AND was trashed by THIS actor at or after `since` (the instant captured
 *  before the RPC call, so an earlier trash by the same admin is never mistaken for this attempt); 'unknown' = the read failed;
 *  'not_done' = anything else (a row live, missing or trashed by someone else). */
export async function trashedByActor(admin: SupabaseClient, ids: string[], actorId: string, since: string): Promise<'done' | 'not_done' | 'unknown'> {
  let res: { data: unknown; error: { code?: string } | null }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    res = await Promise.resolve((admin as any).from('sa_soundoffs').select('id, deleted_at, deleted_by').in('id', ids))
  } catch (error) {
    console.error('[sa-payroll/corrections] trash reconcile threw', { error })
    return 'unknown'
  }
  if (res.error) {
    console.error('[sa-payroll/corrections] trash reconcile failed', { code: res.error.code, error: res.error })
    return 'unknown'
  }
  const rows = (Array.isArray(res.data) ? res.data : []) as { id: string; deleted_at: string | null; deleted_by: string | null }[]
  const sinceMs = Date.parse(since)
  if (!Number.isFinite(sinceMs)) return 'unknown' // fail closed: without a start instant nothing can be attributed to this attempt
  const ours = ids.every((id) => rows.some((r) => r.id === id && !!r.deleted_at && r.deleted_by === actorId && Date.parse(r.deleted_at) >= sinceMs))
  return ours ? 'done' : 'not_done'
}
