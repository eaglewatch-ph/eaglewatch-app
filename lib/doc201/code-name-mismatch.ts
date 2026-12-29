import type { Doc201EmployeeLite, Doc201MatchOutcome } from './match'
import type { Doc201CodeNameMismatch, Doc201ParsedRow, Doc201SharedCodes } from './types'

const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v'])

/** Accent-folded lowercase alphabetic tokens (suffixes such as "Jr." dropped). */
export function nameTokens(value: string): string[] {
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

/** Equal, or (both 3+ letters) one insert, delete or substitution apart, so HR's
 *  respelled duplicates ("Kay" for "Kai") still count as the same word. */
export function sameWord(a: string, b: string): boolean {
  if (a === b) return a.length >= 2
  if (a.length < 3 || b.length < 3 || Math.abs(a.length - b.length) > 1) return false
  const [s, l] = a.length <= b.length ? [a, b] : [b, a]
  let i = 0
  while (i < s.length && s[i] === l[i]) i++
  return s.length === l.length ? s.slice(i + 1) === l.slice(i + 1) : s.slice(i) === l.slice(i + 1)
}

/** Positive evidence that a file row is the app guard by GIVEN name, the check
 *  `isDifferentPerson` (surname only) cannot make. With a comma: a given word of
 *  the file name (after the comma) is, or is one letter off, a word of the app name
 *  other than the file's surname words; if the file gives only initials, one of
 *  them is the first letter of such a word. Without a comma: at least two distinct
 *  file words (or a 1-letter initial of an app given word) match distinct app words
 *  (so "Kai Kilo" and "K. Kilo" are "Kilo, Kai K.", "Bo Kilo" is not); when the app
 *  name has a comma, one of them must be an app GIVEN word. Anything it cannot judge (a missing or empty name, no given words on
 *  either side) returns true: forgiving, like `isDifferentPerson`. */
export function hasGivenNameEvidence(fileName: string | null | undefined, appFullName: string | null | undefined): boolean {
  if (!fileName || !appFullName) return true
  const appTokens = nameTokens(appFullName)
  if (appTokens.length === 0) return true
  const comma = fileName.indexOf(',')
  if (comma < 0) {
    const all = [...new Set(nameTokens(fileName))]
    const fileTokens = all.filter((t) => t.length >= 2)
    if (fileTokens.length === 0) return true
    const appComma = appFullName.indexOf(',')
    // An app name with a comma has surname words ("De Kilo, Kai"): a file word
    // may match those, but at least one must hit a GIVEN word too.
    const givenFrom = appComma < 0 ? 0 : nameTokens(appFullName.slice(0, appComma)).length
    const used = new Set<number>()
    let matched = 0
    let givenHit = false
    for (const f of fileTokens) {
      const j = appTokens.findIndex((a, k) => !used.has(k) && sameWord(f, a))
      if (j >= 0) { used.add(j); matched++; if (j >= givenFrom) givenHit = true }
    }
    // A lone initial ("K. Kilo") is the first letter of an unused given word, but
    // only when no full file word went unmatched ("Bo K. Kilo" is someone else).
    const initials = matched === fileTokens.length ? all.filter((t) => t.length === 1) : []
    for (const i of initials) {
      const j = appTokens.findIndex((a, k) => k >= givenFrom && !used.has(k) && a[0] === i)
      if (j >= 0) { used.add(j); matched++; givenHit = true }
    }
    return matched >= 2 && (appComma < 0 || givenHit)
  }
  const surnames = new Set(nameTokens(fileName.slice(0, comma)))
  const given = nameTokens(fileName.slice(comma + 1))
  const appOther = appTokens.filter((t) => !surnames.has(t))
  if (given.length === 0 || appOther.length === 0) return true
  const words = given.filter((t) => t.length >= 2)
  if (words.length > 0) return words.some((w) => appOther.some((a) => sameWord(w, a)))
  return given.some((i) => appOther.some((a) => a[0] === i))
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
