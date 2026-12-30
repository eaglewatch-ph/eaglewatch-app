// lib/dmc/drift.ts
// Snapshot-vs-current comparison for a DMC.
//
// A DMC's numbers are re-derived from LIVE DTR every time it renders
// (`buildDmcProps`) — for legacy rows; since Migration C, signing and the bundle
// render from render_props — so once a sound-off is corrected the chart a client
// already signed no longer matches what the database would produce today.
// `dmc_line_items` is the frozen per-guard snapshot taken at generate time
// (see lib/dmc/line-items.ts for why it is kept) — diffing it against a fresh
// aggregate is what turns that snapshot into an answer.
//
// `computeDrift` returns the headline counts; `buildDriftReport` returns the
// same counts plus display-ready per-guard rows. Both run the one algorithm.
//
// A date differs when its hours do, or when they moved between day and night:
// the chart prints the two in their own sections. Only a shift on the duty row
// itself counts as moved: the guard's profile shift changes without the duty.
import type { DmcAggregate, DmcShift } from './types'

/** Hours agree within a hundredth of an hour (~36s). `reg`/`ot`/`total` are
 *  Postgres `numeric`, so exact float equality is the wrong test. */
const HOURS_EPSILON = 0.005

export type DriftSnapshotRow = {
  guard_id: string
  by_date: Record<string, number | null>
  total: number
  // Identity columns. Present on every real `dmc_line_items` row, but optional
  // here so a caller that only wants the counts needn't select them.
  guard_code?: string | null
  last_name?: string | null
  first_name?: string | null
  mi?: string | null
  shift?: string | null
  /** Per-date shift from the frozen chart (not a `dmc_line_items` column); absent when the chart saved none. */
  shift_by_date?: Record<string, DmcShift | null>
}

export type DriftResult = {
  inSync: boolean
  changedGuardDays: number
  addedGuards: string[]
  removedGuards: string[]
}

export type DriftDateChange = {
  date: string
  /** null = scheduled day-off, or no entry at all, on that side. */
  before: number | null
  after: number | null
  /** Set only when the date moved between day and night. */
  beforeShift?: DmcShift
  afterShift?: DmcShift
}

export type DriftGuardRow = {
  guardId: string
  guardCode: string
  name: string
  shift: string
  /** added = on the chart today but not when it was generated; removed = the
   *  reverse; changed = on both, with different hours or a moved shift. */
  kind: 'added' | 'removed' | 'changed'
  beforeTotal: number | null
  afterTotal: number | null
  /** afterTotal − beforeTotal, treating an absent side as 0. */
  delta: number
  dates: DriftDateChange[]
}

export type DriftReport = DriftResult & {
  /** True when anything at all differs. Wider than `!inSync`: it also catches
   *  a guard whose per-date cells all match but whose stored total does not,
   *  which `inSync` deliberately ignores (that is an aggregation bug, not
   *  drift, and `inSync`'s definition is pinned by computeDrift's tests). */
  hasDrift: boolean
  snapshotTotal: number
  currentTotal: number
  totalDelta: number
  /** False when a date with hours on both sides lacks a shift on either, so day/night was not checked there. */
  shiftsCompared: boolean
  /** Snapshot order first (which is the order the printed chart lists guards,
   *  so you can read down a signed copy alongside), added guards appended. */
  rows: DriftGuardRow[]
}

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v ?? 0)
  return Number.isFinite(n) ? n : 0
}

const round2 = (n: number): number => Math.round(n * 100) / 100

function sameHours(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return a === b
  return Math.abs(a - b) < HOURS_EPSILON
}

/** A missing key and an explicit null both mean "no hours that day". */
function cell(map: Record<string, number | null> | null | undefined, date: string): number | null {
  const v = map?.[date]
  return v == null ? null : num(v)
}

function unionDates(
  a: Record<string, number | null> | null | undefined,
  b?: Record<string, number | null> | null,
): string[] {
  return [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].sort()
}

/** "REYES, Juan D." — matches the name columns on the chart itself. */
function guardName(last?: string | null, first?: string | null, mi?: string | null): string {
  const l = (last ?? '').trim()
  const rest = [(first ?? '').trim(), (mi ?? '').trim() ? `${(mi ?? '').trim()}.` : '']
    .filter(Boolean)
    .join(' ')
  if (!l) return rest
  return rest ? `${l}, ${rest}` : l
}

export function buildDriftReport(snapshot: DriftSnapshotRow[], current: DmcAggregate): DriftReport {
  const snapById = new Map(snapshot.map((r) => [r.guard_id, r]))
  const curById = new Map(current.guards.map((g) => [g.guardId, g]))

  const addedGuards = [...curById.keys()].filter((id) => !snapById.has(id))
  const removedGuards = [...snapById.keys()].filter((id) => !curById.has(id))

  let changedGuardDays = 0
  let shiftsCompared = true
  const rows: DriftGuardRow[] = []

  // Changed + removed, walked in snapshot order.
  for (const [id, snap] of snapById) {
    const cur = curById.get(id)
    const changes: DriftDateChange[] = []
    for (const d of unionDates(snap.by_date, cur?.byDate)) {
      const before = cell(snap.by_date, d)
      const after = cur ? cell(cur.byDate, d) : null
      const beforeShift = snap.shift_by_date?.[d]
      const afterShift = current.recordedShifts[id]?.[d]
      // A shift not recorded on either side is never a difference.
      if (before !== null && after !== null && !(beforeShift && afterShift)) shiftsCompared = false
      const moved = beforeShift && afterShift && beforeShift !== afterShift ? { beforeShift, afterShift } : null
      if (sameHours(before, after) && !moved) continue
      changes.push({ date: d, before, after, ...moved })
      // Overlapping guards only — a removed guard's dates are reported on its
      // row but must not inflate this count (pinned by computeDrift's tests).
      if (cur) changedGuardDays++
    }

    const beforeTotal = round2(num(snap.total))

    if (!cur) {
      rows.push({
        guardId: id,
        guardCode: snap.guard_code ?? '',
        name: guardName(snap.last_name, snap.first_name, snap.mi),
        shift: snap.shift ?? '',
        kind: 'removed',
        beforeTotal,
        afterTotal: null,
        delta: round2(-beforeTotal),
        dates: changes,
      })
      continue
    }

    const afterTotal = round2(num(cur.total))
    if (changes.length === 0 && sameHours(beforeTotal, afterTotal)) continue

    rows.push({
      guardId: id,
      guardCode: cur.guardCode || (snap.guard_code ?? ''),
      name: guardName(cur.last, cur.first, cur.mi) || guardName(snap.last_name, snap.first_name, snap.mi),
      shift: cur.shift || (snap.shift ?? ''),
      kind: 'changed',
      beforeTotal,
      afterTotal,
      delta: round2(afterTotal - beforeTotal),
      dates: changes,
    })
  }

  // Added, in current (chart) order.
  for (const id of addedGuards) {
    const cur = curById.get(id)!
    const afterTotal = round2(num(cur.total))
    rows.push({
      guardId: id,
      guardCode: cur.guardCode,
      name: guardName(cur.last, cur.first, cur.mi),
      shift: cur.shift,
      kind: 'added',
      beforeTotal: null,
      afterTotal,
      delta: afterTotal,
      dates: unionDates(cur.byDate)
        .map((d) => ({ date: d, before: null, after: cell(cur.byDate, d) }))
        .filter((c) => c.after !== null),
    })
  }

  const snapshotTotal = round2(snapshot.reduce((s, r) => s + num(r.total), 0))
  const currentTotal = round2(current.guards.reduce((s, g) => s + num(g.total), 0))

  return {
    inSync: addedGuards.length === 0 && removedGuards.length === 0 && changedGuardDays === 0,
    changedGuardDays,
    addedGuards,
    removedGuards,
    hasDrift: rows.length > 0,
    snapshotTotal,
    currentTotal,
    totalDelta: round2(currentTotal - snapshotTotal),
    shiftsCompared,
    rows,
  }
}

export function computeDrift(snapshot: DriftSnapshotRow[], current: DmcAggregate): DriftResult {
  const { inSync, changedGuardDays, addedGuards, removedGuards } = buildDriftReport(snapshot, current)
  return { inSync, changedGuardDays, addedGuards, removedGuards }
}
