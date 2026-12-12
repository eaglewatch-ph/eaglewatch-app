import type { ResolvedScreeningCriteria, ScreenableEmployee, ScreeningFieldResult } from '@/lib/screening/types'
import { screenEmployee } from '@/lib/screening/comparator'
import { educationRank } from '@/lib/screening/education'

/** A guard whose education sits >= this many levels above the site's min is "over-qualified". */
export const OVERQUALIFIED_EDU_MARGIN = 2

export type DeploymentFitKind = 'ok' | 'misfit' | 'overqualified'

export interface DeploymentFit {
  kind: DeploymentFitKind
  failures: ScreeningFieldResult[]
  /** how many education levels above the site minimum (0 when not applicable). */
  eduMargin: number
  /** true when the site sets at least one criterion (so the verdict is meaningful). */
  hasCriteria: boolean
}

function anyCriterion(c: ResolvedScreeningCriteria): boolean {
  return c.min_age != null || c.max_age != null || c.min_height_cm != null || !!c.min_education
}

export function classifyDeploymentFit(
  emp: ScreenableEmployee,
  criteria: ResolvedScreeningCriteria,
  asOf: string,
): DeploymentFit {
  const hasCriteria = anyCriterion(criteria)
  if (!hasCriteria) return { kind: 'ok', failures: [], eduMargin: 0, hasCriteria: false }

  const screen = screenEmployee(emp, criteria, { asOf })
  if (!screen.pass) {
    return { kind: 'misfit', failures: screen.failures, eduMargin: 0, hasCriteria: true }
  }

  // passes — check over-qualification on education (the only ordinal credential we rank)
  let eduMargin = 0
  if (criteria.min_education) {
    const empRank = educationRank(emp.educational_attainment)
    const minRank = educationRank(criteria.min_education)
    if (empRank != null && minRank != null) eduMargin = empRank - minRank
  }
  if (eduMargin >= OVERQUALIFIED_EDU_MARGIN) {
    return { kind: 'overqualified', failures: [], eduMargin, hasCriteria: true }
  }
  return { kind: 'ok', failures: [], eduMargin, hasCriteria: true }
}
