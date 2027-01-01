// app/dashboard/admin/deployment/expiring-files/overview/renewed-export-actions.ts
'use server'
import { requireAdmin } from '@/lib/auth'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { getDoc201EventTypeMap } from '@/lib/doc201/read'
import { DOC201_RENEWAL_FIELD, DOC201_RENEWAL_READ_KINDS, applyRenewalSourceFilter, parseRenewalSource, renewalSourceOf, type Doc201RenewalSource } from '@/lib/doc201/renewal-events'
import type { Doc201GridKey } from '@/lib/doc201/expiry'
import { addDaysPHT, phtDateOf, todayPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { assertSectionView } from '@/lib/admin-rbac/require'
import { softCopyCsvLabel } from '@/lib/doc201/bring-original'
import { renewedCopyText } from './renewed-copy-text'
import { loadRenewedCopy, renewedCopyKey } from './renewed-copy'
import { RENEWED_DB_COLUMN, isDbSortKey, parseRenewedCopy, parseRenewedDocView, parseRenewedSort, renewedCopyMatches, renewedCopyRank, renewedDocLabel, renewedDocTypeIds, sortAndSlice } from './renewed-sort'

const INACTIVE_LIST = `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`

const RENEWAL_SOURCE_LABELS: Record<Doc201RenewalSource, RenewedExportRow['source']> = {
  renewal: 'via renewal',
  import: 'via import',
  hand: 'via hand edit',
}

export type RenewedExportRow = {
  guard: string
  guard_code: string
  detachment: string
  document: string
  old_expiry: string
  new_expiry: string
  renewed_on: string
  source: 'via renewal' | 'via import' | 'via hand edit'
  /** Same wording as the table: "Received Nov 4" / "With Ana · due Nov 12" / "Past due date (Nov 12)" / "Due Nov 12" / "No hard copy"; '' = no copy information. */
  hard_copy: string
  /** "Current scan" / "Old scan" / "Scan (unverified)" / "Renewal pending" / "Missing"; '' = no copy information. */
  soft_copy: string
  /** The due date (YYYY-MM-DD) while one is open; '' otherwise. */
  due_date: string
}

/** Full (unpaginated) export of renewals (`renewed` events plus hand renewals) within the last
 *  `windowDays` (and the optional `source`), mirroring loadRenewedPage's filter — the CSV always
 *  matches whatever window and source chip the on-screen table is currently showing. `source` is untrusted client
 *  input: anything outside the allowlist means all. `sort` (`key:dir`, same as ?rsort) is untrusted too and
 *  validated by parseRenewedSort; rows come out in that order so the file matches the table.
 *  Rate-limited (default_server_action bucket) like the 201 importer
 *  actions; requireAdmin below is the real authorization check. The
 *  wrapped export may resolve to a rate-limit error object instead of
 *  rows — callers must narrow (see RenewedSection's fetchRows). */
export const exportRenewedRows = withRateLimit(null, async (
  _user,
  windowDays: 7 | 14 | 30,
  source?: string | null,
  sort?: string | null,
  copy?: string | null,
  /** Document chip (?rdoc: lesc | clearances | clinic | neuro | drug); untrusted, anything else means all documents. */
  doc?: string | null,
): Promise<RenewedExportRow[]> => {
  await requireAdmin()
  await assertSectionView('deployment')
  const supabase = await createClient()
  const typeMap = await getDoc201EventTypeMap(supabase)
  const sinceIso = phtDayBoundsUtc(addDaysPHT(todayPHT(), -windowDays)).gteUtc
  const sourceFilter = parseRenewalSource(source)
  const sortState = parseRenewedSort(sort)
  const copyFilter = parseRenewedCopy(copy)
  const dbSorted = isDbSortKey(sortState.key)
  const docTypeIds = renewedDocTypeIds(parseRenewedDocView(doc), typeMap)
  // A chip whose documents have no type row selects nothing: an empty file, never an unfiltered one.
  if (docTypeIds && docTypeIds.length === 0) return []
  const raw = await fetchAllRows<any>(() => {
    const base = (supabase as any)
      // pii-read: open-columns — the ordering options name the events table and its employee join only
      .from('employee_document_events')
      .select(
        'id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at, submission_id, employees!employee_id!inner(full_name, guard_code, status, detachments!detachment_id(name))',
      )
      .in('kind', DOC201_RENEWAL_READ_KINDS)
      .eq(DOC201_RENEWAL_FIELD, true)
      .gte('created_at', sinceIso)
    return applyRenewalSourceFilter((docTypeIds ? base.in('document_type_id', docTypeIds) : base)
      .not('employees.status', 'in', INACTIVE_LIST), sourceFilter)
      // Stable unique-key tiebreaker — OFFSET paging over a non-unique
      // `created_at` order can skip/duplicate rows at page boundaries
      // (repo convention, see missing/queries.ts).
      .order(
        dbSorted ? RENEWED_DB_COLUMN[sortState.key as keyof typeof RENEWED_DB_COLUMN] : 'created_at',
        dbSorted ? { ascending: sortState.dir === 'asc', nullsFirst: false } : { ascending: false },
      )
      .order('id', { ascending: true })
  })
  const items = raw.map((e: any) => {
    // An unmapped type keeps its row (the CSV stays in sync with the on-screen table) as "Unknown document"; warn so a producer change is noticed.
    const mapped = typeMap.get(e.document_type_id)
    if (!mapped) console.warn('[doc201] unmapped document_type_id', { documentTypeId: e.document_type_id })
    const key: Doc201GridKey | null = mapped ?? null
    return {
      id: e.id as string,
      employeeId: (e.employee_id ?? '') as string,
      createdAt: e.created_at as string,
      docKey: key,
      guardName: e.employees?.full_name ?? '(unknown)', // same fallback the table sorts on
      detachmentName: (e.employees?.detachments?.name ?? null) as string | null,
      oldExpiry: (e.old_expiry ?? null) as string | null,
      newExpiry: (e.new_expiry ?? null) as string | null,
      row: {
        guard: e.employees?.full_name ?? '',
        guard_code: e.employees?.guard_code ?? '',
        detachment: e.employees?.detachments?.name ?? '',
        document: renewedDocLabel(key),
        old_expiry: e.old_expiry ?? '',
        new_expiry: e.new_expiry ?? '',
        renewed_on: phtDateOf(e.created_at),
        source: RENEWAL_SOURCE_LABELS[renewalSourceOf(e)],
        hard_copy: '',
        soft_copy: '',
        due_date: '',
      } satisfies RenewedExportRow,
    }
  })
  // Hard / soft copy: one projection read per guard chunk. A failed read blanks the columns (never "Missing"); with a chip active the file
  // would be unfiltered, so that case throws and the export menu offers a retry.
  const copyMap = await loadRenewedCopy(supabase, items, todayPHT())
  if (!copyMap && copyFilter) throw new Error('copy status unavailable')
  let withCopy: Array<(typeof items)[number] & { copyRank?: number | null }> = items
  if (copyMap) {
    withCopy = items.map((i) => {
      const c = copyMap.get(renewedCopyKey(i.employeeId, i.docKey))
      if (c) {
        i.row.hard_copy = c.record_id ? renewedCopyText(c) : ''
        i.row.soft_copy = softCopyCsvLabel(c)
        i.row.due_date = c.deadline !== 'none' && c.due_date ? c.due_date : ''
      }
      return { ...i, copyRank: c ? renewedCopyRank(c) : null }
    })
    if (copyFilter) {
      withCopy = withCopy.filter((i) => { const c = copyMap.get(renewedCopyKey(i.employeeId, i.docKey)); return !!c && renewedCopyMatches(c, copyFilter) })
    }
  }
  // Embedded-column sorts (guard / detachment / document) can't be ordered by PostgREST: sort the whole
  // window here with the same comparator the table uses. DB-sorted keys already arrive in order.
  const ordered = dbSorted ? withCopy : sortAndSlice(withCopy, sortState, 1, Math.max(withCopy.length, 1)).rows
  return ordered.map((i) => i.row)
})
