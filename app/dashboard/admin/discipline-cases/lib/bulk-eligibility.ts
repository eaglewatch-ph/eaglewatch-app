import type { DeviationCaseRow } from './types'

export type RecordActionEligibility = {
  /** IAS ids that can take a record-action (kind='ias', unactioned, non-voided). */
  eligibleIasIds: string[]
  /** True when the selection includes a flagged row — an incompatible KIND that
   *  disables the bulk "Record action" button (mirrors the queue BulkActionBar's
   *  incompatibleKinds). Actioned / voided IAS rows are the SAME kind, so they are
   *  ineligible-by-state (skipped server-side), not an incompatible kind. */
  hasIncompatibleKind: boolean
  /** Count of eligible rows vs the whole selection (for the bar's hint). */
  eligibleCount: number
  totalCount: number
}

/** Pure: partition a set of selected deviation rows into the record-action
 *  eligible subset + whether an incompatible (flagged) kind is present. */
export function partitionRecordActionEligibility(rows: DeviationCaseRow[]): RecordActionEligibility {
  const eligibleIasIds: string[] = []
  let hasIncompatibleKind = false
  for (const r of rows) {
    if (r.kind === 'flagged') { hasIncompatibleKind = true; continue }
    if (r.iasId && !r.actionTaken && !r.voidedAt) eligibleIasIds.push(r.iasId)
  }
  return {
    eligibleIasIds,
    hasIncompatibleKind,
    eligibleCount: eligibleIasIds.length,
    totalCount: rows.length,
  }
}
