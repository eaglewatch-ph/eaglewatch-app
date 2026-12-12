// Client-safe export-row shape + column map + pure row mappers for the Discipline
// Cases workbench. Lives here (not in export-loader.ts) so the client "Export
// selected" bulk action can import the mappers without pulling in the server-only
// queries.ts. export-loader.ts re-exports these for its existing importers.

import type { ColumnDef } from '@/lib/dashboard/csv-export'
import type { DeviationCaseRow, RbtdCaseRow, NudgeInfo, GuardExperienceInfo } from './types'
import { formatCaseDate } from './case-status'
import { deviationExplanationHref, rbtdExplanationHref } from './explanation-href'

/** CSV cell for a guard's experience: '' when not in the map, 'unknown' when the
 *  guard has no usable start date (matches the employees-list convention — do NOT
 *  render a start-unknown guard as "0.0 yrs"), else years to 1dp. */
function experienceCsvCell(guardId: string | null, experienceYears?: Record<string, GuardExperienceInfo>): string {
  if (!guardId) return ''
  const e = experienceYears?.[guardId]
  if (e == null) return ''
  return e.hasStart ? e.years.toFixed(1) : 'unknown'
}

export type DisciplineExportRow = {
  type: string
  guard: string
  guard_code: string
  /** Guard's contact number (employees.contact_number) as stored, or ''. */
  contact: string
  detachment: string
  deviation_or_violations: string
  source_or_status: string
  blotter: string
  /** Public URL of the guard's uploaded written explanation (hard copy), or ''. */
  guard_explanation: string
  filed_date: string
  /** Name of whoever filed/submitted the case, or ''. */
  filed_by: string
  last_nudged: string
  /** Years of experience (v_guard_experience_days, EW days -> years), 1dp;
   *  'unknown' when the guard has no usable start date; '' when not in the map. */
  experience_yrs: string
}

export const exportFilename = 'discipline-cases'

export const exportColumns: ColumnDef<DisciplineExportRow>[] = [
  { label: 'Type', field: 'type' },
  { label: 'Guard', field: 'guard' },
  { label: 'Guard Code', field: 'guard_code' },
  { label: 'Contact Number', field: 'contact' },
  { label: 'Detachment', field: 'detachment' },
  { label: 'Deviation / Violations', field: 'deviation_or_violations' },
  { label: 'Source / Status', field: 'source_or_status' },
  { label: 'Blotter', field: 'blotter' },
  // Mirrors the on-screen table grouping (IAS form → Guard explanation). The
  // cell is an ABSOLUTE link to the attachment viewing route (the file is private; opening it needs a signed-in session that may see the case).
  { label: 'Guard Explanation', field: 'guard_explanation' },
  { label: 'Filed / Effective', field: 'filed_date' },
  { label: 'Filed By', field: 'filed_by' },
  { label: 'Last nudged', field: 'last_nudged' },
  { label: 'Experience (yrs)', field: 'experience_yrs' },
]

export function mapDeviationRows(rows: DeviationCaseRow[], nudgeMap?: Record<string, NudgeInfo>, experienceYears?: Record<string, GuardExperienceInfo>, origin = ''): DisciplineExportRow[] {
  return rows.map((r) => ({
    type: 'Manpower Deviation',
    guard: r.guardName, guard_code: r.guardCode ?? '', contact: r.guardContactNumber ?? '', detachment: r.detachmentName,
    deviation_or_violations: r.deviation, source_or_status: r.source,
    blotter: r.blotterCaseNo ?? '', guard_explanation: deviationExplanationHref(r, origin) ?? '',
    filed_date: r.filedAt ? r.filedAt.slice(0, 10) : '', filed_by: r.filedByName ?? '',
    last_nudged: (r.iasId && nudgeMap?.[r.iasId]) ? formatCaseDate(nudgeMap[r.iasId].at) : '',
    experience_yrs: experienceCsvCell(r.guardId, experienceYears),
  }))
}

export function mapRbtdRows(rows: RbtdCaseRow[], experienceYears?: Record<string, GuardExperienceInfo>, origin = ''): DisciplineExportRow[] {
  return rows.map((r) => ({
    type: 'RBTD',
    guard: r.guardName, guard_code: r.guardCode ?? '', contact: r.guardContactNumber ?? '', detachment: r.detachmentName,
    deviation_or_violations: `${r.violationCount ?? 0}/4`, source_or_status: r.reviewStatus,
    blotter: r.iasBlotter ?? '', guard_explanation: rbtdExplanationHref(r, origin) ?? '',
    filed_date: r.effectiveDate, filed_by: r.submittedByName ?? '',
    last_nudged: '',
    experience_yrs: experienceCsvCell(r.guardId, experienceYears),
  }))
}
