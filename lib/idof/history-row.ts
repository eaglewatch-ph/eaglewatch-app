// lib/idof/history-row.ts
// Pure helpers shared by the IDOF Command Center History Log + CSV export.
// No server imports — safe to use from client components and tests.

import { missingPaperTrailFields } from './paper-trail-nudge'
import { informedByName } from './informed-by'
import { cleanAckByName } from './confirmed-by-name'

const DOW = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const

export type IdofCountGrid = { ds: number[]; ns: number[] } // each length 7

/** Minimal shape of an idof_entries row joined to detachment + client. */
export type IdofEntryLike = {
  id: string
  detachment_id: string
  request_type: 'increase' | 'decrease' | string
  post_type: 'permanent' | 'temporary' | string
  start_date: string
  end_date: string | null
  hours_per_day: number | null
  idof_number: string | null
  idof_type: string | null
  remarks: string | null
  flag_missing_data_reason: string | null
  reported_by: string | null
  reported_by_employee_id: string | null
  reported_date: string | null
  received_by: string | null
  received_date: string | null
  accounting_informed_at: string | null
  accounting_confirmed_at: string | null
  // Free-text name of who at Accounting acknowledged the line.
  accounting_confirmed_by_name?: string | null
  // Who sent the line to Accounting; present when loaded with IDOF_INFORMED_BY_EMBED (lib/idof/informed-by.ts).
  accounting_informed_by?: string | null
  informed_by_profile?: { full_name: string | null } | null
  import_source: string | null
  import_row_ref: string | null
  synthetic_end_date: boolean | null
  // Back-link to the augmentation report that materialized this row.
  // Provenance is THIS column, never import_source (which stays NULL here).
  augmentation_report_id?: string | null
  mon_ds_count: number; tue_ds_count: number; wed_ds_count: number; thu_ds_count: number
  fri_ds_count: number; sat_ds_count: number; sun_ds_count: number
  mon_ns_count: number; tue_ns_count: number; wed_ns_count: number; thu_ns_count: number
  fri_ns_count: number; sat_ns_count: number; sun_ns_count: number
  detachment?: { id: string; name: string; client_id: string | null; clients?: { id: string; name: string } | null } | null
}

export function toCountGrid(e: IdofEntryLike): IdofCountGrid {
  const ds = DOW.map((d) => Number((e as Record<string, unknown>)[`${d}_ds_count`] ?? 0))
  const ns = DOW.map((d) => Number((e as Record<string, unknown>)[`${d}_ns_count`] ?? 0))
  return { ds, ns }
}

/** Representative headcount magnitude a row changes: max over DOW of (ds+ns). */
export function entryHeadcount(grid: IdofCountGrid): number {
  let max = 0
  for (let i = 0; i < 7; i++) max = Math.max(max, (grid.ds[i] ?? 0) + (grid.ns[i] ?? 0))
  return max
}

export function toneForRequestType(rt: string): string {
  return rt === 'decrease' ? 'bg-red-100 text-red-700' : 'bg-green-100 text-green-700'
}

export function sourceLabel(importSource: string | null): 'App' | 'Sheet backfill' | 'Sheet enriched' {
  if (importSource === 'idof_sheet') return 'Sheet backfill'
  if (importSource === 'idof_sheet_enriched') return 'Sheet enriched'
  return 'App'
}

/** Missing any core paper-trail element (reporter, receiver, or accounting
 *  confirmation). Delegates to missingPaperTrailFields (paper-trail-nudge.ts) —
 *  the single source of truth for the three-condition check the weekly nudge
 *  cron and the History Log share. */
export function isMissingPaperTrail(e: Pick<IdofEntryLike, 'reported_by' | 'reported_by_employee_id' | 'received_by' | 'accounting_confirmed_at'>): boolean {
  return missingPaperTrailFields(e).length > 0
}

export type IdofHistoryRow = {
  entryId: string
  detachmentId: string
  editHref: string
  site: string
  client: string | null
  requestType: 'increase' | 'decrease' | string
  postType: string
  heads: number
  hoursPerDay: number | null
  startDate: string
  displayEndDate: string | null
  year: number
  idofNumber: string | null
  idofType: string | null
  remarks: string | null
  reportedBy: string | null
  receivedBy: string | null
  accountingInformedAt: string | null
  /** Display name of whoever sent the line to Accounting; null when unknown (older rows, system stamps). */
  accountingInformedBy: string | null
  accountingConfirmedAt: string | null
  /** Free-text name of who at Accounting acknowledged the line; null when not recorded. */
  accountingConfirmedByName: string | null
  source: 'App' | 'Sheet backfill' | 'Sheet enriched'
  isHistorical: boolean
  flagged: boolean
  flagReason: string | null
  missingPaperTrail: boolean
  fromAugmentationReport: boolean
}

export function mapEntryToHistoryRow(e: IdofEntryLike): IdofHistoryRow {
  const isHistorical = e.import_source != null
  return {
    entryId: e.id,
    detachmentId: e.detachment_id,
    editHref: `/dashboard/admin/clients/detachments/${e.detachment_id}/idofs/${e.id}`,
    site: e.detachment?.name ?? '—',
    client: e.detachment?.clients?.name ?? null,
    requestType: e.request_type,
    postType: e.post_type,
    heads: entryHeadcount(toCountGrid(e)),
    hoursPerDay: e.hours_per_day,
    startDate: e.start_date,
    displayEndDate: e.synthetic_end_date ? null : e.end_date,
    year: Number(String(e.start_date).slice(0, 4)),
    idofNumber: e.idof_number,
    idofType: e.idof_type,
    remarks: e.remarks,
    reportedBy: e.reported_by,
    receivedBy: e.received_by,
    accountingInformedAt: e.accounting_informed_at,
    accountingInformedBy: informedByName(e),
    accountingConfirmedAt: e.accounting_confirmed_at,
    accountingConfirmedByName: cleanAckByName(e.accounting_confirmed_by_name),
    source: sourceLabel(e.import_source),
    isHistorical,
    flagged: e.flag_missing_data_reason != null,
    flagReason: e.flag_missing_data_reason,
    missingPaperTrail: isMissingPaperTrail(e),
    fromAugmentationReport: e.augmentation_report_id != null,
  }
}
