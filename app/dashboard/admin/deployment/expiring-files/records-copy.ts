// app/dashboard/admin/deployment/expiring-files/records-copy.ts
//
// The All-records tab's `?copy=` filter. Hard / soft copy status is not a column of v_expiring_document_records, so it cannot be a
// predicate on that view; it comes from the projection RPC (doc201_copy_status). Narrowing the view to the projection's cohort with one
// `.in('id', ...)` would send thousands of UUIDs (hard rule: never 100+), so this reads the cohort first, then pulls the matching view rows
// in chunks of 50 ids with every other filter (window / type / search ...) still applied by the same applyRecordFilters, and sorts and
// pages in memory with the SAME ordering applyRecordSort gives the database. The export reuses it unpaged, so the CSV matches the screen.

import { COPY_STATUS_EXPORT_PAGE, loadAllCopyStatus, loadCopyStatusList, loadCopyStatusSnapshot } from '@/lib/doc201/copy-status'
import type { CopyListRow, CopyStatusRow } from '@/lib/doc201/copy-badges'
import { hardCopyCsvLabel, softCopyCsvLabel } from '@/lib/doc201/bring-original'
import type { SortState } from '@/lib/queue-page/sort'
import { resolveCopyParam, resolveGuardParam } from './filter-params'
import { applyRecordFilters, SORT_COLUMNS, type RecordsParams } from './records-query'


export const COPY_ID_CHUNK = 50

/** record id -> the CURRENT-lane projection row of that record (the pending lane belongs to a submission, not a record). */
export function indexCopyByRecord<T extends Pick<CopyStatusRow, 'record_id' | 'lane' | 'lane_state'>>(rows: T[]): Map<string, T> {
  const m = new Map<string, T>()
  for (const r of rows) if (r.record_id && r.lane === 'current' && r.lane_state === 'active') m.set(r.record_id, r)
  return m
}

/**
 * The projection for the export / filter scope: the page's detachment and guard filters narrow it; `copy` narrows it further.
 * With no guard narrowing the scope is a whole projection, read in ONE statement (one consistent snapshot, no page boundary, the projection
 * computed once; #1894). The on-screen `?copy=` cohort only needs which records are in it (record_id, lane, lane_state), so it reads the
 * narrow loadCopyStatusList (#3381); the CSV (`forExport`) prints the Hard / Soft cells from more columns, so it keeps the full
 * loadCopyStatusSnapshot. A guard-narrowed scope is small and these RPCs take no employee ids, so it still pages; `forExport` makes those
 * pages the RPC's biggest.
 */
export async function loadCopyScope<E extends boolean = false>(
  supabase: any, sp: RecordsParams, today: string, forExport?: E,
): Promise<Array<E extends true ? CopyStatusRow : CopyListRow>> {
  const guard = resolveGuardParam(sp)
  const filter = resolveCopyParam(sp)
  type Row = E extends true ? CopyStatusRow : CopyListRow
  if (!guard) {
    const args = { today, detachmentId: sp.detachment || null, filter }
    return (forExport ? loadCopyStatusSnapshot(supabase, args) : loadCopyStatusList(supabase, args)) as Promise<Row[]>
  }
  return loadAllCopyStatus(supabase, {
    today, detachmentId: sp.detachment || null, employeeIds: guard ? [guard] : null, filter,
  }, forExport ? COPY_STATUS_EXPORT_PAGE : undefined) as Promise<Row[]>
}

const cmpText = (a: unknown, b: unknown) => String(a).localeCompare(String(b), 'en', { sensitivity: 'variant' })

/** In-memory twin of applyRecordSort: the chosen column (nulls last), then expiry ascending, then id ascending. */
export function sortRecordRows<T extends Record<string, any>>(rows: T[], sort: SortState): T[] {
  const col = sort ? SORT_COLUMNS[sort.key] : undefined
  const dir = sort && sort.dir === 'desc' ? -1 : 1
  return [...rows].sort((a, b) => {
    if (col) {
      const av = a[col] ?? null, bv = b[col] ?? null
      if (col !== 'expiry_date') {
        if (av === null && bv !== null) return 1
        if (av !== null && bv === null) return -1
      }
      if (av !== null && bv !== null) { const c = cmpText(av, bv); if (c !== 0) return c * dir }
    }
    if (col !== 'expiry_date') { const c = cmpText(a.expiry_date ?? '', b.expiry_date ?? ''); if (c !== 0) return c }
    return cmpText(a.id, b.id)
  })
}

/**
 * Every view row matching the page's filters AND the `?copy=` cohort, sorted. `select` must include `id`. Also returns the cohort index
 * so the caller can render the Hard / Soft columns without a second projection read.
 */
export async function loadCopyFilteredRecords<E extends boolean = false>(
  supabase: any, sp: RecordsParams, today: string, sort: SortState, select: string, forExport?: E,
): Promise<{ rows: any[]; copyByRecord: Map<string, E extends true ? CopyStatusRow : CopyListRow> }> {
  const copyByRecord = indexCopyByRecord(await loadCopyScope(supabase, sp, today, forExport))
  const ids = [...copyByRecord.keys()]
  const rows: any[] = []
  for (let i = 0; i < ids.length; i += COPY_ID_CHUNK) {
    const q = applyRecordFilters(supabase.from('v_expiring_document_records').select(select).in('id', ids.slice(i, i + COPY_ID_CHUNK)), sp, today)
    const { data, error } = await q
    if (error) throw error
    rows.push(...(data ?? []))
  }
  return { rows: sortRecordRows(rows, sort), copyByRecord }
}

/** One page of loadCopyFilteredRecords (0-based `page`), with the total the pager needs. */
export async function loadCopyFilteredRecordsPage(
  supabase: any, sp: RecordsParams, today: string, sort: SortState, select: string, page: number, pageSize: number,
): Promise<{ rows: any[]; total: number; copyByRecord: Map<string, CopyListRow> }> {
  const all = await loadCopyFilteredRecords(supabase, sp, today, sort, select)
  return { rows: all.rows.slice(page * pageSize, (page + 1) * pageSize), total: all.rows.length, copyByRecord: all.copyByRecord }
}

/** Hard / Soft cell texts for one record row (CSV and the on-screen cell share the wording). Empty when the record has no projection row. */
export function copyCellsFor(copyByRecord: Map<string, CopyStatusRow>, recordId: string): { hard: string; soft: string } {
  const r = copyByRecord.get(recordId)
  return r ? { hard: hardCopyCsvLabel(r), soft: softCopyCsvLabel(r) } : { hard: '', soft: '' }
}

const RECORD_GUARD_CHUNK = 50

/**
 * The projection rows for one PAGE of records, as a plain object keyed by record id (what the table's Copies column renders; safe to pass
 * across the RSC boundary). Asks per guard in chunks of 50 ids (never 100+), so a 100-row page is two RPC loops, not one huge request.
 */
export async function loadCopyForRecords(
  supabase: any, records: Array<{ id: string; employee_id: string }>, today: string,
): Promise<Record<string, CopyStatusRow>> {
  const guards = [...new Set(records.map((r) => r.employee_id))]
  const byRecord: Record<string, CopyStatusRow> = {}
  for (let i = 0; i < guards.length; i += RECORD_GUARD_CHUNK) {
    const rows = await loadAllCopyStatus(supabase, { today, employeeIds: guards.slice(i, i + RECORD_GUARD_CHUNK) })
    for (const [id, row] of indexCopyByRecord(rows)) byRecord[id] = row
  }
  return byRecord
}
