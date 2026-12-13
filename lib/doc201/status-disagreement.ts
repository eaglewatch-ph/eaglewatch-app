import { isPermanentOutStatus, type EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { hasGivenNameEvidence, isDifferentPerson } from './code-name-mismatch'
import type { Doc201EmployeeLite, Doc201MatchOutcome } from './match'
import type { Doc201ParsedRow, Doc201StatusDisagreement } from './types'

type InactiveStatus = (typeof EMPLOYEE_INACTIVE_STATUSES)[number]

// HR's Status text (normalized: lowercase, spaces/hyphens/en-em dashes/underscores
// collapsed to one space, so the app's own label "AWOL — Permanent" reads too) -> the app key. Anything not listed (On Duty, AWOL - Notice
// Sent, Suspended, leaves, ...) is not an exit.
const HR_EXIT_STATUSES: ReadonlyMap<string, InactiveStatus> = new Map([
  ['resigned', 'resigned'],
  ['dismissed', 'dismissed'],
  ['backout', 'backout'],
  ['back out', 'backout'],
  ['awol permanent', 'awol_permanent'],
  ['deceased', 'deceased'],
])

/** The app status key for an HR "permanent exit" Status text, else null. */
export function hrExitStatusKey(fileStatus: string | null | undefined): InactiveStatus | null {
  if (!fileStatus) return null
  const key = fileStatus.trim().toLowerCase().replace(/[\s\-_–—]+/g, ' ').trim()
  return HR_EXIT_STATUSES.get(key) ?? null
}

/** A later own row replaces the kept one unless the kept one is an exit row and the
 *  later row is neither an exit row nor shows the guard's given name: a different
 *  person who only shares the surname must not hide the guard's exit. */
function replacesKeptRow(prev: Doc201ParsedRow, row: Doc201ParsedRow, appFullName: string | null): boolean {
  return !hrExitStatusKey(prev.fileStatus) || !!hrExitStatusKey(row.fileStatus) || hasGivenNameEvidence(row.name, appFullName)
}

/** Guards HR's file says have left, whom the app still has active. Only REPORTS
 *  it: no status is changed, nothing is gated (matching is untouched, invariant
 *  #16). Every matched row is considered, not just the kept row per guard: with
 *  a shared code the kept row (last wins) can be the other person's, and the
 *  guard must still be flagged when their OWN row says they left. A row that
 *  `isDifferentPerson` calls someone else is ignored entirely, so a stranger's
 *  "Resigned" under a reused code never flags the guard. That name test is a
 *  forgiving surname check, not proof of identity (same surname, other given
 *  name passes), so the table shows the app's name for the admin to confirm.
 *
 *  Of a guard's own rows the LATEST one (highest rowIndex, the one the import
 *  keeps) decides: "Resigned" followed by "On Duty" is not flagged. One exception:
 *  a later non-exit row only overrides an earlier exit row when it also looks like
 *  the same person by GIVEN name (`hasGivenNameEvidence`: same word, one letter
 *  off, initials, or swapped order), so a different person with the same surname
 *  and code cannot hide the guard's exit. When the name cannot be judged it
 *  overrides, as before.
 *
 *  `outcomes[i]` is `matchRow(rows[i])`. One entry per guard, sorted by code,
 *  numerically; code-less entries last. */
export function findStatusDisagreements(
  rows: readonly Doc201ParsedRow[],
  outcomes: readonly Doc201MatchOutcome[],
  employeesById: ReadonlyMap<string, Doc201EmployeeLite>,
): Doc201StatusDisagreement[] {
  const latestByEmployee = new Map<string, Doc201ParsedRow>()
  rows.forEach((row, i) => {
    const o = outcomes[i]
    if (o.kind !== 'matched') return
    const emp = employeesById.get(o.employeeId)
    if (!emp || isPermanentOutStatus(emp.status)) return
    if (isDifferentPerson(row.name, emp.fullName)) return
    const prev = latestByEmployee.get(o.employeeId)
    if (!prev || (prev.rowIndex < row.rowIndex && replacesKeptRow(prev, row, emp.fullName))) latestByEmployee.set(o.employeeId, row)
  })
  const out: Doc201StatusDisagreement[] = []
  for (const [employeeId, row] of latestByEmployee) {
    if (!row.fileStatus || !hrExitStatusKey(row.fileStatus)) continue
    const emp = employeesById.get(employeeId)!
    out.push({
      employeeId, guardCode: row.guardCode?.trim() || emp.guardCode?.trim() || null,
      rowIndex: row.rowIndex, fileName: row.name, fileStatus: row.fileStatus.trim(),
      appFullName: emp.fullName, appStatus: emp.status,
    })
  }
  return out.sort((a, b) => {
    if (a.guardCode === null || b.guardCode === null) return a.guardCode === b.guardCode ? a.rowIndex - b.rowIndex : a.guardCode === null ? 1 : -1
    return a.guardCode.localeCompare(b.guardCode, 'en', { numeric: true }) || a.rowIndex - b.rowIndex
  })
}
