// lib/ai-grammar/coaching-href.ts
//
// The HR guard profile's "UIR AI coaching →" shortcut (3d U1): only for a GUARD employee, and only for a viewer the
// coaching surface is for (uirCoachingAudience: a UIR AI switch on AND the rates scope resolves). A hint — the history
// page's coaching card keeps its own gates. Null hides the link.
import 'server-only'
import { ciRatesAudience, uirCoachingAudience } from '@/lib/ai-grammar/rates-scope'

export async function employeeCoachingHref(employeeType: string | null | undefined, employeeId: string): Promise<string | null> {
  if (employeeType !== 'guard') return null
  if (!(await uirCoachingAudience())) return null
  return `/dashboard/reports/securityassistant/uir/guards/${employeeId}/history#ai-coaching`
}

/** The HR SA profile's "CI AI coaching →" shortcut (3d-2): only for an SA employee, and only for a viewer the CI
 *  rates / coaching surface is for (ciRatesAudience: the CI review switch admits them AND the rates scope resolves).
 *  A hint — the coaching page and its action keep their own gates. Null hides the link. */
export async function employeeCiCoachingHref(employeeType: string | null | undefined, employeeId: string): Promise<string | null> {
  if (employeeType !== 'sa') return null
  if (!(await ciRatesAudience())) return null
  return `/dashboard/reports/securityassistant/critical-incident/stats/sa/${employeeId}/coaching`
}

/** Both HR-profile shortcuts for ONE employee, started together (the page's call site: employee_type and id go in, the two
 *  EmployeeProfile props come out). A guard gets only the UIR link, an SA only the CI link, anything else neither. */
export async function profileCoachingHrefs(
  employeeType: string | null | undefined,
  employeeId: string,
): Promise<{ coachingHref: string | null; ciCoachingHref: string | null }> {
  const [coachingHref, ciCoachingHref] = await Promise.all([
    employeeCoachingHref(employeeType, employeeId),
    employeeCiCoachingHref(employeeType, employeeId),
  ])
  return { coachingHref, ciCoachingHref }
}
