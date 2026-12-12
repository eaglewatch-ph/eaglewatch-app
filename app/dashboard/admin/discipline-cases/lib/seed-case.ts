import type { DeviationCaseRow, RbtdCaseRow } from './types'

export type SeedCase =
  | { tab: 'deviation'; row: DeviationCaseRow }
  | { tab: 'rbtd'; row: RbtdCaseRow }

/** Resolve a `?case=<iasRecordId>` seed to the case row to auto-open, or null
 *  if the id isn't in the loaded window (graceful no-op). Deviation IAS rows key
 *  on `id` (=ias_records.id for kind='ias') or `iasId`; RBTD rows key on
 *  `iasRecordId` (or `id`). */
export function resolveSeedCase(
  deviationRows: DeviationCaseRow[],
  rbtdRows: RbtdCaseRow[],
  caseId: string | null,
): SeedCase | null {
  if (!caseId) return null
  const dev = deviationRows.find((r) => r.id === caseId || r.iasId === caseId)
  if (dev) return { tab: 'deviation', row: dev }
  const rb = rbtdRows.find((r) => r.iasRecordId === caseId || r.id === caseId)
  if (rb) return { tab: 'rbtd', row: rb }
  return null
}

/** Inverse of resolveSeedCase: the `?case=` id to write for an open drawer case.
 *  Prefers the IAS record id (so the shared link is stable and matches the DO-home
 *  deep-links), falling back to the row id for not-yet-filed / flagged cases. The
 *  result always round-trips back through resolveSeedCase. */
export function caseIdOf(c: SeedCase): string {
  if (c.tab === 'deviation') return c.row.iasId ?? c.row.id
  return c.row.iasRecordId ?? c.row.id
}
