import type { Doc201EmployeeLite, Doc201MatchOutcome } from './match'
import type { Doc201CodeNameMismatch, Doc201ParsedRow, Doc201SharedCodes } from './types'

const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v'])

/** Accent-folded lowercase alphabetic tokens (suffixes such as "Jr." dropped). */
function nameTokens(value: string): string[] {
  return value
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((t) => t.length > 0 && !SUFFIXES.has(t))
}

/** True when the file name's surname shares no word with the app's full name.
 *  Deliberately forgiving: it is a "clearly someone else" test, not a match —
 *  swapped order, a missing or doubled comma, accents, "Jr." and first-name typos
 *  all stay quiet because only the SURNAME part of the file name is compared,
 *  against EVERY word of the app name. A name with no surname word, or an app
 *  guard with no name, is never flagged. */
export function isDifferentPerson(fileName: string | null | undefined, appFullName: string | null | undefined): boolean {
  if (!fileName || !appFullName) return false
  const surnamePart = fileName.split(',')[0]
  const surnameTokens = nameTokens(surnamePart).filter((t) => t.length >= 2)
  if (surnameTokens.length === 0) return false
  const appTokens = new Set(nameTokens(appFullName))
  if (appTokens.size === 0) return false
  return surnameTokens.every((t) => !appTokens.has(t))
}

/** Rows that matched a guard BY CODE but carry a clearly different person's name.
 *  matchRow returns on a code hit without comparing names, so if HR reuses a code
 *  for a new person and only that row is in the file, the app's guard silently
 *  gets the other person's dates. Only REPORTS it — matching is untouched
 *  (invariant #16). Counts only the row whose dates are really applied (the one
 *  that survives the per-guard dedupe) and leaves codes already listed in the
 *  shared-code warning to that warning.
 *
 *  `outcomes[i]` is `matchRow(rows[i])`. Sorted by code, numerically. */
export function findCodeNameMismatches(
  rows: readonly Doc201ParsedRow[],
  outcomes: readonly Doc201MatchOutcome[],
  employeesById: ReadonlyMap<string, Doc201EmployeeLite>,
  keptRowByEmployee: ReadonlyMap<string, Doc201ParsedRow>,
  sharedCodes: Doc201SharedCodes,
): Doc201CodeNameMismatch[] {
  const shared = new Set(sharedCodes.groups.map((g) => g.guardCode))
  const out: Doc201CodeNameMismatch[] = []
  rows.forEach((row, i) => {
    const o = outcomes[i]
    if (o.kind !== 'matched' || o.via !== 'code') return
    if (keptRowByEmployee.get(o.employeeId)?.rowIndex !== row.rowIndex) return
    const guardCode = row.guardCode?.trim()
    if (!guardCode || shared.has(guardCode)) return
    const emp = employeesById.get(o.employeeId)
    if (!emp || !isDifferentPerson(row.name, emp.fullName)) return
    out.push({ employeeId: o.employeeId, guardCode, rowIndex: row.rowIndex, fileName: row.name, app: { fullName: emp.fullName, status: emp.status } })
  })
  return out.sort((a, b) => a.guardCode.localeCompare(b.guardCode, 'en', { numeric: true }))
}
