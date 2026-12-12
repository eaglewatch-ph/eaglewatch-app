import { DOW } from './types'
import type { BackfillItem, EnrichItem } from './types'

// Direct service-role insert payload. Deliberately NOT via createIdof: that
// action wraps snapshotStandards + notifyAfterIDOFWrite (2026 allowance tier
// snapshots/alerts) which must not fire for pre-2024 history. Every other
// IDOF write path keeps the hooks.
export function buildInsertPayload(
  b: BackfillItem,
  runId: string,
  actorId: string | null,
): Record<string, unknown> {
  const i = b.item
  const p: Record<string, unknown> = {
    detachment_id: b.detachmentId,
    post_assignment: i.postAssignment,
    request_type: i.requestType,
    shift: i.shift,
    post_type: i.postType,
    request_date: i.reportedDate,
    start_date: b.startDate,
    end_date: b.endDate,
    hours_per_day: i.hoursPerDay,
    idof_number: i.idofNumber,
    idof_type: i.idofType,
    remarks: i.remarks,
    flag_missing_data_reason: b.flagReason,
    reported_by: i.reportedBy,
    reported_date: i.reportedDate,
    received_by: i.receivedBy,
    received_date: i.receivedDate,
    accounting_informed_at: i.informed ? (i.receivedDate ?? i.reportedDate) : null,
    import_source: 'idof_sheet',
    import_row_ref: i.rowRef,
    import_run_id: runId,
    synthetic_end_date: b.syntheticEndDate,
    created_by: actorId,
  }
  for (const d of DOW) {
    const c = i.counts[d]
    p[`${d}_ds_count`] = i.shift === 'day' ? c : 0
    p[`${d}_ns_count`] = i.shift === 'night' ? c : 0
    p[`${d}_count`] = c // legacy columns mirror the active shift (matches IdofEntryForm)
  }
  return p
}

export function buildEnrichUpdate(e: EnrichItem, runId: string): Record<string, unknown> {
  return {
    ...e.patch,
    import_source: 'idof_sheet_enriched',
    import_row_ref: e.item.rowRef,
    import_run_id: runId,
  }
}
