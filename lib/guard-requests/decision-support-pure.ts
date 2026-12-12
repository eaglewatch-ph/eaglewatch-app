// lib/guard-requests/decision-support-pure.ts
//
// Pure projection helpers + return-shape types for the Guard Requests
// decision-support panels. Split out from decision-support.ts so that
// 'use client' components can import the math without dragging in
// `next/headers` (via the server-side Supabase client used by the DB-touching
// helpers in decision-support.ts).
//
// decision-support.ts re-exports everything here, so the existing test path
// and any other importer keeps working unchanged.
//
// Figures follow the §4 contract of the sub-detachments spec (one pool = a main
// + its live subs): the numbers come from computePoolFigures (lib/demand/relievers.ts),
// never from a local copy of the formula.

import type { PoolAtom } from '@/lib/demand/pool-inputs'
import { computePoolFigures } from '@/lib/demand/relievers'

// ── pure projection math ──────────────────────────────────────

export function projectMddbdo(
  args: { R: number; A: number; W: number; K: number; guardsLeaving: number }
): number | null {
  const projA = Math.max(0, args.A - args.guardsLeaving)
  if (args.K <= 0) return null
  const denom = projA + args.W / args.K
  if (denom <= 0) return null
  return args.R / denom
}

/** max(0, neededToday − (onDuty − leaving)). */
export function projectedLackingRegulars(args: { onDutyCount: number; neededToday: number; guardsLeaving: number }): number {
  const remaining = args.onDutyCount - args.guardsLeaving
  return Math.max(0, args.neededToday - remaining)
}

/** Projected cushion = max(0, onDuty − leaving − neededToday); lacking = max(0, relieversNeeded − projected cushion). */
export function projectedLackingRelievers(
  args: { relieversNeeded: number; onDutyCount: number; neededToday: number; guardsLeaving: number },
): number {
  const projectedCushion = Math.max(0, args.onDutyCount - args.guardsLeaving - args.neededToday)
  return Math.max(0, args.relieversNeeded - projectedCushion)
}

// ── return-shape types ────────────────────────────────────────

export type OwnDetachmentSnapshot = {
  kind: 'own'
  poolLabel: string | null        // "Pooled: {main} + n subs" when the figures are a pool's, else null
  onDutyCount: number
  neededToday: number             // Σ_S max(0, permS + tempS)
  cushion: number                 // max(0, onDuty − neededToday)
  relieversNeeded: number         // §4: floor ONCE of the weekly demand net of reductions
  dowReductions: number           // W — today's permanent decreases
  requiredRegularWeek: number     // R — weekly peak of regular posts
  workRestRatio: number           // K; 0 when the main has no ratio
  currentMddbdo: number | null
  relieversExcess: number         // signed: cushion − relieversNeeded
}

export type DetachmentSnapshot =
  | OwnDetachmentSnapshot
  | { kind: 'pooled'; mainName: string }   // the viewer cannot see the main: never the pool's numbers
  | { kind: 'unavailable' }                // no snapshot evidence for the date — never zero figures

/** Atom (a stamped pool row or a legacy row, via readSnapshotAtom) → the panel's figures. */
export function snapshotFromAtom(atom: PoolAtom, poolLabel: string | null): OwnDetachmentSnapshot {
  const f = computePoolFigures(atom)
  return {
    kind: 'own',
    poolLabel,
    onDutyCount: f.onDuty,
    neededToday: f.neededToday,
    cushion: f.cushion,
    relieversNeeded: f.relieversNeeded,
    dowReductions: f.todayRed,
    requiredRegularWeek: f.requiredRegularWeek,
    workRestRatio: f.k ?? 0,
    currentMddbdo: f.mddbdo,
    relieversExcess: f.cushion - f.relieversNeeded,
  }
}

export type GuardDetails = {
  fullName: string
  guardCode: string
  hireDate: string | null         // populated from employees.start_date
  tenureMonths: number
  pastCounts: { last3mo: number; last6mo: number; last12mo: number }
}
