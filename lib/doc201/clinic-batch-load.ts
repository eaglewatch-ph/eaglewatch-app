// lib/doc201/clinic-batch-load.ts
//
// Loader + grouping for the clinic-batch worksheet PDF: every active guard
// with a selected 201 doc expiring inside one calendar month, grouped by
// detachment for the clinic's run sheet.
//
// Records-table only — there is NO LESC arm. LESC lives on employees
// (license_expiry_date) and has no document record to schedule against; the
// due-by-month calendar's LESC line has no records drill for the same reason,
// and the default scope here is medical anyway.

import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { monthBoundsPHT } from '@/lib/datetime/pht'
import { DOC201_MEDICAL_KEYS, type Doc201GridKey } from './expiry'

/* eslint-disable @typescript-eslint/no-explicit-any */

const INACTIVE_LIST = `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`

export interface ClinicRow {
  detachmentId: string | null
  detachmentName: string
  /** Employee identity — used to dedupe guardCount. Two guards can share a
   *  full name in one detachment; the view carries employee_id for exactly
   *  this reason (mirrors the dedup key clinic-month-fanout.ts already uses). */
  employeeId: string
  guardName: string
  guardCode: string | null
  docLabel: string
  expiryDate: string
}

export interface ClinicGroup {
  detachmentId: string | null
  detachmentName: string
  guardCount: number
  rows: ClinicRow[]
}

/** Detachment groups alpha, unassigned last; rows by guard name. Pure. */
export function groupClinicRows(rows: ClinicRow[]): ClinicGroup[] {
  const byDet = new Map<string, ClinicGroup>()
  for (const r of rows) {
    const key = r.detachmentId ?? '__unassigned__'
    if (!byDet.has(key)) {
      byDet.set(key, {
        detachmentId: r.detachmentId,
        detachmentName: r.detachmentName,
        guardCount: 0,
        rows: [],
      })
    }
    byDet.get(key)!.rows.push(r)
  }
  const groups = [...byDet.values()]
  for (const g of groups) {
    g.rows.sort((a, b) => a.guardName.localeCompare(b.guardName) || a.docLabel.localeCompare(b.docLabel))
    // Dedup by identity, not name — two guards sharing a full name in one
    // detachment must count as 2, not collapse to 1.
    g.guardCount = new Set(g.rows.map((r) => r.employeeId)).size
  }
  return groups.sort((a, b) => {
    // Unassigned always sinks to the bottom of the printout.
    if (a.detachmentId == null && b.detachmentId != null) return 1
    if (b.detachmentId == null && a.detachmentId != null) return -1
    return a.detachmentName.localeCompare(b.detachmentName)
  })
}

export async function loadClinicBatch(
  supabase: any,
  month: string,
  typeIds: string[],
): Promise<ClinicGroup[]> {
  if (typeIds.length === 0) return []
  const { from, to } = monthBoundsPHT(month)
  const rows = await fetchAllRows<any>(() =>
    supabase
      .from('v_expiring_document_records')
      .select('detachment_id, detachment_name, employee_id, employee_name, guard_code, document_type_label, expiry_date')
      .in('document_type_id', typeIds)
      .gte('expiry_date', from)
      .lt('expiry_date', to)
      .is('pending_renewal_id', null)
      .not('employee_status', 'in', INACTIVE_LIST),
  )
  return groupClinicRows(rows.map((r: any) => ({
    detachmentId: (r.detachment_id as string | null) ?? null,
    detachmentName: (r.detachment_name as string | null) ?? 'Unassigned',
    employeeId: r.employee_id as string,
    guardName: (r.employee_name as string | null) ?? 'Unnamed guard',
    guardCode: (r.guard_code as string | null) ?? null,
    docLabel: (r.document_type_label as string | null) ?? '',
    expiryDate: r.expiry_date as string,
  })))
}

/** Overdue count in the same type scope — the one-line backlog note. */
export async function countOverdueInScope(
  supabase: any,
  today: string,
  typeIds: string[],
): Promise<number> {
  if (typeIds.length === 0) return 0
  const { count, error } = await supabase
    .from('v_expiring_document_records')
    .select('id', { count: 'exact', head: true })
    .in('document_type_id', typeIds)
    .lt('expiry_date', today)
    .is('pending_renewal_id', null)
    .not('employee_status', 'in', INACTIVE_LIST)
  if (error) {
    console.error('[doc201] countOverdueInScope', { error })
    return 0
  }
  return count ?? 0
}

/** Resolve `?types=` to document_type_ids; defaults to the medical pair. */
export async function resolveTypeIds(
  supabase: any,
  keys: readonly Doc201GridKey[] | null,
): Promise<string[]> {
  // 'lesc' is not a document_types row — drop it before querying.
  const wanted = (keys ?? DOC201_MEDICAL_KEYS).filter((k) => k !== 'lesc')
  if (wanted.length === 0) return []
  const { data, error } = await supabase
    .from('document_types')
    .select('id')
    .in('key', wanted as unknown as string[])
  if (error) throw new Error(`document_types read failed: ${error.message}`)
  return (data ?? []).map((r: any) => r.id as string)
}
