// lib/sa-payroll/corrections/canonical.ts  (SERVER-ONLY: service-role reads)
//
// THE one row set a correction preview works from. The SA's sound-offs in every affected window are
// read ONCE per window (deleted rows INCLUDED, unique `id` order, strict) and de-duplicated by id into
// `all`. Classification, the hypothetical change, both ledgers' effects and the fingerprint all derive
// from that array in memory; nothing re-reads sound-offs afterwards. SQL twin of the row set:
// sa_soundoff_fingerprint(sa_id, ts) = the SA's rows in any sa_correction_windows(ts) window.
//
// Deleted rows are kept (the fingerprint hashes them) and removed by `engineSoundoffs` before the
// engine sees them: `normalizeSoundoffRows` discards `deleted_at`.
//
// Strict means a failed read is UNKNOWN, never zero or "not open": every failure ends as
// `unavailable` (or a throw from loadCanonicalRows) and nothing is written.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { buildDutyLedger, type LedgerSettings, type LedgerSummary, type OpenDuty } from '../duty-ledger'
import { fetchSaBatchRows, ledgerInputForPair, type SaBatchRows } from '../ledger-batch'
import { saFetchBounds } from '../fetch-window'
import { splitOnDutyNow } from '../on-duty-now'
import { readSaPeriods, type SaPeriod } from '../periods'
import { readFailed } from '../read-failed'
import { getSaPayrollLedgerSettings } from '../settings'
import { engineSoundoffs, windowTimestamps } from './rules'
import type { OpenKind, SoundoffRow } from './types'
import { affectedWindows, type SaWindow } from './windows'

export type CanonicalContext = {
  saId: string
  /** Taken FROM `all` (not the first read), and equal to the first read's instant. */
  target: SoundoffRow
  windows: SaWindow[]
  /** Old AND new instants (windowTimestamps). */
  timestamps: string[]
  /** Every sound-off of this SA with submitted_at in ANY window's [startIso, endIso), DELETED ROWS INCLUDED, de-duplicated by id, in id order. */
  all: SoundoffRow[]
  periods: SaPeriod[]
}

export type ContextResult =
  | { state: 'ok'; ctx: CanonicalContext }
  | { state: 'not_open'; target: SoundoffRow | null }
  | { state: 'unavailable'; message?: string }

export const SOUNDOFF_COLUMNS = 'id, sa_id, submitted_at, type, status, shift, deleted_at'
const CHANGED_WHILE_CHECKING = 'That sound-off changed while checking — try again.'
const idOrder = (a: SoundoffRow, b: SoundoffRow) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/** One query per window, paged with a unique `id` order. Throws on ANY error. No `deleted_at` filter: the
 *  fingerprint covers deleted rows too (the engine never sees them: see engineSoundoffs). */
export async function loadCanonicalRows(admin: SupabaseClient, saId: string, windows: SaWindow[]): Promise<SoundoffRow[]> {
  const perWindow = await Promise.all(windows.map((w) => {
    const b = saFetchBounds(w.startDate, w.endDate)
    return fetchAllRows<SoundoffRow>(() => (admin as any) // eslint-disable-line @typescript-eslint/no-explicit-any
      .from('sa_soundoffs')
      .select(SOUNDOFF_COLUMNS)
      .eq('sa_id', saId)
      .gte('submitted_at', b.startIso)
      .lt('submitted_at', b.endIso))
  }))
  // The padded windows overlap (the pad is 1 day before, 2 after): a row can arrive twice. id order = the production loader's order.
  return [...new Map(perWindow.flat().map((r) => [r.id, r])).values()].sort(idOrder)
}

export async function loadContext(admin: SupabaseClient, a: { soundoffId: string; proposedAt: string | null }): Promise<ContextResult> {
  // 1) the target, once: it only fixes the instants (old AND new time) that choose the windows
  let first: { data: unknown; error: unknown; status?: number }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    first = await Promise.resolve((admin as any).from('sa_soundoffs').select(SOUNDOFF_COLUMNS).eq('id', a.soundoffId).maybeSingle())
  } catch (error) {
    return unavailable('target read threw', error)
  }
  // status 0 (a network failure that resolves with no error) is as unknown as an error: never "not_open".
  if (readFailed(first)) return unavailable('target read failed', first.error)
  const target = (first.data ?? null) as SoundoffRow | null
  if (!target || target.deleted_at) return { state: 'not_open', target }

  // 2) periods → windows
  const periods = await readSaPeriods(admin)
  if (!periods.ok) return { state: 'unavailable' }
  const timestamps = windowTimestamps(target, a.proposedAt)
  const windows = affectedWindows(periods.periods, timestamps)
  if (windows.length === 0) return { state: 'not_open', target }

  // 3) the canonical set. The per-window reads are NOT one snapshot: a concurrent edit can only make the fingerprint differ,
  //    so the RPC answers conflict (fail closed).
  let all: SoundoffRow[]
  try {
    all = await loadCanonicalRows(admin, target.sa_id, windows)
  } catch (error) {
    return unavailable('sound-off window read failed', error)
  }

  // 4) the target again, INSIDE the set: it must still be the row, live, at the instant step 1 saw
  const again = all.find((r) => r.id === target.id)
  if (!again || again.deleted_at || Date.parse(again.submitted_at) !== Date.parse(target.submitted_at)) {
    return { state: 'unavailable', message: CHANGED_WHILE_CHECKING }
  }
  return { state: 'ok', ctx: { saId: target.sa_id, target: again, windows, timestamps, all, periods: periods.periods } }
}

function unavailable(what: string, error: unknown): ContextResult {
  console.error('[sa-payroll/corrections] read failed', { kind: what, error })
  return { state: 'unavailable' }
}

/** The non-sound-off sources (inspections, other activities, incidents, cover-ups) per window, plus the strict ledger
 *  settings. fetchSaBatchRows' own `soundoffs` array is DISCARDED on purpose: the canonical set replaces it. Throws. */
export async function loadEngineInputs(admin: SupabaseClient, ctx: CanonicalContext): Promise<{ sources: SaBatchRows[]; settings: LedgerSettings }> {
  const [sources, settings] = await Promise.all([
    Promise.all(ctx.windows.map((w) => fetchSaBatchRows(admin, { saIds: [ctx.saId], periodStart: w.startDate, periodEnd: w.endDate }, { strict: true }))),
    getSaPayrollLedgerSettings(admin, { strict: true }),
  ])
  return { sources, settings }
}

/** One raw ledger per window for a sound-off array. The array is sliced per window by ledgerInputForPair, so a
 *  hypothetical applied ONCE to the union lands in every window it belongs to. */
export function windowLedgers(ctx: CanonicalContext, inputs: { sources: SaBatchRows[]; settings: LedgerSettings }, set: SoundoffRow[]): LedgerSummary[] {
  const live = engineSoundoffs(set)
  return ctx.windows.map((w, i) => buildDutyLedger(ledgerInputForPair(
    { ...inputs.sources[i], soundoffs: live },
    { saId: ctx.saId, periodStart: w.startDate, periodEnd: w.endDate },
    inputs.settings,
  )))
}

/** Is the sound-off an open duty in the window that owns it? Raw engine output; `onDutyNow` is the engine's STRUCTURAL
 *  verdict (pairableOpenIdx + under 24 h) from splitOnDutyNow, used for this label only. */
export function openDutyOf(summaries: LedgerSummary[], soundoffId: string, nowMs: number): { kind: OpenKind; onDutyNow: boolean } | null {
  const nowIso = new Date(nowMs).toISOString()
  for (const s of summaries) {
    const hit: OpenDuty | undefined = s.openDuties.find((o) => o.id === soundoffId)
    if (hit) return { kind: hit.kind, onDutyNow: splitOnDutyNow(s, nowIso).onDutyNow?.id === soundoffId }
  }
  return null
}
