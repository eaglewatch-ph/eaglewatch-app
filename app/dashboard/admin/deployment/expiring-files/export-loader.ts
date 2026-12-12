// app/dashboard/admin/deployment/expiring-files/export-loader.ts
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { parseSort } from '@/lib/queue-page/sort'
import { RECORDS_EXPORT_SELECT, applyRecordFilters, applyRecordSort } from './records-query'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'
import { resolveCopyParam } from './filter-params'
import { copyCellsFor, indexCopyByRecord, loadCopyFilteredRecords, loadCopyScope } from './records-copy'

export type ExportRow = {
  employee: string
  guard_code: string
  detachment: string
  document_type: string
  document_number: string
  issue_date: string
  expiry_date: string
  /** "Received Nov 4" | "Promised Nov 12" | "Promise overdue (Nov 1)" | "With <supervisor>" | "Missing". */
  hard_copy: string
  /** "Current scan" | "Old scan" | "Scan (unverified)" | "Renewal pending" | "Missing". */
  soft_copy: string
}

export async function loadAllForExport(params: {
  searchParams?: Record<string, string | undefined>
}): Promise<ExportRow[]> {
  const supabase = await createClient()
  const sp = params.searchParams ?? {}
  const today = getRequestTodayPHT()
  // Same view + same filter/sort helpers as the on-screen tab, so the CSV can
  // never diverge from what the user is looking at — including the ?q= search
  // and whichever column sort is active.
  const sort = parseSort(sp.sort)
  const buildQuery = () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const q = (supabase as any)
      .from('v_expiring_document_records')
      .select(RECORDS_EXPORT_SELECT)
    return applyRecordSort(applyRecordFilters(q, sp, today), sort)
  }
  // The projection for the same detachment / guard scope (and the `?copy=` cohort): the Hard / Soft columns, and, when `copy` is set, the
  // set of rows to export. The CSV therefore matches the screen filter exactly.
  let copyByRecord: Map<string, CopyStatusRow>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let raw: any[]
  if (resolveCopyParam(sp)) {
    const filtered = await loadCopyFilteredRecords(supabase, sp, today, sort, RECORDS_EXPORT_SELECT, true)
    copyByRecord = filtered.copyByRecord
    raw = filtered.rows
  } else {
    copyByRecord = indexCopyByRecord(await loadCopyScope(supabase, sp, today, true))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    raw = await fetchAllRows<any>(buildQuery)
  }
  return raw.map((r) => ({
    employee: r.employee_name ?? '',
    guard_code: r.guard_code ?? '',
    detachment: r.detachment_name ?? '',
    document_type: r.document_type_label ?? '',
    document_number: r.document_number ?? '',
    issue_date: r.issue_date ?? '',
    expiry_date: r.expiry_date ?? '',
    hard_copy: copyCellsFor(copyByRecord, r.id).hard,
    soft_copy: copyCellsFor(copyByRecord, r.id).soft,
  }))
}

export const exportColumns: ColumnDef<ExportRow>[] = [
  { label: 'Employee', field: 'employee' },
  { label: 'Guard Code', field: 'guard_code' },
  { label: 'Detachment', field: 'detachment' },
  { label: 'Document Type', field: 'document_type' },
  { label: 'Document No.', field: 'document_number' },
  { label: 'Issue Date', field: 'issue_date' },
  { label: 'Expiry Date', field: 'expiry_date' },
  { label: 'Hard copy', field: 'hard_copy' },
  { label: 'Soft copy', field: 'soft_copy' },
]
export const exportFilename = 'expiring-files'
