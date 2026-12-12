// lib/sa-payroll/corrections/own-trash.ts  (SERVER-ONLY: service-role RPC + reads)
//
// The SA's (or an admin-who-is-the-SA's) own Trash of their sound-offs. Per SA: the duty engine judges the whole set first
// (trash_many, G3: refuses a Trash that would leave an open Start, an End with no Start, a split duty ...) on the canonical read the
// locked RPC trash_own_sa_soundoffs_guarded then pins by fingerprint; the RPC takes the per-SA lock, refuses a Manila-settled day and is
// all-or-nothing. The caller (softDeleteOwned) has already decided WHICH rows are the actor's own. One RPC per SA (the RPC is
// single-SA, 1-200 ids; softDeleteOwned caps a call at 200). An earlier SA's Trash stays committed if a later one is refused: the ids and
// count come back and are reported, never hidden. An `unavailable` reply is AMBIGUOUS, so the rows are re-read before saying anything.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { prepareGuardedChange } from './guard-prepare'
import { commitGuardedOwnTrash } from './guarded-writes'
import { trashedByActor } from './guarded-trash'
import { ADMIN_TRASH_UNCONFIRMED } from './admin-trash'
import type { SoundoffRow } from './types'

export type OwnTrashRow = { id: string; sa_id: string; submitted_at: string }
export type OwnTrashFailCode = 'payroll_submitted' | 'trash_failed' | 'would_break_duty'
export type OwnTrashResult =
  | { ok: true; count: number; movedIds: string[] }
  | { ok: false; error: string; code: OwnTrashFailCode; periods?: string[]; kinds?: string[]; trashed: number; movedIds: string[] }

const moved = (n: number) => (n > 0 ? ` ${n} sound-off${n === 1 ? ' was' : 's were'} already moved to Trash first.` : '')

export async function ownTrashSoundoffs(admin: SupabaseClient, actorId: string, rows: OwnTrashRow[]): Promise<OwnTrashResult> {
  const bySa = new Map<string, OwnTrashRow[]>()
  for (const r of rows) bySa.set(r.sa_id, [...(bySa.get(r.sa_id) ?? []), r])

  const movedIds: string[] = []
  const fail = (code: OwnTrashFailCode, error: string, extra: { periods?: string[]; kinds?: string[] } = {}): OwnTrashResult =>
    ({ ok: false, code, error: error + moved(movedIds.length), ...extra, trashed: movedIds.length, movedIds: [...movedIds] })

  for (const [saId, group] of bySa) {
    const ids = group.map((r) => r.id)
    const nowIso = new Date().toISOString()
    const prepared = await prepareGuardedChange(admin, {
      saId,
      change: { kind: 'trash_many', ids },
      named: group.map((r) => ({ id: r.id, sa_id: r.sa_id, submitted_at: r.submitted_at, type: 'start', status: 'on_duty', shift: null, deleted_at: null }) as SoundoffRow),
      nowIso,
    })
    if (!prepared.ok) return fail(prepared.reason === 'engine' ? 'would_break_duty' : 'trash_failed', prepared.error, prepared.kinds ? { kinds: prepared.kinds } : {})

    const attemptStart = nowIso // a lost-reply re-read only counts trashes made at or after this
    const out = await commitGuardedOwnTrash(admin, { actorId, saId, ids, expectedFingerprint: prepared.fingerprint, ts: prepared.ts })
    if (out.ok) { movedIds.push(...ids); continue }
    if (out.code === 'submitted_window') return fail('payroll_submitted', out.message, { periods: out.periods ?? [] })
    if (out.code === 'unavailable') {
      const state = await trashedByActor(admin, ids, actorId, attemptStart)
      if (state === 'done') { movedIds.push(...ids); continue }
      return fail('trash_failed', ADMIN_TRASH_UNCONFIRMED)
    }
    return fail('trash_failed', out.message)
  }
  return { ok: true, count: movedIds.length, movedIds }
}
