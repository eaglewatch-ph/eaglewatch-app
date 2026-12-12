// app/dashboard/admin/deployment/guard-movement/tracker/backfill.ts
//
// PURE helpers for the "File missing record" backfill action — filing the
// guard_movement_reports row that a status-only out-guard is missing (the
// roster-reseed orphan cohort; see the 2026-08-12 movement-backfill spec).
// No React / Supabase / Next.js imports — fully unit-testable.

import { REQUIRES_END } from '@/lib/movements/payload'
import { EMPLOYEE_OUT_GUARD_TRACKER_STATUSES } from '@/lib/employee-statuses'
import type { MarkReturnTarget } from './mark-returned'

/** Which evidence supplied the prefilled effective date. */
export type BackfillSource = 'awol_case' | 'status_audit'

/** The only movement types this surface may file: the 13 out-guard tracker
 *  statuses (they are 1:1 with movement types). Server-enforced in
 *  bulkBackfillMovements — this dialog is NOT a free-form filing surface,
 *  which is also why filing `awol_unverified` is acceptable here despite
 *  NON_FILABLE_MOVEMENT_TYPES excluding it from quick-file (the type is
 *  locked to the guard's current status; nothing is chosen). */
export const BACKFILLABLE_STATUSES = new Set<string>(EMPLOYEE_OUT_GUARD_TRACKER_STATUSES)

/** A selected status-only row, carrying everything both bulk bars need.
 *  Superset of MarkReturnTarget so the same selection Map drives both the
 *  "Mark returned (AO)" and "File missing records" actions. */
export type BackfillTarget = MarkReturnTarget & {
  /** The guard's current employees.status == the movement type to file. */
  movementType: string
  /** Status-audit date (Row.out_since) — for the notes text. */
  outSince: string | null
  prefillEffectiveDate: string | null
  prefillSource: BackfillSource | null
}

/** One row of the server action's input — dates as edited in the dialog. */
export type BackfillFiling = {
  guardId: string
  detachmentId: string
  movementType: string
  effectiveDate: string
  expectedReturn: string | null
  notes: string
}

/** Per-guard result — same shape as MarkReturnGuardResult so
 *  summarizeMarkReturned works on it unchanged. */
export type BackfillRowResult = { guardId: string; ok: boolean; error?: string }

/**
 * Evidence-ranked effective-date prefill:
 *   1. awol_cases.last_duty_date (any case, newest first) — the guard's actual
 *      last day on post, best evidence available;
 *   2. the status-audit date (Row.out_since) — when the status flipped, which
 *      for reseed orphans is the reseed run date (known-imprecise fallback).
 */
export function backfillPrefill(
  outSince: string | null,
  awolLastDuty: string | null | undefined,
): { effectiveDate: string | null; source: BackfillSource | null } {
  if (awolLastDuty) return { effectiveDate: awolLastDuty, source: 'awol_case' }
  if (outSince) return { effectiveDate: outSince, source: 'status_audit' }
  return { effectiveDate: null, source: null }
}

const SOURCE_LABEL: Record<BackfillSource, string> = {
  awol_case: 'AWOL case last duty date',
  status_audit: 'status change date',
}

/** Human-readable chip text for the evidence source. */
export function backfillSourceLabel(source: BackfillSource): string {
  return SOURCE_LABEL[source]
}

/**
 * Auto-generated notes for a backfilled movement. Records provenance so the
 * row is never mistaken for a contemporaneous filing.
 */
export function backfillNotes(
  outSince: string | null,
  source: BackfillSource | null,
  extraNote?: string,
): string {
  const fragments = ['Backfilled — status existed without a movement record (roster reseed)']
  if (outSince) fragments.push(`status since ${outSince}`)
  if (source) fragments.push(`effective date from ${SOURCE_LABEL[source]}`)
  let out = fragments.join('; ') + '.'
  if (extraNote?.trim()) out += ` ${extraNote.trim()}`
  return out
}

/** True when the movement type requires an expected_return (the 8 leaves +
 *  suspended + under_investigation — mirrors parseMovementPayload). */
export function requiresEndDate(movementType: string): boolean {
  return REQUIRES_END.has(movementType)
}

/**
 * Validation shared by the dialog (disables Confirm) and the server action
 * (rejects a crafted request). Returns a user-facing problem, or null when
 * the filing is submittable. Mirrors parseMovementPayload's date rules so a
 * dialog-valid row can't bounce at the parse layer.
 */
export function filingProblem(
  movementType: string,
  effectiveDate: string,
  expectedReturn: string | null,
): string | null {
  if (!effectiveDate) return 'Effective date is required.'
  if (requiresEndDate(movementType) && !expectedReturn) {
    return 'End date is required for this movement type.'
  }
  if (expectedReturn && expectedReturn < effectiveDate) {
    return 'End date must be on or after the effective date.'
  }
  return null
}

/** Split targets into fileable vs no-detachment (a movement row requires a
 *  detachment_id — mirrors partitionMarkReturnTargets). */
export function partitionBackfillTargets(targets: BackfillTarget[]): {
  fileable: BackfillTarget[]
  skipped: BackfillTarget[]
} {
  const fileable: BackfillTarget[] = []
  const skipped: BackfillTarget[] = []
  for (const t of targets) {
    if (t.detachmentId) fileable.push(t)
    else skipped.push(t)
  }
  return { fileable, skipped }
}
