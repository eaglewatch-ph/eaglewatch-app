// app/dashboard/admin/human-resources/experience/retention-worklist/export-columns.ts
// Client-safe (no server imports): CSV column defs shared by the worklist
// page's export links and the export route — same split as awol-90d.
import type { CsvColumn } from '@/lib/csv'
import { employeeStatusText } from '@/lib/employees'
import type { RetentionGuardRow } from '@/lib/experience/retention-worklist'
import type { RetentionSite } from './data'

export const RETENTION_GUARD_CSV_COLUMNS: CsvColumn<RetentionGuardRow>[] = [
  { header: 'Name', accessor: r => r.name },
  { header: 'Guard code', accessor: r => r.code ?? '' },
  { header: 'Status', accessor: r => employeeStatusText(r.status) },
  { header: 'Hired', accessor: r => r.hireDate },
  { header: 'Days on post', accessor: r => String(r.daysOnPost) },
  { header: 'Watch window', accessor: r => r.window },
  { header: 'Critical (first 30 days)', accessor: r => (r.critical ? 'Yes' : 'No') },
  { header: 'Detachment', accessor: r => r.detachment },
  { header: 'Client', accessor: r => r.client ?? '' },
  { header: 'High-churn site', accessor: r => (r.highChurn ? 'Yes' : 'No') },
  { header: 'Supervisors', accessor: r => r.supervisors.join('; ') },
]

/** Per-site roll-up: the deep-dive's 12-month churn figures next to the
 *  current watch counts. `Early AWOLs per new hire %` is empty (not 0) when
 *  the site had no window hires — unknowable, not zero. */
export const RETENTION_SITE_CSV_COLUMNS: CsvColumn<RetentionSite>[] = [
  { header: 'Detachment', accessor: s => s.unit.label },
  { header: 'Guards in first 90 days', accessor: s => String(s.rows.length) },
  { header: 'In critical first 30 days', accessor: s => String(s.rows.filter(r => r.critical).length) },
  { header: 'Early AWOLs (12 mo)', accessor: s => String(s.unit.earlyAwol) },
  { header: 'New hires (12 mo)', accessor: s => String(s.unit.hires) },
  { header: 'Early AWOLs per new hire %', accessor: s => s.unit.ratePerHirePct == null ? '' : s.unit.ratePerHirePct.toFixed(1) },
  { header: 'Supervisors', accessor: s => s.supervisors.join('; ') },
]

export const RETENTION_GUARD_EXPORT_FILENAME = 'experience-retention-worklist-guards'
export const RETENTION_SITE_EXPORT_FILENAME = 'experience-retention-worklist-sites'
