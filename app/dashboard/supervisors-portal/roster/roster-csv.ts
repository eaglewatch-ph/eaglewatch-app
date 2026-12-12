// Pure CSV builder for the supervisor roster export. Kept free of React / DOM so
// it can be unit-tested in isolation; the download wiring (Blob + anchor click)
// lives in RosterTable. Columns mirror the most useful roster fields across all
// sections — one flat sheet of every guard currently on the roster.
import { toCsv, type CsvColumn } from '@/lib/csv'
import { formatStatus } from './constants'
import type { GuardRow } from './types'
import { formatOffenseLine } from '@/lib/supervisors-portal/service-record'
import { DOC201_GRID_SHORT_LABELS } from '@/lib/doc201/expiry'

const COLUMNS: CsvColumn<GuardRow>[] = [
  { header: 'Guard Code', accessor: (g) => g.guardCode ?? '' },
  { header: 'Name', accessor: (g) => g.fullName },
  { header: 'Position', accessor: (g) => g.roleLabel ?? g.position ?? '' },
  { header: 'Status', accessor: (g) => formatStatus(g.effectiveStatus ?? g.status) },
  { header: 'Detachment', accessor: (g) => g.detachmentName ?? '' },
  { header: 'Start', accessor: (g) => g.startDate ?? '' },
  { header: 'End', accessor: (g) => g.endDate ?? '' },
  { header: 'Reason', accessor: (g) => g.reason ?? '' },
  {
    header: 'Contact',
    accessor: (g) => (g.contactNumbers.length ? g.contactNumbers.join(' / ') : (g.contactNumber ?? '')),
  },
  { header: 'Remarks', accessor: (g) => g.remarks ?? '' },
  // Service Record columns (PR1)
  { header: 'EW Hire Date', accessor: (g) => g.hireDateLabel ?? '' },
  { header: 'EW Tenure', accessor: (g) => g.ewTenureLabel ?? '' },
  { header: 'Det Since', accessor: (g) => g.detachmentSinceLabel ?? '' },
  {
    header: 'Det Tenure',
    accessor: (g) => g.detachmentTenureLabel
      ? (g.detachmentTenureEstimated ? `~${g.detachmentTenureLabel}` : g.detachmentTenureLabel)
      : '',
  },
  // Service Record columns (PR3)
  { header: '# Offenses', accessor: (g) => String(g.offenseCount) },
  { header: 'Offenses', accessor: (g) => g.offenses.map((o, i) => formatOffenseLine(i + 1, o)).join(' | ') },
  { header: '# Warnings', accessor: (g) => String(g.warningCount) },
  // Expired / expiring-soon 201 Files columns. The doc lines mirror what the
  // roster column renders (humanized overdue + "in Nd" countdown) so a printed
  // CSV and the on-screen list read the same.
  { header: '# Expired 201', accessor: (g) => String(g.doc201Expired.length) },
  {
    header: 'Expired 201 Files',
    accessor: (g) => g.doc201Expired.map((d) => `${DOC201_GRID_SHORT_LABELS[d.key]} — ${d.expiryLabel} · ${d.overdueLabel}`).join(' | '),
  },
  { header: '# Expiring 201 (30d)', accessor: (g) => String(g.doc201Expiring.length) },
  {
    header: 'Expiring 201 Files',
    accessor: (g) => g.doc201Expiring.map((d) => `${DOC201_GRID_SHORT_LABELS[d.key]} — ${d.expiryLabel} · ${d.dueLabel}`).join(' | '),
  },
]

export function buildRosterCsv(guards: GuardRow[]): string {
  return toCsv(COLUMNS, guards)
}

// Filesystem-safe filename for the downloaded CSV, e.g.
// "roster-ayala-north-exchange-2026-06-21.csv".
export function rosterCsvFilename(detachmentName: string, reportDate: string): string {
  const slug =
    (detachmentName || 'roster')
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase() || 'roster'
  return `roster-${slug}-${reportDate}.csv`
}
