// lib/doc201/measured-flow.ts
//
// ⚠️ SCOPE CHANGE (plan R7-3 / R9-9). The clinic capacity planner no longer runs on the per-DOCUMENT event counts below
// (measureFlow / toFlowEvents / isHandRenewal): its unit is a GUARD clinic episode over APE + Chest PA, measured by
// lib/doc201/clinic-planner.ts (measureClinicFlow) from doc201_clinic_flow, which reconstructs each guard's expiry timeline
// from the renewal events. This file keeps the shared MeasuredFlow shape, the copy the panel states
// (describeRateSource) and the per-document helpers (the hand-renewal rule's TS twin stays pinned by its tests).
// Read the rest of this header as the history of why newly_expired / net are not what they look like.
//
// Measured clinic inflow and clearance from the document event ledger (§3e
// item 12). Pure — no Supabase, no clock; the caller hands over the raw event
// days. Vitest-covered.
//
// ⚠️ THE TRAP THIS MODULE EXISTS TO AVOID. The obvious source for "how fast is
// work arriving" is the history table's month-over-month Change. It is the
// wrong number: Change is NET — renewals already cancelled against new expiries
// inside it — and the capacity planner models clearance separately. Feeding a
// net figure in as "inflow" double-counts the clearance the simulation is
// itself performing, and the planner then reports a clearance date that cannot
// happen.
//
// `employee_document_events` carries the honest split:
//
//   kind='newly_expired'  → a document crossed into the backlog. INFLOW.
//   kind='renewed'        → a document was renewed. CLEARANCE.
//   kind='manual_edit'    → a person changed an expiry date on the HR Documents
//                           tab. CLEARANCE when it is a HAND RENEWAL (an expired
//                           document whose expiry was moved into the future, see
//                           isHandRenewal); any other hand edit (typo fix on a
//                           valid document, shortening, past → past, Added,
//                           Cleared) is neither.
//   kind='new_record'     → an import wrote a row that did not exist. Neither:
//                           it is bookkeeping, not a document changing state,
//                           and 16,181 of them landed in one week of backfill.
//
// So: inflow = newly_expired, clearance = renewed + hand renewals, and `net` is derived here
// only so the panel can SAY what the gross figures net out to — never so a
// caller can feed the net back in as inflow.

import { phtDateOf } from '@/lib/datetime/pht'

/** Event kinds this module MEASURES. `new_record` is deliberately absent. */
export const MEASURED_FLOW_KINDS = ['newly_expired', 'renewed'] as const
export type MeasuredFlowKind = (typeof MEASURED_FLOW_KINDS)[number]

/** Event kinds the loader must READ: the two flow kinds plus `manual_edit`, of which only hand renewals are
 *  kept (and mapped to `renewed`) by toFlowEvents. */
export const MEASURED_FLOW_READ_KINDS = [...MEASURED_FLOW_KINDS, 'manual_edit'] as const

/**
 * Is this hand edit a RENEWAL of an expired document? The TS twin of the SQL arm in migration
 * 20261104153000_doc201_manual_edit_renewals.sql (doc201_expired_counts_asof / doc201_expired_backlog_by_detachment):
 *   kind = 'manual_edit' AND old_expiry < D AND new_expiry >= D, D = the edit's Manila calendar day.
 * 'YYYY-MM-DD' strings compare correctly as text. NULL old (Added) or new (Cleared) is never a renewal.
 * Keep the two in step: the capacity planner's clearance must match what the expired history nets out.
 */
export function isHandRenewal(
  oldExpiry: string | null | undefined,
  newExpiry: string | null | undefined,
  day: string,
): boolean {
  if (!oldExpiry || !newExpiry) return false
  return oldExpiry < day && newExpiry >= day
}

/** A raw `employee_document_events` row as the loader reads it. */
export interface RawFlowRow {
  kind: string
  /** ISO timestamp the event was stamped. */
  created_at: string
  old_expiry?: string | null
  new_expiry?: string | null
}

/** Rows -> flow events. `newly_expired` / `renewed` pass through; a `manual_edit` that is a hand renewal
 *  (judged on the edit's PHT day) becomes a `renewed`; every other row is dropped. */
export function toFlowEvents(rows: readonly RawFlowRow[]): FlowEvent[] {
  const out: FlowEvent[] = []
  for (const r of rows) {
    const day = phtDateOf(r.created_at)
    if (r.kind === 'newly_expired' || r.kind === 'renewed') out.push({ kind: r.kind, day })
    else if (r.kind === 'manual_edit' && isHandRenewal(r.old_expiry, r.new_expiry, day)) {
      out.push({ kind: 'renewed', day })
    }
  }
  return out
}

export interface FlowEvent {
  kind: MeasuredFlowKind
  /** PHT calendar date the event was recorded, 'YYYY-MM-DD'. */
  day: string
}

export interface MeasuredFlow {
  /** Documents that lapsed during the observed window. */
  inflow: number
  /** Documents renewed during it. */
  clearance: number
  /** `inflow - clearance`. Positive = the pile grew. Reported, never fed back
   *  in as a rate — see the header. */
  net: number
  /** First and last day an event was seen, or null when there were none. */
  firstDay: string | null
  lastDay: string | null
  /** Days spanned, inclusive. 0 when there were no events. */
  observedDays: number
  /** Documents per week, derived from the observed span. Null when the span is
   *  too short to divide by — a rate from three days of data is a guess with a
   *  decimal point on it. */
  inflowPerWeek: number | null
  clearancePerWeek: number | null
  /** Planner only (measureClinicFlow): observed clearances per full 7-day bucket ending today, oldest first. The
   *  sparkline's data. Absent on the per-document measureFlow. */
  weekly?: Array<{ weekStart: string; clearances: number }>
}

/** Minimum observed span before a weekly rate is reported at all. Two weeks:
 *  the 201 import runs biweekly, so a shorter window can miss an entire
 *  import's worth of newly_expired events and read as a lull. */
export const MEASURED_FLOW_MIN_DAYS = 14

/** Inclusive day span between two 'YYYY-MM-DD' strings. Pure string/UTC
 *  arithmetic on noon-anchored dates — no timezone exposure (lint:tz idiom). */
function daysBetweenInclusive(from: string, to: string): number {
  const a = Date.parse(`${from}T12:00:00Z`)
  const b = Date.parse(`${to}T12:00:00Z`)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0
  return Math.floor((b - a) / 86_400_000) + 1
}

export function measureFlow(events: readonly FlowEvent[]): MeasuredFlow {
  let inflow = 0
  let clearance = 0
  let firstDay: string | null = null
  let lastDay: string | null = null

  for (const e of events) {
    if (e.kind === 'newly_expired') inflow += 1
    else if (e.kind === 'renewed') clearance += 1
    else continue
    if (firstDay === null || e.day < firstDay) firstDay = e.day
    if (lastDay === null || e.day > lastDay) lastDay = e.day
  }

  const observedDays = firstDay && lastDay ? daysBetweenInclusive(firstDay, lastDay) : 0
  const rate = (n: number) =>
    observedDays >= MEASURED_FLOW_MIN_DAYS ? Math.round((n / observedDays) * 7 * 10) / 10 : null

  return {
    inflow,
    clearance,
    net: inflow - clearance,
    firstDay,
    lastDay,
    observedDays,
    inflowPerWeek: rate(inflow),
    clearancePerWeek: rate(clearance),
  }
}

/** Which rate the capacity planner actually ran on — the panel states this
 *  verbatim, because a projection whose input is invisible is a number the
 *  reader has to trust rather than check. */
export type CapacityRateSource = 'measured' | 'assumed'

export function describeRateSource(
  source: CapacityRateSource,
  flow: MeasuredFlow | null,
  assumed: number,
): string {
  if (source === 'measured' && flow?.clearancePerWeek != null) {
    return (
      `Rate MEASURED: ${flow.clearancePerWeek} guards a week (observed clearances, as recorded) over the ` +
      `${flow.observedDays} days from ${flow.firstDay} to ${flow.lastDay}` +
      (flow.inflowPerWeek != null ? ` (against ${flow.inflowPerWeek} guards a week newly overdue)` : '')
    )
  }
  if (source === 'measured') {
    return (
      `Rate ASSUMED (${assumed} guards a week): the event ledger has fewer than ` +
      `${MEASURED_FLOW_MIN_DAYS} days of APE / Chest PA history, which is too short to divide into a weekly rate.`
    )
  }
  return `Rate ASSUMED: ${assumed} guards a week, your figure — not measured from the ledger.`
}
