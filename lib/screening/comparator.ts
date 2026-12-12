import { ageOnDate } from './age'
import { feetInchesToCm, cmToFeetInches } from './height'
import { educationRank } from './education'
import type { ResolvedScreeningCriteria, ScreenableEmployee, ScreeningResult, ScreeningFieldResult } from './types'
function fmtFtIn(cm: number | null): string | null {
  const fi = cmToFeetInches(cm)
  return fi ? `${fi.feet}'${fi.inches}"` : null
}
/**
 * Evaluate an employee against resolved screening criteria.
 * - A check is `applicable` only if its criterion is set.
 * - `dataMissing` => applicable but the employee lacks the datum (fails, shown distinctly).
 * - overall `pass` = every applicable check passes AND no dataMissing.
 */
export function screenEmployee(
  emp: ScreenableEmployee, c: ResolvedScreeningCriteria, opts: { asOf: string },
): ScreeningResult {
  const results: ScreeningFieldResult[] = []
  // AGE
  {
    const applicable = c.min_age != null || c.max_age != null
    const age = ageOnDate(emp.birth_date, opts.asOf)
    let pass = true, dataMissing = false, reason: string | null = null
    if (applicable) {
      if (age == null) { dataMissing = true; pass = false; reason = 'No birth date on file' }
      else {
        if (c.min_age != null && age < c.min_age) { pass = false; reason = `Below minimum age (${age} < ${c.min_age})` }
        if (c.max_age != null && age > c.max_age) { pass = false; reason = `Above maximum age (${age} > ${c.max_age})` }
      }
    }
    const required =
      c.min_age != null && c.max_age != null ? `${c.min_age}–${c.max_age} yrs`
      : c.min_age != null ? `≥ ${c.min_age} yrs`
      : c.max_age != null ? `≤ ${c.max_age} yrs` : null
    results.push({
      key: 'age', applicable, pass: applicable ? pass : true, dataMissing,
      required, actual: age != null ? `${age} yrs` : null, reason: applicable && !pass ? reason : null,
    })
  }
  // HEIGHT
  {
    const applicable = c.min_height_cm != null
    const empCm = feetInchesToCm(emp.height_feet, emp.height_inches)
    let pass = true, dataMissing = false, reason: string | null = null
    if (applicable) {
      if (empCm == null) { dataMissing = true; pass = false; reason = 'No height on file' }
      else if (empCm < (c.min_height_cm as number)) {
        pass = false; reason = `Below minimum height (${fmtFtIn(empCm)} < ${fmtFtIn(c.min_height_cm)})`
      }
    }
    results.push({
      key: 'height', applicable, pass: applicable ? pass : true, dataMissing,
      required: applicable ? `≥ ${fmtFtIn(c.min_height_cm)}` : null,
      actual: empCm != null ? fmtFtIn(empCm) : null, reason: applicable && !pass ? reason : null,
    })
  }
  // EDUCATION
  {
    const applicable = c.min_education != null
    const needRank = educationRank(c.min_education)
    const haveRank = educationRank(emp.educational_attainment)
    let pass = true, dataMissing = false, reason: string | null = null
    if (applicable && needRank != null) {
      if (haveRank == null) { dataMissing = true; pass = false; reason = 'No (recognized) educational attainment on file' }
      else if (haveRank < needRank) { pass = false; reason = `Below minimum education (${emp.educational_attainment})` }
    }
    const isApplicable = applicable && needRank != null
    results.push({
      key: 'education', applicable: isApplicable, pass, dataMissing,
      required: isApplicable ? `≥ ${c.min_education}` : null,
      actual: emp.educational_attainment ?? null, reason: isApplicable && !pass ? reason : null,
    })
  }
  const failures = results.filter((r) => r.applicable && !r.pass)
  return { pass: failures.length === 0, results, failures }
}
