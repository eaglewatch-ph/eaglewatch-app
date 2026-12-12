// lib/sa-payroll/corrections/guard-prepare.ts  (SERVER-ONLY: service-role reads)
//
// The read half every guarded sound-off write shares (Edit, retag, own Trash): periods -> affected windows -> ONE canonical row
// set (4a loadCanonicalRows, deleted rows included) -> the duty-engine verdict (checkGuardedChange, G3) -> the window fingerprint
// and instant set the locked RPC pins. Nothing is written here. Every read is strict: a failed read is `read_failed`, never
// "nothing there".
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { guardedChangeRefusalMessage } from '../soundoff-guard-errors'
import { readSaPeriods } from '../periods'
import { loadCanonicalRows, loadEngineInputs, type CanonicalContext } from './canonical'
import { checkGuardedChange } from './guard-check'
import { soundoffFingerprint } from './fingerprint'
import { guardChangeTimestamps } from './rules'
import type { GuardChange, SoundoffRow } from './types'
import { affectedWindows } from './windows'

export const GUARD_READ_FAILED = "Couldn't read this SA's sound-offs — nothing was changed. Try again."
export const GUARD_CHANGED = 'Sound-offs changed — re-check and try again.'

export type PreparedGuardedChange =
  | { ok: true; fingerprint: string; ts: string[] }
  | { ok: false; reason: 'read_failed' | 'changed' | 'engine'; error: string; /** AnomalyKind values (reason 'engine' only) */ kinds?: string[] }

/** `named` = the rows the change names (id + submitted_at; the caller read them). The change must not move an instant. */
export async function prepareGuardedChange(
  admin: SupabaseClient,
  a: { saId: string; change: GuardChange; named: readonly SoundoffRow[]; nowIso: string },
): Promise<PreparedGuardedChange> {
  let ts: string[]
  try {
    ts = guardChangeTimestamps(a.named, a.change)
  } catch (error) {
    console.error('[sa-payroll/guard-prepare] named row missing', { error })
    return { ok: false, reason: 'changed', error: GUARD_CHANGED }
  }

  let all: SoundoffRow[]
  let ctx: CanonicalContext | null = null
  let inputs: Awaited<ReturnType<typeof loadEngineInputs>> | null = null
  try {
    const periods = await readSaPeriods(admin)
    if (!periods.ok) return { ok: false, reason: 'read_failed', error: GUARD_READ_FAILED }
    const windows = affectedWindows(periods.periods, ts)
    // A duty outside every seeded payroll period has no window: nothing for the engine to judge and an empty canonical set
    // (fingerprint = sha256(''), what the SQL computes for an empty window set), exactly as the merge / admin-Trash paths do.
    if (windows.length === 0) return { ok: true, fingerprint: soundoffFingerprint([]), ts }
    all = await loadCanonicalRows(admin, a.saId, windows)
    const target = all.find((r) => r.id === a.named[0]?.id)
    if (!target) return { ok: false, reason: 'changed', error: GUARD_CHANGED }
    ctx = { saId: a.saId, target, windows, timestamps: ts, all, periods: periods.periods }
    inputs = await loadEngineInputs(admin, ctx)
  } catch (error) {
    console.error('[sa-payroll/guard-prepare] read failed', { error })
    return { ok: false, reason: 'read_failed', error: GUARD_READ_FAILED }
  }

  try {
    const verdict = checkGuardedChange(ctx, inputs, a.change, a.nowIso)
    if (verdict.creates) {
      const kinds = verdict.created.map((c) => c.kind)
      return { ok: false, reason: 'engine', error: guardedChangeRefusalMessage(kinds), kinds }
    }
  } catch (error) {
    // hypotheticalRows throws when a named row is gone / already trashed / no longer the shape the write assumed
    console.error('[sa-payroll/guard-prepare] change no longer applies', { error })
    return { ok: false, reason: 'changed', error: GUARD_CHANGED }
  }
  return { ok: true, fingerprint: soundoffFingerprint(all), ts }
}
