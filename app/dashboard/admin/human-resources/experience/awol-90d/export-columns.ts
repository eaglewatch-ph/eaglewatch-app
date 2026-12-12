// app/dashboard/admin/human-resources/experience/awol-90d/export-columns.ts
// Client-safe (no server imports): CSV column defs shared by the deep-dive
// page's export links and the export route — same split as the parent page's
// export-columns.ts.
import type { CsvColumn } from '@/lib/csv'
import type { AwolCohortRow, AwolGuardRow, AwolUnitRow } from '@/lib/experience/awol90'

export const AWOL90_GUARD_CSV_COLUMNS: CsvColumn<AwolGuardRow>[] = [
  { header: 'Name', accessor: r => r.name },
  { header: 'Guard code', accessor: r => r.code ?? '' },
  { header: 'Hire date', accessor: r => r.hireDate },
  { header: 'AWOL date', accessor: r => r.exitDate },
  { header: 'Days on post', accessor: r => String(r.daysToAwol) },
  { header: 'Detachment', accessor: r => r.detachment },
  { header: 'Client', accessor: r => r.client ?? '' },
]

/** Shared by the by-detachment and by-client exports — only the unit-noun
 *  header differs. `Early AWOLs per new hire %` is empty (not 0) when the unit
 *  had no window hires: unknowable, not zero. */
function unitColumns(unitHeader: string): CsvColumn<AwolUnitRow>[] {
  return [
    { header: unitHeader, accessor: r => r.label },
    { header: 'Early AWOLs (<90 days)', accessor: r => String(r.earlyAwol) },
    { header: 'All AWOL exits (12 mo)', accessor: r => String(r.allAwol) },
    { header: 'New hires (12 mo)', accessor: r => String(r.hires) },
    { header: 'Early AWOLs per new hire %', accessor: r => r.ratePerHirePct == null ? '' : r.ratePerHirePct.toFixed(1) },
  ]
}
export const AWOL90_BY_DET_CSV_COLUMNS = unitColumns('Detachment')
export const AWOL90_BY_CLIENT_CSV_COLUMNS = unitColumns('Client')

/** `AWOL within 90 days %` is empty when the month had no hires. `Cohort
 *  mature` mirrors the on-screen marker: "No" means the month's newest hires
 *  have not yet had 90 days of exposure, so its count is a floor. */
export const AWOL90_COHORT_CSV_COLUMNS: CsvColumn<AwolCohortRow>[] = [
  { header: 'Hire month', accessor: r => r.month },
  { header: 'Hires', accessor: r => String(r.hires) },
  { header: 'AWOL within 90 days', accessor: r => String(r.awolLt90) },
  { header: 'AWOL within 90 days %', accessor: r => r.pct == null ? '' : r.pct.toFixed(1) },
  { header: 'Cohort mature', accessor: r => (r.mature ? 'Yes' : 'No') },
]

export const AWOL90_GUARD_EXPORT_FILENAME = 'experience-awol-90d-guards'
export const AWOL90_BY_DET_EXPORT_FILENAME = 'experience-awol-90d-by-detachment'
export const AWOL90_BY_CLIENT_EXPORT_FILENAME = 'experience-awol-90d-by-client'
export const AWOL90_COHORT_EXPORT_FILENAME = 'experience-awol-90d-hire-cohorts'
