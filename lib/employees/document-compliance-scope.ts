// lib/employees/document-compliance-scope.ts
//
// Single source of truth for "whose required documents does the 201 Missing-docs
// dashboard actually count". Three cohorts sit in `employees` but must NOT land
// on a compliance denominator:
//
//   1. Permanently-out staff        — EMPLOYEE_INACTIVE_STATUSES (already excluded)
//   2. Office / training-only staff — EMPLOYEE_TRAINING_ONLY_STATUSES
//   3. Seeded demo/test fixtures    — guard_code prefixed `TEST`
//
// Kept as ONE pure predicate (rather than three filters spread across the
// loader) so the per-type table, the per-detachment league table, and the
// excluded-count footnote can never disagree on who is in scope.

import { EMPLOYEE_INACTIVE_STATUSES, EMPLOYEE_TRAINING_ONLY_STATUSES } from '@/lib/employee-statuses'

/** Employee shape this module needs — a subset of the `employees` row. */
export type ComplianceScopeEmployee = {
  guard_code?: string | null
  status?: string | null
}

const INACTIVE = new Set<string>(EMPLOYEE_INACTIVE_STATUSES)
const TRAINING_ONLY = new Set<string>(EMPLOYEE_TRAINING_ONLY_STATUSES)

/**
 * Seeded demo/test fixture guards, identified by a `TEST`-prefixed guard_code.
 *
 * Three families exist in prod: `TEST-G0xx` (McDonald's sample stores),
 * `TESTPS-G0xx` (Planet Sports / Foot Locker), `TESTF-G0xx` (Floro shifts).
 * They carry no `employee_document_records` at all, so before this filter each
 * one counted as missing EVERY required document type — 19 fixtures × 7 types
 * of pure noise, plus 13 entirely-phantom rows on the per-detachment ranking
 * (detachments whose whole roster is fixtures).
 *
 * Prefix matching is safe here and verified against prod: every real active
 * guard_code is purely numeric, so `TEST` can never collide with one. (The
 * separate CI e2e seeds use an `E2E-` prefix and never reach prod.)
 */
export function isFixtureGuardCode(guardCode: string | null | undefined): boolean {
  return typeof guardCode === 'string' && guardCode.toUpperCase().startsWith('TEST')
}

/** Office / training-only identity (no guard duties → no 201 document requirement). */
export function isTrainingOnlyStatus(status: string | null | undefined): boolean {
  return status != null && TRAINING_ONLY.has(status)
}

/**
 * True when an employee belongs on the required-document compliance
 * denominator: active workforce, not office/training-only, not a seeded
 * fixture.
 */
export function inDocumentComplianceScope(emp: ComplianceScopeEmployee): boolean {
  if (emp.status != null && INACTIVE.has(emp.status)) return false
  if (isTrainingOnlyStatus(emp.status)) return false
  if (isFixtureGuardCode(emp.guard_code)) return false
  return true
}

export type ComplianceScopeExclusions = {
  /** Seeded demo/test fixture guards dropped (`TEST`-prefixed guard_code). */
  fixtures: number
  /** Office / training-only staff dropped. */
  officeStaff: number
}

/**
 * Partition an active-status employee list into the in-scope rows plus a count
 * of what was dropped and why — so the dashboard can disclose the exclusion
 * instead of silently shrinking its own denominator.
 *
 * Safe to hand the raw employee list: permanently-out rows are dropped without
 * being attributed to either bucket (they were never part of the disclosed
 * denominator), so an inactive fixture can't inflate the fixture count.
 */
export function partitionComplianceScope<T extends ComplianceScopeEmployee>(
  employees: T[],
): { inScope: T[]; excluded: ComplianceScopeExclusions } {
  const inScope: T[] = []
  const excluded: ComplianceScopeExclusions = { fixtures: 0, officeStaff: 0 }
  for (const emp of employees) {
    if (inDocumentComplianceScope(emp)) {
      inScope.push(emp)
      continue
    }
    // Attribute the drop only for cohorts the dashboard discloses; permanently-
    // out staff stay silent (never counted, never surfaced).
    if (emp.status != null && INACTIVE.has(emp.status)) continue
    if (isFixtureGuardCode(emp.guard_code)) excluded.fixtures += 1
    else if (isTrainingOnlyStatus(emp.status)) excluded.officeStaff += 1
  }
  return { inScope, excluded }
}

/**
 * Human-readable disclosure of what the denominator leaves out, or `null` when
 * nothing was excluded. Shown as a footnote so a shrinking "missing" count is
 * never a silent scope change the admin has to reverse-engineer.
 */
export function describeComplianceExclusions(excluded: ComplianceScopeExclusions): string | null {
  const parts: string[] = []
  if (excluded.fixtures > 0) {
    parts.push(`${excluded.fixtures} seeded test ${excluded.fixtures === 1 ? 'fixture' : 'fixtures'}`)
  }
  if (excluded.officeStaff > 0) {
    parts.push(`${excluded.officeStaff} office ${excluded.officeStaff === 1 ? 'staff member' : 'staff'}`)
  }
  if (parts.length === 0) return null
  return `Excludes ${parts.join(' and ')} — not subject to 201 document requirements.`
}
