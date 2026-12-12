// lib/sa-payroll/corrections/admin-trash.ts  (SERVER-ONLY: service-role RPC + reads)
//
// The admin's Trash of SA sound-offs (Reports > Sound-off list, the sound-off page): the same guarded RPC as the
// duplicate-merge flow (trash_sa_soundoffs_guarded, migration C) so a sound-off inside a settled (submitted or decided)
// payroll period is REFUSED for an admin too, race-free under the per-SA lock. The caller (softDeleteOwned) has already
// decided WHICH rows the actor trashes as an admin (never the actor's own record: the RPC refuses that, and those rows
// follow the SA's own rules instead).
//
// Rows are grouped per SA and sent to the RPC in chunks of at most 10 (its limit); each RPC call is all-or-nothing, the whole
// batch is not. Before the first RPC a read-only pre-pass checks every SA's instants for a settled period, so the predictable
// refusal (a later SA's row sitting in a submitted period) moves nothing. The RPC stays the authority: a race or conflict that
// still refuses mid-run stops it, rows already moved by earlier calls stay in Trash (restorable), and their ids and count are
// returned and reported, never hidden.
// An `unavailable` reply is AMBIGUOUS, so the rows are re-read before saying anything (trashedByActor).
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadCanonicalRows } from './canonical'
import { submittedPeriodsMessage } from './commit'
import { commitGuardedTrash, trashedByActor } from './guarded-trash'
import { soundoffFingerprint } from './fingerprint'
import { affectedWindows } from './windows'
import { readSaPeriods } from '../periods'
import { settledPeriodsForInstants } from './settled-window'
import type { SoundoffRow } from './types'

export type AdminTrashRow = { id: string; sa_id: string; submitted_at: string }
export type AdminTrashFailCode = 'payroll_submitted' | 'trash_failed'
export type AdminTrashResult =
  | { ok: true; count: number; movedIds: string[] }
  | { ok: false; error: string; code: AdminTrashFailCode; periods?: string[]; trashed: number; movedIds: string[] }

const RPC_MAX_IDS = 10
export const ADMIN_TRASH_READ_FAILED = "Couldn't read this SA's sound-offs — nothing was moved. Try again."
export const ADMIN_TRASH_UNCONFIRMED = "Couldn't confirm the result — reload and check the sound-off before trying again."
const REASON = 'admin trash'

const moved = (n: number) => (n > 0 ? ` ${n} sound-off${n === 1 ? ' was' : 's were'} already moved to Trash first.` : '')

export async function adminTrashSoundoffs(admin: SupabaseClient, actorId: string, rows: AdminTrashRow[]): Promise<AdminTrashResult> {
  const bySa = new Map<string, AdminTrashRow[]>()
  for (const r of rows) bySa.set(r.sa_id, [...(bySa.get(r.sa_id) ?? []), r])

  const movedIds: string[] = []
  let trashed = 0
  const fail = (code: AdminTrashFailCode, error: string, periods?: string[]): AdminTrashResult =>
    ({ ok: false, code, error: error + moved(trashed), ...(periods ? { periods } : {}), trashed, movedIds: [...movedIds] })

  const periods = await readSaPeriods(admin)
  if (!periods.ok) return fail('trash_failed', ADMIN_TRASH_READ_FAILED)

  // Read-only pre-pass (nothing moved yet): any SA's instants inside a settled period refuse the WHOLE batch, 4a's copy.
  const settled = new Set<string>()
  for (const [saId, group] of bySa) {
    const check = await settledPeriodsForInstants(admin, saId, group.map((r) => r.submitted_at), periods.periods)
    if (!check.ok) return fail('trash_failed', ADMIN_TRASH_READ_FAILED)
    for (const code of check.codes) settled.add(code)
  }
  if (settled.size > 0) {
    const codes = [...settled].sort()
    return fail('payroll_submitted', submittedPeriodsMessage(codes), codes)
  }

  for (const [saId, group] of bySa) {
    for (let i = 0; i < group.length; i += RPC_MAX_IDS) {
      const part = group.slice(i, i + RPC_MAX_IDS)
      const instants = part.map((r) => r.submitted_at)
      const windows = affectedWindows(periods.periods, instants)
      // No window (a duty outside every seeded period): migration C treats the empty set safely (fingerprint = sha256('')).
      let all: SoundoffRow[] = []
      if (windows.length > 0) {
        try {
          all = await loadCanonicalRows(admin, saId, windows)
        } catch (error) {
          console.error('[sa-payroll/admin-trash] window read failed', { error })
          return fail('trash_failed', ADMIN_TRASH_READ_FAILED)
        }
      }
      const ids = part.map((r) => r.id)
      const attemptStart = new Date().toISOString() // a lost-reply re-read only counts trashes made at or after this
      const out = await commitGuardedTrash(admin, {
        actorId, saId, ids, ts: instants, expectedFingerprint: soundoffFingerprint(all), reason: REASON,
      })
      if (out.ok) { trashed += out.count ?? ids.length; movedIds.push(...ids); continue }
      if (out.code === 'submitted_window') return fail('payroll_submitted', out.message, out.periods)
      if (out.code === 'unavailable') {
        const state = await trashedByActor(admin, ids, actorId, attemptStart)
        if (state === 'done') { trashed += ids.length; movedIds.push(...ids); continue }
        return fail('trash_failed', ADMIN_TRASH_UNCONFIRMED)
      }
      return fail('trash_failed', out.message)
    }
  }
  return { ok: true, count: trashed, movedIds }
}
