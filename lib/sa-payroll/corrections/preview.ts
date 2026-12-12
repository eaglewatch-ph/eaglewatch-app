// lib/sa-payroll/corrections/preview.ts  (SERVER-ONLY)
//
// "What would this fix do?" computed from ONE canonical row set (canonical.ts): the same `all` array is
// classified, changed (ONCE, on the union; ledgerInputForPair then slices it per window), run through the
// real engine before and after, and fingerprinted. No second sound-off read exists in this module.
// A failed read is `unavailable` and nothing is written; the RPC stays the authority on every refusal here.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadCanonicalRows, loadContext, loadEngineInputs, openDutyOf, windowLedgers, type CanonicalContext } from './canonical'
import { soundoffFingerprint } from './fingerprint'
import { hypotheticalRows, soundoffImageMs, validateProposal } from './rules'
import type { CorrectionKind, CorrectionProposal, PreviewRefusalCode, SoundoffRow } from './types'
import { affectedWindows, type SaWindow } from './windows'
import { readSaPeriods } from '../periods'
import { settledCodesForWindows } from './settled-window'

export type CellEffect = {
  periodStart: string; periodEnd: string; periodCode: string | null
  openBefore: number; openAfter: number
  workedMinsBefore: number; workedMinsAfter: number
}

export type CorrectionPreview =
  | { ok: true; fingerprint: string; targetSnapshot: ReturnType<typeof soundoffImageMs>; target: SoundoffRow; windows: SaWindow[]; cells: CellEffect[]; timestamps: string[] }
  | { ok: false; code: PreviewRefusalCode | 'unavailable'; message: string }

const UNAVAILABLE = "Couldn't check the sound-offs right now — try again."
const fail = (code: PreviewRefusalCode | 'unavailable', message: string): CorrectionPreview => ({ ok: false, code, message })
const NEW_ROW_ID = 'hypothetical-new-row'

/** Codes of the affected windows that hold a settled DMC (PR 1's twin predicate, matched by WINDOW so both batch twins count). null = unreadable. */
async function settledPeriodCodes(admin: SupabaseClient, ctx: CanonicalContext): Promise<string[] | null> {
  try {
    return await settledCodesForWindows(admin, ctx.saId, ctx.windows, ctx.periods)
  } catch (error) {
    console.error('[sa-payroll/corrections] DMC read failed', { error })
    return null
  }
}

export async function previewCorrection(admin: SupabaseClient, proposal: CorrectionProposal, nowMs: number): Promise<CorrectionPreview> {
  const c = await loadContext(admin, { soundoffId: proposal.soundoffId, proposedAt: proposal.proposedAt })
  if (c.state === 'unavailable') return fail('unavailable', c.message ?? UNAVAILABLE)
  if (c.state === 'not_open') {
    const v = validateProposal({ proposal, target: c.target, rows: [], openKind: null, onDutyNow: false, nowMs })
    return v.ok ? fail('not_open', 'That duty is no longer open, so there is nothing to fix.') : fail(v.code, v.message)
  }
  const { ctx } = c

  let inputs
  try {
    inputs = await loadEngineInputs(admin, ctx)
  } catch (error) {
    console.error('[sa-payroll/corrections] engine inputs read failed', { error })
    return fail('unavailable', UNAVAILABLE)
  }

  const before = windowLedgers(ctx, inputs, ctx.all)
  const open = openDutyOf(before, ctx.target.id, nowMs)
  const v = validateProposal({ proposal, target: ctx.target, rows: ctx.all, openKind: open?.kind ?? null, onDutyNow: open?.onDutyNow ?? false, nowMs })
  if (!v.ok) return fail(v.code, v.message)

  const settled = await settledPeriodCodes(admin, ctx)
  if (settled === null) return fail('unavailable', UNAVAILABLE)
  if (settled.length > 0) return fail('settled_window', `Period ${settled.join(', ')} is already submitted — send it back first.`)

  // the change is applied ONCE to the union; windowLedgers slices it per window
  const after = windowLedgers(ctx, inputs, hypotheticalRows(ctx.all, proposal, { newId: NEW_ROW_ID, nowIso: new Date(nowMs).toISOString() }))

  // Decision 6, first half: the TARGET must no longer be an open duty (an End placed after a STRAY second Start leaves it open)
  if (after.some((s) => s.openDuties.some((o) => o.id === ctx.target.id))) {
    return fail('still_open', 'That fix would leave this sound-off open, so it would not clear the problem.')
  }

  const cells: CellEffect[] = ctx.windows.map((w, i) => ({
    periodStart: w.startDate, periodEnd: w.endDate,
    periodCode: ctx.periods.find((p) => p.start_date === w.startDate && p.end_date === w.endDate)?.period_code ?? null,
    openBefore: before[i].totals.openDutyCount, openAfter: after[i].totals.openDutyCount,
    workedMinsBefore: before[i].totals.workedMins, workedMinsAfter: after[i].totals.workedMins,
  }))
  // Decision 6, second half: raw counts (not the on-duty-now split) — no affected period may get worse
  const worse = cells.filter((x) => x.openAfter > x.openBefore)
  if (worse.length > 0) {
    return fail('would_worsen', `That fix would leave more open duties in ${worse.map((x) => x.periodCode ?? x.periodStart).join(', ')} than there are now.`)
  }

  return { ok: true, fingerprint: soundoffFingerprint(ctx.all), targetSnapshot: soundoffImageMs(ctx.target), target: ctx.target, windows: ctx.windows, cells, timestamps: ctx.timestamps }
}

type Image = { id?: string; submitted_at: string; deleted?: boolean }
/** A stored before/after image list (jsonb). null = malformed, which fails the revert preview closed. */
function images(v: unknown): Image[] | null {
  if (v === null || v === undefined) return []
  if (!Array.isArray(v)) return null
  const out: Image[] = []
  for (const x of v) {
    if (typeof x !== 'object' || x === null || typeof (x as Image).submitted_at !== 'string' || !Number.isFinite(Date.parse((x as Image).submitted_at))) return null
    out.push(x as Image)
  }
  return out
}

export const REVERT_CLASH_WARNING = 'Another sound-off by this SA now sits at exactly the time this revert would restore, so reverting would leave two sound-offs at the same moment.'

/**
 * The fingerprint a REVERT must present: SQL twin = the arm `arm_rfp` (revert_sa_soundoff_correction's v_ts).
 * Instants = every before/after image's submitted_at PLUS the target snapshot's for add_end / add_start (the created
 * row's images name only the new row, and the target can sit in a window the created row does not). Same canonical
 * loader as the preview; any failed read is { ok: false }. `warnings` are non-blocking (Task 5 M9).
 */
export async function previewRevertFingerprint(
  admin: SupabaseClient,
  correction: { sa_id: string; kind: CorrectionKind; before: unknown; after: unknown; target_snapshot: unknown },
): Promise<{ ok: true; fingerprint: string; windows: SaWindow[]; warnings: string[] } | { ok: false }> {
  const before = images(correction.before)
  const after = images(correction.after)
  if (!before || !after) return { ok: false }
  const instants = [...before, ...after].map((i) => i.submitted_at)
  if (correction.kind === 'add_end' || correction.kind === 'add_start') {
    const snap = images([correction.target_snapshot])
    if (!snap) return { ok: false }
    instants.push(snap[0].submitted_at)
  }

  const periods = await readSaPeriods(admin)
  if (!periods.ok) return { ok: false }
  const windows = affectedWindows(periods.periods, instants)
  let all: SoundoffRow[]
  try {
    all = await loadCanonicalRows(admin, correction.sa_id, windows)
  } catch (error) {
    console.error('[sa-payroll/corrections] revert fingerprint read failed', { error })
    return { ok: false }
  }
  const occupied = (img: Image) => !img.deleted && all.some((r) => !r.deleted_at && r.id !== img.id && Date.parse(r.submitted_at) === Date.parse(img.submitted_at))
  return {
    ok: true,
    fingerprint: soundoffFingerprint(all),
    windows,
    warnings: before.some(occupied) ? [REVERT_CLASH_WARNING] : [],
  }
}
