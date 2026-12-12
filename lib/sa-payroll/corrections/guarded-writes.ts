// lib/sa-payroll/corrections/guarded-writes.ts  (SERVER-ONLY: service-role RPC)
//
// The only write paths for an sa_soundoffs Edit, a pair retag and an SA's own Trash (migration 20261020100001; all three
// functions are service_role only). Same shape as the 4a / guarded-Trash wrappers: callRpc (commit.ts) is Promise.resolve-wrapped,
// retries ONCE and only on a deadlock, never throws and never surfaces raw error text; every status the SQL returns maps to fixed
// copy there. Two statuses read differently for these writers than for the 4a admin tools, so they are mapped here:
//   submitted_window -> the period copy of soundoff-guard-errors.ts (the one an SA / reviewer sees everywhere else)
//   forbidden        -> "no permission", not 4a's "Only an active admin can do this."
// The CALLER has already passed its own gates and the duty-engine check (checkGuardedChange); `expectedFingerprint` is
// soundoffFingerprint() of the SAME canonical read the engine judged and `ts` is that read's instant set.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { ownSubmittedChangeMessage, settledPeriodMessage } from '../soundoff-guard-errors'
import { callRpc, type CommitOutcome, type OkStatus } from './commit'

export const GUARDED_WRITE_FORBIDDEN = "You don't have permission to change this sound-off."

// `own`: the actor is changing their OWN sound-off, so a settled period's refusal tells them how to undo their own submission.
function guardedCopy(out: CommitOutcome, own: boolean): CommitOutcome {
  if (out.ok) return out
  if (out.code === 'submitted_window') {
    const periods = out.periods && out.periods.length > 0 ? out.periods.join(', ') : null
    return { ...out, message: own ? ownSubmittedChangeMessage(periods) : settledPeriodMessage(periods) }
  }
  if (out.code === 'forbidden') return { ...out, message: GUARDED_WRITE_FORBIDDEN }
  return out
}

async function call(admin: SupabaseClient, fn: string, okStatus: OkStatus, args: Record<string, unknown>, own = false): Promise<CommitOutcome> {
  return guardedCopy(await callRpc(admin, fn, okStatus, args), own)
}

export type GuardedEditArgs = {
  actorId: string
  soundoffId: string
  /** sa_soundoff_edit_version(row) as read DB-side when the form loaded; null/empty is refused by the SQL. */
  expectedVersion: string | null
  expectedFingerprint: string
  ts: string[]
  status: 'on_duty' | 'day_off'
  type: 'start' | 'end' | 'day_off'
  shift: 'DS' | 'NS' | null
  cities: string[] | null
  /** The actor is editing their OWN record (alias-aware): picks the SA's refusal copy. Never sent to the RPC. */
  ownRecord: boolean
}

export function commitGuardedEdit(admin: SupabaseClient, a: GuardedEditArgs): Promise<CommitOutcome> {
  return call(admin, 'edit_sa_soundoff_guarded', 'edited', {
    p_actor: a.actorId, p_id: a.soundoffId, p_expected_version: a.expectedVersion || null,
    p_expected_fingerprint: a.expectedFingerprint, p_ts: a.ts,
    p_status: a.status, p_type: a.type, p_shift: a.shift, p_cities: a.cities,
  }, a.ownRecord)
}

export type GuardedRetagArgs = {
  actorId: string
  /** The earlier Start (stays a Start). */
  startId: string
  /** The later Start (becomes the End). */
  endId: string
  expectedFingerprint: string
  ts: string[]
}

export function commitGuardedRetag(admin: SupabaseClient, a: GuardedRetagArgs): Promise<CommitOutcome> {
  return call(admin, 'retag_sa_soundoff_pair_guarded', 'retagged', {
    p_actor: a.actorId, p_start_id: a.startId, p_end_id: a.endId,
    p_expected_fingerprint: a.expectedFingerprint, p_ts: a.ts,
  })
}

export type GuardedOwnTrashArgs = {
  actorId: string
  saId: string
  /** 1-200 live ids of this SA. */
  ids: string[]
  expectedFingerprint: string
  ts: string[]
}

export function commitGuardedOwnTrash(admin: SupabaseClient, a: GuardedOwnTrashArgs): Promise<CommitOutcome> {
  return call(admin, 'trash_own_sa_soundoffs_guarded', 'trashed', {
    p_actor: a.actorId, p_sa_id: a.saId, p_ids: a.ids,
    p_expected_fingerprint: a.expectedFingerprint, p_ts: a.ts,
  }, true) // always the actor's own rows
}
