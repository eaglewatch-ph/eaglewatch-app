// lib/detachments/coverage.ts
// Live staffing coverage, POOLED (spec docs/superpowers/specs/2026-10-09-sub-detachments-design.md §4/§6.1).
// getCoverageForDetachments is the hub every live staffing consumer reads: authorized = neededToday (IDOF
// day + night for today, permanent + temporary jointly clamped per shift — invariant #3: a store no permanent IDOF covers
// reads its saved ds_count/ns_count through the countLedgerForStore stand-in, so it is no longer grey),
// on duty per D3 (lib/staffing/on-duty.ts), for a main + its live subs as ONE pool. A sub returns kind: 'pooled'
// and never carries a verdict of its own.
//
// NOTE: the "Understaffed" masterlist preset does not recompute here — it reads the hourly
// detachment_coverage_health snapshot (see apply-filters.ts / bulk-actions.ts / export-loader.ts). This module also
// holds the pure coverageHealth / coverageStatus functions.

import { countLedgerForStore, requiredGuardsForDate } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { loadPermanentCoverage } from '@/lib/idof/permanent-coverage'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import type { IdofEntry } from '@/types/master-lists'
import { computePoolFigures, type PoolFigures } from '@/lib/demand/relievers'
import { buildPoolAtom, type PoolAtom } from '@/lib/demand/pool-inputs'
import { resolvePools } from '@/lib/detachments/pools'
import { staffCounts, type StaffRow } from '@/lib/staffing/on-duty'
import { loadMainOfficeId, loadOverdueGuardIds, OVERDUE_RELEVANT_STATUSES } from '@/lib/staffing/on-duty-loaders'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

// Authorized posts today — the EFFECTIVE count (permanent + temporary, jointly
// clamped per shift): an augmentation adds posts, a temporary reduction removes
// them (owner decision 2026-09-24 — every operational staffing verdict judges
// against permanent + temporary). Callers pass the COUNT ledger (countLedgerForStore), so a saved-count store is not 0.
// Feeds the coverage-health snapshot (map pins, "understaffed" / "critically short" presets), the guard-movement coverage
// cells and the public feed; equals the Command Drawer's headcount card
// (detachment-stat-cards.tsx: ds+dsAug+ns+nsAug) so a pin's colour can never
// disagree with the drawer (spec §10 / #4). Billing stays permanent-only
// elsewhere — this is not a billed figure.
export function authorizedTodayFromIdofs(idofs: IdofEntry[], today: string): number {
  if (idofs.length === 0) return 0
  return requiredGuardsForDate(idofs, today)
}

// 'pooled' = a sub-detachment: its verdict lives on the main's entry (spec §4/§8), so a sub never gets a colour of its own.
export type CoverageHealth = 'green' | 'amber' | 'red' | 'grey' | 'pooled'

// Tunable (spec §10): a "short" detachment staffed at >= this fraction of
// authorized is amber (materially staffed); below it (or zero) is red (critical).
export const AMBER_FLOOR_RATIO = 0.5

/**
 * Map (authorized, onDuty) → coverage health colour for the map pin.
 * Pure — unit-tested. Mirrors the Command Drawer headcount tones:
 *   green ⟺ drawer "ok" (surplus >= 0), amber/red ⟺ drawer "short".
 *   grey  ⟺ no authorized strength (drawer shows no authorized card).
 */
export function coverageHealth(authorized: number, onDuty: number): { health: Exclude<CoverageHealth, 'pooled'>; gap: number } {
  if (authorized <= 0) return { health: 'grey', gap: 0 }
  if (onDuty >= authorized) return { health: 'green', gap: 0 }
  const gap = authorized - onDuty
  if (onDuty === 0 || onDuty / authorized < AMBER_FLOOR_RATIO) return { health: 'red', gap }
  return { health: 'amber', gap }
}

export type CoverageState = 'short' | 'covered' | 'na'

/**
 * Badge state for one detachment's today-coverage. `na` = no IDOF authorized
 * (don't show a badge), `covered` = on-duty ≥ authorized, `short` = the gap.
 * Pure — unit-tested.
 */
export function coverageStatus(authorized: number, onDuty: number): { state: CoverageState; gap: number } {
  if (authorized <= 0) return { state: 'na', gap: 0 }
  if (onDuty >= authorized) return { state: 'covered', gap: 0 }
  return { state: 'short', gap: authorized - onDuty }
}

// ───────────────────────── Pool-aware coverage (spec §4, §6.1) ─────────────────────────

export type CoverageFigures = {
  authorized: number          // neededToday (§4: Σ_S max(0, permS+tempS), pooled)
  onDuty: number              // D3
  incoming: number            // D4
  relievers?: PoolFigures     // when opts.withRelievers
  atom?: PoolAtom             // when opts.withRelievers
}

/**
 * One entry per REQUESTED id. A main (or an unlinked / terminated detachment) is `own`: the pooled figures of
 * itself plus its live subs. A live sub is `pooled`: its own posts/staff for display only, never a verdict, plus
 * the main's pooled figures.
 *
 * SCOPE (spec §8): this returns COUNTS and ids only, never employee rows. `memberIds` / `subIds` on an `own`
 * entry, and a `pooled` entry's `pool` figures, can include detachments OUTSIDE the caller's scope (a viewer
 * who reaches only the sub still gets the main's counts). Consumers decide what to render with
 * `poolVisibility` (lib/detachments/pools.ts): a sub-only viewer sees `own` plus "pooled with <main>", never
 * `pool`. Consumers must never fetch or render rows by `memberIds` — rows and writes keep the caller's original
 * id set.
 */
export type CoverageEntry =
  | ({ kind: 'own'; detachmentId: string; mainId: string; memberIds: string[]; subIds: string[] } & CoverageFigures)
  | {
      kind: 'pooled'; detachmentId: string; mainId: string; mainName: string
      own: { authorized: number; onDuty: number; incoming: number }   // the sub's own posts/staff — display only, never a verdict
      pool: CoverageFigures                                           // the main's pooled figures — admin-only surfaces, or viewers who can see the main
    }

export function coverageFiguresOf(e: CoverageEntry): CoverageFigures {
  return e.kind === 'own' ? e : e.pool
}

function groupBy<T>(rows: readonly T[], key: (r: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>()
  for (const r of rows) {
    const k = key(r)
    const list = m.get(k)
    if (list) list.push(r)
    else m.set(k, [r])
  }
  return m
}

/**
 * The hub every live staffing consumer reads: coverage per requested detachment, pooled (main + live subs).
 * Posts and staff of every pool member are fetched (also members outside `detIds`) so the main's figures are
 * the same whichever member the caller asked about; each pool's atom is built from ITS members' rows only.
 * Throws on any read error (selectAllInChunks / loaders propagate them) — never a short, silent result.
 */
export async function getCoverageForDetachments(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
  supabase: any,
  detIds: string[],
  today: string,
  opts: { withRelievers?: boolean } = {},
): Promise<Map<string, CoverageEntry>> {
  const out = new Map<string, CoverageEntry>()
  const requested = Array.from(new Set(detIds.filter(Boolean)))
  if (requested.length === 0) return out
  const { pools, poolOf, rowsById } = await resolvePools(supabase, requested, today)

  // Every member of every pool a requested id belongs to, plus every requested id (terminated ones are not in poolOf).
  // Iterate the REQUESTED ids: `pools` may hold pools the caller never asked for.
  const touched = new Set<string>(requested)
  for (const id of requested) {
    const mainId = poolOf.get(id)
    const pool = mainId ? pools.get(mainId) : undefined
    if (pool) for (const m of pool.memberIds) touched.add(m)
  }
  const memberIds = Array.from(touched)

  const [idofRows, staffRows, mainOfficeId, permanentCoverage] = await Promise.all([
    selectAllInChunks<IdofEntry>(memberIds, (chunk) =>
      supabase.from('idof_entries').select('*').in('detachment_id', chunk)
        .lte('start_date', today).or(`end_date.is.null,end_date.gte.${today}`)),
    // lint:employee-columns — the column list must stay a string literal at the read site.
    selectAllInChunks<StaffRow>(memberIds, (chunk) =>
      supabase.from('employees').select('id, detachment_id, status, employee_type')
        .in('detachment_id', chunk).not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)),
    loadMainOfficeId(supabase),
    // (b) the IDOF read above is date-filtered (rows valid today), so "is the store covered" is the date-free permanent read.
    loadPermanentCoverage(supabase, memberIds),
  ])
  const overdueIds = await loadOverdueGuardIds(
    supabase, staffRows.filter((s) => OVERDUE_RELEVANT_STATUSES.has(s.status)).map((s) => s.id))

  // The COUNT ledger per member: its IDOF rows plus the saved-count stand-in for an active store no permanent IDOF covers
  // (CLAUDE.md invariant #3), bounded by the store's start_date. The pool atom and the sub's own figure both read it.
  const realByDet = groupBy(idofRows, (r) => r.detachment_id)
  const idofByDet = new Map<string, IdofEntry[]>()
  for (const m of memberIds) {
    const rows = realByDet.get(m) ?? []
    const d = rowsById.get(m)
    idofByDet.set(m, d ? countLedgerForStore(rows, { id: m, ds_count: d.ds_count, ns_count: d.ns_count, status: d.status, start_date: d.start_date }, permanentCoverage.has(m)) : rows)
  }
  const staffByDet = groupBy(staffRows, (r) => r.detachment_id ?? '')

  const figuresFor = (mainId: string, members: string[], ratio: string | null): CoverageFigures => {
    // buildPoolAtom does not filter: hand it only this pool's members' rows.
    const atom = buildPoolAtom({
      mainId, memberIds: members, relieverRatio: ratio,
      idofRows: members.flatMap((m) => idofByDet.get(m) ?? []),
      staff: members.flatMap((m) => staffByDet.get(m) ?? []),
      overdueIds, mainOfficeId, today,
    })
    const f = computePoolFigures(atom)
    return {
      authorized: f.neededToday, onDuty: f.onDuty, incoming: f.incoming,
      ...(opts.withRelievers ? { relievers: f, atom } : {}),
    }
  }

  const poolFigures = new Map<string, CoverageFigures>()
  for (const id of requested) {
    const mainId = poolOf.get(id) ?? id
    const pool = pools.get(mainId)
    const members = pool?.memberIds ?? [id]
    let pf = poolFigures.get(mainId)
    if (!pf) {
      // D2: the MAIN's ratio governs the whole pool. Only a detachment with no pool (terminated / unresolved) uses its own row.
      pf = figuresFor(mainId, members, pool ? pool.relieverRatio : (rowsById.get(id)?.reliever_ratio ?? null))
      poolFigures.set(mainId, pf)
    }
    if (mainId === id || !pool) {
      out.set(id, { kind: 'own', detachmentId: id, mainId, memberIds: members, subIds: pool?.subIds ?? [], ...pf })
    } else {
      const ownStaff = staffCounts(staffByDet.get(id) ?? [], { overdueIds, mainOfficeId })
      out.set(id, {
        kind: 'pooled', detachmentId: id, mainId, mainName: pool.mainName,
        own: { authorized: authorizedTodayFromIdofs(idofByDet.get(id) ?? [], today), onDuty: ownStaff.onDuty, incoming: ownStaff.incoming },
        pool: pf,
      })
    }
  }
  return out
}
