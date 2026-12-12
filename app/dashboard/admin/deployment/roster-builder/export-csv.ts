// Pure CSV serializer for a RosterPlan. No server/client marker — pure function.
import type { RosterPlan, RosterCandidate } from '@/lib/roster/types'
import { escapeCsvCell } from '@/lib/csv'

function candidateRow(c: RosterCandidate): string {
  const screeningPass =
    c.screening != null ? String(c.screening.pass) : ''

  const sourceAfterBalance =
    c.sourceBalance != null
      ? `${c.sourceBalance.onDutyBefore}→${c.sourceBalance.onDutyAfter}`
      : ''

  const availabilityDate = c.availabilityDate ?? ''

  return [
    escapeCsvCell(c.group),
    escapeCsvCell(c.fullName),
    escapeCsvCell(c.guardCode),
    escapeCsvCell(c.status),
    escapeCsvCell(c.distanceKm != null ? c.distanceKm.toFixed(2) : null),
    escapeCsvCell(c.fit.overall.toFixed(2)),
    escapeCsvCell(screeningPass),
    escapeCsvCell(c.sourceDetachmentName),
    escapeCsvCell(sourceAfterBalance),
    escapeCsvCell(availabilityDate),
  ].join(',')
}

const HEADERS = [
  'group',
  'name',
  'guard_code',
  'status',
  'distance_km',
  'fit_overall',
  'screening_pass',
  'source_detachment',
  'source_after_balance',
  'availability_date',
]

/**
 * Serialize a RosterPlan to CSV. Available candidates come first, then
 * transfers. Returns the CSV string including the header row.
 */
export function rosterToCsv(plan: RosterPlan): string {
  const rows: string[] = [HEADERS.map(escapeCsvCell).join(',')]
  for (const c of plan.available) rows.push(candidateRow(c))
  for (const c of plan.transfers) rows.push(candidateRow(c))
  return rows.join('\n')
}
