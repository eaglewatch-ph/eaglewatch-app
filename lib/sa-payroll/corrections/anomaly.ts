// lib/sa-payroll/corrections/anomaly.ts
// CLIENT-SAFE (pure: no I/O, no clock reads, no server imports).
//
// G3 of the sound-off guards: no write may create a NEW timeline anomaly. An anomaly is named by its IDENTITY
// (kind, rowId), taken from the duty engine's own open duties plus the day-off-over-open-duty rule. A change is
// allowed when the identities AFTER it are a subset of the identities BEFORE it. Never a count compare: a change that
// closes one open Start and orphans another End keeps the count and still breaks someone's pay, and Start -> End on a
// lone Start swaps (unpaired_start, id) for (orphan_end, id), which only an identity compare sees.
import { DAY24_MS, type LedgerSummary } from '../duty-ledger'
import { splitOnDutyNow } from '../on-duty-now'
import { engineSoundoffs } from './rules'
import type { SoundoffRow } from './types'

export type AnomalyKind = 'unpaired_start' | 'orphan_end' | 'day_off_over_open_duty'
export type AnomalyIdentity = { kind: AnomalyKind; rowId: string }

/** One side of the comparison: the per-window ledgers of a row set, and that row set (deleted rows allowed). */
export type AnomalyState = { ledgers: LedgerSummary[]; rows: readonly SoundoffRow[] }

const keyOf = (a: AnomalyIdentity) => `${a.kind}:${a.rowId}`

/**
 * Every anomaly in the state, de-duplicated by identity, in a stable order.
 *  - unpaired_start / orphan_end: each window's openDuties after splitOnDutyNow(nowMs), the verdict the open-duty card
 *    uses: an unpaired Start that is the SA's LAST open Start and under 24 h old is an SA still on shift, NOT an
 *    anomaly (so re-opening a recent duty is allowed). A stray second Start (a split), a Start 24 h or older and an
 *    orphan End all stay. An open duty with no row id is named by its instant so it can still be compared.
 *  - day_off_over_open_duty: a live day-off row filed while a Start of the last 24 hours is still open (on-duty-now
 *    included: that is exactly the shape the insert path refuses, sa_day_off_open_start). Named by the DAY-OFF row.
 * `nowMs` is passed in; this module never reads the clock.
 */
export function anomaliesOf(state: AnomalyState, nowMs: number): AnomalyIdentity[] {
  const nowIso = new Date(nowMs).toISOString()
  const out = new Map<string, AnomalyIdentity>()
  const add = (a: AnomalyIdentity) => { if (!out.has(keyOf(a))) out.set(keyOf(a), a) }
  const openStarts: { at: number }[] = []
  for (const ledger of state.ledgers) {
    for (const o of ledger.openDuties) if (o.kind === 'unpaired_start') openStarts.push({ at: Date.parse(o.at) })   // RAW: includes on-duty-now
    for (const o of splitOnDutyNow(ledger, nowIso).openDuties) add({ kind: o.kind, rowId: o.id ?? `at:${o.at}` })
  }
  for (const r of engineSoundoffs(state.rows)) {
    if (r.status !== 'day_off') continue
    const t = Date.parse(r.submitted_at)
    if (openStarts.some((s) => s.at <= t && t - s.at <= DAY24_MS)) add({ kind: 'day_off_over_open_duty', rowId: r.id })
  }
  return [...out.values()].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0))
}

export type AnomalyVerdict = { creates: false; created: [] } | { creates: true; created: AnomalyIdentity[] }

/** Does the change introduce an anomaly identity that did not exist before? `created` names them for the caller's copy. */
export function wouldCreateAnomaly(before: AnomalyState, after: AnomalyState, nowMs: number): AnomalyVerdict {
  const had = new Set(anomaliesOf(before, nowMs).map(keyOf))
  const created = anomaliesOf(after, nowMs).filter((a) => !had.has(keyOf(a)))
  return created.length === 0 ? { creates: false, created: [] } : { creates: true, created }
}
